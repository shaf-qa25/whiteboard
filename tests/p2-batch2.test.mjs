import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const readSrc = (relPath) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

function loadTsModule(relPath, { customRequire, globals = {} } = {}) {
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

  const req = (specifier) => {
    if (customRequire) {
      const resolved = customRequire(specifier);
      if (resolved !== undefined) return resolved;
    }
    if (specifier === "react") return React;
    if (specifier === "react/jsx-runtime") return require("react/jsx-runtime");
    if (specifier === "lucide-react") return require("lucide-react");
    if (specifier === "next/link") {
      return {
        __esModule: true,
        default: ({ href, children, ...props }) =>
          React.createElement("a", { href, ...props }, children),
      };
    }
    return require(specifier);
  };

  if (Object.keys(globals).length === 0) {
    const mod = { exports: {} };
    const fn = vm.runInThisContext(
      `(function(exports, module, require) { ${outputText}\n})`,
      { filename: filePath }
    );
    fn(mod.exports, mod, req);
    return mod.exports;
  }

  const sandbox = {
    exports: {},
    module: { exports: {} },
    require: req,
    console,
    setTimeout,
    clearTimeout,
    ...globals,
  };
  sandbox.module.exports = sandbox.exports;

  const context = vm.createContext(sandbox);
  vm.runInContext(
    `(function(exports, module, require) { ${outputText}\n})(exports, module, require);`,
    context,
    { filename: filePath }
  );
  return sandbox.module.exports;
}

function createStorageMock(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  const removals = [];
  return {
    writes,
    removals,
    storage: {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => {
        writes.push({ key, value });
        map.set(key, String(value));
      },
      removeItem: (key) => {
        removals.push(key);
        map.delete(key);
      },
    },
  };
}

function loadUserService({
  isSupabaseConfigured = false,
  supabaseGetSession = async () => ({ data: { session: null }, error: null }),
  initialStorage = {},
  fetchImpl,
  storageThrows = false,
} = {}) {
  const fetchCalls = [];
  const mock = createStorageMock(initialStorage);
  const localStorage = storageThrows
    ? {
        getItem() {
          throw new Error("SecurityError: storage disabled");
        },
        setItem() {
          throw new Error("SecurityError: storage disabled");
        },
        removeItem() {
          throw new Error("SecurityError: storage disabled");
        },
      }
    : mock.storage;

  const fetchMock = async (url, init) => {
    fetchCalls.push({ url, init });
    if (fetchImpl) return fetchImpl(url, init);
    throw new Error(`Unexpected fetch call: ${url}`);
  };

  const mod = loadTsModule("src/services/user.service.ts", {
    customRequire: (specifier) => {
      if (specifier === "../lib/initSupabase") {
        return {
          isSupabaseConfigured,
          supabase: {
            auth: {
              getSession: supabaseGetSession,
              signOut: async () => ({}),
            },
          },
        };
      }
      return undefined;
    },
    globals: {
      window: {},
      localStorage,
      fetch: fetchMock,
    },
  });

  return {
    mod,
    fetchCalls,
    writes: mock.writes,
    removals: mock.removals,
  };
}

