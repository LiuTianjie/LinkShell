import { describe, expect, it } from "vitest";
import { needsMutterScreenCast, openMutterScreenCast } from "../src/linux-mutter.js";

const script = (source: string) => openMutterScreenCast(process.execPath, ["-e", source], 2000);

describe("Mutter screencast", () => {
  it("is needed only for GStreamer capture on GNOME without a chosen node", () => {
    const gnome = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" };
    expect(needsMutterScreenCast("wayland-gst-x264", gnome)).toBe(true);
    expect(needsMutterScreenCast("wayland-ffmpeg-mjpeg", gnome)).toBe(true);
    expect(needsMutterScreenCast("wayland-wf-recorder", gnome)).toBe(false);
    expect(needsMutterScreenCast("x11-ffmpeg", gnome)).toBe(false);
    expect(needsMutterScreenCast("wayland-gst-x264", { XDG_CURRENT_DESKTOP: "KDE" })).toBe(false);
    expect(needsMutterScreenCast("wayland-gst-x264", { ...gnome, LINKSHELL_PIPEWIRE_NODE: "42" })).toBe(false);
  });

  it("returns the node the helper prints and releases it on close", async () => {
    const cast = await script("console.log(57); process.stdin.resume()");
    expect(cast?.node).toBe("57");
    cast?.close();
  });

  it("returns undefined when the helper fails", async () => {
    expect(await script("process.exit(1)")).toBeUndefined();
    expect(await openMutterScreenCast("linkshell-no-such-command", [])).toBeUndefined();
  });
});
