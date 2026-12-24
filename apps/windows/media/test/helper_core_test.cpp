#include "helper/helper_core.hpp"
#include "native_core.hpp"

#include <cassert>
#include <cmath>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

using namespace linkshell::helper;
using namespace linkshell::native_core;

int main() {
  // 1. Constant-time token comparison.
  assert(ConstantTimeEquals("abcdef0123456789", "abcdef0123456789"));
  assert(!ConstantTimeEquals("abcdef0123456789", "abcdef0123456788"));
  assert(!ConstantTimeEquals("abcdef", "abcdef0"));
  assert(!ConstantTimeEquals("", "a"));
  assert(!ConstantTimeEquals("", ""));

  // 2. Base64 & hex round-trip.
  const std::string payload = "C:\\Users\\测试\\AppData\\Local\\.linkshell";
  const std::string b64 = Base64EncodeBytes(reinterpret_cast<const uint8_t*>(payload.data()), payload.size());
  std::vector<uint8_t> decoded;
  assert(Base64DecodeBytes("  " + b64 + "\r\n", &decoded));
  assert(std::string(reinterpret_cast<const char*>(decoded.data()), decoded.size()) == payload);
  assert(!Base64DecodeBytes("abc", &decoded));     // invalid length
  assert(!Base64DecodeBytes("ab$=", &decoded));    // invalid character

  const uint8_t sample_hash[4] = {0x00, 0x9a, 0xff, 0x10};
  assert(HexEncode(sample_hash, 4) == "009aff10");

  // 3. VDD settings XML generation & clamping.
  const std::string xml_custom = BuildVddSettingsXml(2880, 1800, 90, 1);
  assert(xml_custom.find("<count>1</count>") != std::string::npos);
  assert(xml_custom.find("<width>2880</width>") != std::string::npos);
  assert(xml_custom.find("<height>1800</height>") != std::string::npos);
  assert(xml_custom.find("<refresh_rate>90</refresh_rate>") != std::string::npos);
  assert(xml_custom.find("<width>1920</width>") != std::string::npos);

  const std::string xml_clamped = BuildVddSettingsXml(801, 601, 500, 9);
  assert(xml_clamped.find("<count>2</count>") != std::string::npos);
  assert(xml_clamped.find("<width>800</width>") != std::string::npos);
  assert(xml_clamped.find("<height>600</height>") != std::string::npos);
  assert(xml_clamped.find("<refresh_rate>144</refresh_rate>") != std::string::npos);

  const std::string xml_ignored_tiny = BuildVddSettingsXml(100, 100, 60, -3);
  assert(xml_ignored_tiny.find("<count>0</count>") != std::string::npos);
  assert(xml_ignored_tiny.find("<width>100</width>") == std::string::npos);

  // Standard 1920x1080 should not duplicate the resolution block.
  const std::string xml_std = BuildVddSettingsXml(1920, 1080, 60, 1);
  const size_t first_1920 = xml_std.find("<width>1920</width>");
  assert(first_1920 != std::string::npos);
  assert(xml_std.find("<width>1920</width>", first_1920 + 1) == std::string::npos);

  // 4. pnputil OEM INF extraction across localized outputs.
  const std::string pnputil_out =
      "Microsoft PnP Utility\r\n\r\n"
      "Published Name:     oem12.inf\r\n"
      "Original Name:      otherdriver.inf\r\n"
      "Provider Name:      Contoso\r\n\r\n"
      "发布名称:           oem47.inf\r\n"
      "原始名称:           MttVDD.inf\r\n"
      "提供程序名称:       MikeTheTech\r\n\r\n"
      "Published Name:     OEM47.INF\r\n"
      "Driver Description: IddSampleDriver\r\n\r\n"
      "Published Name:     oem89.inf\r\n"
      "Driver Description: IddSampleDriver\r\n";
  const auto infs = ExtractMttVddOemInfs(pnputil_out);
  assert(infs.size() == 2);
  assert(infs[0] == "oem47.inf");
  assert(infs[1] == "oem89.inf");

  // 5. Fusion self-exclusion & window->app resolution.
  assert(IsOwnLinkShellEntry("com.bd.linkshell", ""));
  assert(IsOwnLinkShellEntry("SomeApp", "C:\\Program Files\\LinkShell\\ScreenService\\LinkShell.Screen.exe"));
  assert(IsOwnLinkShellEntry("SomeApp", "C:\\Users\\me\\AppData\\Local\\Programs\\LinkShell\\LinkShell.Viewer.exe"));
  assert(!IsOwnLinkShellEntry("Microsoft.WindowsNotepad_8wekyb3d8bbwe!App", "C:\\Windows\\notepad.exe"));

  // 5b. Strict --parent-pid parsing (rejects negative numbers, whitespace, overflow, zero, and self PID).
  assert(ParseParentPidValue("1234", 9999) == 1234u);
  assert(ParseParentPidValue("4294967295", 9999) == 4294967295u);
  assert(ParseParentPidValue("4294967296", 9999) == 0u);
  assert(ParseParentPidValue("0", 9999) == 0u);
  assert(ParseParentPidValue("-1", 9999) == 0u);
  assert(ParseParentPidValue(" 1234", 9999) == 0u);
  assert(ParseParentPidValue("+1234", 9999) == 0u);
  assert(ParseParentPidValue("1234abc", 9999) == 0u);
  assert(ParseParentPidValue("9999", 9999) == 0u);
  {
    const char* argv_split[] = {"LinkShell.Media.exe", "--engine", "--parent-pid", "4321"};
    assert(ParseParentPidArgs(4, argv_split, 100) == 4321u);
    const char* argv_eq[] = {"LinkShell.Viewer.exe", "--parent-pid=8765"};
    assert(ParseParentPidArgs(2, argv_eq, 100) == 8765u);
    const char* argv_neg[] = {"LinkShell.Viewer.exe", "--parent-pid", "-1"};
    assert(ParseParentPidArgs(3, argv_neg, 100) == 0u);
    const char* argv_self[] = {"LinkShell.Viewer.exe", "--parent-pid=100"};
    assert(ParseParentPidArgs(2, argv_self, 100) == 0u);
    const char* argv_missing[] = {"LinkShell.Viewer.exe", "--parent-pid"};
    assert(ParseParentPidArgs(2, argv_missing, 100) == 0u);
  }

  CiStringSet catalog = {"Chrome", "Chrome._crx_abcd", "Notepad", "Code"};
  CiStringSet fused = {"Chrome", "Code"};
  CiStringMap<std::string> aliases = {{"CodeHelper.exe", "Code"}};

  // Direct fused AUMID match (case-insensitive, returns canonical fused casing).
  assert(ResolveWindowApp("chrome", "", "", fused, catalog, aliases) == "Chrome");
  // Separate catalog PWA (`Chrome._crx_abcd`) is NOT conflated with main `Chrome` when unfused.
  assert(ResolveWindowApp("Chrome._crx_abcd", "Chrome", "", fused, catalog, aliases) == "Chrome._crx_abcd");
  // Profile suffix (`Chrome.UserData.Profile1`) folds into fused `Chrome` because it's not a separate catalog entry.
  assert(ResolveWindowApp("Chrome.UserData.Profile1", "Chrome", "", fused, catalog, aliases) == "Chrome");
  // PID owner inherits fused app only when window doesn't identify as another known catalog app.
  assert(ResolveWindowApp("", "unknown.exe", "Code", fused, catalog, aliases) == "Code");
  assert(ResolveWindowApp("", "Notepad", "Code", fused, catalog, aliases) == "Notepad");
  // Learned alias maps helper exe to fused app.
  assert(ResolveWindowApp("", "codehelper.exe", "", fused, catalog, aliases) == "Code");

  // 6. W3C KeyboardEvent.code -> Set-1 ScanCode + extended flag.
  uint16_t scan = 0;
  bool ext = false;
  assert(TryMapW3cCodeToScan("KeyA", &scan, &ext) && scan == 0x1E && !ext);
  assert(TryMapW3cCodeToScan("ArrowRight", &scan, &ext) && scan == 0x4D && ext);
  assert(TryMapW3cCodeToScan("NumpadEnter", &scan, &ext) && scan == 0x1C && ext);
  assert(TryMapW3cCodeToScan("Enter", &scan, &ext) && scan == 0x1C && !ext);
  assert(TryMapW3cCodeToScan("MetaLeft", &scan, &ext) && scan == 0x5B && ext);
  assert(TryMapW3cCodeToScan("Pause", &scan, &ext) && scan == 0x45 && !ext);
  assert(TryMapW3cCodeToScan("NumLock", &scan, &ext) && scan == 0x45 && ext);
  assert(TryMapW3cCodeToScan("IntlBackslash", &scan, &ext) && scan == 0x56 && !ext);
  assert(!TryMapW3cCodeToScan("UnknownCode", &scan, &ext));

  assert(MapNamedKeyToVk("Enter") == 0x0D);
  assert(MapNamedKeyToVk("ArrowUp") == 0x26);
  assert(MapNamedKeyToVk("F12") == 0x7B);
  assert(MapNamedKeyToVk("UnknownKey") == 0);

  // 7. Candidate IPv4 filtering & ranking (allow Tailscale/WireGuard tunnel, exclude WSL/Hyper-V/Fake-IP, LAN first).
  {
    std::vector<CandidateIpEntry> entries = {
        {"127.0.0.1", "Loopback", "Software Loopback", false, false},
        {"169.254.12.34", "Ethernet 2", "Realtek PCIe", false, false},
        {"198.18.0.1", "Meta", "Mihomo TUN", true, false},
        {"172.24.16.1", "vEthernet (WSL (Hyper-V firewall))", "Hyper-V Virtual Ethernet Adapter", false, false},
        {"100.116.180.12", "Tailscale", "Tailscale Tunnel", true, false},
        {"192.168.1.42", "Wi-Fi", "Intel Wi-Fi 6E", false, true},
        {"172.17.0.1", "vEthernet (DockerNAT)", "Hyper-V Virtual Ethernet Adapter", false, false},
        {"10.0.0.5", "WireGuard", "WireGuard Tunnel", true, false},
    };
    auto ips = SelectCandidateIPs(entries);
    assert(ips.size() == 3);
    assert(ips[0] == "192.168.1.42");    // Physical LAN first
    assert(ips[1] == "100.116.180.12");  // Tailscale tunnel allowed after LAN
    assert(ips[2] == "10.0.0.5");        // WireGuard tunnel allowed after LAN

    // Isolated VM fallback: gatewayed Hyper-V external switch kept when no physical NIC exists.
    std::vector<CandidateIpEntry> vm_only = {
        {"10.20.0.15", "vEthernet (External)", "Hyper-V Virtual Ethernet Adapter", false, true},
    };
    auto vm_ips = SelectCandidateIPs(vm_only);
    assert(vm_ips.size() == 1 && vm_ips[0] == "10.20.0.15");
  }

  // 8. DecodeGate: needsKey after Reset()/error preserves LTR-refresh while rejecting dependent deltas.
  {
    DecodeGate gate;
    gate.OnMftCreated();
    assert(!gate.ShouldAccept(0, false));                    // reject P before first IDR
    assert(!gate.ShouldAccept(kFrameFlagLtrRefresh, false)); // reject LTR-P before first IDR on fresh MFT
    assert(gate.ShouldAccept(kFrameFlagKey, true));          // accept IDR
    gate.OnFrameDecoded(kFrameFlagKey, true);
    assert(gate.ShouldAccept(0, false));                     // accept normal delta

    gate.OnReset();
    assert(!gate.ShouldAccept(0, false));                    // gate stale delta after Reset()
    assert(gate.ShouldAccept(kFrameFlagLtrRefresh, false));  // preserve LTR-refresh frame!
    gate.OnFrameDecoded(kFrameFlagLtrRefresh, false);
    assert(gate.ShouldAccept(0, false));                     // resumed cleanly without giant IDR!

    gate.OnRecoverableError();
    assert(!gate.ShouldAccept(0, false));
    assert(gate.ShouldAccept(kFrameFlagLtrRefresh, false));
  }

  // 9. Compact 7-byte & 3-byte click payloads + CompactPointerState scroll fixed-point scaling.
  {
    auto p7 = PackClickPayload(1, 3, 0x05, 0xABCD, 0x1234);
    assert(p7.size() == 7);
    ClickPayload decoded{};
    assert(UnpackClickPayload(p7.data(), p7.size(), &decoded));
    assert(decoded.button == 1 && decoded.clicks == 3 && decoded.mods == 0x05);
    assert(decoded.has_coords && decoded.x_u16 == 0xABCD && decoded.y_u16 == 0x1234);

    const uint8_t p3[3] = {2, 2, 0x02};
    assert(UnpackClickPayload(p3, sizeof(p3), &decoded));
    assert(decoded.button == 2 && decoded.clicks == 2 && decoded.mods == 0x02 && !decoded.has_coords);

    const uint8_t bad[2] = {1, 1};
    assert(!UnpackClickPayload(bad, sizeof(bad), &decoded));

    assert(ScaleScrollToI16(12.5) == 125);
    assert(ScaleScrollToI16(-60.0) == -600);
    assert(std::abs(DecodeScrollFromI16(125) - 12.5) < 1e-6);
    assert(ScaleScrollToI16(99999.0) == 32767);
    assert(ScaleScrollToI16(-99999.0) == -32767);
  }

  // 10. Triple-click tracker & 1000Hz mouse move coalescer + UTF-8 chunking.
  {
    MultiClickTracker clicks;
    assert(clicks.RecordClick(1, 1000, 100, 200, 500, 8, 8) == 1);
    assert(clicks.RecordClick(1, 1150, 101, 200, 500, 8, 8) == 2);
    assert(clicks.RecordClick(1, 1300, 100, 201, 500, 8, 8) == 3);
    assert(clicks.RecordClick(1, 1450, 100, 201, 500, 8, 8) == 1);  // wraps after triple
    assert(clicks.RecordClick(1, 2500, 100, 201, 500, 8, 8) == 1);  // timeout reset
    assert(clicks.RecordClick(2, 2600, 100, 201, 500, 8, 8) == 1);  // button change reset

    PointerCoalescer coal(4000);
    auto m1 = coal.OnMove(1000, 100, 100, 0, 0);
    assert(m1.has_value() && m1->x == 100);
    assert(!coal.OnMove(2000, 110, 100, 0, 0).has_value());  // coalesced within 4ms
    assert(!coal.OnMove(3000, 120, 100, 0, 0).has_value());  // overwrites pending
    assert(coal.has_pending());
    auto flushed = coal.FlushPending(3500);
    assert(flushed.has_value() && flushed->x == 120);        // trailing pixel preserved!
    auto m2 = coal.OnMove(4000, 125, 100, 1, 0);             // button change flushes immediately
    assert(m2.has_value() && m2->buttons == 1);

    std::string cjk;
    for (int i = 0; i < 300; ++i) cjk += "\xe4\xb8\xad";  // 900 UTF-8 bytes (3 bytes each)
    auto chunks = ChunkUtf8Text(cjk, 768);
    assert(chunks.size() == 2);
    assert(chunks[0].size() == 768);  // 256 complete 3-byte chars, never split mid-codepoint
    assert(chunks[1].size() == 132);
    assert(chunks[0] + chunks[1] == cjk);
  }

  // 11. Adaptive AudioJitterBuffer (20-40ms target, smooth crossfade trim & underrun fade).
  {
    AudioJitterBuffer jb;
    std::vector<int16_t> tone(960 * 2, 10000);  // 20 ms at 48 kHz stereo
    jb.PushStereoFrames(tone.data(), 960, 100'000);
    assert(jb.primed());
    assert(jb.target_ms() == 20);

    // Push burst exceeding 60 ms hard cap -> trimmed smoothly down to target_ms.
    for (int i = 1; i <= 5; ++i) {
      jb.PushStereoFrames(tone.data(), 960, 100'000 + i * 20'000);
    }
    assert(jb.BufferedFrames() <= static_cast<size_t>(AudioJitterBuffer::kHardCapMs) * AudioJitterBuffer::kFramesPerMs);

    std::vector<int16_t> out(480 * 2, 0);
    size_t got = jb.PullAvailableStereoFrames(out.data(), 480);
    assert(got == 480);
    // First pulled sample after prime must fade in from near-zero rather than full step.
    assert(std::abs(out[0]) < 500);
    assert(out[479 * 2] == 10000);

    // Realistic WASAPI event-driven streaming test: 20 ms incoming packets (960 frames)
    // paired with 25 ms endpoint ceiling (1200 frames) and 10 ms (480 frames) WASAPI callbacks.
    // Must stay continuously primed with ZERO underruns, ZERO re-primes, and ZERO silence gaps!
    AudioJitterBuffer stream_jb;
    size_t endpoint_padding = 0;
    const size_t max_endpoint_frames = 1200;  // 25 ms @ 48 kHz
    int underruns = 0;
    size_t total_pulled = 0;
    std::vector<int16_t> scratch(max_endpoint_frames * 2, 0);
    for (int tick_ms = 0; tick_ms < 200; tick_ms += 10) {
      // Simulate 10 ms of hardware audio consumption between callbacks.
      endpoint_padding = (endpoint_padding > 480) ? (endpoint_padding - 480) : 0;

      // Incoming 20 ms Opus/PCM packet arrives at 0, 20, 40, ... ms.
      if (tick_ms % 20 == 0) {
        stream_jb.PushStereoFrames(tone.data(), 960, static_cast<int64_t>(tick_ms) * 1000);
      }
      assert(stream_jb.primed());

      // Exact PumpFromJitterBuffer logic: never request more than BufferedFrames(); never
      // unprime while endpoint_padding > 0.
      if (endpoint_padding < max_endpoint_frames) {
        const size_t want_out = max_endpoint_frames - endpoint_padding;
        const size_t buffered = stream_jb.BufferedFrames();
        if (buffered > 0) {
          const size_t pull = std::min(want_out, buffered);
          size_t got_frames = stream_jb.PullAvailableStereoFrames(scratch.data(), pull);
          assert(got_frames == pull);
          // Every sample after the initial 2 ms prime fade-in must remain full amplitude (no chop!).
          if (tick_ms >= 20) {
            assert(scratch[0] == 10000);
            assert(scratch[(got_frames - 1) * 2] == 10000);
          }
          endpoint_padding += got_frames;
          total_pulled += got_frames;
        } else if (endpoint_padding == 0) {
          ++underruns;
          stream_jb.EmitUnderrunFadeOut(scratch.data(), std::min<size_t>(want_out, 480));
        }
      }
      assert(stream_jb.primed());
    }
    assert(underruns == 0);
    assert(total_pulled == 10 * 960);

    // True endpoint underrun (`endpoint_padding == 0 && BufferedFrames() == 0`) fades smoothly
    // to silence and drops `primed_` so the next burst re-primes cleanly without a pop.
    assert(stream_jb.BufferedFrames() == 0);
    std::vector<int16_t> fade(240 * 2, 12345);
    size_t faded = stream_jb.EmitUnderrunFadeOut(fade.data(), 240);
    assert(faded == 240);
    assert(!stream_jb.primed());
    assert(fade[0] > 9000 && fade[0] < 10000);
    assert(fade[95 * 2] == 0);
    assert(fade[239 * 2] == 0);
  }

  // 12. Precise QPC FrameRateCapper & Async PendingFrameMetaQueue & Combined Move+Dirty Rects.
  {
    FrameRateCapper capper;
    int emitted = 0;
    // Simulate 240 Hz desktop monitor (4166 us cadence) with 60 fps cap over 1 second.
    for (int64_t t = 0; t < 1'000'000; t += 4166) {
      if (capper.TryConsume(t, 60, false)) ++emitted;
    }
    assert(emitted >= 59 && emitted <= 61);
    assert(capper.TryConsume(1'001'000, 60, true));  // urgent IDR bypasses interval

    PendingFrameMetaQueue fifo;
    fifo.Push({true, true, 0, 11, false, 1000, 100});
    fifo.Push({false, false, 0, 0, false, 2000, 5});
    auto first = fifo.PopOrDefault();
    assert(first.force_key && first.mark_ltr && first.ltr_token == 11 && first.captured_us == 1000);
    auto second = fifo.PopOrDefault();
    assert(!second.force_key && !second.mark_ltr && second.captured_us == 2000);
    assert(fifo.Empty());

    // Scrolling with tiny 2% dirty strip + 80% MoveRect reports ~82%, NOT 2%.
    std::vector<PixelRect> dirty = {{0, 1058, 1920, 1080}};
    std::vector<PixelRect> moves = {{0, 0, 1920, 864}};
    uint8_t pct = ComputeCombinedDirtyPct(1920, 1080, dirty, moves);
    assert(pct >= 80 && pct <= 84);
  }

  // 13. DXGI tearing safety policy & Wi-Fi-safe LanFloorCore (#12 regression guard).
  {
    assert(!ShouldUseAllowTearing(false, true, true, false, false));   // never on DirectComposition
    assert(!ShouldUseAllowTearing(false, true, false, true, false));   // never on WS_CHILD
    assert(!ShouldUseAllowTearing(false, true, false, false, true));   // never with SetWindowRgn cutout
    assert(!ShouldUseAllowTearing(true, true, false, false, false));   // never in smooth VSync mode
    assert(ShouldUseAllowTearing(false, true, false, false, false));   // only valid on top-level non-cutout

    LanFloorCore lf;
    LanFloorCore::Endpoint loc{"host", "192.168.1.9"};
    LanFloorCore::Endpoint rem{"host", "192.168.1.16"};
    // 4-second window: first 3 seconds must NOT apply floor yet!
    for (int i = 0; i < 3; ++i) {
      auto a = lf.Judge({loc, rem, 4.0, 0.0, 1.0}, 20'000'000);
      assert(a.kind == LanFloorCore::ActionKind::kKeep);
    }
    // 4th calm second applies safe 8 Mbps floor (NOT 16 Mbps!).
    auto applied = lf.Judge({loc, rem, 4.0, 0.0, 1.0}, 20'000'000);
    assert(applied.kind == LanFloorCore::ActionKind::kApply);
    assert(applied.floor_bps == 8'000'000);

    // High packet loss lifts floor; after 2 lifts, floor stays lifted permanently.
    auto lift1 = lf.Judge({loc, rem, 15.0, 0.08, 2.0}, 20'000'000);
    assert(lift1.kind == LanFloorCore::ActionKind::kLift && lf.lifts() == 1);
    for (int i = 0; i < 33; ++i) {
      lf.Judge({loc, rem, 4.0, 0.0, 1.0}, 20'000'000);
    }
    assert(lf.current_floor().has_value());
    auto lift2 = lf.Judge({loc, rem, 15.0, 0.09, 2.0}, 20'000'000);
    assert(lift2.kind == LanFloorCore::ActionKind::kLift && lf.lifts() == 2);
    for (int i = 0; i < 60; ++i) {
      auto a = lf.Judge({loc, rem, 3.0, 0.0, 1.0}, 20'000'000);
      assert(a.kind == LanFloorCore::ActionKind::kKeep);
    }
    assert(!lf.current_floor().has_value());
  }

  // 14. Receiver VideoDecodeQueue (24-slot Wi-Fi burst drain, KEY/LTR superseding, 400ms age cap, soft status codes).
  {
    static_assert(VideoDecodeQueue<uint32_t>::kMaxPendingFrames == 24);
    static_assert(kDecodeError == 0 && kDecodeOk == 1 && kDecodeSoftDiscontinuity == 2);

    // 12-frame Wi-Fi `take_ready()` burst must drain cleanly with 0 sheds and 0 discontinuities.
    VideoDecodeQueue<uint32_t> q;
    int shed_count = 0;
    for (uint32_t fid = 100; fid < 112; ++fid) {
      if (q.Enqueue(fid, false, 1'000'000 + static_cast<int64_t>(fid - 100) * 100)) {
        ++shed_count;
      }
    }
    assert(shed_count == 0);
    assert(q.Size() == 12);
    for (uint32_t fid = 100; fid < 112; ++fid) {
      VideoDecodeQueue<uint32_t>::Entry e{};
      assert(q.Pop(1'020'000, &e));
      assert(e.value == fid && !e.dropped_prior_delta);
    }
    assert(q.Empty());

    // Incoming independent KEY / LTR-refresh frame immediately supersedes stale delta backlog.
    for (uint32_t fid = 200; fid < 210; ++fid) {
      assert(!q.Enqueue(fid, false, 2'000'000 + static_cast<int64_t>(fid - 200) * 1000));
    }
    assert(!q.Enqueue(210, true, 2'015'000));
    assert(q.Size() == 1);
    VideoDecodeQueue<uint32_t>::Entry key_e{};
    assert(q.Pop(2'016'000, &key_e));
    assert(key_e.value == 210 && key_e.independent && !key_e.dropped_prior_delta);

    // Overflow past 24 frames NEVER destroys an unread front KEY/LTR frame, while flagging soft discontinuity on tail.
    assert(!q.Enqueue(300, true, 3'000'000));
    for (uint32_t i = 1; i <= 23; ++i) {
      assert(!q.Enqueue(300 + i, false, 3'000'000 + static_cast<int64_t>(i) * 1000));
    }
    assert(q.Size() == 24);
    assert(q.Enqueue(324, false, 3'024'000));  // 25th frame triggers overflow shed
    assert(q.Size() == 2);
    VideoDecodeQueue<uint32_t>::Entry front_key{};
    VideoDecodeQueue<uint32_t>::Entry tail_delta{};
    assert(q.Pop(3'025'000, &front_key));
    assert(front_key.value == 300 && front_key.independent && !front_key.dropped_prior_delta);
    assert(q.Pop(3'026'000, &tail_delta));
    assert(tail_delta.value == 324 && !tail_delta.independent && tail_delta.dropped_prior_delta);

    // 300 ms Wi-Fi pause must NOT trip the 400 ms age guard; > 400 ms sheds cleanly to latest with soft discontinuity.
    assert(!q.Enqueue(400, false, 4'000'000));
    assert(!q.Enqueue(401, false, 4'016'000));
    assert(!q.Enqueue(402, false, 4'032'000));
    VideoDecodeQueue<uint32_t>::Entry within_pause{};
    assert(q.Pop(4'300'000, &within_pause));  // 300 ms <= 400 ms age guard
    assert(within_pause.value == 400 && !within_pause.dropped_prior_delta);
    VideoDecodeQueue<uint32_t>::Entry aged{};
    assert(q.Pop(4'460'000, &aged));  // 444 ms > 400 ms age guard
    assert(aged.value == 402 && aged.dropped_prior_delta);
    assert(q.Empty());
  }

  // 15. Phase 6B: Global IPv6 (2000::/3) filtering/ranking, EarlyCandidateQueue FIFO, RelayedPathTracker & TURN helpers.
  {
    assert(IsGlobalUnicastIpv6("2408:8207:1234:5678::1"));
    assert(IsGlobalUnicastIpv6("2409:8a1e:abcd:1234:5678:9abc:def0:1"));
    assert(IsGlobalUnicastIpv6("2606:4700:4700::1111"));
    assert(IsGlobalUnicastIpv6("2408:8207::"));
    assert(!IsGlobalUnicastIpv6("::1"));                           // loopback
    assert(!IsGlobalUnicastIpv6("::"));                            // unspecified
    assert(!IsGlobalUnicastIpv6("fe80::1a2b:3c4d:5e6f:7890"));     // link-local
    assert(!IsGlobalUnicastIpv6("fe80::1%12"));                    // scoped link-local
    assert(!IsGlobalUnicastIpv6("fc00::1"));                       // ULA
    assert(!IsGlobalUnicastIpv6("fd7a:115c:a1e0::ab12:cd34"));     // Tailscale ULA
    assert(!IsGlobalUnicastIpv6("ff02::1"));                       // multicast
    assert(!IsGlobalUnicastIpv6("::ffff:192.168.1.1"));            // IPv4-mapped
    assert(!IsGlobalUnicastIpv6("2001:db8::1"));                   // RFC 3849 documentation
    assert(!IsGlobalUnicastIpv6("2001:0::1"));                     // Teredo
    assert(!IsGlobalUnicastIpv6("2002:c000:0201::1"));             // 6to4
    assert(!IsGlobalUnicastIpv6("2001::1::2"));                    // malformed double '::'
    assert(!IsGlobalUnicastIpv6("2408:8207:1:"));                  // malformed trailing ':'

    // Mixed IPv4 + Global IPv6 + Tailscale + virtual adapter ranking & 2-IPv6 SLAAC cap.
    std::vector<CandidateIpEntry> mixed = {
        {"::1", "Loopback", "Software Loopback", false, false},
        {"fe80::1234", "Wi-Fi", "Intel Wi-Fi 6E", false, true},
        {"fd7a:115c:a1e0::1", "Tailscale", "Tailscale Tunnel", true, false},
        {"2408:8207:1::1", "vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", false, false},
        {"100.116.180.12", "Tailscale", "Tailscale Tunnel", true, false},
        {"2408:8207:2::10", "Wi-Fi", "Intel Wi-Fi 6E", false, true},
        {"2408:8207:2::11", "Wi-Fi", "Intel Wi-Fi 6E", false, true},
        {"2408:8207:2::12", "Wi-Fi", "Intel Wi-Fi 6E", false, true},  // 3rd SLAAC v6 capped out
        {"192.168.1.42", "Wi-Fi", "Intel Wi-Fi 6E", false, true},
    };
    auto selected = SelectCandidateIPs(mixed, 8);
    assert(selected.size() == 4);
    assert(selected[0] == "192.168.1.42");       // Physical LAN IPv4 first (rank 0)
    assert(selected[1] == "2408:8207:2::10");    // Global IPv6 #1 (rank 1)
    assert(selected[2] == "2408:8207:2::11");    // Global IPv6 #2 (rank 1, capped at 2)
    assert(selected[3] == "100.116.180.12");     // Tailscale overlay after LAN & direct IPv6 (rank 3)

    // EarlyCandidateQueue preserves FIFO order, drops empty/oversized, and caps at 64.
    EarlyCandidateQueue cands;
    assert(!cands.Push(""));
    assert(!cands.Push(std::string(EarlyCandidateQueue::kMaxCandidateBytes + 1, 'x')));
    assert(cands.Push("{\"ip\":\"1.2.3.4\",\"port\":5000,\"relayed\":false}"));
    assert(cands.Push("{\"ip\":\"5.6.7.8\",\"port\":6000,\"relayed\":true}"));
    auto drained = cands.Drain();
    assert(drained.size() == 2);
    assert(drained[0].find("1.2.3.4") != std::string::npos);
    assert(drained[1].find("5.6.7.8") != std::string::npos);
    assert(cands.Empty());
    for (size_t i = 0; i < EarlyCandidateQueue::kMaxQueued; ++i) {
      assert(cands.Push("{\"ip\":\"1.2.3.4\",\"port\":5000}"));
    }
    assert(!cands.Push("{\"ip\":\"1.2.3.4\",\"port\":5001}"));  // capped at 64

    // RelayedPathTracker deduplicates initial + TURN <-> Direct transitions and resets cleanly.
    RelayedPathTracker tracker;
    auto p1 = tracker.Observe(true);
    assert(p1.has_value() && *p1 == true);
    assert(!tracker.Observe(true).has_value());   // deduplicated
    auto p2 = tracker.Observe(false);             // direct roam-up
    assert(p2.has_value() && *p2 == false);
    assert(!tracker.Observe(false).has_value());  // deduplicated
    tracker.Reset();
    auto p3 = tracker.Observe(false);
    assert(p3.has_value() && *p3 == false);

    assert(std::string(PathLabel(true, false)) == "lan");
    assert(std::string(PathLabel(false, false)) == "direct");
    assert(std::string(PathLabel(true, true)) == "relay");
    assert(std::string(PathLabel(false, true)) == "relay");

    assert(SanitizeTurnMaxKbps(0) == 0u);
    assert(SanitizeTurnMaxKbps(-100) == 0u);
    assert(SanitizeTurnMaxKbps(100) == 250u);
    assert(SanitizeTurnMaxKbps(3000) == 3000u);
    assert(SanitizeTurnMaxKbps(999999) == 50'000u);

    // InspectIceServers: STUN-only list (`turn=0`) must NOT flip has_turn_relay, while preserving
    // ordered deduplicated gateway/custom STUN URLs (incl. China coturn STUN).
    auto stun_only = InspectIceServers({
        {{"stun:turn.itool.tech:3478", "STUN:stun.cloudflare.com:3478", "stun:turn.itool.tech:3478", "stuns:ignored:5349"}, "", ""},
        {{"turn:turn.itool.tech:3478?transport=tcp"}, "u", "p"},
        {{"turns:turn.itool.tech:5349"}, "u", "p"},
        {{"turn:turn.itool.tech:3478?transport=udp"}, "", ""},  // missing credentials
    });
    assert(!stun_only.has_turn_relay);
    assert(stun_only.stun_servers_csv == "turn.itool.tech:3478,stun.cloudflare.com:3478");

    auto with_turn = InspectIceServers({
        {{"stun:turn.itool.tech:3478"}, "", ""},
        {{"turn:turn.itool.tech:3478?transport=udp", "turn:turn.itool.tech:3478?transport=tcp"}, "1700000:u", "secret"},
    });
    assert(with_turn.has_turn_relay);
    assert(with_turn.stun_servers_csv == "turn.itool.tech:3478");

    // Non-modal cutouts (stageNotice, LiveHud, SetWindowRgn popovers) must keep DXGI clicks active;
    // only unmeasured full-screen overlays without holes suppress input.
    assert(!ShouldSuppressNativeOverlayInput(false, false));
    assert(!ShouldSuppressNativeOverlayInput(false, true));
    assert(!ShouldSuppressNativeOverlayInput(true, true));
    assert(ShouldSuppressNativeOverlayInput(true, false));
  }

  std::cout << "helper_core_test passed\n";
  return 0;
}
