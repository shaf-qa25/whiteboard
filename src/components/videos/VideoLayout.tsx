"use client";

import React, { useEffect, useState } from "react";
import {
  StreamTheme,
  useCallStateHooks,
  useCall,
} from "@stream-io/video-react-sdk";
import {
  classifyCallingState,
  getCallingStateLabel,
  rejoinVideoCall,
  runMediaControlAction,
} from "@/lib/batch3Helpers";
import Spinner from "./Spinner";
import LocalParticipantVideo from "./LocalParticipantVideo";
import RemoteParticipantVideoList from "./RemoteParticipantVideoList";
import { useVideoReconnect } from "./VideoWrapper";
import { Mic, MicOff, Video, VideoOff, ScreenShare, Users, AlertCircle, RefreshCw } from "lucide-react";

interface VideoLayoutProps {
  setParticipantCount?: (count: number) => void;
}

export default function VideoLayout({ setParticipantCount }: VideoLayoutProps) {
  const call = useCall();
  const reconnectWithFreshToken = useVideoReconnect();
  const {
    useCallCallingState,
    useParticipantCount,
    useLocalParticipant,
    useRemoteParticipants,
    useCameraState,
    useMicrophoneState,
    useScreenShareState,
  } = useCallStateHooks();

  const callingState = useCallCallingState();
  const localParticipant = useLocalParticipant();
  const remoteParticipants = useRemoteParticipants();
  const participantCount = useParticipantCount();

  const { camera, isMute: isCameraMuted } = useCameraState();
  const { microphone, isMute: isMicMuted } = useMicrophoneState();
  const {
    screenShare,
    isEnabled: isSharingScreen,
    isTogglePending: isScreenSharePending,
  } = useScreenShareState();

  const [controlError, setControlError] = useState<string | null>(null);
  const [isRejoining, setIsRejoining] = useState(false);

  useEffect(() => {
    if (setParticipantCount && typeof participantCount === "number") {
      setParticipantCount(participantCount);
    }
  }, [participantCount, setParticipantCount]);

  const toggleMic = async () => {
    if (!microphone) return;
    setControlError(null);
    const result = await runMediaControlAction(
      () => microphone.toggle(),
      "Unable to toggle microphone. Please check browser permissions."
    );
    if (!result.ok) {
      setControlError(result.error);
    }
  };

  const toggleCamera = async () => {
    if (!camera) return;
    setControlError(null);
    const result = await runMediaControlAction(
      () => camera.toggle(),
      "Unable to toggle camera. Please check browser permissions."
    );
    if (!result.ok) {
      setControlError(result.error);
    }
  };

  const toggleScreenShare = async () => {
    if (!screenShare || isScreenSharePending) return;
    setControlError(null);
    const result = await runMediaControlAction(
      () => (isSharingScreen ? screenShare.disable() : screenShare.enable()),
      "Screen sharing could not be updated. Please check browser permissions."
    );
    if (!result.ok) {
      setControlError(result.error);
    }
  };

  const handleRejoin = async () => {
    if (isRejoining) return;
    setIsRejoining(true);
    setControlError(null);
    try {
      const result = await rejoinVideoCall(call, {
        requestFreshSession: reconnectWithFreshToken ?? undefined,
      });
      if (!result.ok) {
        setControlError(result.error);
      }
    } finally {
      setIsRejoining(false);
    }
  };

  const stateCategory = classifyCallingState(callingState);
  const stateLabel = getCallingStateLabel(callingState);

  if (stateCategory === "disconnected") {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-5 text-center bg-[#faf8f3] rounded-xl border border-[#e8e5df]">
        <div
          role="alert"
          className="flex items-center gap-1.5 text-xs font-semibold text-[#9c3e1e]"
        >
          <AlertCircle className="h-4 w-4 text-[#d95b35] shrink-0" />
          <span>{stateLabel}</span>
        </div>

        {controlError && (
          <p role="alert" className="text-[11px] text-[#9c3e1e]">
            {controlError}
          </p>
        )}

        <button
          type="button"
          onClick={() => void handleRejoin()}
          disabled={isRejoining}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[#171717] px-4 py-2 text-xs font-semibold text-[#fffefb] hover:bg-[#2b2b2b] transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-[#d95b35] ${isRejoining ? "animate-spin" : ""}`} />
          <span>{isRejoining ? "Rejoining..." : "Rejoin Call"}</span>
        </button>
      </div>
    );
  }

  if (stateCategory === "connecting") {
    return (
      <div className="flex flex-col items-center justify-center p-6 text-[#77736d] bg-[#faf8f3] rounded-xl border border-[#e8e5df]">
        <Spinner className="h-5 w-5 text-[#d95b35] mb-2" />
        <span className="text-xs font-semibold text-[#171717]">{stateLabel}</span>
        <span className="text-[10px] text-[#77736d] mt-1 capitalize">State: {callingState}</span>
      </div>
    );
  }

  return (
    <StreamTheme>
      <div className="flex flex-col gap-3 w-full">
        {/* Header with Call Status */}
        <div className="flex items-center justify-between px-1 text-xs text-[#77736d]">
          <div className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#10b981] animate-pulse" />
            <span className="font-semibold text-[#171717]">Live Call</span>
          </div>
          <div className="flex items-center gap-1 rounded-full bg-[#faf8f3] px-2 py-0.5 text-[10px] text-[#77736d] border border-[#e8e5df]">
            <Users className="h-3 w-3" />
            <span>{participantCount} in room</span>
          </div>
        </div>

        {/* Video Feeds */}
        <div className="flex flex-col gap-2.5 max-h-[calc(100vh-280px)] overflow-y-auto pr-0.5">
          <LocalParticipantVideo participant={localParticipant} />
          <RemoteParticipantVideoList participants={remoteParticipants} />
        </div>

        {controlError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-lg bg-[#fdf0e7] p-2 text-[10px] text-[#9c3e1e] border border-[#fbd7c3]"
          >
            <div className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 text-[#d95b35] shrink-0" />
              <span>{controlError}</span>
            </div>
            <button
              type="button"
              onClick={() => setControlError(null)}
              className="font-semibold underline hover:text-[#171717]"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Media Controls Bar */}
        <div className="flex items-center justify-center gap-2 rounded-xl bg-[#faf8f3] p-2 border border-[#e8e5df] shadow-xs mt-1">
          <button
            type="button"
            onClick={() => void toggleMic()}
            aria-pressed={!isMicMuted}
            aria-label={isMicMuted ? "Unmute microphone" : "Mute microphone"}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${
              isMicMuted
                ? "bg-[#fdf0e7] text-[#d95b35] border border-[#fbd7c3] hover:bg-[#fae3d5]"
                : "bg-white text-[#171717] border border-[#e8e5df] hover:bg-[#f6f4ee]"
            }`}
            title={isMicMuted ? "Unmute microphone" : "Mute microphone"}
          >
            {isMicMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={() => void toggleCamera()}
            aria-pressed={!isCameraMuted}
            aria-label={isCameraMuted ? "Turn camera on" : "Turn camera off"}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${
              isCameraMuted
                ? "bg-[#fdf0e7] text-[#d95b35] border border-[#fbd7c3] hover:bg-[#fae3d5]"
                : "bg-white text-[#171717] border border-[#e8e5df] hover:bg-[#f6f4ee]"
            }`}
            title={isCameraMuted ? "Turn camera on" : "Turn camera off"}
          >
            {isCameraMuted ? <VideoOff className="h-4 w-4" /> : <Video className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={() => void toggleScreenShare()}
            disabled={isScreenSharePending}
            aria-pressed={isSharingScreen}
            aria-label={isSharingScreen ? "Stop screen sharing" : "Share screen"}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer disabled:opacity-50 ${
              isSharingScreen
                ? "bg-[#171717] text-[#fffefb]"
                : "bg-white text-[#77736d] border border-[#e8e5df] hover:text-[#171717] hover:bg-[#f6f4ee]"
            }`}
            title={isSharingScreen ? "Stop screen sharing" : "Share screen"}
          >
            <ScreenShare className="h-4 w-4" />
          </button>
        </div>
      </div>
    </StreamTheme>
  );
}
