import "server-only";
import { NextRequest } from "next/server";
import { getSupabaseServerAdmin } from "./supabaseServerAdmin";
import { verifyGuestSessionToken } from "./passwordSecurity";

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const GUEST_ID_REGEX = /^guest_[a-zA-Z0-9_-]{2,50}$/;

export interface ResolvedCallerIdentity {
  userId: string;
  isGuest: boolean;
  verified: boolean;
}

/**
 * Thrown when the upstream Supabase Auth service is unreachable or fails unexpectedly.
 * API routes catch this error and respond with HTTP 503 instead of 401/500.
 */
export class AuthServiceUnavailableError extends Error {
  constructor(message = "Authentication service unavailable") {
    super(message);
    this.name = "AuthServiceUnavailableError";
  }
}

export function isValidRoomUuid(roomId: unknown): roomId is string {
  return typeof roomId === "string" && UUID_REGEX.test(roomId);
}

/**
 * Distinguishes PostgREST `.single()` 0-row not-found errors (PGRST116)
 * from genuine database outages, timeouts, or permission errors.
 */
export function isNotFoundDbError(
  error: { code?: string | null } | null | undefined
): boolean {
  return error?.code === "PGRST116";
}

/**
 * Extracts a room access ticket strictly from request headers or JSON body.
 * Never reads sensitive tokens from URL query parameters.
 */
export function extractAccessTicket(
  req: NextRequest,
  body?: Record<string, unknown>
): string | null {
  const headerTicket = req.headers.get("x-access-ticket");
  if (headerTicket && typeof headerTicket === "string") {
    return headerTicket;
  }

  const bodyTicket = body?.accessTicket;
  if (bodyTicket && typeof bodyTicket === "string") {
    return bodyTicket;
  }

  return null;
}

/**
 * Resolves and cryptographically authenticates the caller's identity:
 * - Any Authorization header triggers strict Bearer verification: malformed, non-Bearer,
 *   or invalid tokens fail closed (return null) and never fall through to guest tokens.
 * - Upstream Supabase Auth outages/errors throw AuthServiceUnavailableError (HTTP 503).
 * - Guest user: validates x-guest-token header or body.guestToken (never URL query params).
 * - Unauthenticated callers: returns null.
 */
export async function resolveCallerIdentity(
  req: NextRequest,
  body?: Record<string, unknown>
): Promise<ResolvedCallerIdentity | null> {
  // 1. Check Authorization Header (Registered Supabase Users)
  const authHeader = req.headers.get("authorization");
  if (authHeader !== null) {
    if (!/^Bearer\s+/i.test(authHeader)) {
      // Non-Bearer Authorization header must fail closed, never fall through to guest token
      return null;
    }

    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!bearerToken) {
      return null;
    }

    const adminClient = getSupabaseServerAdmin();
    if (!adminClient) {
      throw new AuthServiceUnavailableError("Database/auth admin client unavailable");
    }

    let authResult: Awaited<ReturnType<typeof adminClient.auth.getUser>>;
    try {
      authResult = await adminClient.auth.getUser(bearerToken);
    } catch {
      throw new AuthServiceUnavailableError("Authentication service request failed");
    }

    const { data, error } = authResult;
    if (error) {
      const status = typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : null;
      if (status !== null && status >= 500) {
        throw new AuthServiceUnavailableError("Authentication service returned a server error");
      }
      return null;
    }

    if (!data?.user?.id) {
      return null;
    }

    return {
      userId: data.user.id,
      isGuest: false,
      verified: true,
    };
  }

  // 2. Check Server-Signed Guest Identity Token (Header or Body only; never URL query params)
  const headerGuestToken = req.headers.get("x-guest-token");
  const bodyGuestToken = body?.guestToken;
  const guestToken =
    typeof headerGuestToken === "string" && headerGuestToken
      ? headerGuestToken
      : typeof bodyGuestToken === "string" && bodyGuestToken
      ? bodyGuestToken
      : null;

  if (guestToken) {
    const verifiedGuest = verifyGuestSessionToken(guestToken);
    if (verifiedGuest?.guestId) {
      return {
        userId: verifiedGuest.guestId,
        isGuest: true,
        verified: true,
      };
    }
  }

  return null;
}
