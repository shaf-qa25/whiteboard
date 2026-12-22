/**
 * Restricts post-login redirect targets to safe same-origin relative paths
 * to prevent open redirect attacks (e.g. //evil.com, https://evil.com, /\evil.com).
 */
export function getSafeRedirectTarget(rawTarget: string | null | undefined): string {
  if (!rawTarget || typeof rawTarget !== "string") return "/dashboard";
  const trimmed = rawTarget.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/dashboard";
  }
  try {
    const base = "https://collabboard.local";
    const parsed = new URL(trimmed, base);
    if (parsed.origin !== base) {
      return "/dashboard";
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/dashboard";
  }
}
