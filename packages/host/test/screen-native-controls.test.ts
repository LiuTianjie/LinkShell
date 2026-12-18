import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { viewerPage } from "../src/screen-viewer.js";

describe("the existing viewer over a native picture", () => {
  it("does not open another video connection or trigger a relay fallback", () => {
    const page = viewerPage(), commands: unknown[] = [];
    const settings = page.slice(page.indexOf("const wantVideo ="), page.indexOf("const unseeable ="));
    const socket = page.slice(page.indexOf("const ws ="), page.indexOf("ws.onopen ="));
    const result = new Script(`${settings}\n${socket}\nsend({ t: 'control' }); ({ wantVideo, relayFallback });`).runInNewContext({
      nativePicture: true, app: {}, chrome: { video: true, relayFallback: true },
      query: new URLSearchParams({ video: "1", fallback: "relay" }),
      window: { RTCPeerConnection: {} },
      nativePost: (message: unknown) => commands.push(message),
      WebSocket: class { constructor() { throw new Error("a second media session was opened"); } },
    });
    expect(result).toEqual({ wantVideo: false, relayFallback: false });
    expect(commands).toEqual([{ kind: "signal", message: { t: "control" } }]);
  });

  it("keeps input ordering decisions with the original gesture controller", () => {
    const page = viewerPage();
    const source = ["post", "transmitInput"].map((name) => new RegExp(`function ${name}\\(message, lane\\) \\{[\\s\\S]*?\\n\\}`).exec(page)![0]).join("\n");
    const commands: unknown[] = [];
    const post = new Script(`${source}\npost`).runInNewContext({
      nativePicture: true,
      session: { canInput: () => true, generation: () => undefined },
      nativePost: (message: unknown) => commands.push(message),
    }) as (message: unknown, lane: string) => void;
    post({ t: "move", x: 0.2, y: 0.4 }, "pointer");
    post({ t: "move", x: 0.3, y: 0.4 }, "input");
    post({ t: "down", b: "left", n: 1 }, "input");
    post({ t: "up", b: "left", n: 1 }, "input");
    post({ t: "key", k: "c", m: ["cmd"] }, "input");
    expect(commands).toEqual([
      { kind: "input", message: { t: "move", x: 0.2, y: 0.4 }, replaceable: true },
      { kind: "input", message: { t: "move", x: 0.3, y: 0.4 }, replaceable: false },
      { kind: "input", message: { t: "down", b: "left", n: 1 }, replaceable: false },
      { kind: "input", message: { t: "up", b: "left", n: 1 }, replaceable: false },
      { kind: "input", message: { t: "key", k: "c", m: ["cmd"] }, replaceable: false },
    ]);
  });

  it("enables nativePicture and appManagedLoading from ?transport=native even when chrome arrives late on Android", () => {
    const page = viewerPage();
    const snippet = page.slice(page.indexOf("const nativePicture ="), page.indexOf("document.documentElement.classList.toggle(\"native-picture\""));
    const result = new Script(`${snippet}\n({ nativePicture, appManagedLoading });`).runInNewContext({
      chrome: {},
      app: { postMessage() {} },
      query: new URLSearchParams({ video: "1", transport: "native" }),
    });
    expect(result).toEqual({ nativePicture: true, appManagedLoading: true });
  });

  it("maps WebRTC ICE candidate path types and publishes deduplicated videoPath events to the app", () => {
    const page = viewerPage();
    const snippet = page.slice(page.indexOf("let reportedVideoPath ="), page.indexOf("async function syncVideoPath("));
    const sent: unknown[] = [];
    const api = new Script(`${snippet}\n({ normalizeRtcPath, publishVideoPath });`).runInNewContext({
      tellApp: (message: unknown) => sent.push(message),
    }) as { normalizeRtcPath: (p: string | null) => string | null; publishVideoPath: (p: string | null) => void };
    expect(api.normalizeRtcPath("host")).toBe("lan");
    expect(api.normalizeRtcPath("srflx")).toBe("direct");
    expect(api.normalizeRtcPath("prflx")).toBe("direct");
    expect(api.normalizeRtcPath("relay")).toBe("relay");
    expect(api.normalizeRtcPath(null)).toBeNull();
    api.publishVideoPath("lan");
    api.publishVideoPath("lan");
    api.publishVideoPath("relay");
    api.publishVideoPath(null);
    expect(sent).toEqual([
      { type: "videoPath", path: "lan" },
      { type: "videoPath", path: "relay" },
      { type: "videoPath", path: null },
    ]);
  });
});
