"use client";

import { useEffect } from "react";
import { getSafeErrorDigest, logSafeError } from "@/components/ErrorBoundary";

export default function GlobalError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest = getSafeErrorDigest(error);

  useEffect(() => {
    logSafeError("global-error", error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "#fffefb",
          color: "#171717",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
          padding: "24px",
        }}
      >
        <title>Something went wrong — CollabBoard</title>
        <main
          role="alert"
          style={{
            width: "100%",
            maxWidth: "420px",
            borderRadius: "16px",
            border: "1px solid #e8e5df",
            backgroundColor: "#ffffff",
            padding: "32px",
            textAlign: "center",
            boxShadow: "0 1px 3px rgba(23,23,23,0.04), 0 4px 12px rgba(23,23,23,0.03)",
          }}
        >
          <h1 style={{ fontSize: "20px", fontWeight: 700, margin: 0 }}>
            Something went wrong
          </h1>
          <p
            style={{
              marginTop: "10px",
              fontSize: "14px",
              lineHeight: 1.6,
              color: "#77736d",
            }}
          >
            CollabBoard ran into a critical error while loading the application. Try reloading the view or return home.
          </p>
          {digest && (
            <p
              style={{
                marginTop: "12px",
                fontSize: "11px",
                color: "#9c978f",
                fontFamily: "ui-monospace, SFMono-Regular, monospace",
              }}
            >
              Error reference: {digest}
            </p>
          )}
          <div
            style={{
              marginTop: "24px",
              display: "flex",
              gap: "12px",
              justifyContent: "center",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={() => retry()}
              style={{
                borderRadius: "10px",
                border: "none",
                backgroundColor: "#171717",
                color: "#fffefb",
                padding: "10px 20px",
                fontSize: "14px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try again
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- global-error replaces the root layout and router context */}
            <a
              href="/"
              style={{
                borderRadius: "10px",
                border: "1px solid #e8e5df",
                backgroundColor: "#faf8f3",
                color: "#171717",
                padding: "10px 20px",
                fontSize: "14px",
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Return home
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
