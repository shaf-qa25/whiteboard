import { NextRequest, NextResponse } from "next/server";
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

// Rate limit: 60 drawing saves per minute per (client IP, room UUID).
// Uses Upstash Redis when configured; otherwise bounded per-instance memory fallback.
const drawingRateLimiter = createRateLimiter({
  namespace: "drawing-save",
  maxRequests: 60,
  windowMs: 60 * 1000,
  maxEntries: 5_000,
});
const MAX_DRAWING_BYTES = 2 * 1024 * 1024; // 2 MB UTF-8 cap
const MAX_ELEMENTS = 5000;
const MAX_POINTS_PER_ELEMENT = 10000;
const MAX_TEXT_LENGTH = 2000;
const MAX_AUTHOR_NAME_LENGTH = 256;
const ALLOWED_TOOLS = new Set([
  "pen",
  "highlighter",
  "eraser",
  "rectangle",
  "circle",
  "line",
  "arrow",
  "text",
]);
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_DATA_IMAGE_REGEX = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidDrawingElement(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const el = item as Record<string, unknown>;

  if (typeof el.id !== "string" || el.id.length === 0 || el.id.length > 128) return false;
  if (typeof el.authorId !== "string" || el.authorId.length === 0 || el.authorId.length > 128) return false;
  if (typeof el.tool !== "string" || !ALLOWED_TOOLS.has(el.tool)) return false;
  if (typeof el.color !== "string" || !HEX_COLOR_REGEX.test(el.color)) return false;
  if (!isFiniteNumber(el.size) || el.size <= 0 || el.size > 100) return false;
  if (!isFiniteNumber(el.createdAt)) return false;

  if (
    el.authorName !== undefined &&
    (typeof el.authorName !== "string" || el.authorName.length > MAX_AUTHOR_NAME_LENGTH)
  ) {
    return false;
  }
  if (el.isDeleted !== undefined && typeof el.isDeleted !== "boolean") {
    return false;
  }
  if (el.text !== undefined && (typeof el.text !== "string" || el.text.length > MAX_TEXT_LENGTH)) {
    return false;
  }
  for (const coord of ["startX", "startY", "endX", "endY"] as const) {
    if (el[coord] !== undefined && !isFiniteNumber(el[coord])) return false;
  }
  if (el.points !== undefined) {
    if (!Array.isArray(el.points) || el.points.length > MAX_POINTS_PER_ELEMENT) return false;
    for (const pt of el.points) {
      if (!pt || typeof pt !== "object" || Array.isArray(pt)) return false;
      const p = pt as Record<string, unknown>;
      if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y)) return false;
    }
  }

  return true;
}

function isValidDrawingPayload(drawing: string): boolean {
  const trimmed = drawing.trim();
  if (!trimmed) return false;

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || parsed.length > MAX_ELEMENTS) return false;
      return parsed.every(isValidDrawingElement);
    } catch {
      return false;
    }
  }

  // Legacy bitmap snapshots must strictly be safe base64 raster data URLs (blocks external URLs & SVG/XSS)
  return SAFE_DATA_IMAGE_REGEX.test(trimmed);
}

interface RouteContext {
  params: Promise<{ roomId: string }>;
}

export async function POST(req: NextRequest, context: RouteContext) {
  try {
    const { roomId } = await context.params;
    if (!isValidRoomUuid(roomId)) {
      return NextResponse.json({ message: "Valid room UUID is required" }, { status: 400 });
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const drawing = body.drawing;

    if (!drawing || typeof drawing !== "string") {
      return NextResponse.json({ message: "Drawing data is required" }, { status: 400 });
    }

    if (Buffer.byteLength(drawing, "utf8") > MAX_DRAWING_BYTES) {
      return NextResponse.json(
        { message: "Drawing payload exceeds maximum allowed size (2 MB)" },
        { status: 413 }
      );
    }

    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    // Require a cryptographically verified caller identity for ALL drawing saves (including public rooms)
    const callerIdentity = await resolveCallerIdentity(req, body);
    if (!callerIdentity) {
      return NextResponse.json(
        { message: "Authentication required to update this room's canvas." },
        { status: 401 }
      );
    }

    const ip = getTrustedClientIp(req.headers);
    const rateResult = await drawingRateLimiter.consume(`${ip}_${roomId}`);
    if (rateResult.error === "redis_unavailable") {
      return NextResponse.json(
        { message: "Rate limit service unavailable. Please try again shortly." },
        { status: 503 }
      );
    }
    if (!rateResult.allowed) {
      return NextResponse.json(
        {
          message: "Too many drawing save requests. Please wait before retrying.",
          retryAfter: rateResult.retryAfterSeconds,
        },
        { status: 429, headers: buildRateLimitHeaders(rateResult) }
      );
    }

    // Include `password` strictly server-side to validate room-state ticket fingerprint
    const { data: room, error: fetchErr } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .select("id, owner, isPublic, isPasswordProtected, password")
      .eq("id", roomId)
      .single();

    if (fetchErr) {
      if (isNotFoundDbError(fetchErr)) {
        return NextResponse.json({ message: "Room not found" }, { status: 404 });
      }
      console.error("Database room lookup error in POST /drawing:", fetchErr);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    if (!room) {
      return NextResponse.json({ message: "Room not found" }, { status: 404 });
    }

    const accessTicket = extractAccessTicket(req, body);
    const roomState = {
      isPublic: Boolean(room.isPublic),
      isPasswordProtected: Boolean(room.isPasswordProtected),
      password: room.password,
    };
    const isOwner = callerIdentity.userId === room.owner;
    const hasValidTicket = Boolean(
      accessTicket &&
        verifyRoomAccessTicket(accessTicket, roomId, callerIdentity.userId, roomState)
    );

    if (!room.isPublic || room.isPasswordProtected) {
      if (!isOwner && !hasValidTicket) {
        return NextResponse.json(
          { message: "Forbidden: You are not authorized to update this room's canvas." },
          { status: 403 }
        );
      }
    }

    // Perform expensive JSON/schema validation only after caller authorization succeeds
    if (!isValidDrawingPayload(drawing)) {
      return NextResponse.json({ message: "Invalid drawing payload" }, { status: 400 });
    }

    const now = new Date().toISOString();

    const { error: updateErr } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .update({
        drawing,
        updated_at: now,
      })
      .eq("id", roomId);

    if (updateErr) {
      console.error("Database drawing update error:", updateErr);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    return NextResponse.json({ success: true, updated_at: now });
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
    console.error("Unhandled error in POST /drawing:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
