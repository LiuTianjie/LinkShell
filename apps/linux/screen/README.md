# linkshell-screen (Linux)

The Linux sender for the screen's direct UDP transport (`packages/transport-rs`). The host starts
one for each viewer that asks for `transport=native` and talks to it in JSON lines, with the same
`native.*` messages it uses for `LinkShell.Media.exe`.

It does not capture or encode. The host names a capture process (GStreamer or FFmpeg writing
Annex-B H.264 with access-unit delimiters to stdout); this program splits that stream into
pictures and sends them. Input from the viewer is decoded and handed back to the host
(`native.input`), which posts it with its own input control.

```bash
cargo build --release --manifest-path apps/linux/screen/Cargo.toml
install -Dm755 apps/linux/screen/target/release/linkshell-screen ~/.linkshell/bin/linkshell-screen
```

The host looks for `$LINKSHELL_HOME/bin/linkshell-screen` (or `LINKSHELL_LINUX_SCREEN_HELPER`).
Without it a Linux computer still sends a WebRTC video track. It is not in the npm package yet.

`cargo run --example receiver -- <this computer's IP>` is a receiver for trying the sender without
a phone: it takes `{"offer":"…"}` and `{"candidate":"…"}` lines and prints what arrived.

Limits: the encoder is another process, so a key frame comes once a second rather than on request,
and a new bit rate means a new capture. No audio, no cursor shapes (the cursor is in the picture).
