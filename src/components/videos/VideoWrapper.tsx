"use client";

import React, { createContext, useCallback, useContext, useEffect, useState, useRef } from "react";
import {
  Call,
  StreamCall,
  StreamVideo,
  StreamVideoClient,
} from "@stream-io/video-react-sdk";
import { generateUserVideoToken } from "@/services/user.service";
import {
  connectStreamVideoCall,
  resolveStreamApiKey,
  safelyDisposeStreamSession,
  stopTracks,
  toggleLocalMediaKind,
} from "@/lib/batch3Helpers";
import Spinner from "./Spinner";
import { Video, Mic, MicOff, VideoOff, Info, AlertCircle, RefreshCw } from "lucide-react";

interface VideoWrapperProps {
  children: React.ReactNode;
  userData: {
    id: string;
    email?: string;
    user_metadata?: {
      userName?: string;
      userColor?: string;
    };
  } | null;
  callId: string;
  accessTicket?: string | null;
}

type ConnectionMode = "loading" | "connected" | "fallback" | "error";

type VideoReconnectHandler = () => Promise<{ ok: boolean; error: string | null }>;

const VideoReconnectContext = createContext<VideoReconnectHandler | null>(null);

export function useVideoReconnect(): VideoReconnectHandler | null {
  return useContext(VideoReconnectContext);
}

/**
 * Attaches or clears the fallback local MediaStream on a <video> element and returns
 * a cleanup that detaches srcObject without stopping tracks still needed on remount.
 */
export function syncFallbackVideoElement(
  videoEl: { srcObject: MediaProvider | null } | null,
  state: {
    mode: ConnectionMode;
    fallbackCamActive: boolean;
    localStream: MediaStream | null;
  }
): () => void {
  if (!videoEl) {
    return () => {};
  }

  const { mode, fallbackCamActive, localStream } = state;
  if (mode === "fallback" && fallbackCamActive && localStream) {
    videoEl.srcObject = localStream;
  } else {
    videoEl.srcObject = null;
  }

  return () => {
    videoEl.srcObject = null;
  };
}

/**
 * Applies a Stream connection outcome while guaranteeing local fallback hardware tracks
 * are stopped and reset whenever leaving fallback for either connected or error mode.
 */
export function applyVideoConnectionOutcome<TClient, TCall>(
  result:
    | { status: "connected"; client: TClient; call: TCall }
    | { status: "fallback" }
    | { status: "error"; message: string },
  actions: {
    setFallbackAllowed: (allowed: boolean) => void;
    stopAndResetFallbackMedia: () => void;
    onConnected: (client: TClient, call: TCall) => void;
    onFallback: () => void;
    onError: (message: string) => void;
  }
): void {
  if (result.status === "connected") {
    actions.setFallbackAllowed(false);
    actions.stopAndResetFallbackMedia();
    actions.onConnected(result.client, result.call);
  } else if (result.status === "fallback") {
    actions.setFallbackAllowed(true);
    actions.onFallback();
  } else {
    actions.setFallbackAllowed(false);
    actions.stopAndResetFallbackMedia();
    actions.onError(result.message);
  }
}

