export interface Batch4Element {
  id: string;
  authorId: string;
  authorName?: string;
  tool: string;
  color: string;
  size: number;
  points?: { x: number; y: number }[];
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
  text?: string;
  isDeleted?: boolean;
  createdAt: number;
}

export type CanvasTool =
  | "select"
  | "pen"
  | "highlighter"
  | "eraser"
  | "rectangle"
  | "circle"
  | "line"
  | "arrow"
  | "text";

const SAFE_LEGACY_IMAGE_PREFIX_REGEX = /^data:image\/(png|jpeg|webp);base64,/;
const STRICT_BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Allows only valid base64 PNG/JPEG/WebP data URIs for legacy bitmap snapshots (M-1).
 * Blocks empty/whitespace payloads, malformed base64 (bad length/padding/chars),
 * external HTTP(S) tracking URLs, SVG/HTML data URIs, and javascript: URLs.
 */
export function isSafeLegacyDrawingImage(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  const prefixMatch = SAFE_LEGACY_IMAGE_PREFIX_REGEX.exec(trimmed);
  if (!prefixMatch) return false;

  const base64Body = trimmed.slice(prefixMatch[0].length).replace(/[\t\n\f\r ]+/g, "");
  if (base64Body.length === 0 || base64Body.length % 4 !== 0) {
    return false;
  }
  return STRICT_BASE64_REGEX.test(base64Body);
}

/**
 * Ensures pointer drawing/panning/capture begins only on canvas surfaces, never on
 * overlaid UI controls such as DrawingMenu buttons or popovers (B-10).
 */
export function isCanvasPointerTarget(
  target: unknown,
  surfaces: {
    container: unknown;
    canvas: unknown;
    previewCanvas: unknown;
  }
): boolean {
  if (!target) return false;
  return (
    target === surfaces.container ||
    target === surfaces.canvas ||
    target === surfaces.previewCanvas
  );
}

/**
 * Generates a stable fallback guest identifier outside render (B-3).
 */
export function createFallbackUserId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `guest_${hex}`;
  }
  return `guest_${Date.now().toString(16)}`;
}

/**
 * Returns the initial collaboration sync status without synchronous setState in useEffect (B-4).
 */
export function getInitialSyncStatus(
  supabaseConfigured: boolean,
  roomId: string
): "connecting" | "offline" {
  return supabaseConfigured && Boolean(roomId) ? "connecting" : "offline";
}

/**
 * Enforces author ownership on remote undo/redo broadcasts (M-5).
 */
export function canApplyRemoteUndoRedo(
  element: { authorId: string } | null | undefined,
  payload: { elementId?: unknown; authorId?: unknown } | null | undefined
): boolean {
  if (!element || !payload) return false;
  if (typeof payload.authorId !== "string" || payload.authorId.length === 0) {
    return false;
  }
  return payload.authorId === element.authorId;
}

/**
 * Allows remote clear_board only from the room owner (or any authenticated sender
 * on system-owned demo rooms) (M-5).
 */
export function canApplyRemoteClear(
  roomOwner: string,
  payload: { authorId?: unknown } | null | undefined
): boolean {
  if (!payload || typeof payload.authorId !== "string" || payload.authorId.length === 0) {
    return false;
  }
  return roomOwner === "system" || payload.authorId === roomOwner;
}

export function canClearAllBoardElements(roomOwner: string, currentUserId: string): boolean {
  return Boolean(currentUserId) && (roomOwner === "system" || currentUserId === roomOwner);
}

/**
 * Converts viewport pointer coordinates to container-relative coordinates clamped
 * within the canvas viewport so the inline text popup aligns under the click (B-6).
 */
export function getRelativeTextBoxPosition(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number }
): { x: number; y: number } {
  const popupWidth = 236;
  const popupHeight = 110;
  const rawX = clientX - rect.left;
  const rawY = clientY - rect.top;
  const maxX = Math.max(8, rect.width - popupWidth);
  const maxY = Math.max(8, rect.height - popupHeight);

  return {
    x: Math.min(Math.max(8, rawX), maxX),
    y: Math.min(Math.max(8, rawY), maxY),
  };
}

/**
 * Splits note text on LF/CRLF newlines for proper multi-line canvas rendering (B-7).
 */
export function splitTextLines(text: string): string[] {
  return text.split(/\r?\n/);
}

