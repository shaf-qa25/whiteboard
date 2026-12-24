"use client";

import React, { useEffect, useRef, useState, useCallback } from "react";
import { RealtimeChannel } from "@supabase/supabase-js";
import { supabase, isSupabaseConfigured } from "@/lib/initSupabase";
import { updateRoomDrawing, DrawingRoom } from "@/services/drawing-room.service";
import { AppUserSession, registerUserInRegistry } from "@/services/user.service";
import { DrawingPen } from "./BoardContainer";
import DrawingMenu from "./DrawingMenu";
import {
  canApplyRemoteClear,
  canApplyRemoteUndoRedo,
  canClearAllBoardElements,
  canvasToScreenCoords,
  computeExportBounds,
  createFallbackUserId,
  drawMultilineText,
  flushPendingAutosave,
  getInitialSyncStatus,
  getRelativeTextBoxPosition,
  isCanvasPointerTarget,
  isEditableKeyboardTarget,
  isSafeLegacyDrawingImage,
  resolveCanvasShortcut,
  restoreClearedElements,
  shouldBroadcastCursor,
  softClearElements,
} from "@/lib/batch4Helpers";

export interface DrawingElement {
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

interface WhiteBoardProps {
  room: DrawingRoom;
  drawingPen: DrawingPen;
  setDrawingPen: React.Dispatch<React.SetStateAction<DrawingPen>>;
  session: AppUserSession | null;
  accessTicket?: string | null;
}

interface PeerCursor {
  userId: string;
  userName: string;
  userColor: string;
  x: number;
  y: number;
  lastActive: number;
}

type SyncStatus = "connected" | "connecting" | "offline";

export interface AutosaveRevisionState {
  latestRevision: number;
  savedRevision: number;
  isDirty: boolean;
}

/**
 * Coordinates async autosave calls using monotonic revisions so failed saves
 * preserve dirty state for retry/unmount flush, and stale out-of-order responses
 * never clear dirty state or overwrite newer edits' save status.
 */
export async function runAutosaveAttempt(deps: {
  state: AutosaveRevisionState;
  flush: () => Promise<boolean>;
  onStatusChange?: (saveFailed: boolean) => void;
  isUnmounted?: () => boolean;
}): Promise<boolean> {
  if (!deps.state.isDirty || deps.state.latestRevision <= deps.state.savedRevision) {
    return false;
  }

  const attemptRevision = deps.state.latestRevision;
  let ok = false;
  try {
    ok = await deps.flush();
  } catch {
    ok = false;
  }

  if (ok) {
    if (attemptRevision > deps.state.savedRevision) {
      deps.state.savedRevision = attemptRevision;
    }
    if (deps.state.latestRevision <= deps.state.savedRevision) {
      deps.state.isDirty = false;
      if (!deps.isUnmounted?.()) {
        deps.onStatusChange?.(false);
      }
    }
    return true;
  }

  if (attemptRevision > deps.state.savedRevision) {
    deps.state.isDirty = true;
    if (!deps.isUnmounted?.()) {
      deps.onStatusChange?.(true);
    }
  }
  return false;
}

export default function WhiteBoard({
  room,
  drawingPen,
  setDrawingPen,
  session,
  accessTicket,
}: WhiteBoardProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);

  // Pan & Zoom state
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const lastPanPoint = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  // Sync status (initialized cleanly without synchronous setState in useEffect - B-4)
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(() =>
    getInitialSyncStatus(isSupabaseConfigured, room.id)
  );
  const [saveFailed, setSaveFailed] = useState<boolean>(false);

  // Element-based collaborative history (solves multi-user undo conflicts)
  const elementsRef = useRef<DrawingElement[]>([]);
  const redoStackRef = useRef<string[]>([]);
  const clearUndoStackRef = useRef<string[][]>([]);
  const undoOrderRef = useRef<Array<{ kind: "element" } | { kind: "clear" }>>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // Live peer cursors
  const [peerCursors, setPeerCursors] = useState<Map<string, PeerCursor>>(new Map());

  // Text input state
  const [textInput, setTextInput] = useState<{
    visible: boolean;
    x: number;
    y: number;
    canvasX: number;
    canvasY: number;
    value: string;
  }>({
    visible: false,
    x: 0,
    y: 0,
    canvasX: 0,
    canvasY: 0,
    value: "",
  });

  // Current drawing path
  const isDrawing = useRef<boolean>(false);
  const isPanningRef = useRef<boolean>(false);
  const hasActiveCtxSaveRef = useRef<boolean>(false);
  const isSpacePressed = useRef<boolean>(false);
  const strokePoints = useRef<{ x: number; y: number }[]>([]);
  const shapeStart = useRef<{ x: number; y: number } | null>(null);
  const legacyImageRef = useRef<HTMLImageElement | null>(null);

  // Network & persistence refs
  const channelRef = useRef<RealtimeChannel | null>(null);
  const localBroadcastRef = useRef<BroadcastChannel | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const autosaveStateRef = useRef<AutosaveRevisionState>({
    latestRevision: 0,
    savedRevision: 0,
    isDirty: false,
  });
  const isUnmountedRef = useRef<boolean>(false);
  const dprRef = useRef<number>(1);
  const lastCursorSentRef = useRef({ lastSentAt: 0, lastX: 0, lastY: 0 });

