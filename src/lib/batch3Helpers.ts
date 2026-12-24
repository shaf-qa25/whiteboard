export interface StoppableTrack {
  stop: () => void;
  kind?: string;
  enabled?: boolean;
}

export interface StreamLike<TTrack extends StoppableTrack = StoppableTrack> {
  getTracks: () => TTrack[];
  getVideoTracks: () => TTrack[];
  getAudioTracks: () => TTrack[];
}

export type VideoTokenOutcome = "connected" | "not_configured" | "token_error";

/**
 * Returns the trimmed public Stream API key, or null when missing/placeholder.
 * Never reads server-only env vars in client bundles.
 */
export function resolveStreamApiKey(publicApiKey?: string | null): string | null {
  if (typeof publicApiKey !== "string") return null;
  const trimmed = publicApiKey.trim();
  if (!trimmed || trimmed.toLowerCase().includes("placeholder")) {
    return null;
  }
  return trimmed;
}

/**
 * Distinguishes unconfigured Stream environments (demo/local rooms or missing server
 * credentials) from real token fetch failures (401/403/503/network errors).
 */
export function shouldFallbackForVideoToken(result: {
  token?: string | null;
  isConfigured?: boolean;
}): VideoTokenOutcome {
  if (result.isConfigured === false) {
    return "not_configured";
  }
  if (typeof result.token === "string" && result.token.length > 0) {
    return "connected";
  }
  return "token_error";
}

export function stopTracks(tracks: ReadonlyArray<StoppableTrack> | null | undefined): void {
  if (!tracks) return;
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // ignore individual track stop failures during cleanup
    }
  }
}

export interface StreamUserLike {
  id: string;
  name: string;
}

export interface StreamCallLike {
  join: (options?: { create?: boolean }) => Promise<unknown>;
  leave: () => Promise<unknown>;
}

export interface StreamClientLike<TCall extends StreamCallLike = StreamCallLike> {
  call: (callType: string, callId: string) => TCall;
  disconnectUser: () => Promise<unknown>;
}

export type ConnectStreamResult<
  TClient extends StreamClientLike<TCall>,
  TCall extends StreamCallLike,
> =
  | { status: "cancelled" }
  | { status: "fallback" }
  | { status: "connected"; client: TClient; call: TCall }
  | { status: "error"; message: string };

const disposedCalls = new WeakMap<object, Promise<void>>();
const disposedClients = new WeakMap<object, Promise<void>>();

/**
 * Disposes a Stream call and client idempotently. Concurrent or repeated calls
 * for the same call/client instance share the same in-flight promise so
 * call.leave() and client.disconnectUser() each run at most once.
 */
export async function safelyDisposeStreamSession<TCall extends StreamCallLike>(
  call: TCall | null,
  client: StreamClientLike<TCall> | null,
  onWarn?: (message: string, err: unknown) => void
): Promise<void> {
  if (call) {
    let callPromise = disposedCalls.get(call);
    if (!callPromise) {
      callPromise = (async () => {
        try {
          await call.leave();
        } catch (err) {
          onWarn?.("Failed to leave Stream call cleanly:", err);
        }
      })();
      disposedCalls.set(call, callPromise);
    }
    await callPromise;
  }
  if (client) {
    let clientPromise = disposedClients.get(client);
    if (!clientPromise) {
      clientPromise = (async () => {
        try {
          await client.disconnectUser();
        } catch (err) {
          onWarn?.("Failed to disconnect Stream video client:", err);
        }
      })();
      disposedClients.set(client, clientPromise);
    }
    await clientPromise;
  }
}

/**
 * Connects to a Stream Video call while checking cancellation after every async
 * boundary and disposing any partially created call/client on unmount or failure.
 */
export async function connectStreamVideoCall<
  TClient extends StreamClientLike<TCall>,
  TCall extends StreamCallLike,
>(deps: {
  apiKey: string;
  user: StreamUserLike;
  callId: string;
  accessTicket?: string | null;
  generateToken: (
    userId: string,
    callId: string,
    accessTicket?: string | null
  ) => Promise<{ token?: string | null; isConfigured?: boolean }>;
  createClient: (config: { apiKey: string; user: StreamUserLike; token: string }) => TClient;
  isCancelled: () => boolean;
  onClientCreated?: (client: TClient) => void;
  onCallCreated?: (call: TCall) => void;
  onWarn?: (message: string, err: unknown) => void;
}): Promise<ConnectStreamResult<TClient, TCall>> {
  let activeClient: TClient | null = null;
  let activeCall: TCall | null = null;

  try {
    const tokenResult = await deps.generateToken(
      deps.user.id,
      deps.callId,
      deps.accessTicket
    );

    if (deps.isCancelled()) {
      return { status: "cancelled" };
    }

    const tokenOutcome = shouldFallbackForVideoToken(tokenResult);
    if (tokenOutcome === "not_configured") {
      return { status: "fallback" };
    }
    if (tokenOutcome === "token_error" || !tokenResult.token) {
      return {
        status: "error",
        message: "Unable to authorize video call. Please check room access and retry.",
      };
    }

    // Do not send participant display names to third-party avatar services.
    const videoClient = deps.createClient({
      apiKey: deps.apiKey,
      user: { id: deps.user.id, name: deps.user.name },
      token: tokenResult.token,
    });
    activeClient = videoClient;
    deps.onClientCreated?.(videoClient);

    if (deps.isCancelled()) {
      await safelyDisposeStreamSession(null, videoClient, deps.onWarn);
      return { status: "cancelled" };
    }

    const callInstance = videoClient.call("default", deps.callId);
    activeCall = callInstance;
    deps.onCallCreated?.(callInstance);

    await callInstance.join({ create: true });

    if (deps.isCancelled()) {
      await safelyDisposeStreamSession(callInstance, videoClient, deps.onWarn);
      return { status: "cancelled" };
    }

    return { status: "connected", client: videoClient, call: callInstance };
  } catch (err) {
    deps.onWarn?.("Could not connect to Stream Video SDK:", err);
    await safelyDisposeStreamSession(activeCall, activeClient, deps.onWarn);
    if (deps.isCancelled()) {
      return { status: "cancelled" };
    }
    return {
      status: "error",
      message: "Could not connect to the video call. Please try again.",
    };
  }
}

