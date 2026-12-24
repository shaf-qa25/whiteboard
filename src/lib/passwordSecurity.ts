import "server-only";
import bcrypt from "bcryptjs";
import crypto from "crypto";

const BCRYPT_ROUNDS = 10;
const MIN_TICKET_SECRET_LENGTH = 32;
const MIN_SECRET_UNIQUE_CHARS = 10;
const MIN_SECRET_ENTROPY_BITS = 120;
const ROOM_ACCESS_TICKET_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const GUEST_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const GUEST_ID_REGEX = /^guest_[a-zA-Z0-9_-]{2,50}$/;

const KNOWN_PLACEHOLDER_PATTERNS = [
  "placeholder",
  "your-",
  "replace-with",
  "changeme",
  "change-me",
  "example",
  "secret-key",
  "collabboard_room_auth",
  "default-secret",
  "test-secret",
];

const globalForAuth = globalThis as typeof globalThis & {
  __collabboardDevTicketSecret?: string;
  __collabboardDevSecretWarned?: boolean;
};

/**
 * Thrown when AUTH_TICKET_SECRET is missing, a placeholder, or weak/low-entropy in production.
 * API routes catch this error and fail closed with HTTP 503.
 */
export class TicketSecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketSecretConfigError";
  }
}

export interface RoomSecurityState {
  isPublic: boolean;
  isPasswordProtected: boolean;
  password?: string | null;
}

function estimateShannonEntropyBits(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  const len = value.length;
  let bitsPerChar = 0;
  for (const count of counts.values()) {
    const p = count / len;
    bitsPerChar -= p * Math.log2(p);
  }
  return bitsPerChar * len;
}

/**
 * Validates whether a candidate AUTH_TICKET_SECRET meets minimum production strength.
 * Rejects placeholders (including `.env.example`'s literal value), short strings,
 * repeated patterns, and low-entropy inputs.
 */
export function isStrongTicketSecret(secret: string | undefined): secret is string {
  if (!secret || typeof secret !== "string") return false;
  const trimmed = secret.trim();
  if (trimmed.length < MIN_TICKET_SECRET_LENGTH) return false;

  const lower = trimmed.toLowerCase();
  if (KNOWN_PLACEHOLDER_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return false;
  }

  // Reject trivial runs (e.g. "aaaaaa...") or short repeating blocks (up to 16 chars, e.g. repeating hex)
  if (/(.)\1{4,}/.test(trimmed) || /^(.{1,16})\1+$/.test(trimmed)) {
    return false;
  }

  const uniqueChars = new Set(trimmed).size;
  if (uniqueChars < MIN_SECRET_UNIQUE_CHARS) {
    return false;
  }

  const totalEntropyBits = estimateShannonEntropyBits(trimmed);
  if (totalEntropyBits < MIN_SECRET_ENTROPY_BITS) {
    return false;
  }

  return true;
}

/**
 * Returns the dedicated HMAC signing secret for access tickets and guest tokens.
 * - Requires a strong AUTH_TICKET_SECRET (>= 32 chars, high entropy, non-placeholder) in production.
 * - Never falls back to a hardcoded secret or unrelated service secrets.
 * - In non-production environments without a valid AUTH_TICKET_SECRET, generates a
 *   per-process ephemeral CSPRNG secret so local dev remains usable without embedding
 *   any literal secret in source code.
 */
function getTicketSecret(): string {
  const configured = process.env.AUTH_TICKET_SECRET?.trim();
  if (isStrongTicketSecret(configured)) {
    return configured;
  }

  if (process.env.NODE_ENV === "production") {
    throw new TicketSecretConfigError(
      `AUTH_TICKET_SECRET must be set to a strong, non-placeholder secret of at least ${MIN_TICKET_SECRET_LENGTH} characters in production.`
    );
  }

  if (!globalForAuth.__collabboardDevTicketSecret) {
    globalForAuth.__collabboardDevTicketSecret = crypto.randomBytes(32).toString("hex");
    if (!globalForAuth.__collabboardDevSecretWarned) {
      globalForAuth.__collabboardDevSecretWarned = true;
      console.warn(
        "[Security Warning] AUTH_TICKET_SECRET is missing or weak. Using an ephemeral per-process secret for non-production development. Set AUTH_TICKET_SECRET in .env.local for consistent tokens across restarts/workers."
      );
    }
  }

  return globalForAuth.__collabboardDevTicketSecret;
}

function timingSafeEqualBase64Url(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function parseSignedToken(
  token: string | null | undefined
): { encodedPayload: string; providedSignature: string } | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return {
    encodedPayload: parts[0],
    providedSignature: parts[1],
  };
}

/**
 * Computes a keyed HMAC fingerprint of a room's privacy and password state.
 * Binding tickets to this fingerprint immediately invalidates all previously issued
 * tickets whenever `isPublic`, `isPasswordProtected`, or the room's password hash changes.
 */
export function computeRoomStateFingerprint(roomState: RoomSecurityState): string {
  const secret = getTicketSecret();
  const canonical = JSON.stringify({
    p: Boolean(roomState.isPublic),
    l: Boolean(roomState.isPasswordProtected),
    h: roomState.isPasswordProtected ? roomState.password || "" : null,
  });

  return crypto
    .createHmac("sha256", secret)
    .update(`room_state:${canonical}`)
    .digest("base64url");
}

