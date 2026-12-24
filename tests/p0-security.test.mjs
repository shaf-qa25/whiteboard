import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const distDir = process.env.P0_TEST_DIST;
if (!distDir) {
  throw new Error("P0_TEST_DIST env var must point to compiled test output directory");
}

// Track mock Supabase state and fault injections per test
let mockDbClient = null;
const mockState = {
  rooms: new Map(),
  authUsers: new Map(),
  authThrow: false,
  authServerError: false,
  adminProfiles: new Map(),
  getUserByIdThrow: false,
  getUserByIdServerError: false,
  selectError: null,
  insertError: null,
  insertEmpty: false,
  updateError: null,
  deleteError: null,
  lastInsert: null,
  lastUpdate: null,
  deletedIds: [],
};

function createMockAdminClient() {
  return {
    auth: {
      async getUser(token) {
        if (mockState.authThrow) {
          throw new Error("ECONNRESET auth upstream down");
        }
        if (mockState.authServerError) {
          const err = new Error("Auth service 503");
          err.status = 503;
          return { data: { user: null }, error: err };
        }
        const user = mockState.authUsers.get(token);
        if (!user) return { data: { user: null }, error: new Error("Invalid token") };
        return { data: { user }, error: null };
      },
      admin: {
        async getUserById(userId) {
          if (mockState.getUserByIdThrow) {
            throw new Error("ECONNRESET admin lookup down");
          }
          if (mockState.getUserByIdServerError) {
            const err = new Error("Admin API 503");
            err.status = 503;
            return { data: { user: null }, error: err };
          }
          const profile = mockState.adminProfiles.get(userId);
          if (!profile) {
            const err = new Error("User not found");
            err.status = 404;
            return { data: { user: null }, error: err };
          }
          return { data: { user: profile }, error: null };
        },
      },
    },
    from(table) {
      assert.equal(table, "drawing-rooms");
      return {
        select() {
          return {
            eq(col, val) {
              return {
                async single() {
                  if (mockState.selectError) {
                    return { data: null, error: mockState.selectError };
                  }
                  if (col === "id") {
                    const room = mockState.rooms.get(val);
                    if (!room) {
                      return { data: null, error: { code: "PGRST116", message: "No rows found" } };
                    }
                    return { data: { ...room }, error: null };
                  }
                  return { data: null, error: { code: "42703", message: "Unsupported filter" } };
                },
              };
            },
          };
        },
        insert(payload) {
          if (mockState.insertError) {
            return {
              select() {
                return Promise.resolve({ data: null, error: mockState.insertError });
              },
            };
          }
          if (mockState.insertEmpty) {
            return {
              select() {
                return Promise.resolve({ data: [], error: null });
              },
            };
          }
          mockState.lastInsert = payload;
          mockState.rooms.set(payload.id, { ...payload });
          return {
            select() {
              const { password: _pw, ...safe } = payload;
              void _pw;
              return Promise.resolve({ data: [safe], error: null });
            },
          };
        },
        update(patch) {
          return {
            async eq(col, val) {
              if (mockState.updateError) {
                return { error: mockState.updateError };
              }
              if (col === "id" && mockState.rooms.has(val)) {
                mockState.lastUpdate = { id: val, patch };
                mockState.rooms.set(val, { ...mockState.rooms.get(val), ...patch });
                return { error: null };
              }
              return { error: { code: "PGRST116", message: "Not found" } };
            },
          };
        },
        delete() {
          return {
            async eq(col, val) {
              if (mockState.deleteError) {
                return { error: mockState.deleteError };
              }
              if (col === "id" && mockState.rooms.has(val)) {
                mockState.deletedIds.push(val);
                mockState.rooms.delete(val);
                return { error: null };
              }
              return { error: { code: "PGRST116", message: "Not found" } };
            },
          };
        },
      };
    },
  };
}

