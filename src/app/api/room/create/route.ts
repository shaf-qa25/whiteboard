import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getSupabaseServerAdmin } from "@/lib/supabaseServerAdmin";
import { hashRoomPassword, TicketSecretConfigError } from "@/lib/passwordSecurity";
import {
  AuthServiceUnavailableError,
  GUEST_ID_REGEX,
  UUID_REGEX,
  resolveCallerIdentity,
} from "@/lib/serverAuth";

const DRAWING_ROOM_TABLE = "drawing-rooms";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name : "";
    const requestedUserId = typeof body.userId === "string" ? body.userId.trim() : null;
    const isPublic = body.isPublic === undefined ? true : Boolean(body.isPublic);
    const rawPassword = body.password;

    // 1. Fail closed if server database/auth admin client is unavailable
    const dbClient = getSupabaseServerAdmin();
    if (!dbClient) {
      return NextResponse.json(
        { message: "Database service unavailable" },
        { status: 503 }
      );
    }

    // 2. Mandatory cryptographic caller authentication (fail closed)
    const callerIdentity = await resolveCallerIdentity(req, body);
    if (!callerIdentity) {
      return NextResponse.json(
        { message: "Authentication required to create a room" },
        { status: 401 }
      );
    }

    const ownerId = callerIdentity.userId;
    if (ownerId.toLowerCase() === "system" || (!UUID_REGEX.test(ownerId) && !GUEST_ID_REGEX.test(ownerId))) {
      return NextResponse.json({ message: "Authenticated user ID format is invalid" }, { status: 401 });
    }

    if (requestedUserId && requestedUserId !== ownerId) {
      return NextResponse.json(
        { message: "Identity mismatch: cannot create room under another user ID" },
        { status: 401 }
      );
    }

    // 3. Input validation
    const trimmedName = name.trim();
    if (!trimmedName) {
      return NextResponse.json({ message: "Room title is required" }, { status: 400 });
    }
    if (trimmedName.length > 100) {
      return NextResponse.json({ message: "Room title must be 100 characters or less" }, { status: 400 });
    }

    let hashedPassword: string | null = null;
    let isPasswordProtected = false;

    if (rawPassword !== undefined && rawPassword !== null && rawPassword !== "") {
      if (typeof rawPassword !== "string") {
        return NextResponse.json({ message: "Invalid room password format" }, { status: 400 });
      }
      if (rawPassword.trim().length === 0) {
        return NextResponse.json(
          { message: "Room password cannot contain only whitespace" },
          { status: 400 }
        );
      }
      if (rawPassword.length < 4) {
        return NextResponse.json(
          { message: "Room password must be at least 4 characters long" },
          { status: 400 }
        );
      }
      if (rawPassword.length > 100) {
        return NextResponse.json(
          { message: "Room password must be 100 characters or less" },
          { status: 400 }
        );
      }
      hashedPassword = await hashRoomPassword(rawPassword);
      isPasswordProtected = true;
    }

    const roomId = crypto.randomUUID();
    const now = new Date().toISOString();

    const insertPayload = {
      id: roomId,
      name: trimmedName,
      owner: ownerId,
      isPublic,
      isPasswordProtected,
      password: hashedPassword,
      drawing: null,
      created_at: now,
      updated_at: now,
    };

    const { data, error } = await dbClient
      .from(DRAWING_ROOM_TABLE)
      .insert(insertPayload)
      .select("id, name, owner, isPublic, isPasswordProtected, created_at, updated_at, drawing");

    if (error) {
      console.error("Database room creation error:", error);
      return NextResponse.json(
        { message: "Database service unavailable" },
        { status: 503 }
      );
    }

    if (!data || data.length === 0) {
      return NextResponse.json(
        { message: "Failed to create room in database" },
        { status: 500 }
      );
    }

    return NextResponse.json({ room: data[0] });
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
    console.error("Unhandled error in room create:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
