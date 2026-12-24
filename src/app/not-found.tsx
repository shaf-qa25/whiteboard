import Link from "next/link";
import { ArrowRight, Compass, Home } from "lucide-react";

export default function NotFound() {
  return (
    <main className="flex min-h-screen w-full items-center justify-center bg-dotted-grid px-4 py-16 text-[#171717]">
      <div className="w-full max-w-md rounded-2xl border border-[#e8e5df] bg-[#ffffff] p-8 text-center shadow-paper">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[#faf8f3] border border-[#e8e5df] text-[#d95b35]">
          <Compass className="h-6 w-6" aria-hidden="true" />
        </div>
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-[#d95b35]">
          404 • Not Found
        </p>
        <h1 className="mt-2 text-2xl font-extrabold tracking-tight text-[#171717]">
          This page drifted off the canvas
        </h1>
        <p className="mt-2 text-sm text-[#77736d] leading-relaxed">
          The page or whiteboard link you requested could not be found. It may have been moved or deleted.
        </p>
        <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
          <Link
            href="/dashboard"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-[#171717] px-5 py-2.5 text-sm font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors shadow-xs"
          >
            <span>Open Workspace</span>
            <ArrowRight className="h-4 w-4 text-[#d95b35]" aria-hidden="true" />
          </Link>
          <Link
            href="/"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-[#e8e5df] bg-[#faf8f3] px-5 py-2.5 text-sm font-semibold text-[#171717] hover:bg-[#f2eee8] transition-colors"
          >
            <Home className="h-4 w-4 text-[#77736d]" aria-hidden="true" />
            <span>Back Home</span>
          </Link>
        </div>
      </div>
    </main>
  );
}
