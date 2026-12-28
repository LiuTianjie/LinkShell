# linkshell-screen (Linux Native Media Engine)

Single-process, zero-copy native Linux media engine for LinkShell, reaching parity with macOS `LinkShell.app` and Windows `LinkShell.Media.exe`.

## Architecture

No external `gst-launch-1.0` or `ffmpeg` subprocesses, no stdout Annex-B AUD 1-frame lag, and no capture restarts on bitrate adaptation:

- **Capture (runtime `dlopen`)**:
  - **Wayland**: Pure-Rust D-Bus XDG Desktop Portal (`org.freedesktop.portal.RemoteDesktop` + `ScreenCast` with `persist_mode=2` `restore_token` in `$LINKSHELL_HOME/wayland-portal-token.json`, and pure-Rust GNOME Mutter fallback) -> native `libpipewire-0.3` DMA-BUF capture with `SPA_META_VideoDamage` (real `dirty_pct`) and `SPA_META_Cursor` (separate cursor coordinates + PNG bitmap shapes).
  - **X11**: Native `MIT-SHM` (`XShmGetImage`) + `XDamage` (event-driven idle 0% CPU + exact `dirty_pct`) + `XFixesGetCursorImage` (separate hardware cursor shapes) + `XRandR` multi-monitor geometry and refresh rates.
- **Encoding (in-process, runtime `dlopen`, zero link-time SDK deps)**:
  - **NVIDIA NVENC** (`libcuda.so.1` + `libnvidia-encode.so.1` + optional `libEGL.so.1` DMA-BUF -> CUDA zero-copy): H.264 & HEVC, YUV 4:2:0 & YUV 4:4:4 crisp text, 2-slot hardware LTR (`ltrTrustMode=1`), infinite GOP, instant `FORCEIDR | OUTPUT_SPSPPS`, zero-restart `nvEncReconfigureEncoder`.
  - **AMD / Intel VA-API** (`libva.so.2` + `libva-drm.so.2`): zero-copy `DRM_PRIME_2` DMA-BUF import, GPU VPP scaling & BT.709 CSC, `VAEntrypointEncSliceLP` / `VAEntrypointEncSlice` H.264, infinite GOP, packed SPS/PPS, live RC/HRD bitrate updates, instant on-demand IDR.
  - **In-process `libx264`** (`libx264.so.164`/`.163`/`.160`): zero-delay I420 & I444 fallback with infinite GOP, instant `X264_TYPE_IDR`, and live `x264_encoder_reconfig`.
- **Transport & Framing**:
  - **Native UDP (`native.open`)**: Directly embeds `linkshell-transport::TransportEngine` in-process (Noise-KK + XChaCha20-Poly1305, BBRv2 CC, Cauchy RS-FEC, LTR soft recovery, RFC 5766 TURN, up to 4K/120fps).
  - **Zero-delay Framed Stream (`stream.open`)**: Feeds Host's browser WebRTC (`werift`) and compatibility paths over a `0600` Unix domain socket with length-framed records (0 ms AUD wait, instant PLI `stream.key`, zero-restart `stream.set`, cursor shapes, and desktop audio).
- **Input & Audio**:
  - Dedicated off-I/O-thread input injector with pointer coalescing and held-key (`keydown`/`keyup`) support: Portal `RemoteDesktop` -> X11 `XTest` -> `/dev/uinput` -> graceful Host fallback.
  - Native PipeWire desktop sink-monitor audio (`48 kHz` stereo `PCM16`, 20 ms LinkShell packets).

## Distribution & Building

Prebuilt glibc binaries for Linux `x64` and `arm64` are published to npm as optional platform dependencies of `@linkshell/host`:
- `@linkshell/linux-x64` (`apps/linux/x64`)
- `@linkshell/linux-arm64` (`apps/linux/arm64`)

Normal users get `linkshell-screen` automatically via `npm install -g linkshell-cli` or `linkshell upgrade` (no manual Rust build required).

For local development:

```bash
cargo build --release --manifest-path apps/linux/screen/Cargo.toml
install -Dm755 apps/linux/screen/target/release/linkshell-screen ~/.linkshell/bin/linkshell-screen
```

No system `-dev` headers are required to compile. The host searches `LINKSHELL_LINUX_SCREEN_HELPER`, `$LINKSHELL_APP_BUNDLE/linkshell-screen`, the local checkout's `apps/linux/screen/target/release/linkshell-screen`, the installed `@linkshell/linux-{x64,arm64}` optional package, and `$LINKSHELL_HOME/bin/linkshell-screen`.

## Environment Overrides

- `LINKSHELL_LINUX_ENCODER=nvenc|vaapi|x264` — force a specific in-process encoder backend
- `LINKSHELL_DRM_DEVICE=/dev/dri/renderD128` — select a specific DRM render node for VA-API
- `LINKSHELL_PIPEWIRE_NODE=<id>` — connect directly to a specific PipeWire video node
- `LINKSHELL_WAYLAND_PORTAL=off` — skip XDG Desktop Portal and go straight to GNOME Mutter D-Bus
- `LINKSHELL_NATIVE_TRANSPORT=off` — disable direct Rust UDP transport

## Loopback Receiver Example

```bash
cargo run --manifest-path apps/linux/screen/Cargo.toml --example receiver -- 127.0.0.1
```