export type LocalMediaKind = "video" | "audio";

export type LocalMediaToggleResult<TStream extends StreamLike> =
  | { status: "cancelled" }
  | { status: "updated"; stream: TStream | null; active: boolean }
  | { status: "error"; message: string };

/**
 * Toggles real local camera or microphone tracks independently for fallback preview mode.
 * Stops tracks immediately if the component unmounts while awaiting getUserMedia permission.
 */
export async function toggleLocalMediaKind<
  TTrack extends StoppableTrack,
  TStream extends StreamLike<TTrack>,
>(deps: {
  kind: LocalMediaKind;
  currentlyActive: boolean;
  currentStream: TStream | null;
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<TStream>;
  createStream: (tracks: TTrack[]) => TStream;
  isUnmounted: () => boolean;
}): Promise<LocalMediaToggleResult<TStream>> {
  if (deps.currentlyActive) {
    const existing = deps.currentStream;
    if (existing) {
      const toStop =
        deps.kind === "video" ? existing.getVideoTracks() : existing.getAudioTracks();
      const toKeep =
        deps.kind === "video" ? existing.getAudioTracks() : existing.getVideoTracks();
      stopTracks(toStop);
      const nextStream = toKeep.length > 0 ? deps.createStream(toKeep) : null;
      return { status: "updated", stream: nextStream, active: false };
    }
    return { status: "updated", stream: null, active: false };
  }

  try {
    const constraints: MediaStreamConstraints =
      deps.kind === "video" ? { video: true, audio: false } : { video: false, audio: true };
    const acquired = await deps.getUserMedia(constraints);

    if (deps.isUnmounted()) {
      stopTracks(acquired.getTracks());
      return { status: "cancelled" };
    }

    const newTracks =
      deps.kind === "video" ? acquired.getVideoTracks() : acquired.getAudioTracks();
    const keepTracks = deps.currentStream
      ? deps.kind === "video"
        ? deps.currentStream.getAudioTracks()
        : deps.currentStream.getVideoTracks()
      : [];

    if (newTracks.length === 0) {
      stopTracks(acquired.getTracks());
      return {
        status: "error",
        message:
          deps.kind === "video"
            ? "No camera track was returned by your device."
            : "No microphone track was returned by your device.",
      };
    }

    const merged = deps.createStream([...keepTracks, ...newTracks]);
    return { status: "updated", stream: merged, active: true };
  } catch {
    return {
      status: "error",
      message:
        deps.kind === "video"
          ? "Camera access was denied or is unavailable."
          : "Microphone access was denied or is unavailable.",
    };
  }
}

export type CallingStateCategory = "joined" | "connecting" | "disconnected";

/**
 * Groups Stream CallingState string values so terminal/offline states stop
 * spinning indefinitely and expose retry/rejoin controls.
 */
export function classifyCallingState(callingState: string): CallingStateCategory {
  if (callingState === "joined") {
    return "joined";
  }
  if (
    callingState === "left" ||
    callingState === "offline" ||
    callingState === "reconnecting-failed"
  ) {
    return "disconnected";
  }
  return "connecting";
}

export function getCallingStateLabel(callingState: string): string {
  switch (callingState) {
    case "joined":
      return "Live call connected";
    case "left":
      return "You left the video call.";
    case "offline":
      return "Video call is offline. Check your connection.";
    case "reconnecting-failed":
      return "Could not reconnect to the video call.";
    case "reconnecting":
      return "Reconnecting to video call...";
    case "migrating":
      return "Switching video server...";
    default:
      return "Connecting to video call...";
  }
}

export async function runMediaControlAction(
  action: () => Promise<unknown>,
  fallbackErrorMessage: string
): Promise<{ ok: boolean; error: string | null }> {
  try {
    await action();
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: fallbackErrorMessage };
  }
}

export function isLikelyAuthOrTokenError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "";
  const lower = message.toLowerCase();
  return (
    lower.includes("jwt") ||
    lower.includes("token") ||
    lower.includes("expired") ||
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    lower.includes("401")
  );
}

export async function rejoinVideoCall(
  call: Pick<StreamCallLike, "join"> | null | undefined,
  options?: {
    requestFreshSession?: () => Promise<{ ok: boolean; error: string | null } | void>;
  }
): Promise<{ ok: boolean; error: string | null }> {
  // Prefer requesting a fresh server-signed token/session so expired JWTs cannot loop
  if (options?.requestFreshSession) {
    try {
      const outcome = await options.requestFreshSession();
      if (outcome && typeof outcome === "object" && "ok" in outcome) {
        return outcome;
      }
      return { ok: true, error: null };
    } catch {
      return {
        ok: false,
        error: "Could not refresh your video session. Please try again.",
      };
    }
  }

  if (!call) {
    return { ok: false, error: "Call session is no longer available. Please refresh." };
  }

  try {
    await call.join({ create: true });
    return { ok: true, error: null };
  } catch (err) {
    if (isLikelyAuthOrTokenError(err)) {
      return {
        ok: false,
        error: "Your video session token expired. Please retry to get a fresh token.",
      };
    }
    return { ok: false, error: "Could not rejoin the video call. Please try again." };
  }
}
