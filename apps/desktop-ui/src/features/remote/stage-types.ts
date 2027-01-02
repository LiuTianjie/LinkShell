import type { HostLink, HostStreams, ScreenRouteHint } from "@linkshell/client-core";
import type {
  ScreenChromaChoice,
  ScreenCodecChoice,
  ScreenFpsChoice,
  ScreenPacingChoice,
  ScreenWidthChoice,
} from "../../core/screen-client";
import type { LiveController } from "../../core/live-store";

export type ScreenTransportMode = "auto" | "compat";

export interface ScreenDisplayInfo {
  index: number;
  name: string;
}

export interface RemoteTelemetrySnapshot {
  engine: "metal" | "dxgi" | "webrtc" | "compat";
  transport?: "native-udp" | "webrtc";
  path?: "direct" | "lan" | "relay" | "socket";
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  chroma?: string;
  bitrateMbps?: number;
  rttMs?: number;
  hardware?: boolean;
  displayFps?: number;
  fecRecovered?: number;
  ltrRecoveries?: number;
}

export interface RemoteStageStatus {
  phase: "connecting" | "retrying" | "live" | "paused" | "error";
  live: boolean;
  displays: ScreenDisplayInfo[];
  controlling: boolean;
  controlRequested: boolean;
  canControl: boolean;
  audioAvailable?: boolean;
  audioMuted?: boolean;
  taken?: boolean;
  idle?: boolean;
  error?: string;
  notice?: string;
  telemetry: RemoteTelemetrySnapshot;
}

export interface SharedStageProps {
  link: HostLink;
  streams: HostStreams;
  active: boolean;
  fullscreen: boolean;
  display: number;
  widthChoice: ScreenWidthChoice;
  fpsChoice: ScreenFpsChoice;
  codecChoice: ScreenCodecChoice;
  chromaChoice?: ScreenChromaChoice;
  /** Ask the computer for its desktop at this screen's resolution. */
  matchResolution: boolean;
  pacingChoice: ScreenPacingChoice;
  transportMode: ScreenTransportMode;
  controlWanted: boolean;
  audioEnabled?: boolean;
  remotePlatform?: string;
  /** Hint that the previous session to this computer used relay (parallel TURN + direct fast-start). */
  fastRelay?: boolean;
  revision: number;
  onDisplayChange: (display: number) => void;
  onRouteHintChange?: (hint: ScreenRouteHint) => void;
  onExitFullScreen: () => void;
  onHudAction?: (
    action: "toggleControl" | "toggleAudio" | "reconnect" | "disconnect" | "toggleLive" | "liveBargeIn",
  ) => void;
  onStatusChange: (status: RemoteStageStatus) => void;
  /** High-frequency 1 Hz numeric telemetry updates decoupled from structural status re-renders. */
  onTelemetryChange?: (telemetry: RemoteTelemetrySnapshot) => void;
  onFallback?: (reason: string) => void;
  onRegisterAudioUnlock?: (unlock: (() => void) | undefined) => void;
  /** Optional Live controller for native overlay/audio pass-through and WebRTC SVG overlay rendering. */
  liveController?: LiveController;
}