// Intercept `server-only`, path aliases (@/*), and supabaseServerAdmin for isolated route tests
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "server-only") {
    return "__mock_server_only__";
  }
  if (request === "@/lib/supabaseServerAdmin" || request.endsWith("supabaseServerAdmin")) {
    return "__mock_supabase_admin__";
  }
  if (request.startsWith("@/")) {
    const rel = request.slice(2);
    return originalResolve.call(this, path.join(distDir, rel), parent, isMain, options);
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

require.cache["__mock_server_only__"] = {
  id: "__mock_server_only__",
  filename: "__mock_server_only__",
  loaded: true,
  exports: {},
};

require.cache["__mock_supabase_admin__"] = {
  id: "__mock_supabase_admin__",
  filename: "__mock_supabase_admin__",
  loaded: true,
  exports: {
    getSupabaseServerAdmin: () => mockDbClient,
  },
};

const { NextRequest } = require("next/server");
const pw = require(path.join(distDir, "lib/passwordSecurity.js"));
const { getSafeRedirectTarget } = require(path.join(distDir, "lib/redirectSecurity.js"));
const guestSessionRoute = require(path.join(distDir, "app/api/auth/guest-session/route.js"));
const verifyPasswordRoute = require(path.join(distDir, "app/api/room/verify-password/route.js"));
const createRoomRoute = require(path.join(distDir, "app/api/room/create/route.js"));
const videoTokenRoute = require(path.join(distDir, "app/api/generate-user-video-instance/route.js"));
const roomRoute = require(path.join(distDir, "app/api/room/[roomId]/route.js"));
const drawingRoute = require(path.join(distDir, "app/api/room/[roomId]/drawing/route.js"));
const userProfileRoute = require(path.join(distDir, "app/api/user/profile/route.js"));

const VALID_DRAWING_JSON = JSON.stringify([
  {
    id: "stroke_1",
    authorId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    authorName: "Alice",
    tool: "pen",
    color: "#171717",
    size: 4,
    points: [
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ],
    createdAt: 1700000000000,
  },
]);

const VALID_SECRET = "9f8e7d6c5b4a39281706f5e4d3c2b1a09876543210fedcba1234567890abcdef";
const STREAM_SECRET = "s1t2r3e4a5m6_7s8e9c0r1e2t3_4k5e6y7_8f9o0r1_2t3e4s5t6_7a8b9c0d";
const ROOM_PUBLIC = "11111111-1111-4111-8111-111111111111";
const ROOM_PRIVATE = "22222222-2222-4222-8222-222222222222";
const ROOM_PW_PUBLIC = "33333333-3333-4333-8333-333333333333";
const ROOM_PW_PRIVATE = "55555555-5555-4555-8555-555555555555";
const ROOM_SYSTEM = "44444444-4444-4444-8444-444444444444";
const ALICE_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeReq(url, { method = "GET", headers = {}, body } = {}) {
  return new NextRequest(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

let savedEnv;
let pwHash;
beforeEach(async () => {
  savedEnv = { ...process.env };
  process.env.NODE_ENV = "production";
  process.env.AUTH_TICKET_SECRET = VALID_SECRET;
  process.env.STREAM_CHAT_API_KEY = "valid_stream_api_key_12345";
  process.env.STREAM_CHAT_SECRET_KEY = STREAM_SECRET;

  mockState.rooms.clear();
  mockState.authUsers.clear();
  mockState.authThrow = false;
  mockState.authServerError = false;
  mockState.adminProfiles.clear();
  mockState.getUserByIdThrow = false;
  mockState.getUserByIdServerError = false;
  mockState.selectError = null;
  mockState.insertError = null;
  mockState.insertEmpty = false;
  mockState.updateError = null;
  mockState.deleteError = null;
  mockState.lastInsert = null;
  mockState.lastUpdate = null;
  mockState.deletedIds = [];
  mockDbClient = createMockAdminClient();

  pwHash = await pw.hashRoomPassword("secret1234");

  mockState.authUsers.set("alice-bearer", { id: ALICE_UUID });
  mockState.authUsers.set("bob-bearer", { id: BOB_UUID });

  mockState.rooms.set(ROOM_PUBLIC, {
    id: ROOM_PUBLIC,
    name: "Public Board",
    owner: ALICE_UUID,
    isPublic: true,
    isPasswordProtected: false,
    password: null,
    drawing: '[{"id":"el1"}]',
  });
  mockState.rooms.set(ROOM_PRIVATE, {
    id: ROOM_PRIVATE,
    name: "Private Board",
    owner: ALICE_UUID,
    isPublic: false,
    isPasswordProtected: false,
    password: null,
    drawing: '[{"id":"secret-drawing"}]',
  });
  mockState.rooms.set(ROOM_PW_PUBLIC, {
    id: ROOM_PW_PUBLIC,
    name: "Password Board",
    owner: ALICE_UUID,
    isPublic: true,
    isPasswordProtected: true,
    password: pwHash,
    drawing: '[{"id":"pw-drawing"}]',
  });
  mockState.rooms.set(ROOM_PW_PRIVATE, {
    id: ROOM_PW_PRIVATE,
    name: "Private Password Board",
    owner: ALICE_UUID,
    isPublic: false,
    isPasswordProtected: true,
    password: pwHash,
    drawing: '[{"id":"priv-pw-drawing"}]',
  });
  mockState.rooms.set(ROOM_SYSTEM, {
    id: ROOM_SYSTEM,
    name: "System Board",
    owner: "system",
    isPublic: true,
    isPasswordProtected: false,
    password: null,
    drawing: null,
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

describe("C-2 & H-1: passwordSecurity secret, entropy & state-bound HMAC", () => {
  const openState = { isPublic: true, isPasswordProtected: false, password: null };

  test("rejects missing, short, .env.example placeholder, and low-entropy secrets in production", () => {
    delete process.env.AUTH_TICKET_SECRET;
    process.env.STREAM_CHAT_SECRET_KEY = STREAM_SECRET;
    process.env.SUPABASE_SERVICE_ROLE_KEY = crypto.randomBytes(32).toString("hex");
    assert.throws(
      () => pw.generateRoomAccessTicket(ROOM_PUBLIC, ALICE_UUID, openState),
      pw.TicketSecretConfigError
    );
    assert.throws(
      () => pw.generateGuestSessionToken("guest_abcd1234"),
      pw.TicketSecretConfigError
    );

    const weakSecrets = [
      "short-secret",
      "replace-with-at-least-32-random-bytes-hex-secret",
      "your-placeholder-secret-that-is-longer-than-32-chars",
      "a".repeat(64),
      "abcd".repeat(16),
      "1234567890".repeat(5),
      "0123456789abcdef0123456789abcdef",
      "changeme-changeme-changeme-changeme-123456",
      "collabboard_room_auth_secret_key_extra_padding_99",
    ];
    for (const weak of weakSecrets) {
      assert.equal(pw.isStrongTicketSecret(weak), false, `Expected weak secret rejected: ${weak}`);
      process.env.AUTH_TICKET_SECRET = weak;
      assert.throws(
        () => pw.generateRoomAccessTicket(ROOM_PUBLIC, ALICE_UUID, openState),
        pw.TicketSecretConfigError
      );
    }

    assert.equal(pw.isStrongTicketSecret(crypto.randomBytes(32).toString("hex")), true);
  });

  test("uses stable per-process ephemeral CSPRNG secret in non-production dev", () => {
    process.env.NODE_ENV = "development";
    delete process.env.AUTH_TICKET_SECRET;
    const t1 = pw.generateGuestSessionToken("guest_dev01");
    const verified = pw.verifyGuestSessionToken(t1);
    assert.equal(verified?.guestId, "guest_dev01");
  });

  test("invalidates room access ticket immediately when privacy, lock flag, or password changes", () => {
    const pwState = { isPublic: true, isPasswordProtected: true, password: pwHash };
    const ticket = pw.generateRoomAccessTicket(ROOM_PW_PUBLIC, BOB_UUID, pwState);

    assert.equal(pw.verifyRoomAccessTicket(ticket, ROOM_PW_PUBLIC, BOB_UUID, pwState), true);
    // Toggled to private
    assert.equal(
      pw.verifyRoomAccessTicket(ticket, ROOM_PW_PUBLIC, BOB_UUID, {
        ...pwState,
        isPublic: false,
      }),
      false
    );
    // Password protection turned off
    assert.equal(
      pw.verifyRoomAccessTicket(ticket, ROOM_PW_PUBLIC, BOB_UUID, {
        isPublic: true,
        isPasswordProtected: false,
        password: null,
      }),
      false
    );
    // Password hash rotated
    assert.equal(
      pw.verifyRoomAccessTicket(ticket, ROOM_PW_PUBLIC, BOB_UUID, {
        ...pwState,
        password: "$2b$10$otherhashvalue000000000000000000000000000000000000000",
      }),
      false
    );
    // Cross-user / cross-room / malformed / tampered / cross-type
    assert.equal(pw.verifyRoomAccessTicket(ticket, ROOM_PW_PUBLIC, ALICE_UUID, pwState), false);
    assert.equal(pw.verifyRoomAccessTicket(ticket, ROOM_PRIVATE, BOB_UUID, pwState), false);
    assert.equal(pw.verifyRoomAccessTicket(ticket + ".extra", ROOM_PW_PUBLIC, BOB_UUID, pwState), false);
    assert.equal(pw.verifyRoomAccessTicket("onlyonepart", ROOM_PW_PUBLIC, BOB_UUID, pwState), false);

    const guestToken = pw.generateGuestSessionToken("guest_alice123");
    assert.equal(
      pw.verifyRoomAccessTicket(guestToken, ROOM_PW_PUBLIC, "guest_alice123", pwState),
      false
    );
    assert.equal(pw.verifyGuestSessionToken(ticket), null);
  });

  test("rejects expired, missing-exp, and plaintext stored passwords", async () => {
    const pwState = { isPublic: true, isPasswordProtected: true, password: pwHash };
    const rs = pw.computeRoomStateFingerprint(pwState);

    const expiredPayload = Buffer.from(
      JSON.stringify({
        typ: "room_access",
        roomId: ROOM_PW_PUBLIC,
        userId: BOB_UUID,
        rs,
        exp: Math.floor(Date.now() / 1000) - 10,
      })
    ).toString("base64url");
    const expiredSig = crypto
      .createHmac("sha256", VALID_SECRET)
      .update(`room_access:${expiredPayload}`)
      .digest("base64url");
    assert.equal(
      pw.verifyRoomAccessTicket(`${expiredPayload}.${expiredSig}`, ROOM_PW_PUBLIC, BOB_UUID, pwState),
      false
    );

    const noExpPayload = Buffer.from(
      JSON.stringify({ typ: "room_access", roomId: ROOM_PW_PUBLIC, userId: BOB_UUID, rs })
    ).toString("base64url");
    const noExpSig = crypto
      .createHmac("sha256", VALID_SECRET)
      .update(`room_access:${noExpPayload}`)
      .digest("base64url");
    assert.equal(
      pw.verifyRoomAccessTicket(`${noExpPayload}.${noExpSig}`, ROOM_PW_PUBLIC, BOB_UUID, pwState),
      false
    );

    assert.equal(await pw.verifyRoomPassword("plainpass", "plainpass"), false);
    assert.equal(await pw.verifyRoomPassword("secret1234", pwHash), true);
    assert.equal(await pw.verifyRoomPassword("wrong1234", pwHash), false);
  });
});

describe("H-3: getSafeRedirectTarget (imported directly)", () => {
  test("blocks external, protocol-relative, backslash, javascript, and control-char redirects", () => {
    const blocked = [
      "//evil.com",
      "https://evil.com",
      "/\\evil.com",
      "javascript:alert(1)",
      "/dashboard\nLocation: https://evil.com",
      "",
      null,
      undefined,
    ];
    for (const input of blocked) {
      assert.equal(getSafeRedirectTarget(input), "/dashboard", `Should block ${String(input)}`);
    }
    assert.equal(getSafeRedirectTarget("/dashboard"), "/dashboard");
    assert.equal(getSafeRedirectTarget("/room/abc-123?tab=1#top"), "/room/abc-123?tab=1#top");
  });
});

describe("guest-session route", () => {
  test("issues verifiable signed guest token and fails closed with 503 if secret missing", async () => {
    const okRes = await guestSessionRoute.POST(
      makeReq("http://localhost/api/auth/guest-session", {
        method: "POST",
        body: { preferredName: "Maya", preferredColor: "#d95b35" },
      })
    );
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    const verified = pw.verifyGuestSessionToken(okData.guestToken);
    assert.equal(verified?.guestId, okData.user.id);
    assert.equal(verified?.name, "Maya");

    delete process.env.AUTH_TICKET_SECRET;
    const failRes = await guestSessionRoute.POST(
      makeReq("http://localhost/api/auth/guest-session", { method: "POST", body: {} })
    );
    assert.equal(failRes.status, 503);
    const failData = await failRes.json();
    assert.equal(failData.message, "Server authentication is not properly configured");
  });
});

describe("C-1: POST /api/room/verify-password", () => {
  test("blocks non-owner on private non-password room; allows owner with state-bound ticket", async () => {
    const nonOwner = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PRIVATE, password: "anything" },
      })
    );
    assert.equal(nonOwner.status, 403);
    const nonOwnerBody = await nonOwner.json();
    assert.equal(nonOwnerBody.accessTicket, undefined);
    assert.equal(nonOwnerBody.drawing, undefined);

    const ownerRes = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { roomId: ROOM_PRIVATE, password: "" },
      })
    );
    assert.equal(ownerRes.status, 200);
    const ownerBody = await ownerRes.json();
    assert.equal(
      pw.verifyRoomAccessTicket(ownerBody.accessTicket, ROOM_PRIVATE, ALICE_UUID, {
        isPublic: false,
        isPasswordProtected: false,
        password: null,
      }),
      true
    );
  });

  test("does not mint 24h access ticket for public non-password room", async () => {
    const res = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PUBLIC, password: "" },
      })
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.accessTicket, null);
  });

  test("handles private + password-protected room, whitespace/oversized password, and rate limit 429", async () => {
    const whitespace = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.1.1" },
        body: { roomId: ROOM_PW_PRIVATE, password: "    " },
      })
    );
    assert.equal(whitespace.status, 400);

    const oversized = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.1.1" },
        body: { roomId: ROOM_PW_PRIVATE, password: "x".repeat(101) },
      })
    );
    assert.equal(oversized.status, 400);

    const ok = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.1.2" },
        body: { roomId: ROOM_PW_PRIVATE, password: "secret1234" },
      })
    );
    assert.equal(ok.status, 200);
    const okData = await ok.json();
    assert.equal(okData.drawing, '[{"id":"priv-pw-drawing"}]');
    assert.equal(
      pw.verifyRoomAccessTicket(okData.accessTicket, ROOM_PW_PRIVATE, BOB_UUID, {
        isPublic: false,
        isPasswordProtected: true,
        password: pwHash,
      }),
      true
    );

    // Rate limit triggers 429 after 5 failed attempts
    for (let i = 0; i < 5; i++) {
      const bad = await verifyPasswordRoute.POST(
        makeReq("http://localhost/api/room/verify-password", {
          method: "POST",
          headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.1.99" },
          body: { roomId: ROOM_PW_PRIVATE, password: "wrongpassword" },
        })
      );
      assert.equal(bad.status, 401);
    }
    const locked = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.1.99" },
        body: { roomId: ROOM_PW_PRIVATE, password: "secret1234" },
      })
    );
    assert.equal(locked.status, 429);
  });

  test("distinguishes DB/Auth 503 outages from genuine 404 and checks missing secret message", async () => {
    // Missing DB client
    mockDbClient = null;
    const noDb = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PW_PUBLIC, password: "secret1234" },
      })
    );
    assert.equal(noDb.status, 503);
    assert.equal((await noDb.json()).message, "Database service unavailable");

    // DB outage error (non-PGRST116) -> 503, not 404
    mockDbClient = createMockAdminClient();
    mockState.selectError = { code: "08006", message: "connection failure" };
    const dbDown = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PW_PUBLIC, password: "secret1234" },
      })
    );
    assert.equal(dbDown.status, 503);
    assert.equal((await dbDown.json()).message, "Database service unavailable");

    // Genuine not-found (PGRST116) -> 404
    mockState.selectError = null;
    const missing = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: "99999999-9999-4999-8999-999999999999", password: "secret1234" },
      })
    );
    assert.equal(missing.status, 404);

    // Auth service throw -> 503
    mockState.authThrow = true;
    const authDown = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PW_PUBLIC, password: "secret1234" },
      })
    );
    assert.equal(authDown.status, 503);
    assert.equal((await authDown.json()).message, "Authentication service unavailable");

    // Auth service 5xx error response -> 503
    mockState.authThrow = false;
    mockState.authServerError = true;
    const auth503 = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { roomId: ROOM_PW_PUBLIC, password: "secret1234" },
      })
    );
    assert.equal(auth503.status, 503);
    assert.equal((await auth503.json()).message, "Authentication service unavailable");

    // Missing AUTH_TICKET_SECRET -> 503 with exact config error message
    mockState.authServerError = false;
    delete process.env.AUTH_TICKET_SECRET;
    const noSecret = await verifyPasswordRoute.POST(
      makeReq("http://localhost/api/room/verify-password", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.0.2.5" },
        body: { roomId: ROOM_PW_PUBLIC, password: "secret1234" },
      })
    );
    assert.equal(noSecret.status, 503);
    assert.equal((await noSecret.json()).message, "Server authentication is not properly configured");
  });
});