describe("P2 Batch 2 — Perf #7: Avoid passive guest-session creation", () => {
  test("getExistingUserSession returns null with 0 fetch calls and 0 storage writes for passive visitors", async () => {
    const { mod, fetchCalls, writes, removals } = loadUserService();
    const result = await mod.getExistingUserSession();

    assert.equal(result, null);
    assert.equal(fetchCalls.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(removals.length, 0);
  });

  test("getExistingUserSession preserves an existing Supabase authenticated session without minting a guest", async () => {
    const supaSession = {
      access_token: "sb-access-token",
      user: {
        id: "user-123",
        email: "alice@example.com",
        user_metadata: { userName: "Alice", userColor: "#d95b35" },
      },
    };
    const { mod, fetchCalls, writes, removals } = loadUserService({
      isSupabaseConfigured: true,
      supabaseGetSession: async () => ({
        data: { session: supaSession },
        error: null,
      }),
    });

    const result = await mod.getExistingUserSession();
    assert.equal(result?.user.id, "user-123");
    assert.equal(result?.user.user_metadata.userName, "Alice");
    assert.equal(result?.access_token, "sb-access-token");
    assert.equal(fetchCalls.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(removals.length, 0);
  });

  test("getExistingUserSession preserves a valid server-signed guest session read-only", async () => {
    const signedGuest = {
      user: {
        id: "guest_abc",
        user_metadata: { userName: "Guest Bear", isGuest: true },
      },
      guestToken: "signed-ticket-value",
    };
    const { mod, fetchCalls, writes, removals } = loadUserService({
      initialStorage: {
        collabboard_guest_session: JSON.stringify(signedGuest),
      },
    });

    const result = await mod.getExistingUserSession();
    assert.equal(result?.user.id, "guest_abc");
    assert.equal(result?.guestToken, "signed-ticket-value");
    assert.equal(fetchCalls.length, 0);
    assert.equal(writes.length, 0);
    assert.equal(removals.length, 0);
  });

  test("getExistingUserSession ignores legacy unsigned and malformed guest storage without mutating storage or fetching", async () => {
    for (const badValue of [
      JSON.stringify({ user: { id: "legacy_1", user_metadata: { userName: "Old" } } }),
      "{not-valid-json",
      JSON.stringify({ user: { id: "" }, guestToken: "tok" }),
      JSON.stringify({ user: { id: "g1" }, guestToken: "" }),
    ]) {
      const { mod, fetchCalls, writes, removals } = loadUserService({
        initialStorage: { collabboard_guest_session: badValue },
      });

      const result = await mod.getExistingUserSession();
      assert.equal(result, null);
      assert.equal(fetchCalls.length, 0);
      assert.equal(writes.length, 0);
      assert.equal(removals.length, 0);
    }
  });

  test("getExistingUserSession fails safely when localStorage or Supabase throws", async () => {
    const warnings = [];
    const { mod, fetchCalls } = loadUserService({
      isSupabaseConfigured: true,
      storageThrows: true,
      supabaseGetSession: async () => {
        throw new Error("auth offline");
      },
    });

    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const result = await mod.getExistingUserSession();
      assert.equal(result, null);
      assert.equal(fetchCalls.length, 0);
      assert.equal(warnings.length, 1);
    } finally {
      console.warn = origWarn;
    }
  });

  test("getUserSession still mints a guest session for explicit workspace/room flows", async () => {
    const minted = {
      user: {
        id: "guest_minted",
        user_metadata: { userName: "New Guest", isGuest: true },
      },
      guestToken: "fresh-signed-token",
    };
    const { mod, fetchCalls, writes } = loadUserService({
      fetchImpl: async () => ({
        ok: true,
        json: async () => minted,
      }),
    });

    const result = await mod.getUserSession();
    assert.equal(result?.user.id, "guest_minted");
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "/api/auth/guest-session");
    assert.equal(fetchCalls[0].init.method, "POST");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, "collabboard_guest_session");
  });

  test("landing page uses getExistingUserSession with cancellation guard and never calls getUserSession", () => {
    const pageSrc = readSrc("src/app/page.tsx");
    assert.match(pageSrc, /getExistingUserSession/);
    assert.doesNotMatch(pageSrc, /\bgetUserSession\b/);
    assert.match(pageSrc, /isCancelled/);
  });
});