/**
 * Strong password hashing using bcrypt
 */
export async function hashRoomPassword(password: string): Promise<string> {
  const salt = await bcrypt.genSalt(BCRYPT_ROUNDS);
  return bcrypt.hash(password, salt);
}

/**
 * Verifies room password safely on the server using bcrypt.
 * Enforces bcrypt-only hashed passwords. Legacy plaintext passwords are strictly rejected.
 */
export async function verifyRoomPassword(
  inputPassword: string,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!inputPassword || typeof inputPassword !== "string" || !storedHash) {
    return false;
  }

  // Check if stored value is a valid bcrypt hash ($2a$, $2b$, or $2y$)
  const isBcrypt = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(storedHash);
  if (!isBcrypt) {
    return false;
  }

  return bcrypt.compare(inputPassword, storedHash);
}

/**
 * Generates a signed, time-limited, user-bound, and room-state-bound access ticket.
 * Domain-separated from guest session tokens via the `room_access:` signing prefix.
 */
export function generateRoomAccessTicket(
  roomId: string,
  userId: string,
  roomState: RoomSecurityState
): string {
  if (!roomId || !userId) {
    throw new Error("roomId and userId are required to issue a room access ticket");
  }

  const secret = getTicketSecret();
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ROOM_ACCESS_TICKET_TTL_SECONDS;
  const rs = computeRoomStateFingerprint(roomState);
  const payload = JSON.stringify({
    typ: "room_access",
    roomId,
    userId,
    rs,
    iat: now,
    exp,
  });
  const encodedPayload = Buffer.from(payload).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`room_access:${encodedPayload}`)
    .digest("base64url");

  return `${encodedPayload}.${signature}`;
}

/**
 * Validates a signed, user-bound, and room-state-bound room access ticket using
 * timing-safe comparison. Invalidates automatically if room privacy or password changes.
 */
export function verifyRoomAccessTicket(
  ticket: string | null | undefined,
  roomId: string,
  expectedUserId: string,
  roomState: RoomSecurityState
): boolean {
  if (!roomId || !expectedUserId) return false;

  const parsed = parseSignedToken(ticket);
  if (!parsed) return false;

  const secret = getTicketSecret();
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`room_access:${parsed.encodedPayload}`)
    .digest("base64url");

  if (!timingSafeEqualBase64Url(parsed.providedSignature, expectedSignature)) {
    return false;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(parsed.encodedPayload, "base64url").toString("utf-8")
    ) as Record<string, unknown>;

    if (!payload || typeof payload !== "object") return false;
    if (payload.typ !== "room_access") return false;
    if (typeof payload.roomId !== "string" || payload.roomId !== roomId) return false;
    if (typeof payload.userId !== "string" || payload.userId !== expectedUserId) return false;

    const expectedRoomState = computeRoomStateFingerprint(roomState);
    if (typeof payload.rs !== "string" || !timingSafeEqualBase64Url(payload.rs, expectedRoomState)) {
      return false;
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Generates a signed, cryptographic guest session token.
 * Valid for 30 days. Domain-separated via the `guest:` signing prefix.
 */
export function generateGuestSessionToken(guestId: string, name?: string, color?: string): string {
  if (!guestId || !GUEST_ID_REGEX.test(guestId)) {
    throw new Error("Invalid guest ID format");
  }

  const secret = getTicketSecret();
  const now = Math.floor(Date.now() / 1000);
  const exp = now + GUEST_SESSION_TTL_SECONDS;
  const payload = JSON.stringify({
    typ: "guest_session",
    guestId,
    name: name || "Guest Artist",
    color: color || "#3b82f6",
    iat: now,
    exp,
  });
  const encodedPayload = Buffer.from(payload).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`guest:${encodedPayload}`)
    .digest("base64url");

  return `${encodedPayload}.${signature}`;
}

/**
 * Validates a signed guest session token using timing-safe comparison and extracts
 * the verified guest identity. Returns null if forged, expired, malformed, or wrong type.
 */
export function verifyGuestSessionToken(
  token: string | null | undefined
): { guestId: string; name: string; color: string } | null {
  const parsed = parseSignedToken(token);
  if (!parsed) return null;

  const secret = getTicketSecret();
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`guest:${parsed.encodedPayload}`)
    .digest("base64url");

  if (!timingSafeEqualBase64Url(parsed.providedSignature, expectedSignature)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(parsed.encodedPayload, "base64url").toString("utf-8")
    ) as Record<string, unknown>;

    if (!payload || typeof payload !== "object") return null;
    if (payload.typ !== "guest_session") return null;
    if (typeof payload.guestId !== "string" || !GUEST_ID_REGEX.test(payload.guestId)) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now) {
      return null;
    }

    return {
      guestId: payload.guestId,
      name: typeof payload.name === "string" ? payload.name : "Guest Artist",
      color: typeof payload.color === "string" ? payload.color : "#3b82f6",
    };
  } catch {
    return null;
  }
}
