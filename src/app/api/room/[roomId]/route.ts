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

export async function GET(req: NextRequest, context: RouteContext) {
  try {
    const { roomId } = await context.params;
    if (!isValidRoomUuid(roomId)) {
      return NextResponse.json({ message: "Valid room UUID is required" }, { status: 400 });
    }

    const accessTicket = extractAccessTicket(req);

    // Fail closed: require server admin client for authoritative privacy checks
    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    // Select `password` strictly server-side to validate room-state ticket fingerprint; strip before response
    const { data, error } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .select("id, name, owner, isPublic, isPasswordProtected, password, created_at, updated_at, drawing")
      .eq("id", roomId)
      .single();

    if (error) {
      if (isNotFoundDbError(error)) {
        return NextResponse.json({ message: "Room not found" }, { status: 404 });
      }
      console.error("Database room lookup error in GET /api/room/[roomId]:", error);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    if (!data) {
      return NextResponse.json({ message: "Room not found" }, { status: 404 });
    }

    const { password: passwordHash, ...safeRoom } = data;
    const roomState = {
      isPublic: Boolean(data.isPublic),
      isPasswordProtected: Boolean(data.isPasswordProtected),
      password: passwordHash,
    };

    const callerIdentity = await resolveCallerIdentity(req);
    const isOwner = Boolean(callerIdentity && callerIdentity.userId === data.owner);
    const hasValidTicket = Boolean(
      callerIdentity &&
        accessTicket &&
        verifyRoomAccessTicket(accessTicket, roomId, callerIdentity.userId, roomState)
    );

    // Case 1: Private Room
    if (!data.isPublic) {
      if (!isOwner && !hasValidTicket) {
        return NextResponse.json(
          {
            message: "Access denied. This is a private whiteboard room accessible only to the host or invited guests.",
            isPrivate: true,
            ...(data.isPasswordProtected ? { isPasswordProtected: true } : {}),
          },
          { status: 403 }
        );
      }

      return NextResponse.json({ room: safeRoom });
    }

    // Case 2: Public Room with Password Protection
    if (data.isPasswordProtected) {
      if (isOwner || hasValidTicket) {
        return NextResponse.json({ room: safeRoom });
      }

      return NextResponse.json({
        room: {
          ...safeRoom,
          drawing: null,
        },
      });
    }

    // Case 3: Standard Open Public Room
    return NextResponse.json({ room: safeRoom });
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
    console.error("Unhandled error in GET /api/room/[roomId]:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, context: RouteContext) {
  try {
    const { roomId } = await context.params;
    if (!isValidRoomUuid(roomId)) {
      return NextResponse.json({ message: "Valid room UUID is required" }, { status: 400 });
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    const { data: room, error: fetchErr } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .select("id, owner")
      .eq("id", roomId)
      .single();

    if (fetchErr) {
      if (isNotFoundDbError(fetchErr)) {
        return NextResponse.json({ message: "Room not found" }, { status: 404 });
      }
      console.error("Database room lookup error in DELETE /api/room/[roomId]:", fetchErr);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    if (!room) {
      return NextResponse.json({ message: "Room not found" }, { status: 404 });
    }

    if (room.owner === "system") {
      return NextResponse.json(
        { message: "Forbidden. Default system rooms cannot be deleted." },
        { status: 403 }
      );
    }

    const callerIdentity = await resolveCallerIdentity(req, body);
    if (!callerIdentity || callerIdentity.userId !== room.owner) {
      return NextResponse.json(
        { message: "Forbidden. You cannot delete a room you do not own." },
        { status: 403 }
      );
    }

    const { error: delErr } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .delete()
      .eq("id", roomId);

    if (delErr) {
      console.error("Database room delete error:", delErr);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    return NextResponse.json({ success: true, message: "Room deleted successfully" });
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
    console.error("Unhandled error in DELETE /api/room/[roomId]:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