describe("C-3: POST /api/room/create", () => {
  test("rejects unauth, spoofing, whitespace/short/oversized passwords, and handles DB faults", async () => {
    const unauth = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        body: { name: "Spoofed", userId: ALICE_UUID },
      })
    );
    assert.equal(unauth.status, 401);

    const guestToken = pw.generateGuestSessionToken("guest_legit01");
    const spoof = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Spoofed", userId: ALICE_UUID },
      })
    );
    assert.equal(spoof.status, 401);

    const whitespacePw = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Board", password: "    " },
      })
    );
    assert.equal(whitespacePw.status, 400);

    const shortPw = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Board", password: "abc" },
      })
    );
    assert.equal(shortPw.status, 400);

    mockState.insertError = { code: "57014", message: "sensitive internal pg detail" };
    const dbFail = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Board" },
      })
    );
    assert.equal(dbFail.status, 503);
    assert.equal((await dbFail.json()).message, "Database service unavailable");

    mockState.insertError = null;
    mockState.insertEmpty = true;
    const emptyInsert = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Board" },
      })
    );
    assert.equal(emptyInsert.status, 500);

    mockDbClient = null;
    const noDb = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Board" },
      })
    );
    assert.equal(noDb.status, 503);
  });

  test("allows authenticated Supabase user and guest to create rooms with verified owner", async () => {
    const aliceRes = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { name: "Alice Board", isPublic: false, password: "strongpass" },
      })
    );
    assert.equal(aliceRes.status, 200);
    const aliceData = await aliceRes.json();
    assert.equal(aliceData.room.owner, ALICE_UUID);
    assert.equal(aliceData.room.isPasswordProtected, true);
    assert.equal(aliceData.room.password, undefined);

    const guestToken = pw.generateGuestSessionToken("guest_legit01");
    const guestRes = await createRoomRoute.POST(
      makeReq("http://localhost/api/room/create", {
        method: "POST",
        headers: { "x-guest-token": guestToken },
        body: { name: "Guest Board", isPublic: false },
      })
    );
    assert.equal(guestRes.status, 200);
    assert.equal((await guestRes.json()).room.owner, "guest_legit01");
  });
});

