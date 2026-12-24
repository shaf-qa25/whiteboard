import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

function loadBatch2Helpers() {
  const filePath = path.join(process.cwd(), "src/lib/batch2Helpers.ts");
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
    throw new Error("batch2Helpers.ts must stay pure with no runtime imports");
  });
  return mod.exports;
}

const helpers = loadBatch2Helpers();
const readSrc = (relPath) => fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("P1 Batch 2: Behavioral regression tests", () => {
  describe("Sign-out hard navigation (Navbar)", () => {
    test("closes menu and waits for signOut completion before hard navigation to /login", async () => {
      const events = [];
      let finishSignOut;
      const signOutPromise = new Promise((resolve) => {
        finishSignOut = resolve;
      });

      const pending = helpers.performSignOut({
        closeMenu: () => events.push("closeMenu"),
        signOut: async () => {
          events.push("signOut:start");
          await signOutPromise;
          events.push("signOut:end");
        },
        navigateHard: (url) => events.push(`navigate:${url}`),
      });

      await Promise.resolve();
      assert.deepEqual(events, ["closeMenu", "signOut:start"]);

      finishSignOut();
      await pending;
      assert.deepEqual(events, [
        "closeMenu",
        "signOut:start",
        "signOut:end",
        "navigate:/login",
      ]);
    });

    test("Navbar wires handleSignOut to performSignOut + window.location.assign (no router.push)", () => {
      const src = readSrc("src/components/Navbar.tsx");
      assert.match(src, /from "@\/lib\/batch2Helpers"/);
      assert.match(src, /performSignOut\(\{/);
      assert.match(src, /window\.location\.assign\(url\)/);
      assert.ok(!src.includes('router.push("/login")'), "Sign-out must not use soft router.push");
      assert.ok(!src.includes("useRouter"), "Navbar should not keep unused useRouter import");
    });
  });

  describe("Dashboard session cancellation & token preservation", () => {
    test("suppresses state update and redirect when cancelled during getSession", async () => {
      let cancelled = false;
      const result = await helpers.resolveDashboardSession({
        getSession: async () => {
          cancelled = true;
          return {
            user: { id: "u1", email: "a@example.com", user_metadata: {} },
            access_token: "jwt-123",
          };
        },
        isSupabaseConfigured: true,
        updateUserMetadata: async () => {
          throw new Error("Should not call updateUserMetadata after cancellation");
        },
        createUsernameFromEmail: () => "alice",
        generateUserColor: () => "#d95b35",
        isCancelled: () => cancelled,
      });

      assert.deepEqual(result, { status: "cancelled" });
    });

    test("suppresses state update when cancelled during updateUserMetadata", async () => {
      let cancelled = false;
      let updateCalled = false;
      const result = await helpers.resolveDashboardSession({
        getSession: async () => ({
          user: { id: "u1", email: "a@example.com", user_metadata: {} },
          access_token: "jwt-123",
        }),
        isSupabaseConfigured: true,
        updateUserMetadata: async () => {
          updateCalled = true;
          cancelled = true;
          return { error: null };
        },
        createUsernameFromEmail: () => "alice",
        generateUserColor: () => "#d95b35",
        isCancelled: () => cancelled,
      });

      assert.equal(updateCalled, true);
      assert.deepEqual(result, { status: "cancelled" });
    });

    test("redirects to login when no session exists or getSession throws (unless cancelled)", async () => {
      const noSession = await helpers.resolveDashboardSession({
        getSession: async () => null,
        isSupabaseConfigured: true,
        updateUserMetadata: async () => ({ error: null }),
        createUsernameFromEmail: () => "alice",
        generateUserColor: () => "#d95b35",
        isCancelled: () => false,
      });
      assert.deepEqual(noSession, {
        status: "redirect",
        redirectTo: "/login?redirect=/dashboard",
      });

      const threw = await helpers.resolveDashboardSession({
        getSession: async () => {
          throw new Error("boom");
        },
        isSupabaseConfigured: true,
        updateUserMetadata: async () => ({ error: null }),
        createUsernameFromEmail: () => "alice",
        generateUserColor: () => "#d95b35",
        isCancelled: () => false,
      });
      assert.deepEqual(threw, {
        status: "redirect",
        redirectTo: "/login?redirect=/dashboard",
      });

      const threwCancelled = await helpers.resolveDashboardSession({
        getSession: async () => {
          throw new Error("boom");
        },
        isSupabaseConfigured: true,
        updateUserMetadata: async () => ({ error: null }),
        createUsernameFromEmail: () => "alice",
        generateUserColor: () => "#d95b35",
        isCancelled: () => true,
      });
      assert.deepEqual(threwCancelled, { status: "cancelled" });
    });

    test("preserves access_token even when updateUser returns error or throws", async () => {
      const warnings = [];
      const errResult = await helpers.resolveDashboardSession({
        getSession: async () => ({
          user: { id: "u1", email: "alice@example.com", user_metadata: {} },
          access_token: "supabase-jwt-token",
        }),
        isSupabaseConfigured: true,
        updateUserMetadata: async () => ({ error: { message: "rate limited" } }),
        createUsernameFromEmail: (email) => email.split("@")[0],
        generateUserColor: () => "#2563eb",
        isCancelled: () => false,
        onWarn: (msg, detail) => warnings.push([msg, detail]),
      });

      assert.equal(errResult.status, "authenticated");
      assert.equal(errResult.session.access_token, "supabase-jwt-token");
      assert.equal(errResult.session.user.user_metadata.userName, "alice");
      assert.equal(errResult.session.user.user_metadata.userColor, "#2563eb");
      assert.equal(warnings.length, 1);

      const throwResult = await helpers.resolveDashboardSession({
        getSession: async () => ({
          user: { id: "u2", email: "bob@example.com", user_metadata: {} },
          access_token: "supabase-jwt-token-2",
        }),
        isSupabaseConfigured: true,
        updateUserMetadata: async () => {
          throw new Error("network down");
        },
        createUsernameFromEmail: (email) => email.split("@")[0],
        generateUserColor: () => "#059669",
        isCancelled: () => false,
        onWarn: (msg, detail) => warnings.push([msg, detail]),
      });

      assert.equal(throwResult.status, "authenticated");
      assert.equal(throwResult.session.access_token, "supabase-jwt-token-2");
      assert.equal(throwResult.session.user.user_metadata.userName, "bob");
      assert.equal(warnings.length, 2);
    });

    test("skips updateUser for guest sessions and preserves guestToken", async () => {
      let updateCalled = false;
      const result = await helpers.resolveDashboardSession({
        getSession: async () => ({
          user: { id: "guest_0123456789abcdef", user_metadata: { isGuest: true } },
          guestToken: "signed-guest-ticket",
        }),
        isSupabaseConfigured: true,
        updateUserMetadata: async () => {
          updateCalled = true;
          return { error: null };
        },
        createUsernameFromEmail: () => "Guest",
        generateUserColor: () => "#d95b35",
        isCancelled: () => false,
      });

      assert.equal(updateCalled, false);
      assert.equal(result.status, "authenticated");
      assert.equal(result.session.guestToken, "signed-guest-ticket");
      assert.equal(result.session.user.user_metadata.userName, "Guest");
      assert.equal(result.session.user.user_metadata.userColor, "#d95b35");
    });
  });

  describe("Dashboard room lists, ownership, deletion failure & isDeleting cleanup", () => {
    test("mergeDashboardRoomLists deduplicates rooms and keeps tab counts independent", () => {
      const publicList = [
        { id: "r1", name: "Public 1" },
        { id: "r2", name: "Shared (public copy)" },
      ];
      const userList = [
        { id: "r2", name: "Shared (mine copy)" },
        { id: "r3", name: "My Private Board" },
      ];

      const { all, mine } = helpers.mergeDashboardRoomLists(publicList, userList);
      assert.equal(all.length, 3);
      assert.equal(mine.length, 2);
      assert.deepEqual(
        all.map((r) => r.id).sort(),
        ["r1", "r2", "r3"]
      );
      assert.equal(all.find((r) => r.id === "r2").name, "Shared (public copy)");
      assert.deepEqual(
        mine.map((r) => r.id),
        ["r2", "r3"]
      );
    });

    test("executeDashboardDelete reports failure error and skips API when unauthenticated", async () => {
      let called = false;
      const unauth = await helpers.executeDashboardDelete({
        userId: undefined,
        roomId: "r1",
        deleteRoom: async () => {
          called = true;
          return true;
        },
      });
      assert.equal(called, false);
      assert.deepEqual(unauth, { ok: false, error: null });

      const failed = await helpers.executeDashboardDelete({
        userId: "u1",
        roomId: "r1",
        deleteRoom: async () => false,
      });
      assert.equal(failed.ok, false);
      assert.match(failed.error, /Could not delete this board/);

      const ok = await helpers.executeDashboardDelete({
        userId: "u1",
        roomId: "r1",
        deleteRoom: async () => true,
      });
      assert.deepEqual(ok, { ok: true, error: null });
    });

    test("isRoomOwner excludes system rooms and non-owners", () => {
      assert.equal(helpers.isRoomOwner("system", "system"), false);
      assert.equal(helpers.isRoomOwner("system", "u1"), false);
      assert.equal(helpers.isRoomOwner("u1", undefined), false);
      assert.equal(helpers.isRoomOwner("u1", "u2"), false);
      assert.equal(helpers.isRoomOwner("u1", "u1"), true);
    });

    test("runDeleteWithCleanup resets isDeleting on success, false return, and rejection", async () => {
      const trace = [];
      await helpers.runDeleteWithCleanup({
        roomId: "r1",
        onDeleteRoom: async () => false,
        setIsDeleting: (v) => trace.push(v),
      });
      assert.deepEqual(trace, [true, false]);

      const rejectTrace = [];
      await assert.rejects(
        helpers.runDeleteWithCleanup({
          roomId: "r1",
          onDeleteRoom: async () => {
            throw new Error("delete crashed");
          },
          setIsDeleting: (v) => rejectTrace.push(v),
        }),
        /delete crashed/
      );
      assert.deepEqual(rejectTrace, [true, false]);
    });
  });

  describe("NewRoomModal validation & Escape handling", () => {
    test("validates room name, missing session, and password edge cases", () => {
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "   ", userId: "u1", hasPassword: false, password: "" }),
        "Please provide a room title."
      );
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "Board", userId: undefined, hasPassword: false, password: "" }),
        "Your session is not ready. Please sign in again."
      );
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "Board", userId: "u1", hasPassword: true, password: "    " }),
        "Room password cannot be empty or contain only whitespace."
      );
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "Board", userId: "u1", hasPassword: true, password: "abc" }),
        "Room password must be at least 4 characters long."
      );
      assert.equal(
        helpers.validateNewRoomInput({
          roomName: "Board",
          userId: "u1",
          hasPassword: true,
          password: "a".repeat(101),
        }),
        "Room password must be 100 characters or less."
      );
      // Preserves intentional leading/trailing whitespace when non-whitespace chars exist
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "Board", userId: "u1", hasPassword: true, password: " ab " }),
        null
      );
      // Ignores invalid password when checkbox is unchecked
      assert.equal(
        helpers.validateNewRoomInput({ roomName: "Board", userId: "u1", hasPassword: false, password: "x" }),
        null
      );
    });

    test("shouldCloseModalOnKeyDown allows Escape only when not creating", () => {
      assert.equal(helpers.shouldCloseModalOnKeyDown("Escape", false), true);
      assert.equal(helpers.shouldCloseModalOnKeyDown("Escape", true), false);
      assert.equal(helpers.shouldCloseModalOnKeyDown("Enter", false), false);
    });
  });

  describe("Room unlock retry & password whitespace preservation", () => {
    test("ignores blank password submissions without calling verifyPassword", async () => {
      let called = false;
      const result = await helpers.performRoomUnlock({
        roomId: "r1",
        enteredPassword: "   ",
        userId: "u1",
        currentRoom: null,
        verifyPassword: async () => {
          called = true;
          return { success: true };
        },
        fetchRoom: async () => ({ room: null }),
        fetchOwner: async () => null,
      });

      assert.equal(called, false);
      assert.deepEqual(result, { status: "ignored" });
    });

    test("preserves password whitespace verbatim when calling verifyPassword", async () => {
      let receivedPassword = null;
      const publicRoom = { id: "r1", name: "Locked", owner: "u1", isPublic: true, drawing: "old" };

      const result = await helpers.performRoomUnlock({
        roomId: "r1",
        enteredPassword: "  secret pass  ",
        userId: "u2",
        currentRoom: publicRoom,
        verifyPassword: async (_roomId, password) => {
          receivedPassword = password;
          return { success: true, accessTicket: "tkt-1", drawing: "new-strokes" };
        },
        fetchRoom: async () => ({ room: null }),
        fetchOwner: async () => null,
      });

      assert.equal(receivedPassword, "  secret pass  ");
      assert.equal(result.status, "unlocked");
      assert.equal(result.accessTicket, "tkt-1");
      assert.equal(result.room.drawing, "new-strokes");
    });

    test("keeps private room locked on transient fetchRoom failure and succeeds on retry", async () => {
      let fetchAttempts = 0;
      let ownerFetchedFor = null;
      const privateRoom = { id: "r-priv", name: "Private", owner: "owner-1", isPublic: false };

      const deps = {
        roomId: "r-priv",
        enteredPassword: "secret",
        userId: "guest_1234",
        currentRoom: null,
        verifyPassword: async () => ({ success: true, accessTicket: "priv-ticket" }),
        fetchRoom: async (_id, _uid, ticket) => {
          assert.equal(ticket, "priv-ticket");
          fetchAttempts += 1;
          return fetchAttempts === 1 ? { room: null } : { room: privateRoom };
        },
        fetchOwner: async (ownerId) => {
          ownerFetchedFor = ownerId;
          return { user: { id: ownerId, user_metadata: { userName: "Owner" } } };
        },
      };

      const first = await helpers.performRoomUnlock(deps);
      assert.equal(first.status, "error");
      assert.equal(first.accessTicket, "priv-ticket");
      assert.match(first.message, /Passcode verified, but room details could not be loaded/);
      assert.equal(ownerFetchedFor, null);

      const second = await helpers.performRoomUnlock(deps);
      assert.equal(second.status, "unlocked");
      assert.equal(second.room.id, "r-priv");
      assert.equal(second.owner.user_metadata.userName, "Owner");
      assert.equal(ownerFetchedFor, "owner-1");
    });

    test("returns clean error on wrong passcode or thrown verifyPassword error", async () => {
      const wrong = await helpers.performRoomUnlock({
        roomId: "r1",
        enteredPassword: "wrong",
        userId: "u1",
        currentRoom: null,
        verifyPassword: async () => ({ success: false, message: "Incorrect room password" }),
        fetchRoom: async () => ({ room: null }),
        fetchOwner: async () => null,
      });
      assert.deepEqual(wrong, {
        status: "error",
        accessTicket: null,
        message: "Incorrect room password",
      });

      const threw = await helpers.performRoomUnlock({
        roomId: "r1",
        enteredPassword: "secret",
        userId: "u1",
        currentRoom: null,
        verifyPassword: async () => {
          throw new Error("socket hang up");
        },
        fetchRoom: async () => ({ room: null }),
        fetchOwner: async () => null,
      });
      assert.deepEqual(threw, {
        status: "error",
        accessTicket: null,
        message: "Failed to verify passcode. Please try again.",
      });
    });
  });

  describe("Production component wiring", () => {
    test("all Batch 2 components import their shared helpers from @/lib/batch2Helpers", () => {
      for (const relPath of [
        "src/app/dashboard/page.tsx",
        "src/app/room/[roomId]/page.tsx",
        "src/components/dashboard/DashboardBody.tsx",
        "src/components/dashboard/RoomCard.tsx",
        "src/components/dashboard/NewRoomModal.tsx",
        "src/components/Navbar.tsx",
      ]) {
        assert.match(readSrc(relPath), /from "@\/lib\/batch2Helpers"/, `${relPath} must use batch2Helpers`);
      }
    });
  });
});
