import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { generateGuestSessionToken, TicketSecretConfigError } from "@/lib/passwordSecurity";

const HEX_COLOR_6_REGEX = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLORS = [
  "#3b82f6", // blue
  "#10b981", // emerald
  "#f59e0b", // amber
  "#ef4444", // red
  "#8b5cf6", // purple
  "#ec4899", // pink
  "#06b6d4", // cyan
];

// In-memory rate limit (distributed Redis limiter scheduled for Phase P2 H-6)
const guestSessionRateLimit = new Map<string, { count: number; resetAt: number }>();
const MAX_GUEST_SESSIONS_PER_WINDOW = 30;
const GUEST_RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_RATE_ENTRIES = 1000;

function checkGuestRateLimit(ip: string): boolean {
  const now = Date.now();
  if (guestSessionRateLimit.size > MAX_RATE_ENTRIES) {
    for (const [key, entry] of guestSessionRateLimit.entries()) {
      if (now > entry.resetAt) {
        guestSessionRateLimit.delete(key);
      }
    }
  }

  const entry = guestSessionRateLimit.get(ip);
  if (!entry || now > entry.resetAt) {
    guestSessionRateLimit.set(ip, { count: 1, resetAt: now + GUEST_RATE_WINDOW_MS });
    return true;
  }

  if (entry.count >= MAX_GUEST_SESSIONS_PER_WINDOW) {
    return false;
  }

  entry.count += 1;
  return true;
}

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "127.0.0.1";
    if (!checkGuestRateLimit(ip)) {
      return NextResponse.json(
        { message: "Too many guest session requests. Please wait before trying again." },
        { status: 429 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const { preferredName, preferredColor } = body;

    // 64-bit CSPRNG guest ID suffix (16 hex chars)
    const randomSuffix = crypto.randomBytes(8).toString("hex");
    const guestId = `guest_${randomSuffix}`;

    const color =
      typeof preferredColor === "string" && HEX_COLOR_6_REGEX.test(preferredColor.trim())
        ? preferredColor.trim().toLowerCase()
        : DEFAULT_COLORS[crypto.randomInt(0, DEFAULT_COLORS.length)];

    const cleanedName =
      typeof preferredName === "string"
        ? preferredName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 30)
        : "";
    const userName = cleanedName.length > 0 ? cleanedName : `Artist_${guestId.slice(-4)}`;
    const emailSlug = userName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || guestId;

    const guestToken = generateGuestSessionToken(guestId, userName, color);

    const userSession = {
      user: {
        id: guestId,
        email: `${emailSlug}@guest.local`,
        user_metadata: {
          userName,
          userColor: color,
          isGuest: true,
        },
      },
      guestToken,
    };

    return NextResponse.json(userSession);
  } catch (err: unknown) {
    if (err instanceof TicketSecretConfigError) {
      return NextResponse.json(
        { message: "Server authentication is not properly configured" },
        { status: 503 }
      );
    }
    console.error("Unhandled error in guest-session:", err);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
