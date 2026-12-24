import "server-only";
import { isIP } from "node:net";

export interface RateLimitConfig {
  namespace: string;
  maxRequests: number;
  windowMs: number;
  maxEntries?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: number;
  backend: "redis" | "memory";
  error?: "redis_unavailable";
}

interface MemoryEntry {
  count: number;
  resetAt: number;
}

interface HeaderSource {
  get(name: string): string | null;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const REDIS_TIMEOUT_MS = 2_500;
const REDIS_FAIL_CLOSED_RETRY_SECONDS = 30;
const UNKNOWN_IP_FALLBACK = "unknown";

function normalizeValidIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const candidate = raw.trim().toLowerCase();
  if (!candidate || candidate.length > 64) return null;
  return isIP(candidate) !== 0 ? candidate : null;
}

function extractRightMostValidIp(rawHeader: string | null): string | null {
  if (!rawHeader) return null;
  const parts = rawHeader.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const ip = normalizeValidIp(parts[i]);
    if (ip) return ip;
  }
  return null;
}

/**
 * Resolves a client IP for rate limiting without blindly trusting the left-most
 * (client-spoofable) entry of `x-forwarded-for` or unverified `x-real-ip`.
 *
 * Proxy trust rules:
 * - `RATE_LIMIT_TRUSTED_PROXY=cloudflare`: trusts ONLY a valid `cf-connecting-ip`.
 *   Never falls through to other headers; returns `"unknown"` if missing/malformed.
 * - `RATE_LIMIT_TRUSTED_PROXY=vercel`: trusts ONLY the right-most valid IP hop
 *   of `x-vercel-forwarded-for`. Never falls through; returns `"unknown"` if missing/malformed.
 * - Default (unset): does NOT trust `x-real-ip`. Uses the right-most valid IP hop
 *   of `x-forwarded-for`, or falls back to the shared `"unknown"` bucket.
 */
export function getTrustedClientIp(
  headers: HeaderSource,
  trustedProxy: string | undefined = process.env.RATE_LIMIT_TRUSTED_PROXY
): string {
  const proxyMode = trustedProxy?.trim().toLowerCase();

  if (proxyMode === "cloudflare") {
    return normalizeValidIp(headers.get("cf-connecting-ip")) ?? UNKNOWN_IP_FALLBACK;
  }

  if (proxyMode === "vercel") {
    return extractRightMostValidIp(headers.get("x-vercel-forwarded-for")) ?? UNKNOWN_IP_FALLBACK;
  }

  return extractRightMostValidIp(headers.get("x-forwarded-for")) ?? UNKNOWN_IP_FALLBACK;
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Remaining": String(Math.max(0, result.remaining)),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAt / 1000)),
  };
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, result.retryAfterSeconds));
  }
  return headers;
}

type UpstashConfigState =
  | { state: "memory" }
  | { state: "redis"; url: string; token: string }
  | { state: "misconfigured"; reason: string };

function resolveUpstashConfig(): UpstashConfigState {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim() || "";
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || "";

  if (!url && !token) {
    return { state: "memory" };
  }

  if (!url || !token) {
    return {
      state: "misconfigured",
      reason: "Both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together",
    };
  }

  if (
    url.toLowerCase().includes("placeholder") ||
    token.toLowerCase().includes("placeholder")
  ) {
    return {
      state: "misconfigured",
      reason: "Upstash Redis configuration contains placeholder values",
    };
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return {
        state: "misconfigured",
        reason: "UPSTASH_REDIS_REST_URL must use http or https protocol",
      };
    }
  } catch {
    return {
      state: "misconfigured",
      reason: "UPSTASH_REDIS_REST_URL is not a valid URL",
    };
  }

  return { state: "redis", url: url.replace(/\/+$/, ""), token };
}

function sanitizeKeySegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9:._-]/g, "_").slice(0, 128) || UNKNOWN_IP_FALLBACK;
}

/**
 * Bounded per-process in-memory rate-limit store with TTL pruning and strict
 * max-entry eviction. Used only when Upstash Redis is NOT configured.
 *
 * NOTE: In-memory limits are per-server-instance and reset on cold starts.
 * Configure UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN for shared
 * distributed rate limiting across serverless instances.
 */
