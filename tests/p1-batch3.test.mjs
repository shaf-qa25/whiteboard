import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

function loadBatch3Helpers() {
  const filePath = path.join(process.cwd(), "src/lib/batch3Helpers.ts");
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
    throw new Error("batch3Helpers.ts must stay pure with no runtime imports");
  });
  return mod.exports;
}

function makeTrack(kind, id) {
  return {
    kind,
    id,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
}

function makeStream(tracks) {
  return {
    tracks: [...tracks],
    getTracks() {
      return [...this.tracks];
    },
    getVideoTracks() {
      return this.tracks.filter((t) => t.kind === "video");
    },
    getAudioTracks() {
      return this.tracks.filter((t) => t.kind === "audio");
    },
  };
}

const helpers = loadBatch3Helpers();
const readSrc = (relPath) => fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("P1 Batch 3: VideoWrapper & VideoLayout behavioral tests", () => {
  describe("Stream API key & token outcome classification", () => {
    test("resolveStreamApiKey rejects missing, blank, and placeholder keys", () => {
      assert.equal(helpers.resolveStreamApiKey(undefined), null);
      assert.equal(helpers.resolveStreamApiKey(""), null);
      assert.equal(helpers.resolveStreamApiKey("   "), null);
      assert.equal(helpers.resolveStreamApiKey("your_placeholder_key"), null);
      assert.equal(helpers.resolveStreamApiKey("  pk_live_123  "), "pk_live_123");
    });

    test("shouldFallbackForVideoToken separates unconfigured fallback from auth/network errors", () => {
      assert.equal(
        helpers.shouldFallbackForVideoToken({ token: null, isConfigured: false }),
        "not_configured"
      );
      assert.equal(
        helpers.shouldFallbackForVideoToken({ token: null }),
        "token_error"
      );
      assert.equal(
        helpers.shouldFallbackForVideoToken({ token: "", isConfigured: true }),
        "token_error"
      );
      assert.equal(
        helpers.shouldFallbackForVideoToken({ token: "jwt-ok", isConfigured: true }),
        "connected"
      );
    });
  });

  describe("Stream connection lifecycle & unmount race handling (B-14)", () => {
    test("cancels cleanly after generateToken without creating a Stream client", async () => {
      let cancelled = false;
      let clientCreated = false;

      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice" },
        callId: "room-1",
        generateToken: async () => {
          cancelled = true;
          return { token: "jwt-1", isConfigured: true };
        },
        createClient: () => {
          clientCreated = true;
          throw new Error("Should not create client after cancellation");
        },
        isCancelled: () => cancelled,
      });

      assert.equal(clientCreated, false);
      assert.deepEqual(result, { status: "cancelled" });
    });

    test("disposes call and client when unmounted during await call.join()", async () => {
      let cancelled = false;
      const events = [];
      const fakeCall = {
        join: async () => {
          events.push("join:start");
          cancelled = true;
          events.push("join:end");
        },
        leave: async () => {
          events.push("leave");
        },
      };
      const fakeClient = {
        call: () => fakeCall,
        disconnectUser: async () => {
          events.push("disconnect");
        },
      };

      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice" },
        callId: "room-1",
        generateToken: async () => ({ token: "jwt-1", isConfigured: true }),
        createClient: () => fakeClient,
        isCancelled: () => cancelled,
      });

      assert.deepEqual(result, { status: "cancelled" });
      assert.deepEqual(events, ["join:start", "join:end", "leave", "disconnect"]);
    });

    test("returns error and disposes client/call if join throws", async () => {
      const events = [];
      const fakeCall = {
        join: async () => {
          throw new Error("SFU unreachable");
        },
        leave: async () => {
          events.push("leave");
        },
      };
      const fakeClient = {
        call: () => fakeCall,
        disconnectUser: async () => {
          events.push("disconnect");
        },
      };

      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice" },
        callId: "room-1",
        generateToken: async () => ({ token: "jwt-1", isConfigured: true }),
        createClient: () => fakeClient,
        isCancelled: () => false,
      });

      assert.equal(result.status, "error");
      assert.match(result.message, /Could not connect/);
      assert.deepEqual(events, ["leave", "disconnect"]);
    });

    test("returns error instead of fallback when token endpoint fails (no isConfigured: false)", async () => {
      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice" },
        callId: "room-1",
        generateToken: async () => ({ token: null }),
        createClient: () => {
          throw new Error("Should not create client on token failure");
        },
        isCancelled: () => false,
      });

      assert.equal(result.status, "error");
      assert.match(result.message, /Unable to authorize/);
    });

    test("returns fallback when server reports Stream is not configured", async () => {
      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice" },
        callId: "demo-room-101",
        generateToken: async () => ({ token: null, isConfigured: false }),
        createClient: () => {
          throw new Error("Should not create client when unconfigured");
        },
        isCancelled: () => false,
      });

      assert.deepEqual(result, { status: "fallback" });
    });

    test("connects without leaking user display names to external avatar URLs", async () => {
      let receivedConfig = null;
      const fakeCall = { join: async () => {}, leave: async () => {} };
      const fakeClient = { call: () => fakeCall, disconnectUser: async () => {} };

      const result = await helpers.connectStreamVideoCall({
        apiKey: "pk_test",
        user: { id: "u1", name: "Alice SecretName" },
        callId: "room-1",
        accessTicket: "tkt-1",
        generateToken: async (_uid, _cid, ticket) => {
          assert.equal(ticket, "tkt-1");
          return { token: "jwt-ok", isConfigured: true };
        },
        createClient: (cfg) => {
          receivedConfig = cfg;
          return fakeClient;
        },
        isCancelled: () => false,
      });

      assert.equal(result.status, "connected");
      assert.equal(receivedConfig.user.image, undefined);
      assert.equal(receivedConfig.user.id, "u1");
      assert.equal(receivedConfig.user.name, "Alice SecretName");
    });
  });

  describe("Fallback local camera & real microphone toggle (B-2)", () => {
    test("toggles camera and mic independently without stopping the other track kind", async () => {
      const camTrack = makeTrack("video", "v1");
      const micTrack = makeTrack("audio", "a1");

      // Turn camera on
      const camOn = await helpers.toggleLocalMediaKind({
        kind: "video",
        currentlyActive: false,
        currentStream: null,
        getUserMedia: async (c) => {
          assert.deepEqual(c, { video: true, audio: false });
          return makeStream([camTrack]);
        },
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(camOn.status, "updated");
      assert.equal(camOn.active, true);
      assert.equal(camOn.stream.getVideoTracks().length, 1);

      // Turn mic on while camera is active
      const micOn = await helpers.toggleLocalMediaKind({
        kind: "audio",
        currentlyActive: false,
        currentStream: camOn.stream,
        getUserMedia: async (c) => {
          assert.deepEqual(c, { video: false, audio: true });
          return makeStream([micTrack]);
        },
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(micOn.status, "updated");
      assert.equal(micOn.active, true);
      assert.equal(micOn.stream.getVideoTracks().length, 1);
      assert.equal(micOn.stream.getAudioTracks().length, 1);

      // Turn camera off: video stops, audio stays live
      const camOff = await helpers.toggleLocalMediaKind({
        kind: "video",
        currentlyActive: true,
        currentStream: micOn.stream,
        getUserMedia: async () => {
          throw new Error("Should not call getUserMedia when stopping");
        },
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(camOff.status, "updated");
      assert.equal(camOff.active, false);
      assert.equal(camTrack.stopped, true);
      assert.equal(micTrack.stopped, false);
      assert.equal(camOff.stream.getAudioTracks().length, 1);

      // Turn mic off: audio stops, stream clears to null
      const micOff = await helpers.toggleLocalMediaKind({
        kind: "audio",
        currentlyActive: true,
        currentStream: camOff.stream,
        getUserMedia: async () => {
          throw new Error("Should not call getUserMedia when stopping");
        },
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(micOff.status, "updated");
      assert.equal(micOff.active, false);
      assert.equal(micTrack.stopped, true);
      assert.equal(micOff.stream, null);
    });

    test("stops newly acquired tracks immediately if unmounted while awaiting getUserMedia", async () => {
      let unmounted = false;
      const lateTrack = makeTrack("video", "v-late");

      const result = await helpers.toggleLocalMediaKind({
        kind: "video",
        currentlyActive: false,
        currentStream: null,
        getUserMedia: async () => {
          unmounted = true;
          return makeStream([lateTrack]);
        },
        createStream: makeStream,
        isUnmounted: () => unmounted,
      });

      assert.deepEqual(result, { status: "cancelled" });
      assert.equal(lateTrack.stopped, true);
    });

    test("returns explicit error on permission denial or missing track", async () => {
      const denied = await helpers.toggleLocalMediaKind({
        kind: "audio",
        currentlyActive: false,
        currentStream: null,
        getUserMedia: async () => {
          throw new Error("NotAllowedError");
        },
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(denied.status, "error");
      assert.match(denied.message, /Microphone access was denied/);

      const empty = await helpers.toggleLocalMediaKind({
        kind: "video",
        currentlyActive: false,
        currentStream: null,
        getUserMedia: async () => makeStream([]),
        createStream: makeStream,
        isUnmounted: () => false,
      });
      assert.equal(empty.status, "error");
      assert.match(empty.message, /No camera track/);
    });
  });

  describe("CallingState classification, screen share & rejoin (B-14)", () => {
    test("classifies terminal CallingState values as disconnected instead of connecting forever", () => {
      assert.equal(helpers.classifyCallingState("joined"), "joined");
      assert.equal(helpers.classifyCallingState("left"), "disconnected");
      assert.equal(helpers.classifyCallingState("offline"), "disconnected");
      assert.equal(helpers.classifyCallingState("reconnecting-failed"), "disconnected");
      assert.equal(helpers.classifyCallingState("joining"), "connecting");
      assert.equal(helpers.classifyCallingState("reconnecting"), "connecting");
      assert.equal(helpers.classifyCallingState("migrating"), "connecting");
      assert.equal(helpers.classifyCallingState("idle"), "connecting");
      assert.equal(helpers.classifyCallingState("unknown"), "connecting");
      assert.equal(helpers.classifyCallingState("ringing"), "connecting");

      assert.match(helpers.getCallingStateLabel("left"), /left/i);
      assert.match(helpers.getCallingStateLabel("offline"), /offline/i);
      assert.match(helpers.getCallingStateLabel("reconnecting-failed"), /reconnect/i);
      assert.match(helpers.getCallingStateLabel("reconnecting"), /Reconnecting/);
    });

    test("runMediaControlAction and rejoinVideoCall surface errors cleanly", async () => {
      const ok = await helpers.runMediaControlAction(async () => {}, "fail");
      assert.deepEqual(ok, { ok: true, error: null });

      const failed = await helpers.runMediaControlAction(async () => {
        throw new Error("denied");
      }, "Permission denied");
      assert.deepEqual(failed, { ok: false, error: "Permission denied" });

      const noCall = await helpers.rejoinVideoCall(null);
      assert.equal(noCall.ok, false);
      assert.match(noCall.error, /no longer available/);

      let joinArgs = null;
      const rejoined = await helpers.rejoinVideoCall({
        join: async (opts) => {
          joinArgs = opts;
        },
      });
      assert.deepEqual(rejoined, { ok: true, error: null });
      assert.deepEqual(joinArgs, { create: true });
    });
  });

  describe("Production wiring & hygiene guards", () => {
    test("VideoWrapper and VideoLayout use batch3Helpers and eliminate audit leaks/any casts", () => {
      const wrapper = readSrc("src/components/videos/VideoWrapper.tsx");
      const layout = readSrc("src/components/videos/VideoLayout.tsx");

      assert.match(wrapper, /from "@\/lib\/batch3Helpers"/);
      assert.ok(!wrapper.includes("process.env.STREAM_CHAT_API_KEY"), "Must not read server-only env var in client");
      assert.ok(!wrapper.includes("api.dicebear.com"), "Must not leak display names to DiceBear");
      assert.ok(!wrapper.includes("no-explicit-any"), "Must not suppress no-explicit-any");
      assert.match(wrapper, /videoEl\.srcObject = localStream/);

      assert.match(layout, /from "@\/lib\/batch3Helpers"/);
      assert.match(layout, /useScreenShareState\(\)/);
      assert.ok(!layout.includes("setIsSharingScreen"), "Must not manage screen-share state locally");
    });
  });
});
