import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

function loadBatch4Helpers() {
  const filePath = path.join(process.cwd(), "src/lib/batch4Helpers.ts");
  const source = fs.readFileSync(filePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      strict: true,
    },
  });

  const mod = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(exports, module, require) { ${outputText}\n})`,
    { filename: filePath }
  );
  fn(mod.exports, mod, () => {
    throw new Error("batch4Helpers.ts must stay pure with no runtime imports");
  });
  return mod.exports;
}

const helpers = loadBatch4Helpers();
const readSrc = (relPath) => fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("P1 Batch 4: WhiteBoard security & functional tests", () => {
  describe("M-1: Legacy drawing image URL validation", () => {
    test("allows only valid base64 PNG/JPEG/WebP data URIs and rejects unsafe or malformed payloads", () => {
      // Valid PNG, JPEG, WebP (including valid ASCII line-wrapped base64)
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,iVBORw0KGgo="), true);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/jpeg;base64,/9j/4AAQ"), true);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/webp;base64,UklGRh=="), true);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,iVBO\nRw0K\r\nGgo="), true);

      // Unsafe origins / MIME types
      assert.equal(helpers.isSafeLegacyDrawingImage("https://evil.example/pixel.png"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("http://evil.example/pixel.png"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/svg+xml;base64,PHN2Zz4="), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:text/html;base64,PGgxPkhpPC9oMT4="), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("javascript:alert(1)"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage(""), false);
      assert.equal(helpers.isSafeLegacyDrawingImage(null), false);

      // Empty, whitespace-only, invalid length, mid-string padding, invalid chars
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,   \t\n "), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,abc"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,ab=c"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,a=b=c="), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,AAAA=BBB"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,AAAA===="), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,AA$A"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,AA_A"), false);
      assert.equal(helpers.isSafeLegacyDrawingImage("data:image/png;base64,AA\u00a0A"), false);
    });
  });

  describe("B-10: Canvas pointer target guard (DrawingMenu capture isolation)", () => {
    test("allows drawing/capture only on container, canvas, and previewCanvas targets", () => {
      const container = { name: "container" };
      const canvas = { name: "canvas" };
      const previewCanvas = { name: "previewCanvas" };
      const toolbarButton = { name: "toolbarButton" };
      const colorInput = { name: "colorInput" };
      const textPopupButton = { name: "textPopupButton" };
      const surfaces = { container, canvas, previewCanvas };

      assert.equal(helpers.isCanvasPointerTarget(container, surfaces), true);
      assert.equal(helpers.isCanvasPointerTarget(canvas, surfaces), true);
      assert.equal(helpers.isCanvasPointerTarget(previewCanvas, surfaces), true);

      assert.equal(helpers.isCanvasPointerTarget(toolbarButton, surfaces), false);
      assert.equal(helpers.isCanvasPointerTarget(colorInput, surfaces), false);
      assert.equal(helpers.isCanvasPointerTarget(textPopupButton, surfaces), false);
      assert.equal(helpers.isCanvasPointerTarget(null, surfaces), false);
      assert.equal(helpers.isCanvasPointerTarget(undefined, surfaces), false);
    });
  });

  describe("M-5: Remote broadcast authorization checks", () => {
    test("undo/redo requires matching non-empty payload.authorId === element.authorId", () => {
      const el = { authorId: "alice" };
      assert.equal(helpers.canApplyRemoteUndoRedo(el, { elementId: "1", authorId: "alice" }), true);
      assert.equal(helpers.canApplyRemoteUndoRedo(el, { elementId: "1", authorId: "bob" }), false);
      assert.equal(helpers.canApplyRemoteUndoRedo(el, { elementId: "1" }), false);
      assert.equal(helpers.canApplyRemoteUndoRedo(el, { elementId: "1", authorId: "" }), false);
      assert.equal(helpers.canApplyRemoteUndoRedo(null, { elementId: "1", authorId: "alice" }), false);
    });

    test("remote clear_board allows only room owner or system demo rooms", () => {
      assert.equal(helpers.canApplyRemoteClear("owner-1", { authorId: "owner-1" }), true);
      assert.equal(helpers.canApplyRemoteClear("owner-1", { authorId: "attacker" }), false);
      assert.equal(helpers.canApplyRemoteClear("owner-1", {}), false);
      assert.equal(helpers.canApplyRemoteClear("system", { authorId: "guest_abc" }), true);
      assert.equal(helpers.canApplyRemoteClear("system", { authorId: "" }), false);

      assert.equal(helpers.canClearAllBoardElements("owner-1", "owner-1"), true);
      assert.equal(helpers.canClearAllBoardElements("owner-1", "guest_1"), false);
      assert.equal(helpers.canClearAllBoardElements("system", "guest_1"), true);
    });
  });

  describe("B-3 & B-4: Stable fallback ID & initial sync status", () => {
    test("createFallbackUserId generates guest_<16hex> IDs without Math.random", () => {
      const id1 = helpers.createFallbackUserId();
      const id2 = helpers.createFallbackUserId();
      assert.match(id1, /^guest_[0-9a-f]{16}$/);
      assert.match(id2, /^guest_[0-9a-f]{16}$/);
      assert.notEqual(id1, id2);
    });

    test("getInitialSyncStatus reports offline when Supabase is unconfigured or roomId is empty", () => {
      assert.equal(helpers.getInitialSyncStatus(true, "room-1"), "connecting");
      assert.equal(helpers.getInitialSyncStatus(false, "room-1"), "offline");
      assert.equal(helpers.getInitialSyncStatus(true, ""), "offline");
    });
  });

  describe("B-6 & B-7: Container-relative text popup & multi-line text rendering", () => {
    test("getRelativeTextBoxPosition subtracts container offset and clamps inside bounds", () => {
      const rect = { left: 0, top: 60, width: 800, height: 600 };
      assert.deepEqual(
        helpers.getRelativeTextBoxPosition(200, 260, rect),
        { x: 200, y: 200 }
      );
      // Clamps top-left edge
      assert.deepEqual(
        helpers.getRelativeTextBoxPosition(-20, 40, rect),
        { x: 8, y: 8 }
      );
      // Clamps bottom-right edge so popup stays visible
      assert.deepEqual(
        helpers.getRelativeTextBoxPosition(900, 700, rect),
        { x: 800 - 236, y: 600 - 110 }
      );
    });

    test("drawMultilineText splits LF/CRLF and offsets each line by lineHeight", () => {
      const calls = [];
      const mockCtx = {
        fillText: (text, x, y) => calls.push({ text, x, y }),
      };
      helpers.drawMultilineText(mockCtx, "Line 1\nLine 2\r\nLine 3", 10, 50, 20);
      assert.deepEqual(calls, [
        { text: "Line 1", x: 10, y: 50 },
        { text: "Line 2", x: 10, y: 70 },
        { text: "Line 3", x: 10, y: 90 },
      ]);
    });
  });

  describe("B-8: Keyboard shortcuts & modifier/target guards", () => {
    const base = { key: "", code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };

    test("supports L for straight line and preserves browser Ctrl/Meta/Alt shortcuts", () => {
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "l" }), { type: "tool", tool: "line" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "L" }), { type: "tool", tool: "line" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "v" }), { type: "tool", tool: "select" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: " ", code: "Space" }), { type: "space_pan" });

      // Undo/redo modifiers still work
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "z", ctrlKey: true }), { type: "undo" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "z", ctrlKey: true, shiftKey: true }), { type: "redo" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "z", metaKey: true }), { type: "undo" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "y", ctrlKey: true }), { type: "redo" });

      // Browser shortcuts must NOT switch canvas tools
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "p", ctrlKey: true }), { type: "none" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "r", ctrlKey: true }), { type: "none" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "a", metaKey: true }), { type: "none" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "t", ctrlKey: true }), { type: "none" });
      assert.deepEqual(helpers.resolveCanvasShortcut({ ...base, key: "l", altKey: true }), { type: "none" });
    });

    test("isEditableKeyboardTarget ignores input, textarea, select, and contentEditable", () => {
      assert.equal(helpers.isEditableKeyboardTarget({ tagName: "INPUT" }), true);
      assert.equal(helpers.isEditableKeyboardTarget({ tagName: "textarea" }), true);
      assert.equal(helpers.isEditableKeyboardTarget({ tagName: "SELECT" }), true);
      assert.equal(helpers.isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: true }), true);
      assert.equal(helpers.isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: false }), false);
      assert.equal(helpers.isEditableKeyboardTarget(null), false);
    });
  });

  describe("B-11: Soft-clear undo & pending autosave flush", () => {
    test("softClearElements respects ownership and restoreClearedElements reverses clear", () => {
      const elements = [
        { id: "e1", authorId: "alice", tool: "pen", color: "#171717", size: 2, createdAt: 1 },
        { id: "e2", authorId: "bob", tool: "pen", color: "#2563eb", size: 2, createdAt: 2 },
        { id: "e3", authorId: "alice", tool: "line", color: "#d95b35", size: 4, isDeleted: true, createdAt: 3 },
      ];

      // Non-owner clear deletes only own active elements
      const ownCleared = helpers.softClearElements(elements, false, "alice");
      assert.deepEqual(ownCleared, ["e1"]);
      assert.equal(elements[0].isDeleted, true);
      assert.equal(elements[1].isDeleted, undefined);

      // Restore reverses soft-deleted batch cleanly
      const restored = helpers.restoreClearedElements(elements, ownCleared);
      assert.deepEqual(restored.map((e) => e.id), ["e1"]);
      assert.equal(elements[0].isDeleted, false);

      // Owner clear-all deletes all active elements (skips already-deleted e3)
      const allCleared = helpers.softClearElements(elements, true, "owner");
      assert.deepEqual(allCleared, ["e1", "e2"]);
      assert.equal(elements.filter((e) => !e.isDeleted).length, 0);
    });

    test("flushPendingAutosave persists only non-deleted elements when dirty", async () => {
      let savedArgs = null;
      const elements = [
        { id: "e1", authorId: "a", tool: "pen", color: "#000000", size: 2, createdAt: 1 },
        { id: "e2", authorId: "a", tool: "pen", color: "#000000", size: 2, isDeleted: true, createdAt: 2 },
      ];

      const skipped = await helpers.flushPendingAutosave({
        isDirty: false,
        elements,
        roomId: "room-1",
        userId: "a",
        saveDrawing: async () => {
          savedArgs = "should-not-run";
          return true;
        },
      });
      assert.equal(skipped, false);
      assert.equal(savedArgs, null);

      const flushed = await helpers.flushPendingAutosave({
        isDirty: true,
        elements,
        roomId: "room-1",
        userId: "a",
        accessTicket: "tkt-1",
        saveDrawing: async (roomId, payload, userId, ticket) => {
          savedArgs = { roomId, payload: JSON.parse(payload), userId, ticket };
          return true;
        },
      });
      assert.equal(flushed, true);
      assert.equal(savedArgs.roomId, "room-1");
      assert.equal(savedArgs.userId, "a");
      assert.equal(savedArgs.ticket, "tkt-1");
      assert.deepEqual(savedArgs.payload.map((e) => e.id), ["e1"]);
    });
  });

  describe("Production wiring & canvas hygiene guards", () => {
    test("WhiteBoard wires batch4Helpers, native non-passive wheel, pointer capture, and removes non-null assertions", () => {
      const src = readSrc("src/components/drawing-room/WhiteBoard.tsx");
      assert.match(src, /from "@\/lib\/batch4Helpers"/);
      assert.match(src, /const \[fallbackUserId\] = useState<string>\(\(\) => createFallbackUserId\(\)\)/);
      assert.ok(!src.includes("canvas!.width"), "Must not use non-null assertion on canvas");
      assert.ok(!src.includes("previewCanvas!.width"), "Must not use non-null assertion on previewCanvas");
      assert.match(src, /addEventListener\("wheel", handleWheel, \{ passive: false \}\)/);
      assert.match(src, /setPointerCapture/);
      assert.match(src, /onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/);
      assert.match(src, /el\.points\.length === 1/);
      assert.match(src, /isSafeLegacyDrawingImage/);
      assert.match(src, /isCanvasPointerTarget/);
      assert.match(src, /canApplyRemoteUndoRedo/);
      assert.match(src, /canApplyRemoteClear/);

      // Ensure handlePointerDown guards target BEFORE calling setPointerCapture
      const targetGuardIdx = src.indexOf("isCanvasPointerTarget(");
      const captureIdx = src.indexOf("setPointerCapture");
      assert.ok(targetGuardIdx > 0 && captureIdx > targetGuardIdx, "Target guard must run before setPointerCapture");

      // Ensure Floating Bottom Toolbar wrapper stops pointerdown & pointerup propagation
      const menuWrapperIdx = src.indexOf("Floating Bottom Toolbar");
      const menuWrapperBlock = src.slice(menuWrapperIdx, src.indexOf("<DrawingMenu", menuWrapperIdx));
      assert.match(menuWrapperBlock, /onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/);
      assert.match(menuWrapperBlock, /onPointerUp=\{\(e\) => e\.stopPropagation\(\)\}/);
    });
  });
});