  // Stable fallback guest ID initialized once outside render (B-3)
  const [fallbackUserId] = useState<string>(() => createFallbackUserId());
  const currentUserId = session?.user?.id || fallbackUserId;
  const currentUserName = session?.user?.user_metadata?.userName || "Artist";
  const currentUserColor = session?.user?.user_metadata?.userColor || "#3b82f6";

  const latestSaveContextRef = useRef({
    roomId: room.id,
    userId: currentUserId,
    accessTicket: accessTicket || undefined,
  });

  useEffect(() => {
    latestSaveContextRef.current = {
      roomId: room.id,
      userId: currentUserId,
      accessTicket: accessTicket || undefined,
    };
  }, [room.id, currentUserId, accessTicket]);

  // Register user profile
  useEffect(() => {
    registerUserInRegistry(currentUserId, currentUserName, currentUserColor);
  }, [currentUserId, currentUserName, currentUserColor]);

  // Update undo/redo availability
  const updateUndoRedoState = useCallback(() => {
    const hasMyActiveElement = elementsRef.current.some(
      (el) => el.authorId === currentUserId && !el.isDeleted
    );
    const hasUndoableClear = clearUndoStackRef.current.length > 0;
    setCanUndo(hasMyActiveElement || hasUndoableClear);
    setCanRedo(redoStackRef.current.length > 0);
  }, [currentUserId]);

  // Helper: Convert client coordinates to canvas space (accounting for pan & zoom)
  const getCanvasCoords = useCallback(
    (clientX: number, clientY: number) => {
      const container = containerRef.current;
      if (!container) return { x: 0, y: 0 };
      const rect = container.getBoundingClientRect();
      const relativeX = clientX - rect.left - pan.x;
      const relativeY = clientY - rect.top - pan.y;
      return {
        x: relativeX / zoom,
        y: relativeY / zoom,
      };
    },
    [pan.x, pan.y, zoom]
  );

  // Draw a single element onto a given canvas context with high-DPI scaling
  const drawElement = useCallback((ctx: CanvasRenderingContext2D, el: DrawingElement, dpr: number) => {
    if (el.isDeleted) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    if (el.tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.lineWidth = el.size * 2;
    } else if (el.tool === "highlighter") {
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = el.color;
      ctx.lineWidth = el.size * 2.5;
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = el.color;
      ctx.lineWidth = el.size;
    }

    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (el.points && el.points.length === 1) {
      // Draw single-tap dot (B-10)
      const pt = el.points[0];
      const radius = Math.max(ctx.lineWidth / 2, 1);
      ctx.fillStyle = el.tool === "eraser" ? "#000000" : el.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, 2 * Math.PI);
      ctx.fill();
    } else if (el.points && el.points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(el.points[0].x, el.points[0].y);
      for (let i = 1; i < el.points.length; i++) {
        ctx.lineTo(el.points[i].x, el.points[i].y);
      }
      ctx.stroke();
    } else if (el.tool === "rectangle") {
      const startX = el.startX ?? 0;
      const startY = el.startY ?? 0;
      const endX = el.endX ?? 0;
      const endY = el.endY ?? 0;
      ctx.strokeRect(startX, startY, endX - startX, endY - startY);
    } else if (el.tool === "circle") {
      const startX = el.startX ?? 0;
      const startY = el.startY ?? 0;
      const endX = el.endX ?? 0;
      const endY = el.endY ?? 0;
      ctx.beginPath();
      const rx = Math.abs(endX - startX) / 2;
      const ry = Math.abs(endY - startY) / 2;
      const cx = Math.min(startX, endX) + rx;
      const cy = Math.min(startY, endY) + ry;
      ctx.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI);
      ctx.stroke();
    } else if (el.tool === "line") {
      ctx.beginPath();
      ctx.moveTo(el.startX ?? 0, el.startY ?? 0);
      ctx.lineTo(el.endX ?? 0, el.endY ?? 0);
      ctx.stroke();
    } else if (el.tool === "arrow") {
      const startX = el.startX ?? 0;
      const startY = el.startY ?? 0;
      const endX = el.endX ?? 0;
      const endY = el.endY ?? 0;
      const headLength = 15;
      const angle = Math.atan2(endY - startY, endX - startX);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(endX, endY);
      ctx.lineTo(
        endX - headLength * Math.cos(angle - Math.PI / 6),
        endY - headLength * Math.sin(angle - Math.PI / 6)
      );
      ctx.moveTo(endX, endY);
      ctx.lineTo(
        endX - headLength * Math.cos(angle + Math.PI / 6),
        endY - headLength * Math.sin(angle + Math.PI / 6)
      );
      ctx.stroke();
    } else if (el.tool === "text" && el.text) {
      const fontSize = Math.max(el.size * 3, 16);
      ctx.font = `${fontSize}px sans-serif`;
      ctx.fillStyle = el.color;
      drawMultilineText(ctx, el.text, el.startX ?? 0, el.startY ?? 0, fontSize * 1.25);
    }

