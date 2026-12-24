import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);

function loadTsModule(relPath, customRequire = () => ({})) {
  const filePath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(filePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: true,
    },
  });

  const mod = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(exports, module, require) { ${outputText}\n})`,
    { filename: filePath }
  );
  fn(mod.exports, mod, (specifier) => {
    if (specifier === "server-only") return {};
    if (specifier === "node:net") return require("node:net");
    return customRequire(specifier);
  });
  return mod.exports;
}

const rateLimit = loadTsModule("src/lib/rateLimit.ts");
const readSrc = (relPath) => fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

function makeHeaders(map = {}) {
  const normalized = new Map(
    Object.entries(map).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    get(name) {
      return normalized.get(name.toLowerCase()) ?? null;
    },
  };
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const [k, v] of Object.entries(overrides)) {
    previous[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  const restore = () => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

describe("P2 Batch 1: Rate limiting, Security Headers, and Supabase Admin Singleton", () => {
  describe("H-6: getTrustedClientIp (anti-spoofing & validation)", () => {
    test("uses right-most valid IP hop of x-forwarded-for instead of spoofable first value", () => {
      const headers = makeHeaders({
        "x-forwarded-for": "1.2.3.4, 203.0.113.99",
      });
      assert.equal(rateLimit.getTrustedClientIp(headers, undefined), "203.0.113.99");
    });

    test("does not trust x-real-ip in default mode and never falls through in proxy modes", () => {
      const spoofedRealIp = makeHeaders({
        "x-real-ip": "198.51.100.77",
        "x-forwarded-for": "1.2.3.4, 203.0.113.50",
      });
      assert.equal(rateLimit.getTrustedClientIp(spoofedRealIp, undefined), "203.0.113.50");
      assert.equal(rateLimit.getTrustedClientIp(makeHeaders({ "x-real-ip": "198.51.100.77" }), undefined), "unknown");

      // Cloudflare mode: must NOT fall through when cf-connecting-ip is missing or malformed
      const cfMissing = makeHeaders({
        "x-real-ip": "198.51.100.1",
        "x-forwarded-for": "203.0.113.50",
      });
      const cfMalformed = makeHeaders({
        "cf-connecting-ip": "not-an-ip",
        "x-real-ip": "198.51.100.1",
        "x-forwarded-for": "203.0.113.50",
      });
      assert.equal(rateLimit.getTrustedClientIp(cfMissing, "cloudflare"), "unknown");
      assert.equal(rateLimit.getTrustedClientIp(cfMalformed, "cloudflare"), "unknown");

      // Vercel mode: must NOT fall through when x-vercel-forwarded-for is missing or malformed
      const vercelMissing = makeHeaders({
        "x-real-ip": "198.51.100.2",
        "x-forwarded-for": "203.0.113.50",
      });
      const vercelMalformed = makeHeaders({
        "x-vercel-forwarded-for": "bad-ip, 999.999.999.999",
        "x-real-ip": "198.51.100.2",
        "x-forwarded-for": "203.0.113.50",
      });
      assert.equal(rateLimit.getTrustedClientIp(vercelMissing, "vercel"), "unknown");
      assert.equal(rateLimit.getTrustedClientIp(vercelMalformed, "vercel"), "unknown");

      // Valid trusted proxy headers still work
      const validAll = makeHeaders({
        "cf-connecting-ip": "198.51.100.1",
        "x-vercel-forwarded-for": "1.2.3.4, 198.51.100.2",
        "x-forwarded-for": "203.0.113.50",
      });
      assert.equal(rateLimit.getTrustedClientIp(validAll, "cloudflare"), "198.51.100.1");
      assert.equal(rateLimit.getTrustedClientIp(validAll, "vercel"), "198.51.100.2");
    });

    test("rejects malformed/garbage IP headers and falls back to shared unknown bucket", () => {
      assert.equal(
        rateLimit.getTrustedClientIp(makeHeaders({ "x-forwarded-for": "not-an-ip, 999.999.999.999" })),
        "unknown"
      );
      assert.equal(
        rateLimit.getTrustedClientIp(makeHeaders({ "x-forwarded-for": "1.2.3.4; drop table" })),
        "unknown"
      );
      assert.equal(
        rateLimit.getTrustedClientIp(makeHeaders({})),
        "unknown"
      );
      // Valid IPv6 is normalized to lowercase
      assert.equal(
        rateLimit.getTrustedClientIp(makeHeaders({ "x-forwarded-for": "2001:DB8::1" })),
        "2001:db8::1"
      );
      // Valid hop recovered when attacker appends garbage after proxy hop
      assert.equal(
        rateLimit.getTrustedClientIp(makeHeaders({ "x-forwarded-for": "203.0.113.10, garbage" })),
        "203.0.113.10"
      );
    });
  });

  describe("H-6: BoundedRateLimitStore (TTL expiry, pruning, cap, 429 metadata)", () => {
    test("enforces maxRequests and resets cleanly after window TTL expires", () => {
      let now = 1_000_000;
      const store = new rateLimit.BoundedRateLimitStore({ maxEntries: 10, nowFn: () => now });

      const r1 = store.consume("ip1", 2, 60_000);
      assert.equal(r1.allowed, true);
      assert.equal(r1.remaining, 1);

      const r2 = store.consume("ip1", 2, 60_000);
      assert.equal(r2.allowed, true);
      assert.equal(r2.remaining, 0);

      const r3 = store.consume("ip1", 2, 60_000);
      assert.equal(r3.allowed, false);
      assert.equal(r3.remaining, 0);
      assert.equal(r3.retryAfterSeconds, 60);

      const headers = rateLimit.buildRateLimitHeaders(r3);
      assert.equal(headers["Retry-After"], "60");
      assert.equal(headers["X-RateLimit-Remaining"], "0");

      // Advance past TTL window
      now += 60_001;
      const r4 = store.consume("ip1", 2, 60_000);
      assert.equal(r4.allowed, true);
      assert.equal(r4.remaining, 1);
    });

    test("prunes expired entries and strictly enforces maxEntries cap on active floods", () => {
      let now = 5_000;
      const store = new rateLimit.BoundedRateLimitStore({ maxEntries: 3, nowFn: () => now });

      store.consume("k1", 5, 100);
      store.consume("k2", 5, 100);
      store.consume("k3", 5, 10_000);
      assert.equal(store.size, 3);

      // Expire k1 & k2, then insert k4 -> expired entries pruned first
      now += 200;
      store.consume("k4", 5, 10_000);
      assert.equal(store.size, 2);

      // Flood active entries -> FIFO eviction keeps size strictly <= maxEntries (3)
      store.consume("k5", 5, 10_000);
      store.consume("k6", 5, 10_000);
      assert.equal(store.size, 3);
      assert.equal(store.check("k3", 5, 10_000).remaining, 5); // evicted k3
    });

    test("supports failed-attempt check/increment/reset flow for verify-password", () => {
      const store = new rateLimit.BoundedRateLimitStore({ maxEntries: 5 });

      assert.equal(store.check("u_r", 2, 60_000).allowed, true);
      const inc1 = store.increment("u_r", 2, 60_000);
      assert.equal(inc1.allowed, true);
      assert.equal(inc1.remaining, 1);
      const inc2 = store.increment("u_r", 2, 60_000);
      assert.equal(inc2.allowed, false);
      assert.equal(inc2.remaining, 0);
      assert.equal(store.check("u_r", 2, 60_000).allowed, false);

      store.reset("u_r");
      assert.equal(store.check("u_r", 2, 60_000).allowed, true);
      assert.equal(store.check("u_r", 2, 60_000).remaining, 2);
    });
  });

  describe("H-6: Upstash Redis REST adapter (mocked; no live Redis)", () => {
    test("uses Redis pipeline when configured and enforces shared 429 limits", async () => {
      const calls = [];
      let redisCount = 0;
      const fakeFetch = async (url, init) => {
        calls.push({ url, init });
        const body = JSON.parse(init.body);
        if (body[0][0] === "EVAL") {
          redisCount += 1;
          return {
            ok: true,
            json: async () => [{ result: [redisCount, 45_000] }],
          };
        }
        if (body[0][0] === "GET") {
          return {
            ok: true,
            json: async () => [{ result: String(redisCount) }, { result: 45_000 }],
          };
        }
        return {
          ok: true,
          json: async () => [{ result: 1 }],
        };
      };

      await withEnv(
        {
          UPSTASH_REDIS_REST_URL: "https://fake-redis.upstash.io/",
          UPSTASH_REDIS_REST_TOKEN: "test-token-value",
        },
        async () => {
          const limiter = rateLimit.createRateLimiter(
            { namespace: "test-ns", maxRequests: 2, windowMs: 60_000 },
            { fetchImpl: fakeFetch }
          );

          const c1 = await limiter.consume("203.0.113.5");
          assert.equal(c1.backend, "redis");
          assert.equal(c1.allowed, true);
          assert.equal(c1.remaining, 1);

          const c2 = await limiter.consume("203.0.113.5");
          assert.equal(c2.allowed, true);
          assert.equal(c2.remaining, 0);

          const c3 = await limiter.consume("203.0.113.5");
          assert.equal(c3.allowed, false);
          assert.equal(c3.remaining, 0);
          assert.equal(c3.retryAfterSeconds, 45);
          assert.equal(c3.error, undefined);

          const chk = await limiter.check("203.0.113.5");
          assert.equal(chk.allowed, false);
          assert.equal(chk.backend, "redis");

          await limiter.reset("203.0.113.5");
          assert.equal(calls[0].url, "https://fake-redis.upstash.io/pipeline");
          assert.equal(calls[0].init.headers.Authorization, "Bearer test-token-value");
        }
      );
    });

    test("fails closed (redis_unavailable) when Redis is configured but errors or returns HTTP 500", async () => {
      const origError = console.error;
      console.error = () => {};
      try {
        await withEnv(
          {
            UPSTASH_REDIS_REST_URL: "https://fake-redis.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "test-token-value",
          },
          async () => {
            const failFetch = async () => {
              throw new Error("ECONNREFUSED");
            };
            const limiter = rateLimit.createRateLimiter(
              { namespace: "test-fail", maxRequests: 5, windowMs: 60_000 },
              { fetchImpl: failFetch }
            );

            const resConsume = await limiter.consume("203.0.113.9");
            assert.equal(resConsume.allowed, false);
            assert.equal(resConsume.error, "redis_unavailable");
            assert.equal(resConsume.backend, "redis");

            const resCheck = await limiter.check("203.0.113.9");
            assert.equal(resCheck.allowed, false);
            assert.equal(resCheck.error, "redis_unavailable");

            const resInc = await limiter.increment("203.0.113.9");
            assert.equal(resInc.allowed, false);
            assert.equal(resInc.error, "redis_unavailable");

            const http500Limiter = rateLimit.createRateLimiter(
              { namespace: "test-500", maxRequests: 5, windowMs: 60_000 },
              { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) }
            );
            const res500 = await http500Limiter.consume("203.0.113.9");
            assert.equal(res500.allowed, false);
            assert.equal(res500.error, "redis_unavailable");
          }
        );
      } finally {
        console.error = origError;
      }
    });

    test("fails closed on partial, placeholder, or invalid-URL Redis configuration", async () => {
      const origError = console.error;
      console.error = () => {};
      try {
        const badConfigs = [
          { UPSTASH_REDIS_REST_URL: "https://fake-redis.upstash.io", UPSTASH_REDIS_REST_TOKEN: "" },
          { UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "some-token" },
          { UPSTASH_REDIS_REST_URL: "https://fake-redis.upstash.io", UPSTASH_REDIS_REST_TOKEN: "placeholder-token" },
          { UPSTASH_REDIS_REST_URL: "https://placeholder.upstash.io", UPSTASH_REDIS_REST_TOKEN: "real-token" },
          { UPSTASH_REDIS_REST_URL: "ftp://fake-redis.upstash.io", UPSTASH_REDIS_REST_TOKEN: "real-token" },
          { UPSTASH_REDIS_REST_URL: "not-a-valid-url", UPSTASH_REDIS_REST_TOKEN: "real-token" },
        ];

        for (const envOverrides of badConfigs) {
          await withEnv(envOverrides, async () => {
            const limiter = rateLimit.createRateLimiter({
              namespace: "test-misconfig",
              maxRequests: 5,
              windowMs: 60_000,
            });
            const c = await limiter.consume("203.0.113.1");
            assert.equal(c.allowed, false);
            assert.equal(c.error, "redis_unavailable");
            assert.equal(c.backend, "redis");

            const chk = await limiter.check("203.0.113.1");
            assert.equal(chk.allowed, false);
            assert.equal(chk.error, "redis_unavailable");

            const inc = await limiter.increment("203.0.113.1");
            assert.equal(inc.allowed, false);
            assert.equal(inc.error, "redis_unavailable");
          });
        }
      } finally {
        console.error = origError;
      }
    });

    test("fails closed on malformed Redis JSON and AbortError timeouts", async () => {
      const origError = console.error;
      console.error = () => {};
      try {
        await withEnv(
          {
            UPSTASH_REDIS_REST_URL: "https://fake-redis.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "test-token-value",
          },
          async () => {
            const badJsonLimiter = rateLimit.createRateLimiter(
              { namespace: "test-bad-json", maxRequests: 5, windowMs: 60_000 },
              {
                fetchImpl: async () => ({
                  ok: true,
                  json: async () => ({ not: "an array" }),
                }),
              }
            );
            const badJsonRes = await badJsonLimiter.consume("203.0.113.8");
            assert.equal(badJsonRes.allowed, false);
            assert.equal(badJsonRes.error, "redis_unavailable");

            const timeoutLimiter = rateLimit.createRateLimiter(
              { namespace: "test-timeout", maxRequests: 5, windowMs: 60_000 },
              {
                fetchImpl: async () => {
                  const err = new Error("The operation was aborted");
                  err.name = "AbortError";
                  throw err;
                },
              }
            );
            const timeoutRes = await timeoutLimiter.consume("203.0.113.8");
            assert.equal(timeoutRes.allowed, false);
            assert.equal(timeoutRes.error, "redis_unavailable");
          }
        );
      } finally {
        console.error = origError;
      }
    });

    test("falls back to bounded memory store only when both Redis env vars are empty/unset", async () => {
      await withEnv(
        {
          UPSTASH_REDIS_REST_URL: "",
          UPSTASH_REDIS_REST_TOKEN: "",
        },
        async () => {
          const limiter = rateLimit.createRateLimiter({
            namespace: "test-mem",
            maxRequests: 2,
            windowMs: 60_000,
          });
          const r1 = await limiter.consume("10.0.0.1");
          assert.equal(r1.backend, "memory");
          assert.equal(r1.allowed, true);
        }
      );
    });
  });

  describe("H-6: All 3 API routes use shared rateLimit utility", () => {
    test("verify-password, generate-user-video-instance, and guest-session import shared limiter and handle 429/503", () => {
      for (const relPath of [
        "src/app/api/room/verify-password/route.ts",
        "src/app/api/generate-user-video-instance/route.ts",
        "src/app/api/auth/guest-session/route.ts",
      ]) {
        const src = readSrc(relPath);
        assert.match(src, /from "@\/lib\/rateLimit"/, `${relPath} must use shared rateLimit`);
        assert.match(src, /getTrustedClientIp\(req\.headers\)/);
        assert.match(src, /buildRateLimitHeaders\(/);
        assert.match(src, /redis_unavailable/);
        assert.ok(!src.includes("new Map<"), `${relPath} must not retain ad-hoc Map rate limiter`);
      }
    });
  });

  describe("M-4: Next.js security headers configuration", () => {
    test("configures CSP (no unsafe-eval), nosniff, DENY framing, Referrer-Policy, and media Permissions-Policy", async () => {
      await withEnv(
        { NEXT_PUBLIC_SUPABASE_URL: "https://my-custom-sb.example.com" },
        async () => {
          const nextConfigMod = loadTsModule("next.config.ts");
          const cfg = nextConfigMod.default;
          const entries = await cfg.headers();
          assert.equal(entries.length, 1);
          assert.equal(entries[0].source, "/:path*");

          const map = new Map(entries[0].headers.map((h) => [h.key, h.value]));
          assert.equal(map.get("X-Content-Type-Options"), "nosniff");
          assert.equal(map.get("X-Frame-Options"), "DENY");
          assert.equal(map.get("Referrer-Policy"), "strict-origin-when-cross-origin");

          const perms = map.get("Permissions-Policy");
          assert.match(perms, /camera=\(self\)/);
          assert.match(perms, /microphone=\(self\)/);
          assert.match(perms, /display-capture=\(self\)/);
          assert.match(perms, /geolocation=\(\)/);
          assert.match(perms, /payment=\(\)/);

          const csp = map.get("Content-Security-Policy");
          assert.ok(csp, "CSP header must be present");
          assert.ok(!csp.includes("'unsafe-eval'"), "CSP must not allow unsafe-eval");
          assert.match(csp, /default-src 'self'/);
          assert.match(csp, /frame-ancestors 'none'/);
          assert.match(csp, /object-src 'none'/);
          assert.match(csp, /base-uri 'self'/);
          assert.match(csp, /form-action 'self'/);
          assert.match(csp, /https:\/\/\*\.supabase\.co/);
          assert.match(csp, /wss:\/\/\*\.supabase\.co/);
          assert.match(csp, /https:\/\/my-custom-sb\.example\.com/);
          assert.match(csp, /wss:\/\/my-custom-sb\.example\.com/);
          assert.match(csp, /https:\/\/\*\.stream-io-api\.com/);
          assert.match(csp, /wss:\/\/\*\.stream-io-api\.com/);
          assert.match(csp, /https:\/\/fonts\.googleapis\.com/);
          assert.match(csp, /https:\/\/fonts\.gstatic\.com/);
          assert.match(csp, /media-src 'self' blob: mediastream:/);
          assert.match(csp, /worker-src 'self' blob:/);
        }
      );
    });
  });

  describe("Perf #3: Supabase admin client singleton & server-only protection", () => {
    test("imports server-only, returns singleton for identical config, and returns null on missing/placeholder env", () => {
      const src = readSrc("src/lib/supabaseServerAdmin.ts");
      assert.match(src, /^import "server-only";/);

      let createCount = 0;
      const adminMod = loadTsModule("src/lib/supabaseServerAdmin.ts", (specifier) => {
        if (specifier === "@supabase/supabase-js") {
          return {
            createClient: (url, key, opts) => {
              createCount += 1;
              return { __instance: createCount, url, key, opts };
            },
          };
        }
        throw new Error(`Unexpected import: ${specifier}`);
      });

      withEnv(
        {
          NEXT_PUBLIC_SUPABASE_URL: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          SUPABASE_SERVICE_ROLE_SECRET: "",
        },
        () => {
          assert.equal(adminMod.getSupabaseServerAdmin(), null);
        }
      );

      withEnv(
        {
          NEXT_PUBLIC_SUPABASE_URL: "https://placeholder-project.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "your-supabase-service-role-secret",
        },
        () => {
          assert.equal(adminMod.getSupabaseServerAdmin(), null);
        }
      );

      withEnv(
        {
          NEXT_PUBLIC_SUPABASE_URL: "https://real-proj.supabase.co/rest/v1/",
          SUPABASE_SERVICE_ROLE_KEY: "real-test-service-key",
        },
        () => {
          const c1 = adminMod.getSupabaseServerAdmin();
          const c2 = adminMod.getSupabaseServerAdmin();
          assert.ok(c1 !== null);
          assert.strictEqual(c1, c2, "Must reuse cached singleton instance");
          assert.equal(createCount, 1);
          assert.equal(c1.url, "https://real-proj.supabase.co");
          assert.deepEqual(c1.opts, {
            auth: { autoRefreshToken: false, persistSession: false },
          });
        }
      );

      // Config change clears/recreates singleton
      withEnv(
        {
          NEXT_PUBLIC_SUPABASE_URL: "https://other-proj.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "other-test-service-key",
        },
        () => {
          const c3 = adminMod.getSupabaseServerAdmin();
          assert.equal(createCount, 2);
          assert.equal(c3.url, "https://other-proj.supabase.co");
        }
      );
    });
  });
});
