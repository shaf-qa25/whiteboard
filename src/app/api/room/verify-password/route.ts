import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServerAdmin } from "@/lib/supabaseServerAdmin";
import {
  verifyRoomPassword,
  generateRoomAccessTicket,
  TicketSecretConfigError,
} from "@/lib/passwordSecurity";
import {
  AuthServiceUnavailableError,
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
const MAX_PASSWORD_LENGTH = 100;

// Rate limit: 5 failed password attempts per 15 minutes per (client IP, room UUID).
// Uses Upstash Redis when configured; otherwise bounded per-instance memory fallback.
const passwordRateLimiter = createRateLimiter({
  namespace: "verify-password",
  maxRequests: 5,
  windowMs: 15 * 60 * 1000,
  maxEntries: 5_000,
});

export async function POST(req: NextRequest) {
  try {
    const ip = getTrustedClientIp(req.headers);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";

    if (!isValidRoomUuid(roomId)) {
      return NextResponse.json({ message: "Valid room UUID is required" }, { status: 400 });
    }

    // Fail closed: privileged admin client is required to verify auth tokens, privacy flags, and password hash
    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json(
        { message: "Database service unavailable" },
        { status: 503 }
      );
    }

    // Require a cryptographically verified caller identity so issued tickets are user-bound
    const callerIdentity = await resolveCallerIdentity(req, body);
    if (!callerIdentity) {
      return NextResponse.json(
        { message: "Authentication required to verify room access" },
        { status: 401 }
      );
    }

    const { data, error } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .select("id, owner, isPublic, isPasswordProtected, password, drawing")
      .eq("id", roomId)
      .single();

    if (error) {
      if (isNotFoundDbError(error)) {
        return NextResponse.json({ message: "Room not found" }, { status: 404 });
      }
      console.error("Database room lookup error in verify-password:", error);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    if (!data) {
      return NextResponse.json({ message: "Room not found" }, { status: 404 });
    }

    const isOwner = callerIdentity.userId === data.owner;
    const isPublic = Boolean(data.isPublic);
    const isPasswordProtected = Boolean(data.isPasswordProtected);
    const roomState = {
      isPublic,
      isPasswordProtected,
      password: data.password,
    };

    // Private room without password protection: strictly owner-only (never issue tickets to non-owners)
    if (!isPublic && !isPasswordProtected) {
      if (!isOwner) {
        return NextResponse.json(
          { message: "Access denied. This private room is restricted to the room owner." },
          { status: 403 }
        );
      }

      return NextResponse.json({
        success: true,
        verified: true,
        accessTicket: generateRoomAccessTicket(roomId, callerIdentity.userId, roomState),
        drawing: data.drawing,
      });
    }

    // Public room without password protection: do not mint unnecessary 24h access tickets
    if (!isPasswordProtected) {
      return NextResponse.json({
        success: true,
        verified: true,
        accessTicket: null,
        drawing: data.drawing,
      });
    }

    // Password-protected room (public or private): validate input & rate limit before bcrypt compare
    if (!password || password.trim().length === 0) {
      return NextResponse.json({ message: "Password is required" }, { status: 400 });
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      return NextResponse.json(
        { message: `Password must be ${MAX_PASSWORD_LENGTH} characters or less` },
        { status: 400 }
      );
    }

    const rateLimitKey = `${ip}_${roomId}`;
    const rateCheck = await passwordRateLimiter.check(rateLimitKey);

    if (rateCheck.error === "redis_unavailable") {
      return NextResponse.json(
        { message: "Rate limit service unavailable. Please try again shortly." },
        { status: 503 }
      );
    }

    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          message: `Too many failed password attempts. Please wait ${rateCheck.retryAfterSeconds} seconds before trying again.`,
          retryAfter: rateCheck.retryAfterSeconds,
        },
        { status: 429, headers: buildRateLimitHeaders(rateCheck) }
      );
    }

    const isMatch = await verifyRoomPassword(password, data.password);

    if (!isMatch) {
      const updatedLimit = await passwordRateLimiter.increment(rateLimitKey);
      if (updatedLimit.error === "redis_unavailable") {
        return NextResponse.json(
          { message: "Rate limit service unavailable. Please try again shortly." },
          { status: 503 }
        );
      }
      return NextResponse.json(
        {
          message: "Incorrect room password",
          remainingAttempts: updatedLimit.remaining,
        },
        { status: 401 }
      );
    }

    await passwordRateLimiter.reset(rateLimitKey);
    const accessTicket = generateRoomAccessTicket(roomId, callerIdentity.userId, roomState);

    return NextResponse.json({
      success: true,
      verified: true,
      accessTicket,
      drawing: data.drawing,
    });
  } catch (err: unknown) {
    if (err instanceof TicketSecretConfigError) {
      return NextResponse.json(
        { message: "Server authentication is not properly configured" },
        { status: 503 }
      );
    }
    if (err instanceof AuthServiceUnavailableError) {
      return NextResponse.json(
        { message: "Authentication service unavailable" },
        { status: 503 }
      );
    }
    console.error("Unhandled error in verify-password:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
