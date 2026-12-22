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

const DRAWING_ROOM_TABLE = "drawing-rooms";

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

    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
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

    const callerIdentity = await resolveCallerIdentity(req, body);
    const accessTicket = extractAccessTicket(req, body);
    const roomState = {
      isPublic: Boolean(room.isPublic),
      isPasswordProtected: Boolean(room.isPasswordProtected),
      password: room.password,
    };
    const isOwner = Boolean(callerIdentity && callerIdentity.userId === room.owner);
    const hasValidTicket = Boolean(
      callerIdentity &&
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
