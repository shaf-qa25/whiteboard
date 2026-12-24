import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

function loadTsModule(relPath, customRequire) {
  const filePath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(filePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      strict: true,
    },
  });

  const mod = { exports: {} };
  const fn = vm.runInThisContext(
    `(function(exports, module, require) { ${outputText}\n})`,
    { filename: filePath }
  );
  fn(
    mod.exports,
    mod,
    customRequire ||
      (() => {
        throw new Error(`${relPath} must stay pure with no runtime imports`);
      })
  );
  return mod.exports;
}

const b3 = loadTsModule("src/lib/batch3Helpers.ts");
const b4 = loadTsModule("src/lib/batch4Helpers.ts");
const videoWrapperMod = loadTsModule("src/components/videos/VideoWrapper.tsx", (specifier) => {
  if (specifier === "react") {
    return {
      __esModule: true,
      default: { Fragment: "Fragment" },
      createContext: () => ({ Provider: "Provider" }),
      useCallback: (fn) => fn,
      useContext: () => null,
      useEffect: () => {},
      useState: (v) => [typeof v === "function" ? v() : v, () => {}],
      useRef: (v) => ({ current: v }),
    };
  }
  if (specifier === "react/jsx-runtime") {
    return { jsx: () => null, jsxs: () => null, Fragment: "Fragment" };
  }
  if (specifier === "@stream-io/video-react-sdk") {
    return { StreamCall: "StreamCall", StreamVideo: "StreamVideo", StreamVideoClient: class {} };
  }
  if (specifier === "@/services/user.service") {
    return { generateUserVideoToken: async () => ({ token: null, isConfigured: false }) };
  }
  if (specifier === "@/lib/batch3Helpers") return b3;
  if (specifier === "./Spinner") return { __esModule: true, default: "Spinner" };
  if (specifier === "lucide-react") return {};
  throw new Error(`Unexpected import in VideoWrapper test: ${specifier}`);
});
const readSrc = (relPath) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("P2 Batch 3 — Video Lifecycle & Recovery", () => {
  test("safelyDisposeStreamSession deduplicates concurrent and repeated disposal per call/client", async () => {
    let leaveCount = 0;
    let disconnectCount = 0;
    let releaseLeave;
    let releaseDisconnect;

    const call = {
      join: async () => {},
      leave: () =>
        new Promise((resolve) => {
          leaveCount += 1;
          releaseLeave = resolve;
        }),
    };
    const client = {
      call: () => call,
      disconnectUser: () =>
        new Promise((resolve) => {
          disconnectCount += 1;
          releaseDisconnect = resolve;
        }),
    };

    const p1 = b3.safelyDisposeStreamSession(call, client);
    const p2 = b3.safelyDisposeStreamSession(call, client);
    const p3 = b3.safelyDisposeStreamSession(null, client);

    releaseLeave();
    // Wait a microtask so disconnectUser begins
    await Promise.resolve();
    await Promise.resolve();
    releaseDisconnect();
    await Promise.all([p1, p2, p3]);

    // Subsequent disposal call after completion must also be a no-op
    await b3.safelyDisposeStreamSession(call, client);

    assert.equal(leaveCount, 1);
    assert.equal(disconnectCount, 1);
  });

  test("connectStreamVideoCall cancellation combined with external cleanup disposes exactly once", async () => {
    let cancelled = false;
    let leaveCount = 0;
    let disconnectCount = 0;
    let createdCall = null;
    let createdClient = null;

    const result = await b3.connectStreamVideoCall({
      apiKey: "pk_live_abc",
      user: { id: "u1", name: "Alice" },
      callId: "room-1",
      generateToken: async () => ({ token: "jwt-1", isConfigured: true }),
      createClient: () => {
        createdClient = {
          call: () => {
            createdCall = {
              join: async () => {
                // Simulate unmount during join
                cancelled = true;
              },
              leave: async () => {
                leaveCount += 1;
              },
            };
            return createdCall;
          },
          disconnectUser: async () => {
            disconnectCount += 1;
          },
        };
        return createdClient;
      },
      isCancelled: () => cancelled,
      onClientCreated: () => {},
      onCallCreated: () => {},
    });

    // Simulate React effect cleanup calling dispose on the same objects
    await b3.safelyDisposeStreamSession(createdCall, createdClient);

    assert.deepEqual(result, { status: "cancelled" });
    assert.equal(leaveCount, 1);
    assert.equal(disconnectCount, 1);
  });

  test("connectStreamVideoCall failed join plus external cleanup disposes exactly once", async () => {
    let leaveCount = 0;
    let disconnectCount = 0;
    let createdCall = null;
    let createdClient = null;

    const result = await b3.connectStreamVideoCall({
      apiKey: "pk_live_abc",
      user: { id: "u1", name: "Alice" },
      callId: "room-1",
      generateToken: async () => ({ token: "jwt-1", isConfigured: true }),
      createClient: () => {
        createdClient = {
          call: () => {
            createdCall = {
              join: async () => {
                throw new Error("network failure");
              },
              leave: async () => {
                leaveCount += 1;
              },
            };
            return createdCall;
          },
          disconnectUser: async () => {
            disconnectCount += 1;
          },
        };
        return createdClient;
      },
      isCancelled: () => false,
    });

    await b3.safelyDisposeStreamSession(createdCall, createdClient);

    assert.equal(result.status, "error");
    assert.equal(leaveCount, 1);
    assert.equal(disconnectCount, 1);
  });

  test("distinct Stream call/client pairs dispose independently", async () => {
    let leaves = 0;
    let disconnects = 0;
    const makePair = () => {
      const call = {
        join: async () => {},
        leave: async () => {
          leaves += 1;
        },
      };
      const client = {
        call: () => call,
        disconnectUser: async () => {
          disconnects += 1;
        },
      };
      return { call, client };
    };

    const a = makePair();
    const b = makePair();
    await b3.safelyDisposeStreamSession(a.call, a.client);
    await b3.safelyDisposeStreamSession(b.call, b.client);

    assert.equal(leaves, 2);
    assert.equal(disconnects, 2);
  });

  test("late getUserMedia resolution after leaving fallback stops tracks immediately", async () => {
    let allowed = true;
    const stoppedIds = [];
    const track = {
      kind: "video",
      id: "cam-late",
      stop() {
        stoppedIds.push(this.id);
      },
    };
    const fakeStream = {
      getTracks: () => [track],
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
    };

    const result = await b3.toggleLocalMediaKind({
      kind: "video",
      currentlyActive: false,
      currentStream: null,
      getUserMedia: async () => {
        // Transitioned to connected Stream session while awaiting permission
        allowed = false;
        return fakeStream;
      },
      createStream: () => fakeStream,
      isUnmounted: () => !allowed,
    });

    assert.deepEqual(result, { status: "cancelled" });
    assert.deepEqual(stoppedIds, ["cam-late"]);
  });

  test("rejoinVideoCall requests a fresh session token before rejoining and surfaces failures", async () => {
    let staleJoinCalled = false;
    let refreshCalls = 0;
    const staleCall = {
      join: async () => {
        staleJoinCalled = true;
      },
    };

    const okRes = await b3.rejoinVideoCall(staleCall, {
      requestFreshSession: async () => {
        refreshCalls += 1;
        return { ok: true, error: null };
      },
    });
    assert.deepEqual(okRes, { ok: true, error: null });
    assert.equal(refreshCalls, 1);
    assert.equal(staleJoinCalled, false);

    const errRes = await b3.rejoinVideoCall(staleCall, {
      requestFreshSession: async () => ({
        ok: false,
        error: "Unable to authorize video call.",
      }),
    });
    assert.deepEqual(errRes, {
      ok: false,
      error: "Unable to authorize video call.",
    });

    const throwRes = await b3.rejoinVideoCall(staleCall, {
      requestFreshSession: async () => {
        throw new Error("503 service unavailable");
      },
    });
    assert.equal(throwRes.ok, false);
    assert.match(throwRes.error, /refresh/i);
  });

  test("standalone rejoinVideoCall detects expired JWT errors clearly", async () => {
    assert.equal(b3.isLikelyAuthOrTokenError(new Error("JWT token expired")), true);
    assert.equal(b3.isLikelyAuthOrTokenError({ message: "401 Unauthorized" }), true);
    assert.equal(b3.isLikelyAuthOrTokenError(new Error("ICE connection failed")), false);

    const expiredRes = await b3.rejoinVideoCall({
      join: async () => {
        throw new Error("JWT expired");
      },
    });
    assert.equal(expiredRes.ok, false);
    assert.match(expiredRes.error, /token expired/i);
  });

  test("VideoWrapper and VideoLayout wire session-key rotation guard, fallback cleanup, B-17 resets, and reconnect context", () => {
    const wrapperSrc = readSrc("src/components/videos/VideoWrapper.tsx");
    const layoutSrc = readSrc("src/components/videos/VideoLayout.tsx");

    // Stale client prevented while rotating
    assert.match(wrapperSrc, /connectedSessionKey\s*===\s*currentSessionKey/);
    assert.match(wrapperSrc, /isSessionRotating/);
    // Fallback tracks stopped on transition to connected AND error
    assert.match(wrapperSrc, /applyVideoConnectionOutcome\(result,/);
    assert.match(wrapperSrc, /stopAndResetFallbackMedia/);
    assert.match(wrapperSrc, /!isFallbackAllowedRef\.current/);
    // Fallback <video> effect reattaches on mode and currentSessionKey rotation
    assert.match(wrapperSrc, /syncFallbackVideoElement\(videoRef\.current/);
    assert.match(wrapperSrc, /\[mode,\s*currentSessionKey,\s*fallbackCamActive,\s*localStream\]/);
    // B-17 Activity/mode state resets
    assert.match(wrapperSrc, /key=\{`\$\{call\.cid \|\| callId\}:\$\{connectedSessionKey\}`\}/);
    assert.match(wrapperSrc, /key=\{`fallback:\$\{currentSessionKey\}`\}/);
    assert.match(wrapperSrc, /key=\{`error:\$\{currentSessionKey\}`\}/);
    // Fresh JWT reconnect context wired into VideoLayout
    assert.match(wrapperSrc, /VideoReconnectContext\.Provider/);
    assert.match(layoutSrc, /useVideoReconnect/);
    assert.match(layoutSrc, /requestFreshSession/);
  });

  test("applyVideoConnectionOutcome stops camera and mic tracks on fallback -> error and connected transitions, but preserves fallback", () => {
    const camTrack = { kind: "video", stopped: false, stop() { this.stopped = true; } };
    const micTrack = { kind: "audio", stopped: false, stop() { this.stopped = true; } };
    let localStreamRef = { getTracks: () => [camTrack, micTrack] };
    let fallbackAllowed = true;
    let mode = "fallback";
    let errorMsg = null;
    let fallbackCamActive = true;
    let fallbackMicActive = true;
    let stopCalls = 0;

    const actions = {
      setFallbackAllowed: (allowed) => { fallbackAllowed = allowed; },
      stopAndResetFallbackMedia: () => {
        stopCalls += 1;
        if (localStreamRef) {
          b3.stopTracks(localStreamRef.getTracks());
          localStreamRef = null;
        }
        fallbackCamActive = false;
        fallbackMicActive = false;
      },
      onConnected: () => { mode = "connected"; },
      onFallback: () => { mode = "fallback"; },
      onError: (msg) => { mode = "error"; errorMsg = msg; },
    };

    // Staying in fallback must NOT stop active Camera Test tracks
    videoWrapperMod.applyVideoConnectionOutcome({ status: "fallback" }, actions);
    assert.equal(fallbackAllowed, true);
    assert.equal(mode, "fallback");
    assert.equal(stopCalls, 0);
    assert.equal(camTrack.stopped, false);
    assert.equal(micTrack.stopped, false);

    // Transitioning fallback -> error MUST stop both cam & mic and reset refs/state
    videoWrapperMod.applyVideoConnectionOutcome(
      { status: "error", message: "Unable to authorize video call." },
      actions
    );
    assert.equal(fallbackAllowed, false);
    assert.equal(mode, "error");
    assert.equal(errorMsg, "Unable to authorize video call.");
    assert.equal(stopCalls, 1);
    assert.equal(camTrack.stopped, true);
    assert.equal(micTrack.stopped, true);
    assert.equal(localStreamRef, null);
    assert.equal(fallbackCamActive, false);
    assert.equal(fallbackMicActive, false);

    // Safe when stream is already null / tracks already stopped
    videoWrapperMod.applyVideoConnectionOutcome(
      { status: "error", message: "Retry failed." },
      actions
    );
    assert.equal(stopCalls, 2);
    assert.equal(localStreamRef, null);

    // Transitioning fallback -> connected also stops tracks
    const cam2 = { kind: "video", stopped: false, stop() { this.stopped = true; } };
    const mic2 = { kind: "audio", stopped: false, stop() { this.stopped = true; } };
    localStreamRef = { getTracks: () => [cam2, mic2] };
    fallbackCamActive = true;
    fallbackMicActive = true;
    videoWrapperMod.applyVideoConnectionOutcome(
      { status: "connected", client: {}, call: {} },
      actions
    );
    assert.equal(mode, "connected");
    assert.equal(fallbackAllowed, false);
    assert.equal(cam2.stopped, true);
    assert.equal(mic2.stopped, true);
    assert.equal(localStreamRef, null);
    assert.equal(fallbackCamActive, false);
    assert.equal(fallbackMicActive, false);
  });

  test("syncFallbackVideoElement reattaches existing stream to remounted video element without stopping tracks", () => {
    const camTrack = { kind: "video", stopped: false, stop() { this.stopped = true; } };
    const micTrack = { kind: "audio", stopped: false, stop() { this.stopped = true; } };
    const stream = { getTracks: () => [camTrack, micTrack] };

    // Initial mount in fallback mode with camera active
    const firstVideoEl = { srcObject: null };
    const cleanupFirst = videoWrapperMod.syncFallbackVideoElement(firstVideoEl, {
      mode: "fallback",
      fallbackCamActive: true,
      localStream: stream,
    });
    assert.equal(firstVideoEl.srcObject, stream);

    // Session-key rotation unmounts first <video>; cleanup detaches srcObject WITHOUT stopping tracks
    cleanupFirst();
    assert.equal(firstVideoEl.srcObject, null);
    assert.equal(camTrack.stopped, false);
    assert.equal(micTrack.stopped, false);

    // Remounted <video> receives the exact same stream without restarting camera
    const remountedVideoEl = { srcObject: null };
    const cleanupSecond = videoWrapperMod.syncFallbackVideoElement(remountedVideoEl, {
      mode: "fallback",
      fallbackCamActive: true,
      localStream: stream,
    });
    assert.equal(remountedVideoEl.srcObject, stream);

    // Outside fallback mode or when camera off, srcObject stays cleared
    videoWrapperMod.syncFallbackVideoElement(remountedVideoEl, {
      mode: "error",
      fallbackCamActive: true,
      localStream: stream,
    });
    assert.equal(remountedVideoEl.srcObject, null);

    // Safe when video element is null
    const noopCleanup = videoWrapperMod.syncFallbackVideoElement(null, {
      mode: "fallback",
      fallbackCamActive: true,
      localStream: stream,
    });
    noopCleanup();
    cleanupSecond();
    assert.equal(camTrack.stopped, false);
    assert.equal(micTrack.stopped, false);
  });
});

describe("P2 Batch 3 — WhiteBoard Performance & Behavior", () => {
  test("shouldBroadcastCursor throttles to >= 50ms interval and filters sub-1.5px jitter", () => {
    const state = { lastSentAt: 0, lastX: 0, lastY: 0 };

    // First sample always sends
    assert.equal(b4.shouldBroadcastCursor(state, 100, 100, 1000), true);
    // Within 50ms window -> throttled
    assert.equal(b4.shouldBroadcastCursor(state, 150, 150, 1020), false);
    assert.equal(b4.shouldBroadcastCursor(state, 160, 160, 1049), false);
    // After 50ms but negligible movement (< 1.5px) -> skipped
    assert.equal(b4.shouldBroadcastCursor(state, 100.5, 100.5, 1060), false);
    // After 50ms with meaningful movement -> sent
    assert.equal(b4.shouldBroadcastCursor(state, 110, 105, 1060), true);
    assert.equal(state.lastSentAt, 1060);
    assert.equal(state.lastX, 110);
    assert.equal(state.lastY, 105);
    // Non-finite coords rejected
    assert.equal(b4.shouldBroadcastCursor(state, NaN, 50, 2000), false);
    assert.equal(b4.shouldBroadcastCursor(state, 50, Infinity, 2000), false);
  });

  test("canvasToScreenCoords keeps peer cursors aligned across 0.4x, 1.0x, and 3.0x zoom with pan", () => {
    const pan = { x: 120, y: -45 };
    for (const zoom of [0.4, 1, 1.75, 3]) {
      const screen = b4.canvasToScreenCoords(200, 150, pan, zoom);
      // Exact inverse of getCanvasCoords: (screen - pan) / zoom === canvas
      assert.ok(Math.abs((screen.x - pan.x) / zoom - 200) < 1e-9);
      assert.ok(Math.abs((screen.y - pan.y) / zoom - 150) < 1e-9);
    }
  });

  test("computeExportBounds tightly crops active elements, handles negative coords, and ignores deleted/eraser elements", () => {
    assert.equal(b4.computeExportBounds([], null), null);
    assert.equal(
      b4.computeExportBounds(
        [
          {
            id: "del",
            authorId: "u1",
            tool: "rectangle",
            color: "#000",
            size: 4,
            startX: 0,
            startY: 0,
            endX: 500,
            endY: 500,
            isDeleted: true,
            createdAt: 1,
          },
          {
            id: "er",
            authorId: "u1",
            tool: "eraser",
            color: "#000",
            size: 8,
            points: [{ x: 1200, y: 1200 }],
            createdAt: 2,
          },
        ],
        null
      ),
      null
    );

    const bounds = b4.computeExportBounds(
      [
        {
          id: "rect",
          authorId: "u1",
          tool: "rectangle",
          color: "#000",
          size: 4,
          startX: -50,
          startY: 100,
          endX: 150,
          endY: 220,
          createdAt: 1,
        },
        {
          id: "arrow",
          authorId: "u1",
          tool: "arrow",
          color: "#d95b35",
          size: 4,
          startX: 150,
          startY: 160,
          endX: 250,
          endY: 160,
          createdAt: 2,
        },
        {
          id: "far-eraser",
          authorId: "u1",
          tool: "eraser",
          color: "#000",
          size: 10,
          points: [{ x: 2000, y: 2000 }],
          createdAt: 3,
        },
      ],
      null,
      { dpr: 2, padding: 20, maxDimension: 4096 }
    );

    assert.ok(bounds !== null);
    assert.ok(bounds.x <= -70);
    assert.ok(bounds.y <= 78);
    // Arrow head (+15) + padding (+20) included, far eraser at 2000 excluded
    assert.ok(bounds.x + bounds.width >= 265);
    assert.ok(bounds.width < 500);
    assert.ok(bounds.height < 300);
    assert.equal(bounds.scale, 2);
    assert.equal(bounds.pixelWidth, Math.round(bounds.width * 2));
    assert.equal(bounds.pixelHeight, Math.round(bounds.height * 2));
  });

  test("computeExportBounds accounts for multiline text, highlighter width, legacy image, and maxDimension clamping", () => {
    const textBounds = b4.computeExportBounds(
      [
        {
          id: "txt",
          authorId: "u1",
          tool: "text",
          color: "#171717",
          size: 6,
          startX: 10,
          startY: 50,
          text: "Line one\nMuch longer second line",
          createdAt: 1,
        },
        {
          id: "hl",
          authorId: "u1",
          tool: "highlighter",
          color: "#fef08a",
          size: 10,
          points: [{ x: 0, y: 0 }],
          createdAt: 2,
        },
      ],
      { width: 800, height: 600 },
      {
        dpr: 1,
        padding: 16,
        measureTextWidth: (line) => line.length * 10,
      }
    );
    assert.ok(textBounds !== null);
    assert.ok(textBounds.x <= -16);
    assert.ok(textBounds.width >= 832);
    assert.ok(textBounds.height >= 632);

    // Extreme coordinates clamp safely to maxDimension
    const hugeBounds = b4.computeExportBounds(
      [
        {
          id: "huge",
          authorId: "u1",
          tool: "line",
          color: "#000",
          size: 2,
          startX: 0,
          startY: 0,
          endX: 20000,
          endY: 10000,
          createdAt: 1,
        },
      ],
      null,
      { dpr: 2, padding: 32, maxDimension: 4096 }
    );
    assert.ok(hugeBounds !== null);
    assert.ok(hugeBounds.pixelWidth <= 4096);
    assert.ok(hugeBounds.pixelHeight <= 4096);
    assert.ok(hugeBounds.scale < 1);
  });

  test("WhiteBoard wires cursor throttling, unscaled cursor overlay, cropped PNG export, zero transform lag, and blur cleanup", () => {
    const wbSrc = readSrc("src/components/drawing-room/WhiteBoard.tsx");

    // Throttled cursor broadcast
    assert.match(wbSrc, /shouldBroadcastCursor\(lastCursorSentRef\.current/);
    // No transition-transform on main canvas wrapper
    assert.doesNotMatch(
      wbSrc,
      /origin-top-left[^>]*transition-transform/
    );
    // Unscaled peer cursor overlay positioned via canvasToScreenCoords with transition-transform (not transition-all)
    assert.match(wbSrc, /canvasToScreenCoords\(peer\.x,\s*peer\.y,\s*pan,\s*zoom\)/);
    assert.doesNotMatch(wbSrc, /peerCursors[\s\S]{0,400}transition-all/);
    // Cropped export with intermediate buffer preserving eraser transparency on white bg
    assert.match(wbSrc, /computeExportBounds\(/);
    assert.match(wbSrc, /contentCanvas/);
    // Stale-closure fixes
    assert.match(wbSrc, /if \(isPanningRef\.current\)/);
    assert.match(wbSrc, /handleWindowBlur[\s\S]{0,200}isSpacePressed\.current = false/);
  });
});