    ctx.restore();
  }, []);

  // Redraw legacy bitmap (if any) and all active elements from scratch
  const redrawAllElements = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = dprRef.current;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Preserve legacy bitmap snapshot across resizes/video panel toggles (B-10)
    if (legacyImageRef.current) {
      ctx.drawImage(
        legacyImageRef.current,
        0,
        0,
        canvas.width / dpr,
        canvas.height / dpr
      );
    }

    for (const el of elementsRef.current) {
      drawElement(ctx, el, dpr);
    }

    updateUndoRedoState();
  }, [drawElement, updateUndoRedoState]);

  const performAutosave = useCallback(async () => {
    const ctx = latestSaveContextRef.current;
    await runAutosaveAttempt({
      state: autosaveStateRef.current,
      flush: () =>
        flushPendingAutosave({
          isDirty: true,
          elements: elementsRef.current,
          roomId: ctx.roomId,
          userId: ctx.userId,
          accessTicket: ctx.accessTicket,
          saveDrawing: updateRoomDrawing,
        }),
      onStatusChange: (failed) => setSaveFailed(failed),
      isUnmounted: () => isUnmountedRef.current,
    });
  }, []);

  // Optimized debounced autosave: persists vector JSON safely and preserves dirty state on failure (B-11)
  const scheduleAutosave = useCallback(() => {
    autosaveStateRef.current.latestRevision += 1;
    autosaveStateRef.current.isDirty = true;
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => {
      saveTimeoutRef.current = null;
      void performAutosave();
    }, 800);
  }, [performAutosave]);

  useEffect(() => {
    isUnmountedRef.current = false;
    const autosaveState = autosaveStateRef.current;
    return () => {
      isUnmountedRef.current = true;
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (autosaveState.isDirty) {
        const ctx = latestSaveContextRef.current;
        void runAutosaveAttempt({
          state: autosaveState,
          flush: () =>
            flushPendingAutosave({
              isDirty: true,
              elements: elementsRef.current,
              roomId: ctx.roomId,
              userId: ctx.userId,
              accessTicket: ctx.accessTicket,
              saveDrawing: updateRoomDrawing,
            }),
          isUnmounted: () => true,
        });
      }
    };
  }, []);

  // Collaborative User-Scoped Undo (also undoes soft clear batches - B-11)
  const handleUndo = useCallback(() => {
    const lastOrder = undoOrderRef.current[undoOrderRef.current.length - 1];
    if (lastOrder?.kind === "clear" && clearUndoStackRef.current.length > 0) {
      undoOrderRef.current.pop();
      const clearedIds = clearUndoStackRef.current.pop() || [];
      const restored = restoreClearedElements(elementsRef.current, clearedIds);
      if (restored.length > 0) {
        redrawAllElements();
        scheduleAutosave();
        for (const el of restored) {
          if (el.authorId === currentUserId) {
            const redoPayload = {
              type: "element_redo",
              elementId: el.id,
              authorId: currentUserId,
            };
            channelRef.current?.send({
              type: "broadcast",
              event: "redo_action",
              payload: redoPayload,
            });
            localBroadcastRef.current?.postMessage({
              type: "redo_action",
              payload: redoPayload,
            });
          }
        }
        return;
      }
    }

    // Find the last non-deleted element created by the current user
    for (let i = elementsRef.current.length - 1; i >= 0; i--) {
      const el = elementsRef.current[i];
      if (el.authorId === currentUserId && !el.isDeleted) {
        el.isDeleted = true;
        if (undoOrderRef.current[undoOrderRef.current.length - 1]?.kind === "element") {
          undoOrderRef.current.pop();
        }
        redoStackRef.current.push(el.id);
        redrawAllElements();
        scheduleAutosave();

        // Broadcast element undo event to remote peers
        const undoPayload = { type: "element_undo", elementId: el.id, authorId: currentUserId };
        channelRef.current?.send({ type: "broadcast", event: "undo_action", payload: undoPayload });
        localBroadcastRef.current?.postMessage({ type: "undo_action", payload: undoPayload });
        break;
      }
    }
  }, [currentUserId, redrawAllElements, scheduleAutosave]);

  // Collaborative User-Scoped Redo
  const handleRedo = useCallback(() => {
    if (redoStackRef.current.length === 0) return;
    const targetId = redoStackRef.current.pop();
    const el = elementsRef.current.find((e) => e.id === targetId);
    if (el && el.authorId === currentUserId) {
      el.isDeleted = false;
      undoOrderRef.current.push({ kind: "element" });
      redrawAllElements();
      scheduleAutosave();

      const redoPayload = { type: "element_redo", elementId: el.id, authorId: currentUserId };
      channelRef.current?.send({ type: "broadcast", event: "redo_action", payload: redoPayload });
      localBroadcastRef.current?.postMessage({ type: "redo_action", payload: redoPayload });
    }
  }, [currentUserId, redrawAllElements, scheduleAutosave]);

  // Clear Canvas: soft-deletes elements with undo capability (B-11) and respects ownership (M-5)
  const handleClearCanvas = useCallback(() => {
    const clearAll = canClearAllBoardElements(room.owner, currentUserId);
    const promptMsg = clearAll
      ? "Are you sure you want to clear the entire whiteboard?"
      : "Are you sure you want to clear your strokes from this whiteboard?";
    if (!confirm(promptMsg)) return;

    const clearedIds = softClearElements(elementsRef.current, clearAll, currentUserId);
    if (clearAll) {
      legacyImageRef.current = null;
    }

    if (clearedIds.length > 0) {
      clearUndoStackRef.current.push(clearedIds);
      undoOrderRef.current.push({ kind: "clear" });
      redoStackRef.current = [];
    }

    redrawAllElements();
    scheduleAutosave();

    if (clearAll) {
      const clearPayload = { type: "clear_all", authorId: currentUserId };
      channelRef.current?.send({ type: "broadcast", event: "clear_board", payload: clearPayload });
      localBroadcastRef.current?.postMessage({ type: "clear_board", payload: clearPayload });
    } else {
      for (const elementId of clearedIds) {
        const undoPayload = { type: "element_undo", elementId, authorId: currentUserId };
        channelRef.current?.send({ type: "broadcast", event: "undo_action", payload: undoPayload });
        localBroadcastRef.current?.postMessage({ type: "undo_action", payload: undoPayload });
      }
    }
  }, [room.owner, currentUserId, redrawAllElements, scheduleAutosave]);

  // Export Canvas as tightly cropped High-DPI PNG (preserves eraser transparency on white bg)
  const handleExportImage = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = dprRef.current || 1;
    const legacySize = legacyImageRef.current
      ? { width: canvas.width / dpr, height: canvas.height / dpr }
      : null;

    const measureCanvas = document.createElement("canvas");
    const measureCtx = measureCanvas.getContext("2d");

    const bounds = computeExportBounds(elementsRef.current, legacySize, {
      dpr,
      padding: 32,
      maxDimension: 4096,
      measureTextWidth: measureCtx
        ? (line, fontSize) => {
            measureCtx.font = `${fontSize}px sans-serif`;
            return measureCtx.measureText(line).width;
          }
        : undefined,
    });

    const exportCanvas = document.createElement("canvas");
    const exportCtx = exportCanvas.getContext("2d");
    if (!exportCtx) return;

    if (!bounds) {
      exportCanvas.width = canvas.width;
      exportCanvas.height = canvas.height;
      exportCtx.fillStyle = "#ffffff";
      exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
      exportCtx.drawImage(canvas, 0, 0);
    } else {
      exportCanvas.width = bounds.pixelWidth;
      exportCanvas.height = bounds.pixelHeight;
      exportCtx.fillStyle = "#ffffff";
      exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);

      // Composite onto an intermediate transparent buffer so eraser destination-out
      // reveals the white PNG background rather than transparent holes.
      const contentCanvas = document.createElement("canvas");
      contentCanvas.width = bounds.pixelWidth;
      contentCanvas.height = bounds.pixelHeight;
      const contentCtx = contentCanvas.getContext("2d");
      if (!contentCtx) return;

      if (legacyImageRef.current && legacySize) {
        contentCtx.save();
        contentCtx.scale(bounds.scale, bounds.scale);
        contentCtx.translate(-bounds.x, -bounds.y);
        contentCtx.drawImage(legacyImageRef.current, 0, 0, legacySize.width, legacySize.height);
        contentCtx.restore();
      }

      for (const el of elementsRef.current) {
        if (el.isDeleted) continue;
        contentCtx.save();
        contentCtx.translate(-bounds.x * bounds.scale, -bounds.y * bounds.scale);
        drawElement(contentCtx, el, bounds.scale);
        contentCtx.restore();
      }

      exportCtx.drawImage(contentCanvas, 0, 0);
    }

    const a = document.createElement("a");
    a.download = `${room.name.toLowerCase().replace(/\s+/g, "_")}-board.png`;
    a.href = exportCanvas.toDataURL("image/png");
    a.click();
  }, [room.name, drawElement]);

  // Zoom handlers
  const handleZoomIn = () => setZoom((z) => Math.min(z + 0.15, 3));
  const handleZoomOut = () => setZoom((z) => Math.max(z - 0.15, 0.4));
  const handleResetZoom = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  // Set up real-time collaboration channels (Supabase Realtime + local BroadcastChannel fallback)
  useEffect(() => {
    // 1. Supabase Realtime Channel
    if (isSupabaseConfigured && room.id) {
      const chan = supabase.channel(`room_${room.id}`);
      channelRef.current = chan;

      chan
        .on("broadcast", { event: "cursor" }, ({ payload }) => {
          if (payload && payload.userId !== currentUserId) {
            setPeerCursors((prev) => {
              const updated = new Map(prev);
              updated.set(payload.userId, {
                userId: payload.userId,
                userName: payload.userName || "User",
                userColor: payload.userColor || "#3b82f6",
                x: payload.x,
                y: payload.y,
                lastActive: Date.now(),
              });
              return updated;
            });
          }
        })
        .on("broadcast", { event: "new_element" }, ({ payload }) => {
          if (payload && payload.element) {
            const el = payload.element as DrawingElement;
            if (!elementsRef.current.some((e) => e.id === el.id)) {
              elementsRef.current.push(el);
              const canvas = canvasRef.current;
              const ctx = canvas?.getContext("2d");
              if (ctx) {
                drawElement(ctx, el, dprRef.current);
              }
              updateUndoRedoState();
            }
          }
        })
        .on("broadcast", { event: "undo_action" }, ({ payload }) => {
          if (payload?.elementId) {
            const el = elementsRef.current.find((e) => e.id === payload.elementId);
            if (canApplyRemoteUndoRedo(el, payload) && el) {
              el.isDeleted = true;
              redrawAllElements();
            }
          }
        })
        .on("broadcast", { event: "redo_action" }, ({ payload }) => {
          if (payload?.elementId) {
            const el = elementsRef.current.find((e) => e.id === payload.elementId);
            if (canApplyRemoteUndoRedo(el, payload) && el) {
              el.isDeleted = false;
              redrawAllElements();
            }
          }
        })
        .on("broadcast", { event: "clear_board" }, ({ payload }) => {
          if (!canApplyRemoteClear(room.owner, payload)) return;
          softClearElements(elementsRef.current, true, room.owner);
          legacyImageRef.current = null;
          const canvas = canvasRef.current;
          if (canvas) {
            const ctx = canvas.getContext("2d");
            ctx?.clearRect(0, 0, canvas.width, canvas.height);
          }
          updateUndoRedoState();
        })
        .subscribe((status) => {
          if (status === "SUBSCRIBED") {
            setSyncStatus("connected");
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            setSyncStatus("offline");
          }
        });
    }

    // 2. Browser BroadcastChannel (Syncs multi-tabs on same browser immediately)
    if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel(`collabboard_${room.id}`);
      localBroadcastRef.current = bc;

      bc.onmessage = (event) => {
        const data = event.data;
        if (!data) return;

        if (data.type === "cursor" && data.payload?.userId !== currentUserId) {
          setPeerCursors((prev) => {
            const updated = new Map(prev);
            updated.set(data.payload.userId, {
              ...data.payload,
              lastActive: Date.now(),
            });
            return updated;
          });
        } else if (data.type === "new_element" && data.payload?.element) {
          const el = data.payload.element as DrawingElement;
          if (!elementsRef.current.some((e) => e.id === el.id)) {
            elementsRef.current.push(el);
            const canvas = canvasRef.current;
            const ctx = canvas?.getContext("2d");
            if (ctx) {
              drawElement(ctx, el, dprRef.current);
            }
            updateUndoRedoState();
          }
        } else if (data.type === "undo_action" && data.payload?.elementId) {
          const el = elementsRef.current.find((e) => e.id === data.payload.elementId);
          if (canApplyRemoteUndoRedo(el, data.payload) && el) {
            el.isDeleted = true;
            redrawAllElements();
          }
        } else if (data.type === "redo_action" && data.payload?.elementId) {
          const el = elementsRef.current.find((e) => e.id === data.payload.elementId);
          if (canApplyRemoteUndoRedo(el, data.payload) && el) {
            el.isDeleted = false;
            redrawAllElements();
          }
        } else if (data.type === "clear_board") {
          if (!canApplyRemoteClear(room.owner, data.payload)) return;
          softClearElements(elementsRef.current, true, room.owner);
          legacyImageRef.current = null;
          const canvas = canvasRef.current;
          if (canvas) {
            const ctx = canvas.getContext("2d");
            ctx?.clearRect(0, 0, canvas.width, canvas.height);
          }
          updateUndoRedoState();
        }
      };
    }

    // Periodic cleanup of stale peer cursors
    const cleanupInterval = setInterval(() => {
      const now = Date.now();
      setPeerCursors((prev) => {
        let changed = false;
        const updated = new Map(prev);
        for (const [id, cursor] of updated.entries()) {
          if (now - cursor.lastActive > 4000) {
            updated.delete(id);
            changed = true;
          }
        }
        return changed ? updated : prev;
      });
    }, 2000);

    return () => {
      clearInterval(cleanupInterval);
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
      if (localBroadcastRef.current) {
        localBroadcastRef.current.close();
        localBroadcastRef.current = null;
      }
    };
  }, [room.id, room.owner, currentUserId, drawElement, redrawAllElements, updateUndoRedoState]);

  // Load initial canvas snapshot (handles both JSON vector array and safe legacy bitmap data URI)
  useEffect(() => {
    if (!room.drawing) return;

    if (room.drawing.startsWith("[")) {
      try {
        const parsed = JSON.parse(room.drawing);
        if (Array.isArray(parsed)) {
          legacyImageRef.current = null;
          elementsRef.current = parsed;
          redrawAllElements();
          return;
        }
      } catch {
        // Fall through to strict legacy data URI validation
      }
    }

    // Reject external URLs / SVG / non-image payloads (M-1)
    if (!isSafeLegacyDrawingImage(room.drawing)) {
      return;
    }

    let isCancelled = false;
    const img = new Image();
    img.onload = () => {
      if (isCancelled) return;
      legacyImageRef.current = img;
      redrawAllElements();
    };
    img.src = room.drawing.trim();

    return () => {
      isCancelled = true;
    };
  }, [room.drawing, redrawAllElements]);

  // Adjust canvas size to parent container with devicePixelRatio scaling
  useEffect(() => {
    const updateSize = () => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      const previewCanvas = previewCanvasRef.current;
      if (!container || !canvas || !previewCanvas) return;

      const dpr = window.devicePixelRatio || 1;
      dprRef.current = dpr;

      const logicalWidth = Math.max(container.clientWidth, 2400);
      const logicalHeight = Math.max(container.clientHeight, 1800);

      const targetPhysicalWidth = Math.floor(logicalWidth * dpr);
      const targetPhysicalHeight = Math.floor(logicalHeight * dpr);

      if (canvas.width !== targetPhysicalWidth || canvas.height !== targetPhysicalHeight) {
        canvas.width = targetPhysicalWidth;
        canvas.height = targetPhysicalHeight;
        canvas.style.width = `${logicalWidth}px`;
        canvas.style.height = `${logicalHeight}px`;

        previewCanvas.width = targetPhysicalWidth;
        previewCanvas.height = targetPhysicalHeight;
        previewCanvas.style.width = `${logicalWidth}px`;
        previewCanvas.style.height = `${logicalHeight}px`;

        redrawAllElements();
      }
    };

    updateSize();
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, [redrawAllElements]);

  // Throttled broadcast of mouse position (~20 Hz max, skips sub-1.5px jitter)
  const broadcastCursor = useCallback(
    (canvasX: number, canvasY: number) => {
      if (!shouldBroadcastCursor(lastCursorSentRef.current, canvasX, canvasY, Date.now())) {
        return;
      }

      const payload = {
        userId: currentUserId,
        userName: currentUserName,
        userColor: currentUserColor,
        x: canvasX,
        y: canvasY,
      };

      channelRef.current?.send({
        type: "broadcast",
        event: "cursor",
        payload,
      });

      localBroadcastRef.current?.postMessage({
        type: "cursor",
        payload,
      });
    },
    [currentUserId, currentUserName, currentUserColor]
  );

  // Broadcast new drawing element
  const broadcastElement = useCallback((element: DrawingElement) => {
    const payload = { element };
    channelRef.current?.send({
      type: "broadcast",
      event: "new_element",
      payload,
    });

    localBroadcastRef.current?.postMessage({
      type: "new_element",
      payload,
    });
  }, []);

  // Pointer Interaction Handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      !isCanvasPointerTarget(e.target, {
        container: containerRef.current,
        canvas: canvasRef.current,
        previewCanvas: previewCanvasRef.current,
      })
    ) {
      return;
    }

    const isPanMode = drawingPen.tool === "select" || e.button === 1 || isSpacePressed.current;

    if (drawingPen.tool === "text" && !isPanMode) {
      const { x, y } = getCanvasCoords(e.clientX, e.clientY);
      const container = containerRef.current;
      const rect = container
        ? container.getBoundingClientRect()
        : { left: 0, top: 0, width: 1024, height: 768 };
      const pos = getRelativeTextBoxPosition(e.clientX, e.clientY, rect);
      setTextInput({
        visible: true,
        x: pos.x,
        y: pos.y,
        canvasX: x,
        canvasY: y,
        value: "",
      });
      return;
    }

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore synthetic events that cannot be captured
    }

    if (isPanMode) {
      isPanningRef.current = true;
      setIsPanning(true);
      lastPanPoint.current = { x: e.clientX, y: e.clientY };
      return;
    }

    const { x, y } = getCanvasCoords(e.clientX, e.clientY);
    isDrawing.current = true;
    strokePoints.current = [{ x, y }];
    shapeStart.current = { x, y };

    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;

    if (drawingPen.tool === "pen" || drawingPen.tool === "highlighter" || drawingPen.tool === "eraser") {
      ctx.save();
      hasActiveCtxSaveRef.current = true;
      ctx.scale(dprRef.current, dprRef.current);
      ctx.beginPath();
      ctx.moveTo(x, y);

      if (drawingPen.tool === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.lineWidth = drawingPen.size * 2;
      } else if (drawingPen.tool === "highlighter") {
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 0.35;
        ctx.strokeStyle = drawingPen.color;
        ctx.lineWidth = drawingPen.size * 2.5;
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = drawingPen.color;
        ctx.lineWidth = drawingPen.size;
      }
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const { x, y } = getCanvasCoords(e.clientX, e.clientY);
    broadcastCursor(x, y);

    if (isPanningRef.current) {
      const dx = e.clientX - lastPanPoint.current.x;
      const dy = e.clientY - lastPanPoint.current.y;
      setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
      lastPanPoint.current = { x: e.clientX, y: e.clientY };
      return;
    }

    if (!isDrawing.current) return;

    const tool = drawingPen.tool;

    if (tool === "pen" || tool === "highlighter" || tool === "eraser") {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!ctx) return;

      strokePoints.current.push({ x, y });
      ctx.lineTo(x, y);
      ctx.stroke();
    } else if (tool === "rectangle" || tool === "circle" || tool === "line" || tool === "arrow") {
      // Shape preview on preview canvas
      const previewCanvas = previewCanvasRef.current;
      if (!previewCanvas) return;
      const pctx = previewCanvas.getContext("2d");
      if (!pctx) return;

      const dpr = dprRef.current;
      pctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
      pctx.save();
      pctx.scale(dpr, dpr);
      pctx.strokeStyle = drawingPen.color;
      pctx.lineWidth = drawingPen.size;
      pctx.lineCap = "round";
      pctx.lineJoin = "round";

      const start = shapeStart.current || { x, y };

      if (tool === "rectangle") {
        pctx.strokeRect(start.x, start.y, x - start.x, y - start.y);
      } else if (tool === "circle") {
        pctx.beginPath();
        const rx = Math.abs(x - start.x) / 2;
        const ry = Math.abs(y - start.y) / 2;
        const cx = Math.min(start.x, x) + rx;
        const cy = Math.min(start.y, y) + ry;
        pctx.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI);
        pctx.stroke();
      } else if (tool === "line") {
        pctx.beginPath();
        pctx.moveTo(start.x, start.y);
        pctx.lineTo(x, y);
        pctx.stroke();
      } else if (tool === "arrow") {
        const headLength = 15;
        const angle = Math.atan2(y - start.y, x - start.x);
        pctx.beginPath();
        pctx.moveTo(start.x, start.y);
        pctx.lineTo(x, y);
        pctx.lineTo(
          x - headLength * Math.cos(angle - Math.PI / 6),
          y - headLength * Math.sin(angle - Math.PI / 6)
        );
        pctx.moveTo(x, y);
        pctx.lineTo(
          x - headLength * Math.cos(angle + Math.PI / 6),
          y - headLength * Math.sin(angle + Math.PI / 6)
        );
        pctx.stroke();
      }
      pctx.restore();
    }
  };

  const finalizePointerInteraction = useCallback(
    (clientX: number, clientY: number) => {
      if (isPanningRef.current) {
        isPanningRef.current = false;
        setIsPanning(false);
        return;
      }

      if (!isDrawing.current) return;
      isDrawing.current = false;

      const { x, y } = getCanvasCoords(clientX, clientY);
      const tool = drawingPen.tool;
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (hasActiveCtxSaveRef.current) {
        ctx?.restore();
        hasActiveCtxSaveRef.current = false;
      }

      const elementId = `stroke_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      let newElement: DrawingElement | null = null;

      if (tool === "pen" || tool === "highlighter" || tool === "eraser") {
        newElement = {
          id: elementId,
          authorId: currentUserId,
          authorName: currentUserName,
          tool,
          color: drawingPen.color,
          size: drawingPen.size,
          points: [...strokePoints.current],
          createdAt: Date.now(),
        };
        strokePoints.current = [];
      } else if (tool === "rectangle" || tool === "circle" || tool === "line" || tool === "arrow") {
        const previewCanvas = previewCanvasRef.current;
        if (previewCanvas) {
          const pctx = previewCanvas.getContext("2d");
          pctx?.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
        }

        const start = shapeStart.current || { x, y };
        newElement = {
          id: elementId,
          authorId: currentUserId,
          authorName: currentUserName,
          tool,
          color: drawingPen.color,
          size: drawingPen.size,
          startX: start.x,
          startY: start.y,
          endX: x,
          endY: y,
          createdAt: Date.now(),
        };
        shapeStart.current = null;
      }

      if (newElement) {
        elementsRef.current.push(newElement);
        undoOrderRef.current.push({ kind: "element" });
        redoStackRef.current = []; // Reset redo stack on new action
        broadcastElement(newElement);
        updateUndoRedoState();
        scheduleAutosave();
        redrawAllElements();
      }
    },
    [
      getCanvasCoords,
      drawingPen,
      currentUserId,
      currentUserName,
      broadcastElement,
      updateUndoRedoState,
      scheduleAutosave,
      redrawAllElements,
    ]
  );

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore release failure on uncaptured pointer
    }
    finalizePointerInteraction(e.clientX, e.clientY);
  };

  // Fallback cleanup if pointer leaves window or window loses focus while drawing/panning (B-10)
  useEffect(() => {
    const handleWindowPointerUp = (e: PointerEvent) => {
      if (isDrawing.current || isPanningRef.current) {
        finalizePointerInteraction(e.clientX, e.clientY);
      }
    };
    const handleWindowBlur = () => {
      isSpacePressed.current = false;
      if (isPanningRef.current) {
        isPanningRef.current = false;
        setIsPanning(false);
      }
      if (isDrawing.current) {
        isDrawing.current = false;
        if (hasActiveCtxSaveRef.current) {
          canvasRef.current?.getContext("2d")?.restore();
          hasActiveCtxSaveRef.current = false;
        }
        const previewCanvas = previewCanvasRef.current;
        if (previewCanvas) {
          previewCanvas.getContext("2d")?.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
        }
        strokePoints.current = [];
        shapeStart.current = null;
      }
    };

    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [finalizePointerInteraction]);

  // Native non-passive wheel listener so Ctrl/Meta+Scroll prevents browser zoom (B-9)
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.05 : 0.95;
        setZoom((z) => Math.min(Math.max(z * factor, 0.4), 3));
      } else {
        setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
      }
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      container.removeEventListener("wheel", handleWheel);
    };
  }, []);

  // Commit text note as persistent element
  const handleCommitText = () => {
    if (!textInput.value.trim()) {
      setTextInput((prev) => ({ ...prev, visible: false, value: "" }));
      return;
    }

    const elementId = `text_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const newElement: DrawingElement = {
      id: elementId,
      authorId: currentUserId,
      authorName: currentUserName,
      tool: "text",
      color: drawingPen.color,
      size: drawingPen.size,
      startX: textInput.canvasX,
      startY: textInput.canvasY,
      text: textInput.value.trim(),
      createdAt: Date.now(),
    };

    elementsRef.current.push(newElement);
    undoOrderRef.current.push({ kind: "element" });
    redoStackRef.current = [];
    broadcastElement(newElement);
    updateUndoRedoState();
    scheduleAutosave();
    redrawAllElements();
    setTextInput((prev) => ({ ...prev, visible: false, value: "" }));
  };

  // Keyboard shortcuts (Z/Y Undo/Redo, Spacebar Pan, V/P/H/E/R/O/A/L/T tools - B-8)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (isEditableKeyboardTarget(target)) {
        return;
      }

      const action = resolveCanvasShortcut({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });

      if (action.type === "space_pan") {
        e.preventDefault();
        isSpacePressed.current = true;
      } else if (action.type === "undo") {
        e.preventDefault();
        handleUndo();
      } else if (action.type === "redo") {
        e.preventDefault();
        handleRedo();
      } else if (action.type === "tool") {
        setDrawingPen((p) => ({ ...p, tool: action.tool }));
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        isSpacePressed.current = false;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [handleUndo, handleRedo, setDrawingPen]);

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden select-none touch-none bg-slate-50 ${
        drawingPen.tool === "select" || isPanning ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair"
      }`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      {/* Paper Dotted Grid Pattern Background */}
      <div
        className="pointer-events-none absolute inset-0 bg-[#fffefb]"
        style={{
          backgroundImage: `radial-gradient(#e6e3dc ${Math.max(1, 1.2 * Math.min(zoom, 1.5))}px, transparent ${Math.max(1, 1.2 * Math.min(zoom, 1.5))}px)`,
          backgroundSize: `${24 * zoom}px ${24 * zoom}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      />

      {/* Transformed Canvas Container (no transition-transform to eliminate pan/zoom lag) */}
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        }}
      >
        <canvas ref={canvasRef} className="absolute top-0 left-0 bg-transparent" />
        <canvas
          ref={previewCanvasRef}
          className="absolute top-0 left-0 pointer-events-none bg-transparent"
        />
      </div>

      {/* Live Peer Cursors (unscaled viewport overlay so cursors stay crisp at any zoom) */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden z-30">
        {Array.from(peerCursors.values()).map((peer) => {
          const screenPos = canvasToScreenCoords(peer.x, peer.y, pan, zoom);
          return (
            <div
              key={peer.userId}
              className="pointer-events-none absolute top-0 left-0 transition-transform duration-75 ease-out"
              style={{
                transform: `translate(${screenPos.x}px, ${screenPos.y}px)`,
              }}
            >
              <svg
                className="h-5 w-5 drop-shadow-sm"
                viewBox="0 0 24 24"
                fill={peer.userColor}
                stroke="#ffffff"
                strokeWidth="1.5"
              >
                <path d="M5.5 3.21V20.8c0 .45.54.67.85.35l4.86-4.86a.5.5 0 0 1 .35-.15h6.87a.5.5 0 0 0 .35-.85L6.35 2.86a.5.5 0 0 0-.85.35z" />
              </svg>

              <div
                className="ml-4 -mt-2 inline-flex items-center rounded-md px-2 py-0.5 text-[10px] font-bold text-white shadow-xs whitespace-nowrap"
                style={{ backgroundColor: peer.userColor }}
              >
                {peer.userName}
              </div>
            </div>
          );
        })}
      </div>

      {/* Inline Text Box for Text Tool (stops pointer propagation - B-6) */}
      {textInput.visible && (
        <div
          className="absolute z-50 rounded-xl bg-white p-2.5 shadow-paper-modal border border-[#e8e5df]"
          style={{
            left: `${textInput.x}px`,
            top: `${textInput.y}px`,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
        >
          <textarea
            autoFocus
            rows={2}
            value={textInput.value}
            onChange={(e) => setTextInput((prev) => ({ ...prev, value: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleCommitText();
              } else if (e.key === "Escape") {
                setTextInput((prev) => ({ ...prev, visible: false, value: "" }));
              }
            }}
            placeholder="Type note (Enter to place)..."
            className="w-52 resize-none rounded-lg border border-[#e8e5df] bg-[#faf8f3] p-2 text-xs text-[#171717] focus:bg-white focus:border-[#171717] focus:outline-hidden transition-colors"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setTextInput((prev) => ({ ...prev, visible: false, value: "" }))}
              className="rounded-md px-2 py-1 text-[10px] text-[#77736d] hover:bg-[#faf8f3]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleCommitText}
              className="rounded-md bg-[#171717] px-2.5 py-1 text-[10px] font-semibold text-[#fffefb] hover:bg-[#2b2b2b]"
            >
              Place Note
            </button>
          </div>
        </div>
      )}

      {/* Floating Bottom Toolbar (stop propagation so pointer capture never steals clicks - B-10) */}
      <div
        className="absolute bottom-5 left-1/2 -translate-x-1/2 z-40 max-w-full px-2"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
      >
        <DrawingMenu
          drawingPen={drawingPen}
          setDrawingPen={setDrawingPen}
          onUndo={handleUndo}
          onRedo={handleRedo}
          canUndo={canUndo}
          canRedo={canRedo}
          onClearCanvas={handleClearCanvas}
          onExportImage={handleExportImage}
          zoom={zoom}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onResetZoom={handleResetZoom}
        />
      </div>

      {/* Real-time Connection & Sync Status Indicator */}
      <div className="pointer-events-none absolute bottom-4 left-4 z-30 hidden sm:flex items-center gap-2 rounded-xl bg-white/95 px-3 py-1.5 text-[11px] font-medium text-[#77736d] backdrop-blur-xs border border-[#e8e5df] shadow-paper">
        {syncStatus === "connected" ? (
          <>
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#10b981] opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-[#10b981]" />
            </span>
            <span className="font-semibold text-[#1e6b36]">Live Collaboration Synced</span>
          </>
        ) : syncStatus === "connecting" ? (
          <>
            <span className="h-2 w-2 rounded-full bg-[#d97706] animate-pulse" />
            <span className="text-[#8a6b08]">Reconnecting to studio...</span>
          </>
        ) : (
          <>
            <span className="h-2 w-2 rounded-full bg-[#d95b35]" />
            <span className="text-[#9c3e1e] font-semibold">Offline Mode (Local Sync)</span>
          </>
        )}
        <span className="text-[#e8e5df]">•</span>
        <span className="font-mono text-[#171717]">{Math.round(zoom * 100)}%</span>
        {saveFailed && (
          <>
            <span className="text-[#e8e5df]">•</span>
            <span role="alert" className="text-[#9c3e1e] font-semibold">
              Save failed
            </span>
            <button
              type="button"
              onClick={() => void performAutosave()}
              className="pointer-events-auto rounded-md bg-[#fdf0e7] border border-[#fbd7c3] px-1.5 py-0.5 text-[10px] font-semibold text-[#9c3e1e] hover:bg-[#fae3d5] transition-colors cursor-pointer"
            >
              Retry
            </button>
          </>
        )}
      </div>
    </div>
  );
}
