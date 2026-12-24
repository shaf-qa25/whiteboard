import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServerAdmin } from "@/lib/supabaseServerAdmin";
import { TicketSecretConfigError } from "@/lib/passwordSecurity";
import {
  AuthServiceUnavailableError,
  GUEST_ID_REGEX,
  UUID_REGEX,
  resolveCallerIdentity,
} from "@/lib/serverAuth";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const userId = searchParams.get("userId")?.trim() || "";

    if (!userId) {
      return NextResponse.json({ message: "userId is required" }, { status: 400 });
    }

    const isUuid = UUID_REGEX.test(userId);
    const isGuest = GUEST_ID_REGEX.test(userId);
    const isSystem = userId === "system";

    if (!isUuid && !isGuest && !isSystem) {
      return NextResponse.json({ message: "Invalid userId format" }, { status: 400 });
    }

    // Fail closed if auth/admin service is unavailable
    const adminClient = getSupabaseServerAdmin();
    if (!adminClient) {
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    // Require verified caller identity to prevent unauthenticated user enumeration
    const callerIdentity = await resolveCallerIdentity(req);
    if (!callerIdentity) {
      return NextResponse.json({ message: "Authentication required" }, { status: 401 });
    }

    if (!isUuid) {
      return NextResponse.json({
        user: {
          id: userId,
          user_metadata: {
            userName: isGuest ? `Guest_${userId.slice(-4)}` : "System Host",
            userColor: "#3b82f6",
          },
        },
      });
    }

    let lookupResult: Awaited<ReturnType<typeof adminClient.auth.admin.getUserById>>;
    try {
      lookupResult = await adminClient.auth.admin.getUserById(userId);
    } catch (lookupErr) {
      console.error("Supabase admin getUserById request failed:", lookupErr);
      return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
    }

    const { data, error } = lookupResult;
    if (error) {
      const status = typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : null;
      if (status !== null && status >= 500) {
        return NextResponse.json({ message: "Database service unavailable" }, { status: 503 });
      }
      // Return generic non-enumerating fallback for unknown UUIDs
      return NextResponse.json({
        user: {
          id: userId,
          user_metadata: {
            userName: `User_${userId.slice(0, 6)}`,
            userColor: "#3b82f6",
          },
        },
      });
    }

    if (data?.user) {
      return NextResponse.json({
        user: {
          id: data.user.id,
          user_metadata: {
            userName: data.user.user_metadata?.userName || `User_${data.user.id.slice(0, 6)}`,
            userColor: data.user.user_metadata?.userColor || "#3b82f6",
          },
        },
      });
    }

    return NextResponse.json({
      user: {
        id: userId,
        user_metadata: {
          userName: `User_${userId.slice(0, 6)}`,
          userColor: "#3b82f6",
        },
      },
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
    console.error("Unhandled error in GET /api/user/profile:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
