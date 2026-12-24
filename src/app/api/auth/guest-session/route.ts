import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { generateGuestSessionToken, TicketSecretConfigError } from "@/lib/passwordSecurity";
import {
  buildRateLimitHeaders,
  createRateLimiter,
  getTrustedClientIp,
} from "@/lib/rateLimit";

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

// Rate limit: 30 guest sessions per 10 minutes per client IP.
// Uses Upstash Redis when configured; otherwise bounded per-instance memory fallback.
const guestSessionRateLimiter = createRateLimiter({
  namespace: "guest-session",
  maxRequests: 30,
  windowMs: 10 * 60 * 1000,
  maxEntries: 1_000,
});

export async function POST(req: NextRequest) {
  try {
    const ip = getTrustedClientIp(req.headers);
    const rateResult = await guestSessionRateLimiter.consume(ip);

    if (rateResult.error === "redis_unavailable") {
      return NextResponse.json(
        { message: "Rate limit service unavailable. Please try again shortly." },
        { status: 503 }
      );
    }

    if (!rateResult.allowed) {
      return NextResponse.json(
        {
          message: "Too many guest session requests. Please wait before trying again.",
          retryAfter: rateResult.retryAfterSeconds,
        },
        { status: 429, headers: buildRateLimitHeaders(rateResult) }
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
