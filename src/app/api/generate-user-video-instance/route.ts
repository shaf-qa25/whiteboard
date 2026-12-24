import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getSupabaseServerAdmin } from "@/lib/supabaseServerAdmin";
import {
  verifyRoomAccessTicket,
  TicketSecretConfigError,
} from "@/lib/passwordSecurity";
import {
  AuthServiceUnavailableError,
  extractAccessTicket,
  isNotFoundDbError,
  isValidRoomUuid,
  resolveCallerIdentity,
} from "@/lib/serverAuth";
import {
  buildRateLimitHeaders,
  createRateLimiter,
  getTrustedClientIp,
} from "@/lib/rateLimit";

const DRAWING_ROOM_TABLE = "drawing-rooms";

// Rate limit: 20 token requests per 10 minutes per client IP.
// Uses Upstash Redis when configured; otherwise bounded per-instance memory fallback.
const tokenRateLimiter = createRateLimiter({
  namespace: "video-token",
  maxRequests: 20,
  windowMs: 10 * 60 * 1000,
  maxEntries: 5_000,
});

/**
 * Generates an HMAC-SHA256 signed Stream JWT token with issued-at and expiration claims.
 * Tokens expire in 12 hours.
 */
function generateStreamJwtToken(secretKey: string, userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 12 * 60 * 60; // 12 hours expiration

  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      user_id: userId,
      iat: now,
      exp,
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", secretKey)
    .update(`${header}.${payload}`)
    .digest("base64url");

  return `${header}.${payload}.${signature}`;
}

export async function POST(req: NextRequest) {
  try {
    const ip = getTrustedClientIp(req.headers);
    const rateResult = await tokenRateLimiter.consume(ip);

    if (rateResult.error === "redis_unavailable") {
      return NextResponse.json(
        { message: "Rate limit service unavailable. Please try again shortly." },
        { status: 503 }
      );
    }

    if (!rateResult.allowed) {
      return NextResponse.json(
        {
          message: "Too many video token requests. Please wait before generating another token.",
          retryAfter: rateResult.retryAfterSeconds,
        },
        { status: 429, headers: buildRateLimitHeaders(rateResult) }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawUserId = typeof body.userId === "string" ? body.userId.trim() : null;
    const targetRoomId = (
      typeof body.roomId === "string"
        ? body.roomId
        : typeof body.callId === "string"
        ? body.callId
        : ""
    ).trim();

    if (!isValidRoomUuid(targetRoomId)) {
      return NextResponse.json({ message: "Valid room UUID is required" }, { status: 400 });
    }

    // 1. Room & auth service check (fail closed if DB admin client unavailable)
    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    // 2. Mandatory cryptographic caller authentication (fail closed)
    const callerIdentity = await resolveCallerIdentity(req, body);
    if (!callerIdentity) {
      return NextResponse.json(
        { message: "Authentication required to generate video call token" },
        { status: 401 }
      );
    }

    const verifiedUserId = callerIdentity.userId;

    // Prevent impersonation: if caller supplied a userId, it must match their verified identity
    if (rawUserId && rawUserId !== verifiedUserId) {
      return NextResponse.json(
        { message: "Session mismatch: authenticated user ID does not match token request" },
        { status: 401 }
      );
    }

    if (!/^[a-zA-Z0-9_-]{2,100}$/.test(verifiedUserId)) {
      return NextResponse.json({ message: "User ID contains invalid characters" }, { status: 400 });
    }

    // 3. Room authorization validation (include password hash strictly server-side for ticket fingerprint check)
    const { data: room, error } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .select("id, isPublic, isPasswordProtected, owner, password")
      .eq("id", targetRoomId)
      .single();

    if (error) {
      if (isNotFoundDbError(error)) {
        return NextResponse.json({ message: "Associated room not found" }, { status: 404 });
      }
      console.error("Database room lookup error in video token route:", error);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    if (!room) {
      return NextResponse.json({ message: "Associated room not found" }, { status: 404 });
    }

    const isOwner = verifiedUserId === room.owner;
    const accessTicket = extractAccessTicket(req, body);
    const roomState = {
      isPublic: Boolean(room.isPublic),
      isPasswordProtected: Boolean(room.isPasswordProtected),
      password: room.password,
    };
    const hasValidTicket = Boolean(
      accessTicket &&
        verifyRoomAccessTicket(accessTicket, targetRoomId, verifiedUserId, roomState)
    );

    if (!room.isPublic && !isOwner && !hasValidTicket) {
      return NextResponse.json(
        { message: "Access restricted: you do not have permission to join video call in this private room" },
        { status: 403 }
      );
    }

    if (room.isPasswordProtected && !isOwner && !hasValidTicket) {
      return NextResponse.json(
        { message: "Password verification required: unlock room to access video calling" },
        { status: 403 }
      );
    }

    const apiKey =
      process.env.STREAM_CHAT_API_KEY ||
      process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY;
    const secretKey = process.env.STREAM_CHAT_SECRET_KEY;

    const hasApiKey = Boolean(
      apiKey &&
        apiKey.length > 5 &&
        !apiKey.includes("placeholder")
    );

    if (!hasApiKey) {
      return NextResponse.json({
        message: "Stream credentials not configured, operating in preview mode",
        token: null,
        username: verifiedUserId,
        isConfigured: false,
      });
    }

    // Never fall back to insecure devToken() — fail closed if secret is missing
    if (!secretKey || secretKey.includes("placeholder")) {
      return NextResponse.json(
        { message: "Stream secret key is not configured on the server" },
        { status: 503 }
      );
    }

    const token = generateStreamJwtToken(secretKey, verifiedUserId);

    return NextResponse.json({
      message: "Token generated successfully",
      token,
      username: verifiedUserId,
      isConfigured: true,
    });
  } catch (error: unknown) {
    if (error instanceof TicketSecretConfigError) {
      return NextResponse.json(
        { message: "Server authentication is not properly configured" },
        { status: 503 }
      );
    }
    if (error instanceof AuthServiceUnavailableError) {
      return NextResponse.json(
        { message: "Authentication service unavailable" },
        { status: 503 }
      );
    }
    console.error("Unhandled error in generate-user-video-instance:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
