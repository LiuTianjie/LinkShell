# LinkShell for Windows

The Windows desktop app uses the shared Electron workspace and native screen helpers. Builds are available for x64 and ARM64 on Windows 10 1809+ and Windows 11. The setup wrapper uses .NET Framework 4.8. The installed app bundles its browser engine.

From the repository root:

```powershell
corepack pnpm build
corepack pnpm typecheck
corepack pnpm --filter @linkshell/windows test
corepack pnpm --filter @linkshell/windows build:standalone
```

The installer and portable ZIP include the CLI, Host, Node, ConPTY, native screen components and virtual display driver. Users install and sign in to their agents separately. Releases are unsigned and may show SmartScreen or unknown-publisher prompts. Verify packages against the Release checksums. In-app update checks and installation are covered in [the Windows desktop guide](../../docs/windows-desktop.md#更新与卸载).

The packager retains runtime files and licensed components for the selected architecture. It prunes unused Agent binaries, debug files and node-pty build sources. The packaging smoke check verifies the bundled native media self-test, virtual display driver detection, external agents and ConPTY.

Codex discovery first checks the CLI on PATH, then the Windows desktop app's versioned `codex.exe` under `%LOCALAPPDATA%\OpenAI\Codex\bin`. Installing the Codex desktop app is sufficient for conversation discovery; a separate global CLI installation is not required. An explicitly configured command still takes precedence. The existing `CODEX_HOME` setting controls conversation storage.

The Electron app in `apps/desktop` loads the shared interface from `apps/desktop-ui`. Local sessions connect over a named pipe. The workspace handles conversations, approvals, terminals, files, worktrees and port previews. Management and tray actions are integrated into the same app. Ctrl+1 and Ctrl+2 switch views. The Host continues running after the UI exits.

Browser playback uses Chromium WebRTC. Screen and preview surfaces use isolated origins and message bridges. The installer smoke check exercises the packaged workspace. The Windows update and model UI suites cover installer recovery, the private Host connection and session interactions on CI.

`node apps/windows/scripts/build.mjs --qa` builds an isolated live-host launcher (`LinkShell.QA.exe`), a labeled design preview (`LinkShell.Preview.exe`), and a harmless input fixture (`LinkShell.InputQA.exe`). These executables and preview fixtures are excluded from the standalone package. Agent marks reuse the mobile assets and the Mac light/dark treatments.

The WPF installer shows the destination, byte-based extraction progress, service recovery stages, safe cancellation before replacement, retryable errors, and an optional launch on completion. Application and installer icons share a rounded rectangle mask. `node apps/windows/scripts/installer.mjs` rebuilds only the installer from the checksum-verified portable ZIP; run a full standalone build if the bundled app changed. `node apps/windows/scripts/installer-qa.mjs` builds `LinkShell.SetupQA.exe`: it runs the real extractor in an isolated `build/install-qa-*` directory and substitutes the shortcut callback, without touching installed apps, user services, or the Start menu.

Ordinary screen sharing uses the interactive desktop. The optional system control service supports elevated windows, UAC and the lock screen. Capture tests require access to the input desktop. Physical input and phone playback require separate device validation. See [the Windows guide](../../docs/windows-desktop.md) for installation, limitations, and the acceptance checklist.

Screen video and Fusion media run in the native C++20 `libwebrtc` engine (`LinkShell.Media.exe`, built from `apps/windows/media/` against checksum-pinned prebuilt Google `libwebrtc` M150 static libraries for x64 and ARM64). It uses GPU zero-copy Windows.Graphics.Capture / DXGI Desktop Duplication → D3D11 VideoProcessor NV12 conversion → Media Foundation hardware MFT (H.264 and H.265/HEVC on NVIDIA/AMD/Intel/Qualcomm GPUs, with live zero-restart `SetRates` and instant PLI IDR), plus `WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:0`, live `rtc.configure` reuse, physical key scan codes (`keys: true`), cursor shape sync, and WASAPI loopback audio. The bundle no longer ships FFmpeg.

For headless machines or resolution matching, the bundle ships the SignPath-signed MIT IddCx Virtual Display Driver (`vdd/`, `VirtualDrivers/Virtual-Display-Driver`, x64 and ARM64), which users can install, enable, disable, or uninstall with one click from LinkShell Desktop Settings. `LinkShell.Screen.exe` is built from the same C++20 CMake project (`apps/windows/media/`) as a standalone static-CRT (`/MT`) Win32 binary without `libwebrtc`, handling the optional `LocalSystem` elevated control/UAC service, Fusion window/Start-menu/clipboard helper, DXGI/GDI JPEG fallback, and offline driver installation (only the outer setup wrapper `LinkShell.Setup.exe` still uses `.NET Framework 4.8` WPF).

When video cannot start or ICE cannot connect, the same viewer falls back to JPEG. That path uses DXGI/GPU scaling with GDI compatibility, targets up to 30 fps, and keeps its bounded acknowledgement window, unchanged-frame suppression and sharper still frames. Both paths pause when the viewer is hidden. `LINKSHELL_SCREEN_VIDEO=off` forces this fallback; `LINKSHELL_WINDOWS_ENCODER=h264_amf|h264_nvenc|h264_qsv|h264_mf` selects an encoder for diagnostics. Compatible viewers can use TURN when the gateway supplies credentials and direct video is unavailable.

`node apps/windows/scripts/video-check.mjs` exercises real capture, encrypted video reception, input dry run, pause/resume and JPEG fallback. `node apps/windows/scripts/video-browser-check.mjs` runs the shipped viewer in isolated headless Edge and records decode/presentation metrics. These checks require an unlocked desktop; they do not replace physical-phone or other-GPU validation.

For diagnostics, `LINKSHELL_SCREEN_CAPTURE=gdi` selects the compatibility capture and `LINKSHELL_SCREEN_DIAGNOSTICS=1` prints capture timing averages to stderr. `node apps/windows/scripts/screen-benchmark.mjs <helper.exe> 1280 30 10` measures actual output on the current desktop; unchanged-frame suppression means a still desktop intentionally reports a low FPS. `media/test/helper_core_test.cpp` provides portable C++20 unit coverage for the helper's protocol, XML, INF, Fusion app resolution, and scan-code logic.