export default function VideoWrapper({
  children,
  userData,
  callId,
  accessTicket,
}: VideoWrapperProps) {
  const [client, setClient] = useState<StreamVideoClient | null>(null);
  const [call, setCall] = useState<Call | null>(null);
  const [mode, setMode] = useState<ConnectionMode>("loading");
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [connectedSessionKey, setConnectedSessionKey] = useState<string | null>(null);
  const [errorSessionKey, setErrorSessionKey] = useState<string | null>(null);

  // Fallback state for real local media preview when Stream credentials are not configured
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [fallbackCamActive, setFallbackCamActive] = useState(false);
  const [fallbackMicActive, setFallbackMicActive] = useState(false);
  const [fallbackMediaError, setFallbackMediaError] = useState<string | null>(null);
  const [isTogglingMedia, setIsTogglingMedia] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const isUnmountedRef = useRef(false);
  const isFallbackAllowedRef = useRef(false);

  const apiKey = resolveStreamApiKey(process.env.NEXT_PUBLIC_STREAM_CHAT_API_KEY);
  const userId = userData?.id;
  const userDisplayName = userData?.user_metadata?.userName || "Participant";
  const currentSessionKey = `${userId ?? ""}|${callId}|${apiKey ?? ""}|${accessTicket ?? ""}|${retryNonce}`;

  const stopAndResetFallbackMedia = useCallback(() => {
    if (localStreamRef.current) {
      stopTracks(localStreamRef.current.getTracks());
      localStreamRef.current = null;
    }
    setLocalStream(null);
    setFallbackCamActive(false);
    setFallbackMicActive(false);
    setFallbackMediaError(null);
    setIsTogglingMedia(false);
  }, []);

  // Keep unmount flag current and release all local hardware tracks on unmount
  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      isFallbackAllowedRef.current = false;
      if (localStreamRef.current) {
        stopTracks(localStreamRef.current.getTracks());
        localStreamRef.current = null;
      }
    };
  }, []);

  // Attach local MediaStream after the <video> element mounts or remounts on session-key rotation (fixes B-2)
  useEffect(() => {
    return syncFallbackVideoElement(videoRef.current, {
      mode,
      fallbackCamActive,
      localStream,
    });
  }, [mode, currentSessionKey, fallbackCamActive, localStream]);

  useEffect(() => {
    let activeClient: StreamVideoClient | null = null;
    let activeCall: Call | null = null;
    let isCancelled = false;

    const initVideoCall = async () => {
      if (!userId || !callId) {
        if (!isCancelled) {
          isFallbackAllowedRef.current = true;
          setConnectedSessionKey(null);
          setErrorSessionKey(null);
          setClient(null);
          setCall(null);
          setMode("fallback");
        }
        return;
      }

      if (!apiKey) {
        if (!isCancelled) {
          isFallbackAllowedRef.current = true;
          setConnectedSessionKey(null);
          setErrorSessionKey(null);
          setClient(null);
          setCall(null);
          setMode("fallback");
        }
        return;
      }

      const result = await connectStreamVideoCall<StreamVideoClient, Call>({
        apiKey,
        user: {
          id: userId,
          name: userDisplayName,
        },
        callId,
        accessTicket,
        generateToken: generateUserVideoToken,
        createClient: ({ apiKey: key, user, token }) =>
          new StreamVideoClient({ apiKey: key, user, token }),
        isCancelled: () => isCancelled,
        onClientCreated: (createdClient) => {
          activeClient = createdClient;
        },
        onCallCreated: (createdCall) => {
          activeCall = createdCall;
        },
        onWarn: (message, err) => {
          console.warn(message, err);
        },
      });

      if (result.status === "cancelled") {
        return;
      }

      applyVideoConnectionOutcome(result, {
        setFallbackAllowed: (allowed) => {
          isFallbackAllowedRef.current = allowed;
        },
        stopAndResetFallbackMedia,
        onConnected: (connectedClient, connectedCall) => {
          setConnectionError(null);
          setErrorSessionKey(null);
          setClient(connectedClient);
          setCall(connectedCall);
          setConnectedSessionKey(currentSessionKey);
          setMode("connected");
        },
        onFallback: () => {
          setConnectionError(null);
          setConnectedSessionKey(null);
          setErrorSessionKey(null);
          setClient(null);
          setCall(null);
          setMode("fallback");
        },
        onError: (message) => {
          setConnectedSessionKey(null);
          setClient(null);
          setCall(null);
          setConnectionError(message);
          setErrorSessionKey(currentSessionKey);
          setMode("error");
        },
      });
    };

    void initVideoCall();

    return () => {
      isCancelled = true;
      void safelyDisposeStreamSession(activeCall, activeClient, (message, err) => {
        console.warn(message, err);
      });
    };
  }, [
    userId,
    userDisplayName,
    callId,
    apiKey,
    accessTicket,
    retryNonce,
    currentSessionKey,
    stopAndResetFallbackMedia,
  ]);

  const handleRetryConnect = useCallback(() => {
    setConnectionError(null);
    setClient(null);
    setCall(null);
    setConnectedSessionKey(null);
    setErrorSessionKey(null);
    setMode("loading");
    setRetryNonce((n) => n + 1);
  }, []);

  const handleReconnectWithFreshToken = useCallback(async () => {
    handleRetryConnect();
    return { ok: true, error: null };
  }, [handleRetryConnect]);

  const handleOpenFallbackMode = () => {
    isFallbackAllowedRef.current = true;
    setFallbackMediaError(null);
    setMode("fallback");
  };

  const handleToggleFallbackMedia = async (kind: "video" | "audio") => {
    if (isTogglingMedia) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setFallbackMediaError("Media devices are not supported in this browser.");
      return;
    }

    isFallbackAllowedRef.current = true;
    setIsTogglingMedia(true);
    setFallbackMediaError(null);

    try {
      const result = await toggleLocalMediaKind<MediaStreamTrack, MediaStream>({
        kind,
        currentlyActive: kind === "video" ? fallbackCamActive : fallbackMicActive,
        currentStream: localStreamRef.current,
        getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
        createStream: (tracks) => new MediaStream(tracks),
        isUnmounted: () => isUnmountedRef.current || !isFallbackAllowedRef.current,
      });

      if (result.status === "cancelled") return;

      if (result.status === "updated") {
        localStreamRef.current = result.stream;
        setLocalStream(result.stream);
        if (kind === "video") {
          setFallbackCamActive(result.active);
        } else {
          setFallbackMicActive(result.active);
        }
      } else {
        setFallbackMediaError(result.message);
      }
    } finally {
      if (!isUnmountedRef.current) {
        setIsTogglingMedia(false);
      }
    }
  };

  const isSessionRotating =
    (mode === "connected" && connectedSessionKey !== currentSessionKey) ||
    (mode === "error" && errorSessionKey !== currentSessionKey);

  if (mode === "loading" || isSessionRotating) {
    return (
      <div className="flex h-40 w-full flex-col items-center justify-center rounded-2xl bg-[#faf8f3] border border-[#e8e5df] p-4 text-[#77736d]">
        <Spinner className="h-5 w-5 text-[#d95b35] mb-2" />
        <span className="text-xs font-semibold text-[#171717]">Connecting to video call...</span>
      </div>
    );
  }

  // Live Stream SDK connected (never render a stale client during ticket rotation)
  if (mode === "connected" && client && call && connectedSessionKey === currentSessionKey) {
    return (
      <VideoReconnectContext.Provider value={handleReconnectWithFreshToken}>
        <StreamVideo client={client}>
          <StreamCall call={call}>
            <React.Fragment key={`${call.cid || callId}:${connectedSessionKey}`}>
              {children}
            </React.Fragment>
          </StreamCall>
        </StreamVideo>
      </VideoReconnectContext.Provider>
    );
  }

  // Real connection / authorization failure (distinct from Stream being unconfigured)
  if (mode === "error") {
    return (
      <div
        key={`error:${currentSessionKey}`}
        className="flex flex-col gap-3 w-full rounded-2xl bg-white p-4 border border-[#fbd7c3] text-[#171717] shadow-paper"
      >
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl bg-[#fdf0e7] p-3 text-xs text-[#9c3e1e] border border-[#fbd7c3]"
        >
          <AlertCircle className="h-4 w-4 shrink-0 text-[#d95b35] mt-0.5" />
          <span>{connectionError || "Could not connect to the video call."}</span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRetryConnect}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#171717] px-3 py-2 text-xs font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[#d95b35]" />
            <span>Retry Call</span>
          </button>
          <button
            type="button"
            onClick={handleOpenFallbackMode}
            className="flex items-center justify-center rounded-xl border border-[#e8e5df] bg-white px-3 py-2 text-xs font-semibold text-[#77736d] hover:bg-[#faf8f3] hover:text-[#171717] transition-colors cursor-pointer"
          >
            Camera Test
          </button>
        </div>
      </div>
    );
  }

  // Graceful Fallback / Demo Mode UI when Stream keys are not yet configured
  const userName = userData?.user_metadata?.userName || "You";
  const userColor = userData?.user_metadata?.userColor || "#d95b35";

  return (
    <div
      key={`fallback:${currentSessionKey}`}
      className="flex flex-col gap-3 w-full rounded-2xl bg-white p-3.5 border border-[#e8e5df] text-[#171717] shadow-paper"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#171717]">
          <span
            className={`h-2 w-2 rounded-full ${
              fallbackCamActive || fallbackMicActive ? "bg-[#10b981] animate-pulse" : "bg-[#9c978f]"
            }`}
          />
          <span>Local Video Preview</span>
        </div>
        <span className="text-[10px] font-medium text-[#d95b35] bg-[#fdf0e7] px-2 py-0.5 rounded-full border border-[#fbd7c3]">
          Camera Test
        </span>
      </div>

      {/* Video Tile */}
      <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-[#171717] border border-[#e8e5df] flex items-center justify-center">
        {fallbackCamActive ? (
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="h-full w-full object-cover -scale-x-100"
          />
        ) : (
          <div className="flex flex-col items-center justify-center p-3 text-center">
            <div
              className="h-12 w-12 rounded-full flex items-center justify-center text-sm font-bold text-white shadow-md ring-2 ring-white/20 mb-2"
              style={{ backgroundColor: userColor }}
            >
              {userName.charAt(0).toUpperCase()}
            </div>
            <span className="text-xs font-semibold text-white">{userName}</span>
            <span className="text-[10px] text-slate-400">Camera preview off</span>
          </div>
        )}

        <div className="absolute bottom-2 left-2 z-10 rounded-md bg-[#171717]/85 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-xs flex items-center gap-1 border border-white/10">
          <span>{userName} (You)</span>
          {fallbackMicActive && (
            <span className="h-1.5 w-1.5 rounded-full bg-[#10b981] animate-pulse" />
          )}
        </div>
      </div>

      {fallbackMediaError && (
        <div
          role="alert"
          className="flex items-center gap-1.5 rounded-lg bg-[#fdf0e7] p-2 text-[10px] text-[#9c3e1e] border border-[#fbd7c3]"
        >
          <AlertCircle className="h-3.5 w-3.5 text-[#d95b35] shrink-0" />
          <span>{fallbackMediaError}</span>
        </div>
      )}

      {/* Controls */}
      <div className="flex items-center justify-center gap-2">
        <button
          type="button"
          onClick={() => void handleToggleFallbackMedia("audio")}
          disabled={isTogglingMedia}
          aria-pressed={fallbackMicActive}
          aria-label={fallbackMicActive ? "Mute microphone" : "Unmute microphone"}
          className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
            !fallbackMicActive
              ? "bg-[#fdf0e7] text-[#d95b35] border border-[#fbd7c3]"
              : "bg-white text-[#171717] border border-[#e8e5df]"
          }`}
          title={fallbackMicActive ? "Mute microphone" : "Unmute microphone"}
        >
          {fallbackMicActive ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
        </button>

        <button
          type="button"
          onClick={() => void handleToggleFallbackMedia("video")}
          disabled={isTogglingMedia}
          aria-pressed={fallbackCamActive}
          aria-label={fallbackCamActive ? "Turn camera off" : "Turn camera on"}
          className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
            !fallbackCamActive
              ? "bg-white text-[#77736d] border border-[#e8e5df] hover:text-[#171717]"
              : "bg-[#171717] text-[#fffefb]"
          }`}
          title={fallbackCamActive ? "Turn camera off" : "Turn camera on"}
        >
          {fallbackCamActive ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
        </button>
      </div>

      <div className="flex items-start gap-1.5 rounded-lg bg-[#faf8f3] p-2 text-[10px] text-[#77736d] border border-[#e8e5df]">
        <Info className="h-3.5 w-3.5 text-[#d95b35] shrink-0 mt-0.5" />
        <span>
          Local hardware preview active. Full WebRTC live video syncs automatically when Stream credentials are connected.
        </span>
      </div>
    </div>
  );
}
