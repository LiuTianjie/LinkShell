import { requireNativeView, requireOptionalNativeModule } from "expo";
import { Platform, type NativeSyntheticEvent, type ViewProps } from "react-native";
import type { LiveMode, LiveVoiceMode, ScreenMicMode, ScreenMicStatus } from "@linkshell/wire";

export type NativeScreenPath = "lan" | "direct" | "relay";

export interface ScreenState {
  state: "connecting" | "receiving" | "ready" | "failed";
  message?: string;
  maxFps?: number;
  width?: number;
  height?: number;
  path?: NativeScreenPath;
  relayed?: boolean;
  audioAvailable?: boolean;
  micAvailable?: boolean;
  micEnabled?: boolean;
  micStatus?: ScreenMicStatus;
  micLevel?: number;
  micPermission?: "denied";
}

interface Props extends ViewProps {
  url: string;
  maxFps: 60 | 120;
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
  onState: (state: ScreenState) => void;
}

interface NativeProps extends Omit<Props, "onState"> {
  onState: (event: NativeSyntheticEvent<ScreenState>) => void;
}

export const nativeScreenAvailable =
  (Platform.OS === "ios" || Platform.OS === "android") && !!requireOptionalNativeModule("LinkScreen");
const ScreenView = nativeScreenAvailable ? requireNativeView<NativeProps>("LinkScreen") : null;

export function NativeScreen({
  onState,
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
  ...props
}: Props) {
  return ScreenView ? (
    <ScreenView
      {...props}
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
      onState={(event) => onState(event.nativeEvent)}
    />
  ) : null;
}