export class BoundedRateLimitStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(options?: { maxEntries?: number; nowFn?: () => number }) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.nowFn = options?.nowFn ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (now >= entry.resetAt) {
        this.entries.delete(key);
      }
    }
  }

  private enforceCap(now: number): void {
    if (this.entries.size < this.maxEntries) return;
    this.prune(now);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  check(key: string, maxRequests: number, windowMs: number): RateLimitResult {
    const now = this.nowFn();
    const existing = this.entries.get(key);

    if (!existing || now >= existing.resetAt) {
      if (existing) this.entries.delete(key);
      return {
        allowed: true,
        remaining: maxRequests,
        retryAfterSeconds: 0,
        resetAt: now + windowMs,
        backend: "memory",
      };
    }

    if (existing.count >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        resetAt: existing.resetAt,
        backend: "memory",
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - existing.count),
      retryAfterSeconds: 0,
      resetAt: existing.resetAt,
      backend: "memory",
    };
  }

  consume(key: string, maxRequests: number, windowMs: number): RateLimitResult {
    const now = this.nowFn();
    const existing = this.entries.get(key);

    if (!existing || now >= existing.resetAt) {
      if (existing) this.entries.delete(key);
      this.enforceCap(now);
      const resetAt = now + windowMs;
      this.entries.set(key, { count: 1, resetAt });
      return {
        allowed: true,
        remaining: Math.max(0, maxRequests - 1),
        retryAfterSeconds: 0,
        resetAt,
        backend: "memory",
      };
    }

    if (existing.count >= maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        resetAt: existing.resetAt,
        backend: "memory",
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - existing.count),
      retryAfterSeconds: 0,
      resetAt: existing.resetAt,
      backend: "memory",
    };
  }

  increment(key: string, maxRequests: number, windowMs: number): RateLimitResult {
    const now = this.nowFn();
    const existing = this.entries.get(key);

    if (!existing || now >= existing.resetAt) {
      if (existing) this.entries.delete(key);
      this.enforceCap(now);
      const resetAt = now + windowMs;
      this.entries.set(key, { count: 1, resetAt });
      return {
        allowed: 1 < maxRequests,
        remaining: Math.max(0, maxRequests - 1),
        retryAfterSeconds: 1 >= maxRequests ? Math.max(1, Math.ceil(windowMs / 1000)) : 0,
        resetAt,
        backend: "memory",
      };
    }

    existing.count += 1;
    const allowed = existing.count < maxRequests;
    return {
      allowed,
      remaining: Math.max(0, maxRequests - existing.count),
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      resetAt: existing.resetAt,
      backend: "memory",
    };
  }

  reset(key: string): void {
    this.entries.delete(key);
  }
}

const ATOMIC_INCR_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

async function callUpstashPipeline(
  config: { url: string; token: string },
  commands: Array<Array<string | number>>,
  fetchImpl: typeof fetch = fetch
): Promise<Array<{ result?: unknown; error?: string }>> {
  const res = await fetchImpl(`${config.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Upstash REST returned HTTP ${res.status}`);
  }

  const json = (await res.json()) as unknown;
  if (!Array.isArray(json)) {
    throw new Error("Upstash REST returned invalid pipeline response");
  }
  return json as Array<{ result?: unknown; error?: string }>;
}

function failClosedRedisResult(now: number): RateLimitResult {
  return {
    allowed: false,
    remaining: 0,
    retryAfterSeconds: REDIS_FAIL_CLOSED_RETRY_SECONDS,
    resetAt: now + REDIS_FAIL_CLOSED_RETRY_SECONDS * 1000,
    backend: "redis",
    error: "redis_unavailable",
  };
}

export interface RateLimiter {
  check(identifier: string): Promise<RateLimitResult>;
  consume(identifier: string): Promise<RateLimitResult>;
  increment(identifier: string): Promise<RateLimitResult>;
  reset(identifier: string): Promise<void>;
}