export function drawMultilineText(
  ctx: { fillText: (text: string, x: number, y: number) => void },
  text: string,
  x: number,
  y: number,
  lineHeight: number
): void {
  const lines = splitTextLines(text);
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], x, y + i * lineHeight);
  }
}

export function isEditableKeyboardTarget(
  target: { tagName?: string; isContentEditable?: boolean } | null | undefined
): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export type CanvasShortcutAction =
  | { type: "none" }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "space_pan" }
  | { type: "tool"; tool: CanvasTool };

const TOOL_HOTKEYS: Record<string, CanvasTool> = {
  v: "select",
  p: "pen",
  h: "highlighter",
  e: "eraser",
  r: "rectangle",
  o: "circle",
  a: "arrow",
  l: "line",
  t: "text",
};

/**
 * Resolves whiteboard keyboard shortcuts while preserving browser modifier shortcuts
 * (Ctrl+P, Ctrl+R, Ctrl+A, Ctrl+T, Alt+*) and supporting L for straight line (B-8).
 */
export function resolveCanvasShortcut(event: {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): CanvasShortcutAction {
  const lowerKey = event.key.toLowerCase();
  const hasPrimaryMod = event.ctrlKey || event.metaKey;

  if (hasPrimaryMod && !event.altKey) {
    if (lowerKey === "z") {
      return event.shiftKey ? { type: "redo" } : { type: "undo" };
    }
    if (lowerKey === "y") {
      return { type: "redo" };
    }
    return { type: "none" };
  }

  if (event.altKey) {
    return { type: "none" };
  }

  if (event.code === "Space") {
    return { type: "space_pan" };
  }

  const tool = TOOL_HOTKEYS[lowerKey];
  if (tool) {
    return { type: "tool", tool };
  }

  return { type: "none" };
}

/**
 * Soft-deletes active elements on clear so the operation can be undone (B-11)
 * without introducing non-schema fields rejected by server M-1 validation.
 */
export function softClearElements(
  elements: Batch4Element[],
  clearAll: boolean,
  currentUserId: string
): string[] {
  const clearedIds: string[] = [];
  for (const el of elements) {
    if (el.isDeleted) continue;
    if (clearAll || el.authorId === currentUserId) {
      el.isDeleted = true;
      clearedIds.push(el.id);
    }
  }
  return clearedIds;
}

export function restoreClearedElements(
  elements: Batch4Element[],
  clearedIds: string[]
): Batch4Element[] {
  const idSet = new Set(clearedIds);
  const restored: Batch4Element[] = [];
  for (const el of elements) {
    if (idSet.has(el.id) && el.isDeleted) {
      el.isDeleted = false;
      restored.push(el);
    }
  }
  return restored;
}

/**
 * Validates and flushes any pending debounced autosave payload immediately (B-11).
 */
export async function flushPendingAutosave(deps: {
  isDirty: boolean;
  elements: Batch4Element[];
  roomId: string;
  userId: string;
  accessTicket?: string;
  saveDrawing: (
    roomId: string,
    payload: string,
    userId: string,
    accessTicket?: string
  ) => Promise<boolean>;
}): Promise<boolean> {
  if (!deps.isDirty || !deps.roomId) {
    return false;
  }
  const activeElements = deps.elements.filter((el) => !el.isDeleted);
  return deps.saveDrawing(
    deps.roomId,
    JSON.stringify(activeElements),
    deps.userId,
    deps.accessTicket
  );
}

export interface CursorBroadcastState {
  lastSentAt: number;
  lastX: number;
  lastY: number;
}

/**
 * Leading-edge throttle for cursor broadcasts so high-refresh pointermove streams
 * do not flood Supabase Realtime or BroadcastChannel (default max 20 Hz).
 */
export function shouldBroadcastCursor(
  state: CursorBroadcastState,
  nextX: number,
  nextY: number,
  now: number,
  minIntervalMs = 50,
  minDistancePx = 1.5
): boolean {
  if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) {
    return false;
  }
  const hasSentBefore = state.lastSentAt > 0;
  if (hasSentBefore) {
    if (now - state.lastSentAt < minIntervalMs) {
      return false;
    }
    const dx = nextX - state.lastX;
    const dy = nextY - state.lastY;
    if (Math.hypot(dx, dy) < minDistancePx) {
      return false;
    }
  }
  state.lastSentAt = now;
  state.lastX = nextX;
  state.lastY = nextY;
  return true;
}

