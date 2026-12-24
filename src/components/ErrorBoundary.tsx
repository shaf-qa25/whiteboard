"use client";

import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

const SAFE_DIGEST_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Extracts a safe Next.js error digest identifier if present, ignoring
 * arbitrary or potentially sensitive strings.
 */
export function getSafeErrorDigest(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const candidate = (error as { digest?: unknown }).digest;
  if (typeof candidate === "string" && SAFE_DIGEST_PATTERN.test(candidate)) {
    return candidate;
  }
  return null;
}

/**
 * Logs only non-sensitive metadata (scope, error name, and optional digest)
 * so stack traces, tokens, URLs, or personal data are never emitted.
 */
export function logSafeError(scope: string, error: unknown): void {
  const errorName =
    error instanceof Error && typeof error.name === "string" && error.name
      ? error.name.slice(0, 64)
      : "UnknownError";
  const digest = getSafeErrorDigest(error);
  const payload = digest ? { scope, errorName, digest } : { scope, errorName };
  console.error("[CollabBoard Error]", payload);
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  scope?: string;
  title?: string;
  description?: string;
  resetLabel?: string;
  compact?: boolean;
  onReset?: () => void;
  onError?: (error: unknown, errorInfo: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  digest: string | null;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, digest: null };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      digest: getSafeErrorDigest(error),
    };
  }

  componentDidCatch(error: unknown, errorInfo: ErrorInfo): void {
    logSafeError(this.props.scope || "component", error);
    if (this.props.onError) {
      this.props.onError(error, errorInfo);
    }
  }

  handleReset = (): void => {
    this.setState({ hasError: false, digest: null });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.title || "Something went wrong";
    const description =
      this.props.description ||
      "This section encountered an unexpected error. You can retry without reloading the rest of the page.";
    const resetLabel = this.props.resetLabel || "Try again";

    if (this.props.compact) {
      return (
        <div
          role="alert"
          className="rounded-xl border border-[#e8e5df] bg-[#faf8f3] p-4 text-center shadow-paper"
        >
          <div className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg bg-[#fdf0e7] text-[#d95b35]">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          </div>
          <h3 className="text-sm font-bold text-[#171717]">{title}</h3>
          <p className="mt-1 text-xs text-[#77736d] leading-relaxed">
            {description}
          </p>
          {this.state.digest && (
            <p className="mt-2 font-mono text-[10px] text-[#9c978f]">
              Ref: {this.state.digest}
            </p>
          )}
          <button
            type="button"
            onClick={this.handleReset}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#171717] px-3 py-1.5 text-xs font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5 text-[#d95b35]" aria-hidden="true" />
            <span>{resetLabel}</span>
          </button>
        </div>
      );
    }

    return (
      <div
        role="alert"
        className="flex h-full min-h-[280px] w-full items-center justify-center bg-[#fffefb] p-6"
      >
        <div className="w-full max-w-md rounded-2xl border border-[#e8e5df] bg-[#ffffff] p-8 text-center shadow-paper">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[#fdf0e7] text-[#d95b35]">
            <AlertTriangle className="h-6 w-6" aria-hidden="true" />
          </div>
          <h2 className="text-lg font-bold text-[#171717]">{title}</h2>
          <p className="mt-2 text-sm text-[#77736d] leading-relaxed">
            {description}
          </p>
          {this.state.digest && (
            <p className="mt-3 font-mono text-[11px] text-[#9c978f]">
              Error reference: {this.state.digest}
            </p>
          )}
          <button
            type="button"
            onClick={this.handleReset}
            className="mt-6 inline-flex items-center justify-center gap-2 rounded-xl bg-[#171717] px-5 py-2.5 text-sm font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors shadow-xs cursor-pointer"
          >
            <RotateCcw className="h-4 w-4 text-[#d95b35]" aria-hidden="true" />
            <span>{resetLabel}</span>
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
