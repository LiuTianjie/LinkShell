import type { ReactNode } from "react";
import type { LiveMode, LiveVoiceMode, ScreenMicMode } from "@linkshell/wire";
import { NativeScreen, type ScreenState } from "../../modules/link-screen";

/** The host's existing viewer owns every control; only the video surface and full-duplex audio are native. */
export function NativeScreenPane({
  url,
  active = true,
  audio = false,
  mic = false,
  micMode = "handsfree",
  micTalking = false,
  micAutoSwitch = true,
  micInstallToken = 0,
  liveVoice = false,
  liveMode = "tutor",
  liveVoiceMode = "handsfree",
  liveTalking = false,
  liveBargeInToken = 0,
  liveSpeechEndToken = 0,
  liveOverlayEpoch = 0,
  onState,
  onUnavailable,
  children,
}: {
  url: string;
  active?: boolean;
  audio?: boolean;
  mic?: boolean;
  micMode?: ScreenMicMode;
  micTalking?: boolean;
  micAutoSwitch?: boolean;
  micInstallToken?: number;
  liveVoice?: boolean;
  liveMode?: LiveMode;
  liveVoiceMode?: LiveVoiceMode;
  liveTalking?: boolean;
  liveBargeInToken?: number;
  liveSpeechEndToken?: number;
  liveOverlayEpoch?: number;
  onState?: (state: ScreenState) => void;
  onUnavailable: (message?: string) => void;
  children: ReactNode;
}) {
  return (
    <NativeScreen
      url={url}
      active={active}
      audio={audio}
      mic={mic}
      micMode={micMode}
      micTalking={micTalking}
      micAutoSwitch={micAutoSwitch}
      micInstallToken={micInstallToken}
      liveVoice={liveVoice}
      liveMode={liveMode}
      liveVoiceMode={liveVoiceMode}
      liveTalking={liveTalking}
      liveBargeInToken={liveBargeInToken}
      liveSpeechEndToken={liveSpeechEndToken}
      liveOverlayEpoch={liveOverlayEpoch}
      maxFps={120}
      onState={(state) => {
        onState?.(state);
        if (active && state.state === "failed") onUnavailable(state.message);
      }}
      style={{ flex: 1 }}
    >
      {children}
    </NativeScreen>
  );
}