/**
 * Converts logical canvas coordinates to unscaled viewport/screen coordinates
 * relative to the whiteboard container so peer cursors stay crisp at any zoom.
 */
export function canvasToScreenCoords(
  canvasX: number,
  canvasY: number,
  pan: { x: number; y: number },
  zoom: number
): { x: number; y: number } {
  return {
    x: canvasX * zoom + pan.x,
    y: canvasY * zoom + pan.y,
  };
}

export interface ExportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
}

function getStrokePadding(el: Batch4Element): number {
  const baseSize = Number.isFinite(el.size) && el.size > 0 ? el.size : 2;
  if (el.tool === "highlighter") return baseSize * 1.25;
  if (el.tool === "eraser") return baseSize;
  return Math.max(baseSize / 2, 1);
}

/**
 * Computes a tight, padded bounding box over visible board content (active elements
 * and optional legacy bitmap snapshot), capped to maxDimension pixels per side so
 * extreme coordinates cannot crash PNG export. Returns null for empty boards.
 */
export function computeExportBounds(
  elements: ReadonlyArray<Batch4Element>,
  legacyImageSize: { width: number; height: number } | null,
  options: {
    dpr?: number;
    padding?: number;
    maxDimension?: number;
    measureTextWidth?: (text: string, fontSize: number) => number;
  } = {}
): ExportBounds | null {
  const dpr = options.dpr && options.dpr > 0 ? options.dpr : 1;
  const padding = options.padding ?? 32;
  const maxDimension = options.maxDimension ?? 4096;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includeRect = (x1: number, y1: number, x2: number, y2: number, pad = 0) => {
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      return;
    }
    minX = Math.min(minX, Math.min(x1, x2) - pad);
    minY = Math.min(minY, Math.min(y1, y2) - pad);
    maxX = Math.max(maxX, Math.max(x1, x2) + pad);
    maxY = Math.max(maxY, Math.max(y1, y2) + pad);
  };

  if (legacyImageSize && legacyImageSize.width > 0 && legacyImageSize.height > 0) {
    includeRect(0, 0, legacyImageSize.width, legacyImageSize.height, 0);
  }

  for (const el of elements) {
    if (el.isDeleted || el.tool === "eraser") continue;
    const strokePad = getStrokePadding(el);

    if (el.points && el.points.length > 0) {
      for (const pt of el.points) {
        includeRect(pt.x, pt.y, pt.x, pt.y, strokePad);
      }
    } else if (
      el.tool === "rectangle" ||
      el.tool === "circle" ||
      el.tool === "line" ||
      el.tool === "arrow"
    ) {
      const startX = el.startX ?? 0;
      const startY = el.startY ?? 0;
      const endX = el.endX ?? 0;
      const endY = el.endY ?? 0;
      const extraPad = el.tool === "arrow" ? strokePad + 15 : strokePad;
      includeRect(startX, startY, endX, endY, extraPad);
    } else if (el.tool === "text" && el.text) {
      const fontSize = Math.max((Number.isFinite(el.size) ? el.size : 4) * 3, 16);
      const lineHeight = fontSize * 1.25;
      const lines = splitTextLines(el.text);
      let maxLineWidth = 0;
      for (const line of lines) {
        const w = options.measureTextWidth
          ? options.measureTextWidth(line, fontSize)
          : line.length * fontSize * 0.62;
        if (w > maxLineWidth) maxLineWidth = w;
      }
      const startX = el.startX ?? 0;
      const startY = el.startY ?? 0;
      includeRect(
        startX,
        startY - fontSize,
        startX + maxLineWidth,
        startY + Math.max(0, lines.length - 1) * lineHeight + fontSize * 0.3,
        4
      );
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }

  const x = Math.floor(minX - padding);
  const y = Math.floor(minY - padding);
  const width = Math.max(1, Math.ceil(maxX - minX + padding * 2));
  const height = Math.max(1, Math.ceil(maxY - minY + padding * 2));

  const scale = Math.min(dpr, maxDimension / Math.max(width, height));
  const pixelWidth = Math.max(1, Math.min(maxDimension, Math.round(width * scale)));
  const pixelHeight = Math.max(1, Math.min(maxDimension, Math.round(height * scale)));

  return { x, y, width, height, scale, pixelWidth, pixelHeight };
}
