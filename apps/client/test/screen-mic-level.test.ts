import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("mobile remote microphone menu-bar toggle contract", () => {
  it("removes floating ScreenMicDock overlay and keeps mic controlled strictly from menu bars in hands-free mode", () => {
    const sessionSource = readFileSync(resolve(process.cwd(), "src/lib/screen-session.tsx"), "utf8");
    const screenSource = readFileSync(resolve(process.cwd(), "src/screens/screen-screen.tsx"), "utf8");
    const paneSource = readFileSync(resolve(process.cwd(), "src/components/native-screen-pane.tsx"), "utf8");
    const linkScreenIndex = readFileSync(resolve(process.cwd(), "modules/link-screen/index.tsx"), "utf8");

    expect(existsSync(resolve(process.cwd(), "src/components/screen-mic-dock.tsx"))).toBe(false);
    expect(sessionSource).not.toContain("ScreenMicDock");
    expect(sessionSource).not.toContain("useState(0); // micLevel");
    expect(sessionSource).not.toContain("const [micLevel, setMicLevel]");
    expect(sessionSource).not.toContain("micLevel: number");
    expect(sessionSource).toContain('micMode="handsfree"');
    expect(sessionSource).toContain("sameMicStatus(");
    expect(sessionSource).toContain("promptInstallMic");
    expect(screenSource).toContain('key: "mic"');
    expect(screenSource).toContain("toggleMic()");
    expect(paneSource).toContain('micMode = "handsfree"');
    expect(linkScreenIndex).toContain('micMode = "handsfree"');
  });

  it("defaults native iOS and Android LinkScreen modules to hands-free mode", () => {
    const iosModule = readFileSync(resolve(process.cwd(), "modules/link-screen/ios/LinkScreenModule.swift"), "utf8");
    const iosConn = readFileSync(resolve(process.cwd(), "modules/link-screen/ios/ScreenConnection.swift"), "utf8");
    const iosAudio = readFileSync(resolve(process.cwd(), "modules/link-screen/ios/ScreenAudioPlayer.swift"), "utf8");
    const androidModule = readFileSync(resolve(process.cwd(), "modules/link-screen/android/src/main/java/expo/modules/linkscreen/LinkScreenModule.kt"), "utf8");
    const androidView = readFileSync(resolve(process.cwd(), "modules/link-screen/android/src/main/java/expo/modules/linkscreen/LinkScreenView.kt"), "utf8");
    const androidConn = readFileSync(resolve(process.cwd(), "modules/link-screen/android/src/main/java/expo/modules/linkscreen/ScreenConnectionAndroid.kt"), "utf8");
    const androidCapturer = readFileSync(resolve(process.cwd(), "modules/link-screen/android/src/main/java/expo/modules/linkscreen/ScreenMicCapturerAndroid.kt"), "utf8");

    expect(iosModule).toContain('Prop("micMode", "handsfree")');
    expect(iosConn).toContain('private var micMode = "handsfree"');
    expect(iosAudio).toContain('private var micMode = "handsfree"');
    expect(androidModule).toContain('Prop("micMode", "handsfree")');
    expect(androidView).toContain('private var micMode: String = "handsfree"');
    expect(androidConn).toContain('private var micMode = "handsfree"');
    expect(androidCapturer).toContain("private var handsfree = true");
  });
});