export function createRateLimiter(
  config: RateLimitConfig,
  deps?: { fetchImpl?: typeof fetch; nowFn?: () => number }
): RateLimiter {
  const memoryStore = new BoundedRateLimitStore({
    maxEntries: config.maxEntries ?? DEFAULT_MAX_ENTRIES,
    nowFn: deps?.nowFn,
  });
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const nowFn = deps?.nowFn ?? Date.now;
  const makeKey = (identifier: string) =>
    `rl:${sanitizeKeySegment(config.namespace)}:${sanitizeKeySegment(identifier)}`;

  return {
    async check(identifier: string): Promise<RateLimitResult> {
      const key = makeKey(identifier);
      const redisConfig = resolveUpstashConfig();
      if (redisConfig.state === "memory") {
        return memoryStore.check(key, config.maxRequests, config.windowMs);
      }

      const now = nowFn();
      if (redisConfig.state === "misconfigured") {
        console.error(`Rate limit Redis misconfigured [${config.namespace}]: ${redisConfig.reason}`);
        return failClosedRedisResult(now);
      }

      try {
        const [getRes, ttlRes] = await callUpstashPipeline(
          redisConfig,
          [
            ["GET", key],
            ["PTTL", key],
          ],
          fetchImpl
        );
        if (getRes?.error || ttlRes?.error) {
          throw new Error(getRes?.error || ttlRes?.error || "Upstash command failed");
        }
        const rawCount = getRes?.result;
        const count = rawCount === null || rawCount === undefined ? 0 : Number(rawCount);
        const rawTtl = Number(ttlRes?.result ?? -1);
        if (!Number.isFinite(count) || count < 0) {
          throw new Error("Invalid Redis counter value");
        }

        const ttlMs = rawTtl > 0 ? rawTtl : config.windowMs;
        const resetAt = now + ttlMs;
        if (count >= config.maxRequests) {
          return {
            allowed: false,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
            resetAt,
            backend: "redis",
          };
        }

        return {
          allowed: true,
          remaining: Math.max(0, config.maxRequests - count),
          retryAfterSeconds: 0,
          resetAt,
          backend: "redis",
        };
      } catch (err) {
        console.error(`Rate limit Redis check failed [${config.namespace}]:`, err);
        return failClosedRedisResult(now);
      }
    },

    async consume(identifier: string): Promise<RateLimitResult> {
      const key = makeKey(identifier);
      const redisConfig = resolveUpstashConfig();
      if (redisConfig.state === "memory") {
        return memoryStore.consume(key, config.maxRequests, config.windowMs);
      }

      const now = nowFn();
      if (redisConfig.state === "misconfigured") {
        console.error(`Rate limit Redis misconfigured [${config.namespace}]: ${redisConfig.reason}`);
        return failClosedRedisResult(now);
      }

      try {
        const [evalRes] = await callUpstashPipeline(
          redisConfig,
          [["EVAL", ATOMIC_INCR_LUA, 1, key, config.windowMs]],
          fetchImpl
        );
        if (evalRes?.error || !Array.isArray(evalRes?.result) || evalRes.result.length < 2) {
          throw new Error(evalRes?.error || "Invalid Redis EVAL response");
        }
        const count = Number(evalRes.result[0]);
        const ttlMs = Math.max(1, Number(evalRes.result[1]) || config.windowMs);
        if (!Number.isFinite(count) || count < 1) {
          throw new Error("Invalid Redis increment count");
        }

        const resetAt = now + ttlMs;
        if (count > config.maxRequests) {
          return {
            allowed: false,
            remaining: 0,
            retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
            resetAt,
            backend: "redis",
          };
        }

        return {
          allowed: true,
          remaining: Math.max(0, config.maxRequests - count),
          retryAfterSeconds: 0,
          resetAt,
          backend: "redis",
        };
      } catch (err) {
        console.error(`Rate limit Redis consume failed [${config.namespace}]:`, err);
        return failClosedRedisResult(now);
      }
    },

    async increment(identifier: string): Promise<RateLimitResult> {
      const key = makeKey(identifier);
      const redisConfig = resolveUpstashConfig();
      if (redisConfig.state === "memory") {
        return memoryStore.increment(key, config.maxRequests, config.windowMs);
      }

      const now = nowFn();
      if (redisConfig.state === "misconfigured") {
        console.error(`Rate limit Redis misconfigured [${config.namespace}]: ${redisConfig.reason}`);
        return failClosedRedisResult(now);
      }

      try {
        const [evalRes] = await callUpstashPipeline(
          redisConfig,
          [["EVAL", ATOMIC_INCR_LUA, 1, key, config.windowMs]],
          fetchImpl
        );
        if (evalRes?.error || !Array.isArray(evalRes?.result) || evalRes.result.length < 2) {
          throw new Error(evalRes?.error || "Invalid Redis EVAL response");
        }
        const count = Number(evalRes.result[0]);
        const ttlMs = Math.max(1, Number(evalRes.result[1]) || config.windowMs);
        if (!Number.isFinite(count) || count < 1) {
          throw new Error("Invalid Redis increment count");
        }

        const allowed = count < config.maxRequests;
        return {
          allowed,
          remaining: Math.max(0, config.maxRequests - count),
          retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttlMs / 1000)),
          resetAt: now + ttlMs,
          backend: "redis",
        };
      } catch (err) {
        console.error(`Rate limit Redis increment failed [${config.namespace}]:`, err);
        return failClosedRedisResult(now);
      }
    },

    async reset(identifier: string): Promise<void> {
      const key = makeKey(identifier);
      const redisConfig = resolveUpstashConfig();
      if (redisConfig.state === "memory") {
        memoryStore.reset(key);
        return;
      }
      if (redisConfig.state === "misconfigured") {
        console.error(`Rate limit Redis misconfigured [${config.namespace}]: ${redisConfig.reason}`);
        return;
      }

      try {
        await callUpstashPipeline(redisConfig, [["DEL", key]], fetchImpl);
      } catch (err) {
        console.error(`Rate limit Redis reset failed [${config.namespace}]:`, err);
      }
    },
  };
}
