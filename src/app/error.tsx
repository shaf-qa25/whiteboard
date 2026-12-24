"use client";

import { useEffect } from "react";
import Link from "next/link";
import { AlertTriangle, Home, RotateCcw } from "lucide-react";
import { getSafeErrorDigest, logSafeError } from "@/components/ErrorBoundary";

export default function ErrorPage({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest = getSafeErrorDigest(error);

  useEffect(() => {
    logSafeError("app-route", error);
  }, [error]);

  return (
    <main className="flex min-h-[70vh] w-full items-center justify-center bg-[#fffefb] px-4 py-16 text-[#171717]">
      <div
        role="alert"
        className="w-full max-w-md rounded-2xl border border-[#e8e5df] bg-[#ffffff] p-8 text-center shadow-paper"
      >
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[#fdf0e7] text-[#d95b35]">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1 className="text-xl font-bold tracking-tight text-[#171717]">
          Something went wrong
        </h1>
        <p className="mt-2 text-sm text-[#77736d] leading-relaxed">
          An unexpected error interrupted this page. Your saved work is safe—try again or head back to the studio.
        </p>
        {digest && (
          <p className="mt-3 font-mono text-[11px] text-[#9c978f]">
            Error reference: {digest}
          </p>
        )}
        <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => retry()}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-[#171717] px-5 py-2.5 text-sm font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors shadow-xs cursor-pointer"
          >
            <RotateCcw className="h-4 w-4 text-[#d95b35]" aria-hidden="true" />
            <span>Try again</span>
          </button>
          <Link
            href="/"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-[#e8e5df] bg-[#faf8f3] px-5 py-2.5 text-sm font-semibold text-[#171717] hover:bg-[#f2eee8] transition-colors"
          >
            <Home className="h-4 w-4 text-[#77736d]" aria-hidden="true" />
            <span>Go home</span>
          </Link>
        </div>
      </div>
    </main>
  );
}