describe("C-4: POST /api/generate-user-video-instance", () => {
  test("verifies Stream JWT signature, alg, user_id, and exact 12-hour TTL", async () => {
    const bobTicket = pw.generateRoomAccessTicket(ROOM_PW_PRIVATE, BOB_UUID, {
      isPublic: false,
      isPasswordProtected: true,
      password: pwHash,
    });
    const res = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        headers: {
          authorization: "Bearer bob-bearer",
          "x-access-ticket": bobTicket,
        },
        body: { roomId: ROOM_PW_PRIVATE },
      })
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.username, BOB_UUID);
    assert.equal(data.isConfigured, true);

    const parts = data.token.split(".");
    assert.equal(parts.length, 3);
    const [hdrB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac("sha256", STREAM_SECRET)
      .update(`${hdrB64}.${payloadB64}`)
      .digest("base64url");
    assert.equal(sigB64, expectedSig);

    const header = JSON.parse(Buffer.from(hdrB64, "base64url").toString("utf-8"));
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
    assert.equal(header.alg, "HS256");
    assert.equal(payload.user_id, BOB_UUID);
    assert.equal(payload.exp - payload.iat, 12 * 60 * 60);
  });

  test("rejects impersonation, stolen tickets, stale room-state tickets, missing Stream secret, and DB outage", async () => {
    const unauth = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        body: { userId: ALICE_UUID, roomId: ROOM_PUBLIC },
      })
    );
    assert.equal(unauth.status, 401);

    const mismatch = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer" },
        body: { userId: ALICE_UUID, roomId: ROOM_PUBLIC },
      })
    );
    assert.equal(mismatch.status, 401);

    // Ticket issued before password rotation MUST fail
    const staleTicket = pw.generateRoomAccessTicket(ROOM_PW_PUBLIC, BOB_UUID, {
      isPublic: true,
      isPasswordProtected: true,
      password: "$2b$10$oldhashvalue00000000000000000000000000000000000000000",
    });
    const staleRes = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        headers: {
          authorization: "Bearer bob-bearer",
          "x-access-ticket": staleTicket,
        },
        body: { roomId: ROOM_PW_PUBLIC },
      })
    );
    assert.equal(staleRes.status, 403);

    delete process.env.STREAM_CHAT_SECRET_KEY;
    const noStreamSecret = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { roomId: ROOM_PUBLIC },
      })
    );
    assert.equal(noStreamSecret.status, 503);

    mockState.selectError = { code: "08006", message: "db timeout" };
    const dbDown = await videoTokenRoute.POST(
      makeReq("http://localhost/api/generate-user-video-instance", {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { roomId: ROOM_PUBLIC },
      })
    );
    assert.equal(dbDown.status, 503);
  });
});

