import type { NextConfig } from "next";

function getConfiguredSupabaseOrigins(): { http: string[]; ws: string[] } {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw || raw.toLowerCase().includes("placeholder")) {
    return { http: [], ws: [] };
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { http: [], ws: [] };
    }
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return {
      http: [parsed.origin],
      ws: [`${wsProtocol}//${parsed.host}`],
    };
  } catch {
    return { http: [], ws: [] };
  }
}

const supabaseOrigins = getConfiguredSupabaseOrigins();

const connectSrc = Array.from(
  new Set([
    "'self'",
    "https://*.supabase.co",
    "wss://*.supabase.co",
    ...supabaseOrigins.http,
    ...supabaseOrigins.ws,
    "https://*.stream-io-api.com",
    "wss://*.stream-io-api.com",
    "https://*.stream-io-video.com",
    "wss://*.stream-io-video.com",
    "https://*.getstream.io",
    "wss://*.getstream.io",
    "https://fonts.googleapis.com",
    "https://fonts.gstatic.com",
  ])
).join(" ");

const imgSrc = Array.from(
  new Set([
    "'self'",
    "data:",
    "blob:",
    "https://*.supabase.co",
    ...supabaseOrigins.http,
    "https://*.stream-io-cdn.com",
  ])
).join(" ");

// NOTE: 'unsafe-inline' is currently required for Next.js App Router inline scripts
// and Tailwind/Stream Video runtime styles without a per-request nonce middleware.
// 'unsafe-eval' is intentionally NOT allowed.
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  `img-src ${imgSrc}`,
  "media-src 'self' blob: mediastream:",
  `connect-src ${connectSrc}`,
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=()",
  },
];

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