describe("P2 Batch 2 — Perf #2: Consolidate font loading", () => {
  test("globals.css removes render-blocking Google Fonts @import and stale Geist variable references", () => {
    const css = readSrc("src/app/globals.css");
    assert.doesNotMatch(css, /@import\s+url\(/i);
    assert.doesNotMatch(css, /fonts\.googleapis\.com/i);
    assert.doesNotMatch(css, /--font-geist-/);
    assert.match(css, /var\(--font-plus-jakarta-sans\)/);
    assert.match(css, /var\(--font-caveat\)/);
    assert.match(css, /var\(--font-jetbrains-mono\)/);
  });

  test("layout.tsx loads Plus_Jakarta_Sans, Caveat, and JetBrains_Mono via next/font/google with matching CSS variables", () => {
    const layout = readSrc("src/app/layout.tsx");
    assert.doesNotMatch(layout, /\bGeist\b|\bGeist_Mono\b/);
    assert.match(layout, /import\s*\{[^}]*Plus_Jakarta_Sans[^}]*\}\s*from\s*["']next\/font\/google["']/);
    assert.match(layout, /import\s*\{[^}]*Caveat[^}]*\}\s*from\s*["']next\/font\/google["']/);
    assert.match(layout, /import\s*\{[^}]*JetBrains_Mono[^}]*\}\s*from\s*["']next\/font\/google["']/);
    assert.match(layout, /variable:\s*["']--font-plus-jakarta-sans["']/);
    assert.match(layout, /variable:\s*["']--font-caveat["']/);
    assert.match(layout, /variable:\s*["']--font-jetbrains-mono["']/);
    assert.match(layout, /plusJakartaSans\.variable/);
    assert.match(layout, /caveat\.variable/);
    assert.match(layout, /jetBrainsMono\.variable/);

    const pageSrc = readSrc("src/app/page.tsx");
    assert.match(pageSrc, /fontFamily="var\(--font-caveat\),\s*cursive"/);
  });
});

describe("P2 Batch 2 — Resilience: ErrorBoundary & App Router fallback pages", () => {
  const ebMod = loadTsModule("src/components/ErrorBoundary.tsx");
  const { ErrorBoundary, getSafeErrorDigest, logSafeError } = ebMod;

  test("getSafeErrorDigest accepts only short safe identifiers and rejects arbitrary strings", () => {
    assert.equal(getSafeErrorDigest({ digest: "NEXT_HTTP_ERROR_FALLBACK_404" }), "NEXT_HTTP_ERROR_FALLBACK_404");
    assert.equal(getSafeErrorDigest({ digest: "abc-123_XYZ" }), "abc-123_XYZ");
    assert.equal(getSafeErrorDigest({ digest: "secret=Bearer eyJhbGciOi..." }), null);
    assert.equal(getSafeErrorDigest({ digest: "<script>alert(1)</script>" }), null);
    assert.equal(getSafeErrorDigest({ digest: "a".repeat(65) }), null);
    assert.equal(getSafeErrorDigest(null), null);
    assert.equal(getSafeErrorDigest("raw string error"), null);
  });

  test("logSafeError logs only scope, error name, and safe digest — never message, stack, or secrets", () => {
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args);
    try {
      const secretErr = new TypeError("Failed with Bearer super-secret-token-123");
      secretErr.digest = "digest_42";
      logSafeError("video-panel", secretErr);

      assert.equal(logged.length, 1);
      const serialized = JSON.stringify(logged[0]);
      assert.match(serialized, /video-panel/);
      assert.match(serialized, /TypeError/);
      assert.match(serialized, /digest_42/);
      assert.doesNotMatch(serialized, /super-secret-token-123/);
      assert.doesNotMatch(serialized, /stack/i);
    } finally {
      console.error = origError;
    }
  });

  test("ErrorBoundary catches error, renders accessible fallback without raw message/stack, and resets cleanly", () => {
    const sensitiveError = new Error("Internal DB password=s3cr3t");
    sensitiveError.digest = "err_987";

    const derived = ErrorBoundary.getDerivedStateFromError(sensitiveError);
    assert.deepEqual(derived, { hasError: true, digest: "err_987" });

    let resetCalled = 0;
    let recordedOnError = null;
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args);

    try {
      const boundary = new ErrorBoundary({
        scope: "whiteboard",
        title: "Canvas crashed",
        description: "Safe fallback text.",
        resetLabel: "Reload canvas",
        onReset: () => {
          resetCalled += 1;
        },
        onError: (err) => {
          recordedOnError = err;
        },
        children: React.createElement("div", null, "Healthy Canvas"),
      });

      // Normal render
      const healthyHtml = renderToStaticMarkup(boundary.render());
      assert.match(healthyHtml, /Healthy Canvas/);

      // Error state capture & logging
      boundary.state = derived;
      boundary.componentDidCatch(sensitiveError, { componentStack: "at SecretComponent" });
      assert.equal(recordedOnError, sensitiveError);
      assert.doesNotMatch(JSON.stringify(logged), /s3cr3t/);
      assert.doesNotMatch(JSON.stringify(logged), /SecretComponent/);

      const fallbackHtml = renderToStaticMarkup(boundary.render());
      assert.match(fallbackHtml, /role="alert"/);
      assert.match(fallbackHtml, /Canvas crashed/);
      assert.match(fallbackHtml, /Safe fallback text\./);
      assert.match(fallbackHtml, /err_987/);
      assert.match(fallbackHtml, /Reload canvas/);
      assert.doesNotMatch(fallbackHtml, /s3cr3t/);
      assert.doesNotMatch(fallbackHtml, /Internal DB/);

      // Reset clears error state and invokes callback
      boundary.setState = (next) => {
        boundary.state = next;
      };
      boundary.handleReset();
      assert.deepEqual(boundary.state, { hasError: false, digest: null });
      assert.equal(resetCalled, 1);
      const recoveredHtml = renderToStaticMarkup(boundary.render());
      assert.match(recoveredHtml, /Healthy Canvas/);
    } finally {
      console.error = origError;
    }
  });

  test("ErrorBoundary compact mode renders compact fallback for video sidebar", () => {
    const boundary = new ErrorBoundary({
      compact: true,
      title: "Video unavailable",
      children: React.createElement("div", null, "Video OK"),
    });
    boundary.state = { hasError: true, digest: null };
    const html = renderToStaticMarkup(boundary.render());
    assert.match(html, /role="alert"/);
    assert.match(html, /Video unavailable/);
    assert.match(html, /Try again/);
  });

  test("error.tsx, global-error.tsx, and not-found.tsx render valid fallback UI without exposing raw errors", () => {
    const customReq = (specifier) => {
      if (specifier === "@/components/ErrorBoundary") return ebMod;
      return undefined;
    };

    const errorPageMod = loadTsModule("src/app/error.tsx", { customRequire: customReq });
    const globalErrorMod = loadTsModule("src/app/global-error.tsx", { customRequire: customReq });
    const notFoundMod = loadTsModule("src/app/not-found.tsx", { customRequire: customReq });

    const err = new Error("Leak token=abc-xyz");
    err.digest = "route_55";

    const errorHtml = renderToStaticMarkup(
      React.createElement(errorPageMod.default, { error: err, retry: () => {} })
    );
    assert.match(errorHtml, /role="alert"/);
    assert.match(errorHtml, /Something went wrong/);
    assert.match(errorHtml, /Try again/);
    assert.match(errorHtml, /href="\/"/);
    assert.match(errorHtml, /route_55/);
    assert.doesNotMatch(errorHtml, /abc-xyz/);

    const globalHtml = renderToStaticMarkup(
      React.createElement(globalErrorMod.default, { error: err, retry: () => {} })
    );
    assert.match(globalHtml, /<html[^>]*>/);
    assert.match(globalHtml, /<body[^>]*>/);
    assert.match(globalHtml, /role="alert"/);
    assert.match(globalHtml, /Try again/);
    assert.match(globalHtml, /route_55/);
    assert.doesNotMatch(globalHtml, /abc-xyz/);

    const notFoundHtml = renderToStaticMarkup(React.createElement(notFoundMod.default));
    assert.match(notFoundHtml, /404/);
    assert.match(notFoundHtml, /href="\/dashboard"/);
    assert.match(notFoundHtml, /href="\/"/);
  });

  test("BoardContainer isolates WhiteBoard and VideoWrapper in separate ErrorBoundary instances", () => {
    const src = readSrc("src/components/drawing-room/BoardContainer.tsx");
    const matches = src.match(/<ErrorBoundary\b/g) || [];
    assert.equal(matches.length, 2);
    assert.match(src, /scope="whiteboard"[\s\S]*?<WhiteBoard[\s\S]*?<\/ErrorBoundary>/);
    assert.match(src, /scope="video-panel"[\s\S]*?<VideoWrapper[\s\S]*?<\/VideoWrapper>[\s\S]*?<\/ErrorBoundary>/);
  });
});