describe("H-2, M-4 & room-state: /api/room/[roomId] & /drawing", () => {
  test("ignores matching owner guestToken and matching valid ticket when passed ONLY in URL query string", async () => {
    const guestToken = pw.generateGuestSessionToken("guest_alice01");
    mockState.rooms.set(ROOM_PRIVATE, {
      ...mockState.rooms.get(ROOM_PRIVATE),
      owner: "guest_alice01",
    });
    const queryGuestAttempt = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}?guestToken=${encodeURIComponent(guestToken)}`),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(queryGuestAttempt.status, 403);

    // Matching valid ticket for Bob on private password-protected room passed ONLY in ?ticket=
    const matchingBobTicket = pw.generateRoomAccessTicket(ROOM_PW_PRIVATE, BOB_UUID, {
      isPublic: false,
      isPasswordProtected: true,
      password: pwHash,
    });
    const queryTicketAttempt = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PW_PRIVATE}?ticket=${encodeURIComponent(matchingBobTicket)}`, {
        headers: { authorization: "Bearer bob-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PW_PRIVATE }) }
    );
    assert.equal(queryTicketAttempt.status, 403);
    const forbiddenBody = await queryTicketAttempt.json();
    assert.equal(forbiddenBody.isPasswordProtected, true);
    assert.equal(forbiddenBody.room, undefined);

    // Same matching ticket passed in x-access-ticket header -> 200 & password stripped!
    const headerTicketAttempt = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PW_PRIVATE}`, {
        headers: {
          authorization: "Bearer bob-bearer",
          "x-access-ticket": matchingBobTicket,
        },
      }),
      { params: Promise.resolve({ roomId: ROOM_PW_PRIVATE }) }
    );
    assert.equal(headerTicketAttempt.status, 200);
    const okData = await headerTicketAttempt.json();
    assert.equal(okData.room.drawing, '[{"id":"priv-pw-drawing"}]');
    assert.equal(okData.room.password, undefined);
  });

  test("withholds drawing on public password-protected room without valid current ticket and strips password", async () => {
    const anonRes = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PW_PUBLIC}`),
      { params: Promise.resolve({ roomId: ROOM_PW_PUBLIC }) }
    );
    assert.equal(anonRes.status, 200);
    const anonData = await anonRes.json();
    assert.equal(anonData.room.drawing, null);
    assert.equal(anonData.room.password, undefined);

    const ownerRes = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PW_PUBLIC}`, {
        headers: { authorization: "Bearer alice-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PW_PUBLIC }) }
    );
    assert.equal(ownerRes.status, 200);
    const ownerData = await ownerRes.json();
    assert.equal(ownerData.room.drawing, '[{"id":"pw-drawing"}]');
    assert.equal(ownerData.room.password, undefined);
  });

  test("rejects non-Bearer Authorization headers instead of falling back to guest token", async () => {
    const guestToken = pw.generateGuestSessionToken("guest_alice01");
    mockState.rooms.set(ROOM_PRIVATE, {
      ...mockState.rooms.get(ROOM_PRIVATE),
      owner: "guest_alice01",
    });

    const invalidBearer = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}`, {
        headers: {
          authorization: "Bearer invalid-token",
          "x-guest-token": guestToken,
        },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(invalidBearer.status, 403);

    const basicHeader = await roomRoute.GET(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}`, {
        headers: {
          authorization: "Basic dXNlcjpwYXNz",
          "x-guest-token": guestToken,
        },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(basicHeader.status, 403);
  });

  test("enforces ownership, system protection, and DB 503 errors on DELETE and /drawing", async () => {
    const nonOwner = await roomRoute.DELETE(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}`, {
        method: "DELETE",
        headers: { authorization: "Bearer bob-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(nonOwner.status, 403);

    const sysDel = await roomRoute.DELETE(
      makeReq(`http://localhost/api/room/${ROOM_SYSTEM}`, {
        method: "DELETE",
        headers: { authorization: "Bearer alice-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_SYSTEM }) }
    );
    assert.equal(sysDel.status, 403);

    mockState.deleteError = { code: "08006", message: "db error" };
    const delFail = await roomRoute.DELETE(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}`, {
        method: "DELETE",
        headers: { authorization: "Bearer alice-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(delFail.status, 503);

    mockState.deleteError = null;
    const ownerDel = await roomRoute.DELETE(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}`, {
        method: "DELETE",
        headers: { authorization: "Bearer alice-bearer" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(ownerDel.status, 200);

    // Drawing route: unauthenticated returns 401; authenticated non-owner returns 403
    const privUnauth = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        body: { drawing: "[]" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(privUnauth.status, 401);

    const privNonOwner = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.8.0.22" },
        body: { drawing: "[]" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(privNonOwner.status, 403);

    const bobPwTicket = pw.generateRoomAccessTicket(ROOM_PW_PRIVATE, BOB_UUID, {
      isPublic: false,
      isPasswordProtected: true,
      password: pwHash,
    });
    const okDraw = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PW_PRIVATE}/drawing`, {
        method: "POST",
        headers: {
          authorization: "Bearer bob-bearer",
          "x-access-ticket": bobPwTicket,
        },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PW_PRIVATE }) }
    );
    assert.equal(okDraw.status, 200);

    // Now rotate room password -> old ticket MUST fail!
    mockState.rooms.set(ROOM_PW_PRIVATE, {
      ...mockState.rooms.get(ROOM_PW_PRIVATE),
      password: await pw.hashRoomPassword("rotated-password"),
    });
    const rotatedRes = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PW_PRIVATE}/drawing`, {
        method: "POST",
        headers: {
          authorization: "Bearer bob-bearer",
          "x-access-ticket": bobPwTicket,
        },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PW_PRIVATE }) }
    );
    assert.equal(rotatedRes.status, 403);

    mockState.updateError = { code: "08006", message: "db error" };
    const updFail = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(updFail.status, 503);
  });
});

describe("P1 Batch 1: M-1 drawing validation, M-2 guest hardening, M-3 profile auth", () => {
  test("M-1: rejects oversized, external URL, SVG, and malformed drawing payloads; accepts valid vector & PNG", async () => {
    const oversized = "a".repeat(2 * 1024 * 1024 + 10);
    const tooBig = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.7.0.1" },
        body: { drawing: oversized },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(tooBig.status, 413);

    const invalidPayloads = [
      "https://attacker.example/tracking-pixel.png",
      "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Pjwvc2NyaXB0Pjwvc3ZnPg==",
      "javascript:alert(1)",
      "{not-json",
      JSON.stringify([{ id: "x", authorId: "a", tool: "evil_tool", color: "#000", size: 4, createdAt: 1 }]),
      JSON.stringify([{ id: "x", authorId: "a", tool: "pen", color: "url(evil)", size: 4, createdAt: 1 }]),
      JSON.stringify([{ id: "x", authorId: "a", tool: "pen", color: "#000", size: -5, createdAt: 1 }]),
      JSON.stringify([{ id: "x", authorId: "a", tool: "pen", color: "#000", size: 4, points: "bad", createdAt: 1 }]),
    ];
    for (const payload of invalidPayloads) {
      const res = await drawingRoute.POST(
        makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
          method: "POST",
          headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.7.0.1" },
          body: { drawing: payload },
        }),
        { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
      );
      assert.equal(res.status, 400, `Expected 400 for invalid drawing payload: ${payload.slice(0, 40)}`);
    }

    const validVector = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.7.0.1" },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(validVector.status, 200);

    const validPng = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.7.0.1" },
        body: { drawing: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(validPng.status, 200);
  });

  test("Blocker #2: public drawing POST requires auth (401), allows Bearer & signed guest, and rate-limits at 429", async () => {
    // Unauthenticated overwrite on public room MUST return 401
    const unauthPublic = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { "x-forwarded-for": "10.8.0.10" },
        body: { drawing: "[]" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(unauthPublic.status, 401);

    // Invalid guest token MUST return 401
    const forgedGuest = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { "x-guest-token": "forged.token", "x-forwarded-for": "10.8.0.10" },
        body: { drawing: "[]" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(forgedGuest.status, 401);

    // Signed guest token can save to public room (200)
    const guestToken = pw.generateGuestSessionToken("guest_aabbccddeeff0011", "Guest", "#3b82f6");
    const guestSave = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { "x-guest-token": guestToken, "x-forwarded-for": "10.8.0.11" },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(guestSave.status, 200);

    // Rate limit enforces 429 + Retry-After after 60 saves/min per (ip, roomId)
    for (let i = 0; i < 60; i++) {
      const ok = await drawingRoute.POST(
        makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
          method: "POST",
          headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.8.0.77" },
          body: { drawing: VALID_DRAWING_JSON },
        }),
        { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
      );
      assert.equal(ok.status, 200);
    }
    const limited = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PUBLIC}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer", "x-forwarded-for": "10.8.0.77" },
        body: { drawing: VALID_DRAWING_JSON },
      }),
      { params: Promise.resolve({ roomId: ROOM_PUBLIC }) }
    );
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("Retry-After"));
  });

  test("Blocker #3: concurrent verify-password requests cannot bypass the 5-attempt limit (TOCTOU fix)", async () => {
    const requests = Array.from({ length: 12 }, () =>
      verifyPasswordRoute.POST(
        makeReq("http://localhost/api/room/verify-password", {
          method: "POST",
          headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.8.0.88" },
          body: { roomId: ROOM_PW_PRIVATE, password: "wrongpassword" },
        })
      )
    );
    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status);
    const unauthorizedCount = statuses.filter((s) => s === 401).length;
    const rateLimitedCount = statuses.filter((s) => s === 429).length;

    assert.equal(unauthorizedCount, 5, `Expected exactly 5 attempts to reach bcrypt, got ${unauthorizedCount}`);
    assert.equal(rateLimitedCount, 7, `Expected 7 concurrent attempts to be rate-limited, got ${rateLimitedCount}`);
  });

  test("M-2: sanitizes guest color/name, enforces 16-hex guestId, and rate-limits at 429", async () => {
    const res = await guestSessionRoute.POST(
      makeReq("http://localhost/api/auth/guest-session", {
        method: "POST",
        headers: { "x-forwarded-for": "10.9.0.1" },
        body: {
          preferredName: "  Alice\u0000\u001f_VeryLongDisplayNameThatExceedsLimit  ",
          preferredColor: "#fff; background:url(evil)",
        },
      })
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.match(data.user.id, /^guest_[0-9a-f]{16}$/);
    assert.match(data.user.user_metadata.userColor, /^#[0-9a-f]{6}$/);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(data.user.user_metadata.userName));
    assert.ok(data.user.user_metadata.userName.length <= 30);

    // Rate limit check (30 allowed per 10 min per IP)
    for (let i = 0; i < 30; i++) {
      const ok = await guestSessionRoute.POST(
        makeReq("http://localhost/api/auth/guest-session", {
          method: "POST",
          headers: { "x-forwarded-for": "10.9.0.99" },
          body: {},
        })
      );
      assert.equal(ok.status, 200);
    }
    const limited = await guestSessionRoute.POST(
      makeReq("http://localhost/api/auth/guest-session", {
        method: "POST",
        headers: { "x-forwarded-for": "10.9.0.99" },
        body: {},
      })
    );
    assert.equal(limited.status, 429);
  });

  test("M-3: /api/user/profile requires auth, validates userId format, and returns 503 on outages", async () => {
    mockState.adminProfiles.set(ALICE_UUID, {
      id: ALICE_UUID,
      email: "alice@secret.example",
      user_metadata: { userName: "Alice", userColor: "#d95b35" },
    });

    const unauth = await userProfileRoute.GET(
      makeReq(`http://localhost/api/user/profile?userId=${ALICE_UUID}`)
    );
    assert.equal(unauth.status, 401);

    const badId = await userProfileRoute.GET(
      makeReq("http://localhost/api/user/profile?userId=../../etc/passwd", {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(badId.status, 400);

    const okUuid = await userProfileRoute.GET(
      makeReq(`http://localhost/api/user/profile?userId=${ALICE_UUID}`, {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(okUuid.status, 200);
    const okData = await okUuid.json();
    assert.equal(okData.user.user_metadata.userName, "Alice");
    assert.equal(okData.user.email, undefined);

    const okGuest = await userProfileRoute.GET(
      makeReq("http://localhost/api/user/profile?userId=guest_1234abcd", {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(okGuest.status, 200);

    const okSystem = await userProfileRoute.GET(
      makeReq("http://localhost/api/user/profile?userId=system", {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(okSystem.status, 200);

    // Unknown UUID returns generic fallback without leaking existence
    const unknownRes = await userProfileRoute.GET(
      makeReq("http://localhost/api/user/profile?userId=99999999-9999-4999-8999-999999999999", {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(unknownRes.status, 200);
    assert.equal((await unknownRes.json()).user.user_metadata.userName, "User_999999");

    // Admin lookup throw & 5xx -> 503
    mockState.getUserByIdThrow = true;
    const lookupThrow = await userProfileRoute.GET(
      makeReq(`http://localhost/api/user/profile?userId=${ALICE_UUID}`, {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(lookupThrow.status, 503);

    mockState.getUserByIdThrow = false;
    mockState.getUserByIdServerError = true;
    const lookup503 = await userProfileRoute.GET(
      makeReq(`http://localhost/api/user/profile?userId=${ALICE_UUID}`, {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(lookup503.status, 503);

    mockState.getUserByIdServerError = false;
    mockDbClient = null;
    const noDb = await userProfileRoute.GET(
      makeReq(`http://localhost/api/user/profile?userId=${ALICE_UUID}`, {
        headers: { authorization: "Bearer bob-bearer" },
      })
    );
    assert.equal(noDb.status, 503);
  });

  test("M-1 regression: runs authorization before schema parsing and supports up to 256-char authorName", async () => {
    // Unauthenticated caller sending malformed JSON to a private room MUST get 401 (not 400 from JSON parsing)
    const unauthBadJson = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        body: { drawing: "{malformed-not-json" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(unauthBadJson.status, 401);

    // Authenticated non-owner sending malformed JSON to a private room MUST get 403 (auth before schema)
    const nonOwnerBadJson = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer bob-bearer", "x-forwarded-for": "10.8.0.21" },
        body: { drawing: "{malformed-not-json" },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(nonOwnerBadJson.status, 403);

    // Oversized (>2 MB) still short-circuits early with 413 even without auth
    const unauthTooBig = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        body: { drawing: "x".repeat(2 * 1024 * 1024 + 10) },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(unauthTooBig.status, 413);

    // Authorized owner with 100-char Supabase authorName succeeds (200)
    const longAuthorDrawing = JSON.stringify([
      {
        id: "stroke_long_author",
        authorId: ALICE_UUID,
        authorName: "A".repeat(100),
        tool: "pen",
        color: "#171717",
        size: 4,
        points: [{ x: 1, y: 2 }],
        createdAt: 1700000000000,
      },
    ]);
    const okLongAuthor = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { drawing: longAuthorDrawing },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(okLongAuthor.status, 200);

    // >256-char authorName is rejected (400)
    const tooLongAuthorDrawing = JSON.stringify([
      {
        id: "stroke_too_long",
        authorId: ALICE_UUID,
        authorName: "A".repeat(257),
        tool: "pen",
        color: "#171717",
        size: 4,
        createdAt: 1700000000000,
      },
    ]);
    const rejectTooLong = await drawingRoute.POST(
      makeReq(`http://localhost/api/room/${ROOM_PRIVATE}/drawing`, {
        method: "POST",
        headers: { authorization: "Bearer alice-bearer" },
        body: { drawing: tooLongAuthorDrawing },
      }),
      { params: Promise.resolve({ roomId: ROOM_PRIVATE }) }
    );
    assert.equal(rejectTooLong.status, 400);
  });

  test("H-5 SQL regression: migration is atomic and verify_rls.sql resets roles, rolls back, verifies system DELETE, and reports accurate count", () => {
    const repoRoot = process.cwd();
    const migrationSql = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/20261113_enable_rls.sql"),
      "utf8"
    );
    assert.match(migrationSql, /^BEGIN;/m);
    assert.match(migrationSql, /^COMMIT;\s*$/m);
    // Blocker #1: drawing column must be revoked from anon/authenticated SELECT
    assert.match(migrationSql, /REVOKE ALL \(password, drawing\) ON TABLE public\."drawing-rooms"/);
    const grantSelectMatch = migrationSql.match(/GRANT SELECT \(([^)]+)\)/);
    assert.ok(grantSelectMatch, "Missing GRANT SELECT column list");
    assert.ok(!grantSelectMatch[1].includes("drawing"), "drawing must NOT be in GRANT SELECT");
    assert.ok(!grantSelectMatch[1].includes("password"), "password must NOT be in GRANT SELECT");

    const verifySql = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/verify_rls.sql"),
      "utf8"
    );
    assert.match(verifySql, /^BEGIN;/m);
    assert.match(verifySql, /^ROLLBACK;\s*$/m);

    const anonIdx = verifySql.indexOf("SET LOCAL ROLE anon;");
    const authIdx = verifySql.indexOf("SET LOCAL ROLE authenticated;");
    const teardownIdx = verifySql.indexOf("-- STEP 4: TEARDOWN");
    assert.ok(anonIdx > -1 && authIdx > anonIdx && teardownIdx > authIdx);

    // Must RESET ROLE between Step 2 -> Step 3 and between Step 3 -> Step 4
    const betweenAnonAndAuth = verifySql.slice(anonIdx, authIdx);
    const betweenAuthAndTeardown = verifySql.slice(authIdx, teardownIdx);
    assert.ok(betweenAnonAndAuth.includes("RESET ROLE;"), "Missing RESET ROLE after anon block");
    assert.ok(betweenAuthAndTeardown.includes("RESET ROLE;"), "Missing RESET ROLE after authenticated block");

    // Must explicitly verify direct SELECT drawing denial for both anon and authenticated
    assert.match(betweenAnonAndAuth, /SELECT drawing FROM public\."drawing-rooms"/);
    assert.match(betweenAuthAndTeardown, /SELECT drawing FROM public\."drawing-rooms"/);

    // Must explicitly verify DELETE on system room
    assert.match(
      betweenAuthAndTeardown,
      /DELETE FROM public\."drawing-rooms" WHERE id = '44444444-4444-4444-4444-444444444444'/
    );

    // Reported assertion count must match exact `[PASS] Test` assertions
    const passCount = (verifySql.match(/\[PASS\] Test \d+\.\d+/g) || []).length;
    const reportedMatch = verifySql.match(/ALL (\d+) SECURITY AUDIT CHECKS PASSED/);
    assert.ok(reportedMatch, "Missing summary assertion count message");
    assert.equal(Number(reportedMatch[1]), passCount);
    assert.equal(passCount, 24);
  });

  test("Blocker #4: WhiteBoard runAutosaveAttempt preserves dirty state on failure, retries, and ignores stale responses", async () => {
    const ts = require("typescript");
    const vm = require("node:vm");
    const wbPath = path.join(process.cwd(), "src/components/drawing-room/WhiteBoard.tsx");
    const wbSource = fs.readFileSync(wbPath, "utf8");
    const { outputText } = ts.transpileModule(wbSource, {
      fileName: wbPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        strict: true,
      },
    });
    const wbMod = { exports: {} };
    const fn = vm.runInThisContext(
      `(function(exports, module, require) { ${outputText}\n})`,
      { filename: wbPath }
    );
    fn(wbMod.exports, wbMod, (spec) => {
      if (spec === "react") return { __esModule: true, default: {}, useEffect() {}, useRef: (v) => ({ current: v }), useState: (v) => [typeof v === "function" ? v() : v, () => {}], useCallback: (f) => f };
      if (spec === "react/jsx-runtime") return { jsx: () => null, jsxs: () => null, Fragment: "Fragment" };
      return {};
    });

    const { runAutosaveAttempt } = wbMod.exports;
    assert.equal(typeof runAutosaveAttempt, "function");

    const statuses = [];
    const state = { latestRevision: 1, savedRevision: 0, isDirty: true };

    // 1. Failed save (returns false) keeps dirty=true and reports saveFailed=true
    const failed1 = await runAutosaveAttempt({
      state,
      flush: async () => false,
      onStatusChange: (failed) => statuses.push(failed),
    });
    assert.equal(failed1, false);
    assert.equal(state.isDirty, true);
    assert.equal(state.savedRevision, 0);
    assert.deepEqual(statuses, [true]);

    // 2. Thrown error also preserves dirty state
    const failed2 = await runAutosaveAttempt({
      state,
      flush: async () => {
        throw new Error("network down");
      },
      onStatusChange: (failed) => statuses.push(failed),
    });
    assert.equal(failed2, false);
    assert.equal(state.isDirty, true);
    assert.equal(state.savedRevision, 0);

    // 3. New edit while Save #1 is in flight keeps dirty=true when Save #1 resolves ok
    let resolveSave1;
    const save1Promise = runAutosaveAttempt({
      state,
      flush: () => new Promise((r) => { resolveSave1 = r; }),
      onStatusChange: (failed) => statuses.push(failed),
    });
    state.latestRevision = 2;
    state.isDirty = true;
    resolveSave1(true);
    const save1Ok = await save1Promise;
    assert.equal(save1Ok, true);
    assert.equal(state.savedRevision, 1);
    assert.equal(state.isDirty, true, "Newer edit must remain dirty after older save completes");

    // 4. Stale failure for rev 2 arriving AFTER rev 3 already saved must NOT re-dirty state
    let resolveStaleFail;
    const stalePromise = runAutosaveAttempt({
      state,
      flush: () => new Promise((r) => { resolveStaleFail = r; }),
      onStatusChange: (failed) => statuses.push(failed),
    });
    state.latestRevision = 3;
    const save3Ok = await runAutosaveAttempt({
      state,
      flush: async () => true,
      onStatusChange: (failed) => statuses.push(failed),
    });
    assert.equal(save3Ok, true);
    assert.equal(state.savedRevision, 3);
    assert.equal(state.isDirty, false);
    assert.equal(statuses[statuses.length - 1], false);

    const statusCountBeforeStale = statuses.length;
    resolveStaleFail(false);
    await stalePromise;
    assert.equal(state.isDirty, false, "Stale failure must not mark clean newer revision dirty");
    assert.equal(statuses.length, statusCountBeforeStale);

    // 5. Unmounted call does not emit UI status updates
    state.latestRevision = 4;
    state.isDirty = true;
    let unmountStatusCalled = false;
    await runAutosaveAttempt({
      state,
      flush: async () => false,
      onStatusChange: () => { unmountStatusCalled = true; },
      isUnmounted: () => true,
    });
    assert.equal(unmountStatusCalled, false);
    assert.equal(state.isDirty, true);
  });
});
