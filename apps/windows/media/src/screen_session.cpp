#include "screen_session.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>

#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/media_types.h"
#include "api/rtp_parameters.h"
#include "api/rtp_transceiver_direction.h"
#include "api/set_local_description_observer_interface.h"
#include "api/set_remote_description_observer_interface.h"
#include "api/stats/rtc_stats_collector_callback.h"
#include "api/stats/rtcstats_objects.h"

namespace linkshell {

namespace {

std::string ConnectionStateString(webrtc::PeerConnectionInterface::PeerConnectionState s) {
  switch (s) {
    case webrtc::PeerConnectionInterface::PeerConnectionState::kNew: return "new";
    case webrtc::PeerConnectionInterface::PeerConnectionState::kConnecting: return "connecting";
    case webrtc::PeerConnectionInterface::PeerConnectionState::kConnected: return "connected";
    case webrtc::PeerConnectionInterface::PeerConnectionState::kDisconnected: return "disconnected";
    case webrtc::PeerConnectionInterface::PeerConnectionState::kFailed: return "failed";
    case webrtc::PeerConnectionInterface::PeerConnectionState::kClosed: return "closed";
  }
  return "new";
}

std::string Upper(std::string s) {
  for (char& c : s) if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
  return s;
}

std::vector<webrtc::RtpCodecCapability> OrderCodecs(
    const std::string& wanted,
    const std::vector<webrtc::RtpCodecCapability>& caps,
    bool* out_found) {
  std::string target = (wanted == "hevc") ? "H265" : "H264";
  bool found = false;
  auto rank = [&](const webrtc::RtpCodecCapability& c) -> int {
    std::string u = Upper(c.name);
    if (u == "RTX" || u == "RED" || u == "ULPFEC" || u == "FLEXFEC-03") return 9;
    if (u == target) {
      found = true;
      auto it = c.parameters.find("profile-level-id");
      if (it != c.parameters.end() && it->second.rfind("64", 0) == 0) return 0;
      if (it != c.parameters.end() && it->second.rfind("4d", 0) == 0) return 1;
      return 2;
    }
    if (u == "H264") {
      auto it = c.parameters.find("profile-level-id");
      if (it != c.parameters.end() && it->second.rfind("64", 0) == 0) return 3;
      if (it != c.parameters.end() && it->second.rfind("4d", 0) == 0) return 4;
      return 5;
    }
    return 6;
  };
  std::vector<std::pair<int, size_t>> indices;
  indices.reserve(caps.size());
  for (size_t i = 0; i < caps.size(); ++i) indices.push_back({rank(caps[i]), i});
  std::stable_sort(indices.begin(), indices.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
  std::vector<webrtc::RtpCodecCapability> out;
  out.reserve(caps.size());
  for (const auto& [r, i] : indices) out.push_back(caps[i]);
  if (out_found) *out_found = found;
  return out;
}

webrtc::PeerConnectionInterface::IceServers ParseIceServers(const json& request) {
  webrtc::PeerConnectionInterface::IceServers servers;
  if (!request.contains("iceServers") || !request["iceServers"].is_array()) return servers;
  for (const auto& entry : request["iceServers"]) {
    if (!entry.is_object()) continue;
    webrtc::PeerConnectionInterface::IceServer s;
    if (entry.contains("urls")) {
      if (entry["urls"].is_array()) {
        for (const auto& u : entry["urls"]) {
          if (u.is_string()) s.urls.push_back(u.get<std::string>());
        }
      } else if (entry["urls"].is_string()) {
        s.urls.push_back(entry["urls"].get<std::string>());
      }
    }
    if (s.urls.empty()) continue;
    if (entry.contains("username") && entry["username"].is_string()) s.username = entry["username"].get<std::string>();
    if (entry.contains("credential") && entry["credential"].is_string()) s.password = entry["credential"].get<std::string>();
    servers.push_back(std::move(s));
  }
  return servers;
}

class CreateOfferAdapter : public webrtc::CreateSessionDescriptionObserver {
 public:
  using SuccessFn = std::function<void(webrtc::SessionDescriptionInterface*)>;
  using FailFn = std::function<void(const std::string&)>;
  CreateOfferAdapter(SuccessFn ok, FailFn fail) : ok_(std::move(ok)), fail_(std::move(fail)) {}
  void OnSuccess(webrtc::SessionDescriptionInterface* desc) override { if (ok_) ok_(desc); }
  void OnFailure(webrtc::RTCError error) override { if (fail_) fail_(error.message()); }
 private:
  SuccessFn ok_;
  FailFn fail_;
};

class SetLocalAdapter : public webrtc::SetLocalDescriptionObserverInterface {
 public:
  using DoneFn = std::function<void(webrtc::RTCError)>;
  explicit SetLocalAdapter(DoneFn fn) : fn_(std::move(fn)) {}
  void OnSetLocalDescriptionComplete(webrtc::RTCError error) override { if (fn_) fn_(std::move(error)); }
 private:
  DoneFn fn_;
};

class SetRemoteAdapter : public webrtc::SetRemoteDescriptionObserverInterface {
 public:
  using DoneFn = std::function<void(webrtc::RTCError)>;
  explicit SetRemoteAdapter(DoneFn fn) : fn_(std::move(fn)) {}
  void OnSetRemoteDescriptionComplete(webrtc::RTCError error) override { if (fn_) fn_(std::move(error)); }
 private:
  DoneFn fn_;
};

}  // namespace

class ScreenSession::PcObserver : public webrtc::PeerConnectionObserver {
 public:
  PcObserver(ScreenSession* owner, std::shared_ptr<ScreenSession::Lifetime> life)
      : owner_(owner), life_(std::move(life)) {}
  void OnSignalingChange(webrtc::PeerConnectionInterface::SignalingState) override {}
  void OnDataChannel(webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
  void OnIceGatheringChange(webrtc::PeerConnectionInterface::IceGatheringState state) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnIceGatheringState(state);
  }
  void OnIceCandidate(const webrtc::IceCandidate* candidate) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnIceCandidate(candidate);
  }
  void OnConnectionChange(webrtc::PeerConnectionInterface::PeerConnectionState state) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnConnectionState(state);
  }
 private:
  ScreenSession* owner_;
  std::shared_ptr<ScreenSession::Lifetime> life_;
};

class ScreenSession::DcObserver : public webrtc::DataChannelObserver {
 public:
  DcObserver(ScreenSession* owner, std::shared_ptr<ScreenSession::Lifetime> life, std::string label)
      : owner_(owner), life_(std::move(life)), label_(std::move(label)) {}
  void OnStateChange() override {}
  void OnMessage(const webrtc::DataBuffer& buffer) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnDataChannelMessage(label_, buffer);
  }
 private:
  ScreenSession* owner_;
  std::shared_ptr<ScreenSession::Lifetime> life_;
  std::string label_;
};

class ScreenSession::StatsCallback : public webrtc::RTCStatsCollectorCallback {
 public:
  StatsCallback(
      ScreenSession* owner,
      std::shared_ptr<ScreenSession::Lifetime> life,
      std::shared_ptr<ScreenSession::PcObserver> keep_obs,
      bool probe_only = false)
      : owner_(owner), life_(std::move(life)), keep_obs_(std::move(keep_obs)), probe_only_(probe_only) {}
  void OnStatsDelivered(const webrtc::scoped_refptr<const webrtc::RTCStatsReport>& report) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnStats(report, probe_only_);
  }
 private:
  ScreenSession* owner_;
  std::shared_ptr<ScreenSession::Lifetime> life_;
  std::shared_ptr<ScreenSession::PcObserver> keep_obs_;
  bool probe_only_;
};

ScreenSession::ScreenSession(
    std::string viewer_id,
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory,
    std::shared_ptr<D3DContext> d3d,
    IpcChannel* ipc)
    : viewer_id_(std::move(viewer_id)),
      factory_(std::move(factory)),
      d3d_(std::move(d3d)),
      ipc_(ipc),
      vdd_(std::make_unique<VddController>([ipc](const std::string& m) { ipc->Log(m); })),
      input_(std::make_unique<InputCursorController>([ipc](const std::string& m) { ipc->Log(m); })) {
  input_->SetElevatedBlockedCallback([this](const std::string& message) {
    if (closed_.load() || !ipc_) return;
    ipc_->Emit({{"t", "control.hint"}, {"v", viewer_id_}, {"code", "windows_elevated_window"}, {"message", message}});
  });
}

ScreenSession::~ScreenSession() {
  Close();
}

bool ScreenSession::Open(const json& request) {
  requested_screen_ = request.value("screen", 0);
  max_width_ = std::clamp(request.value("maxWidth", tuning::kDefaultMaxWidth), tuning::kNarrowestPicture, tuning::kWidestPicture);
  int req_max_fps = request.value("maxFps", tuning::kFullFps);
  max_fps_ = (req_max_fps == 30 || req_max_fps == 60 || req_max_fps == 120) ? req_max_fps : tuning::kFullFps;
  if (request.contains("fps") && request["fps"].is_number_integer()) {
    fixed_fps_ = std::clamp(request["fps"].get<int>(), tuning::kMinFps, tuning::kMaxFps);
  }
  wanted_codec_ = (request.value("codec", std::string("h264")) == "hevc") ? "hevc" : "h264";
  relay_kbps_ = std::clamp(request.value("relayKbps", tuning::kRelayDefaultKbps), 300, 50'000);
  audio_enabled_ = request.value("audio", false);

  // If cold-boot headless PC has 0 displays and MttVDD is installed, wake a virtual display first.
  vdd_->EnsureHeadlessDisplay();

  // Optional Mac-parity ScreenMatch when viewer requests its own screen geometry.
  // Overlap VDD/mode setup with PeerConnection + SDP/ICE negotiation (matching macOS ScreenSession)
  // so connection open never stalls behind virtual-display polling.
  std::optional<MatchRequest> wanted_match;
  if (request.contains("match") && request["match"].is_object()) {
    const auto& m = request["match"];
    MatchRequest mr;
    mr.width = m.value("w", 0.0);
    mr.height = m.value("h", 0.0);
    mr.scale = m.value("scale", 1.0);
    if (mr.width > 0.0 && mr.height > 0.0) {
      wanted_match = mr;
    }
  }
  auto chosen = FindDisplay(requested_screen_);
  if (!chosen) {
    Fail("没有找到可以捕获的显示器");
    return false;
  }

  requested_display_ = *chosen;
  requested_screen_ = requested_display_.screen;
  auto [pw, ph] = ComputePictureSize(requested_display_.width, requested_display_.height, max_width_);
  pic_w_ = pw;
  pic_h_ = ph;
  requested_target_ = MakeCaptureTarget(requested_display_, pic_w_, pic_h_);
  frame_rate_ = fixed_fps_.value_or(tuning::FullRate(max_fps_, requested_display_.refresh_hz));
  if (!fixed_fps_ && frame_rate_ > 30) {
    fps_ctrl_ = std::make_unique<FrameRateController>(frame_rate_, frame_rate_ > 60 ? 60 : 30, 30);
  }

  awake_ = std::make_unique<AwakeGuard>();
  input_->SetSuspended(true);

  useless_host_ips_ = CollectUselessHostAddresses();
  dropped_candidates_.store(0);

  webrtc::PeerConnectionInterface::RTCConfiguration config;
  config.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
  config.servers = ParseIceServers(request);
  config.bundle_policy = webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
  config.rtcp_mux_policy = webrtc::PeerConnectionInterface::kRtcpMuxPolicyRequire;
  config.continual_gathering_policy = webrtc::PeerConnectionInterface::GATHER_CONTINUALLY;
  config.disable_link_local_networks = true;
  config.prune_turn_ports = true;
  config.presume_writable_when_fully_relayed = false;
  config.ice_candidate_pool_size = 0;
  config.set_dscp(true);

  pc_observer_ = std::make_shared<PcObserver>(this, life_);
  webrtc::PeerConnectionDependencies deps(pc_observer_.get());
  auto pc_or = factory_->CreatePeerConnectionOrError(config, std::move(deps));
  if (!pc_or.ok()) {
    Fail(std::string("PeerConnection creation failed: ") + pc_or.error().message());
    return false;
  }
  pc_ = pc_or.MoveValue();

  source_ = webrtc::make_ref_counted<ScreenVideoTrackSource>(d3d_, [ipc = ipc_](const std::string& m) { ipc->Log(m); });
  auto track = factory_->CreateVideoTrack(source_, "screen");

  webrtc::RtpTransceiverInit init;
  init.direction = webrtc::RtpTransceiverDirection::kSendOnly;
  init.stream_ids = {"screen"};
  webrtc::RtpEncodingParameters enc;
  enc.max_bitrate_bps = CurrentCeilingBps();
  enc.max_framerate = static_cast<double>(frame_rate_);
  enc.network_priority = webrtc::Priority::kHigh;
  init.send_encodings.push_back(enc);

  auto tx_or = pc_->AddTransceiver(track, init);
  if (!tx_or.ok()) {
    Fail(std::string("AddTransceiver failed: ") + tx_or.error().message());
    return false;
  }
  transceiver_ = tx_or.MoveValue();

  // Apply codec preference (HEVC if requested and available, else H.264 High -> Main -> Baseline).
  auto caps = factory_->GetRtpSenderCapabilities(webrtc::MediaType::VIDEO).codecs;
  bool codec_found = false;
  auto ordered = OrderCodecs(wanted_codec_, caps, &codec_found);
  if (!codec_found) ipc_->Log(wanted_codec_ + " unavailable; offering H264");
  transceiver_->SetCodecPreferences(ordered);

  ApplySenderParameters();

  bool has_turn = false;
  for (const auto& srv : config.servers) {
    for (const auto& url : srv.urls) {
      if (url.rfind("turn:", 0) == 0 || url.rfind("turns:", 0) == 0) {
        has_turn = true;
        break;
      }
    }
    if (has_turn) break;
  }

  webrtc::BitrateSettings bwe;
  // Cap initial bitrate to relay_kbps_ (3 Mbps) when TURN servers are present so WAN/TURN
  // never bursts 6 Mbps before ICE finishes nominating direct vs relayed paths.
  bwe.start_bitrate_bps = has_turn
                              ? std::min(tuning::kStartBitrateBps, std::max(1'500'000, relay_kbps_ * 1000))
                              : tuning::kStartBitrateBps;
  pc_->SetBitrate(bwe);

  // Create the 5 LinkShell DataChannels (exact Mac parity).
  struct ChanSpec { const char* label; bool lossy; };
  constexpr ChanSpec kSpecs[] = {
      {"input", false},
      {"pointer", true},
      {"cursor", true},
      {"shape", false},
      {"audio", true},
  };
  for (const auto& sp : kSpecs) {
    webrtc::DataChannelInit dci;
    if (sp.lossy) {
      dci.ordered = false;
      dci.maxRetransmits = 0;
    } else {
      dci.ordered = true;
    }
    auto dc_or = pc_->CreateDataChannelOrError(sp.label, &dci);
    if (!dc_or.ok()) continue;
    auto dc = dc_or.MoveValue();
    auto obs = std::make_shared<DcObserver>(this, life_, sp.label);
    dc->RegisterObserver(obs.get());
    if (std::string(sp.label) == "cursor") ch_cursor_ = dc;
    else if (std::string(sp.label) == "shape") ch_shape_ = dc;
    else if (std::string(sp.label) == "audio") ch_audio_ = dc;
    channels_.push_back(std::move(dc));
    dc_observers_.push_back(std::move(obs));
  }

  if (audio_enabled_) {
    audio_ = std::make_unique<AudioCapturer>(
        [this](const uint8_t* data, size_t len) { SendAudioPacket(data, len); },
        [ipc = ipc_](const std::string& m) { ipc->Log(m); });
    audio_->Start();
  }

  if (!wanted_match) {
    // Start GPU capture immediately so the first frame is ready the instant ICE connects.
    std::string cap_err;
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (!StartCaptureLocked(requested_display_, &cap_err)) {
        Fail("屏幕捕获启动失败：" + cap_err);
        return false;
      }
    }
    CreateOffer(false);
    monitor_ = std::thread([this]() { MonitorLoop(); });
    return true;
  }

  matching_.store(true);
  CreateOffer(false);
  monitor_ = std::thread([this]() { MonitorLoop(); });
  const int initial_screen = requested_screen_;
  const int initial_hz = max_fps_;
  match_thread_ = std::thread([this, mr = *wanted_match, initial_screen, initial_hz]() {
    auto matched = vdd_->BeginMatch(initial_screen, mr, initial_hz, &closed_);
    if (closed_.load()) {
      matching_.store(false);
      return;
    }
    auto final_display = matched ? matched : FindDisplay(initial_screen);
    if (!final_display) {
      std::optional<int> held_req_id;
      {
        std::lock_guard<std::mutex> lock(mu_);
        matching_.store(false);
        if (held_configure_) {
          held_req_id = held_configure_->value("requestId", 0);
          held_configure_.reset();
        }
      }
      if (held_req_id && !closed_.load()) {
        ipc_->Emit({{"t", "rtc.configure.error"}, {"v", viewer_id_}, {"requestId", *held_req_id}, {"message", "没有找到可以捕获的显示器"}});
      }
      Fail("没有找到可以捕获的显示器");
      return;
    }
    std::optional<json> held;
    std::string cap_err;
    bool start_ok = true;
    webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> tx;
    webrtc::scoped_refptr<ScreenVideoTrackSource> src;
    DisplayInfo chosen_disp{};
    CaptureTarget chosen_target{};
    int next_ceiling = 0;
    int next_fps = 0;
    {
      std::lock_guard<std::mutex> lock(mu_);
      matching_.store(false);
      if (closed_.load() || !source_) return;
      held = std::move(held_configure_);
      held_configure_.reset();
      if (!held) {
        requested_display_ = *final_display;
        requested_screen_ = requested_display_.screen;
        auto [pw, ph] = ComputePictureSize(requested_display_.width, requested_display_.height, max_width_);
        pic_w_ = pw;
        pic_h_ = ph;
        requested_target_ = MakeCaptureTarget(requested_display_, pic_w_, pic_h_);
        frame_rate_ = fixed_fps_.value_or(tuning::FullRate(max_fps_, requested_display_.refresh_hz));
        fps_ctrl_ = (!fixed_fps_ && frame_rate_ > 30)
                        ? std::make_unique<FrameRateController>(frame_rate_, frame_rate_ > 60 ? 60 : 30, 30)
                        : nullptr;
        src = source_;
        chosen_disp = requested_display_;
        chosen_target = requested_target_;
        next_fps = frame_rate_;
      }
    }
    if (!held && src) {
      // Start capture outside mu_ so worker thread setup never contends with signaling callbacks.
      start_ok = src->StartDisplay(chosen_disp, chosen_target.pic_w, chosen_target.pic_h, next_fps, &cap_err);
      if (start_ok) {
        bool was_closed = false;
        {
          std::lock_guard<std::mutex> lock(mu_);
          was_closed = closed_.load();
          if (!was_closed) {
            active_display_ = chosen_disp;
            active_capture_target_ = chosen_target;
            capture_active_ = true;
            tx = transceiver_;
            next_ceiling = CurrentCeilingBps();
            next_fps = frame_rate_;
          }
        }
        if (was_closed) {
          src->Stop();
          return;
        }
        input_->SetDisplay(chosen_disp);
        input_->SetSuspended(false);
        ipc_->Log("capturing display " + std::to_string(chosen_disp.screen) + " (" +
                  std::to_string(chosen_disp.width) + "x" + std::to_string(chosen_disp.height) + "@" +
                  std::to_string(chosen_disp.refresh_hz) + "Hz) as " +
                  std::to_string(chosen_target.pic_w) + "x" + std::to_string(chosen_target.pic_h) + " at " +
                  std::to_string(next_fps) + " fps (codec=" + wanted_codec_ + ")");
        if (connected_.load()) {
          src->ResendLatest();
        }
      }
    }
    if (!start_ok) {
      Fail("屏幕捕获启动失败：" + cap_err);
      return;
    }
    // Update RTP sender parameters outside `mu_` to avoid ABBA deadlock with libwebrtc signaling
    // callbacks (`OnStats`) that acquire `mu_` on the signaling thread.
    if (!held && tx && !closed_.load()) {
      ApplySenderParametersTo(tx, next_ceiling, next_fps);
    }
    if (held) {
      HandleConfigure(*held);
    }
  });
  return true;
}

bool ScreenSession::StartCaptureLocked(const DisplayInfo& chosen, std::string* err_out) {
  if (!source_) {
    if (err_out) *err_out = "capture source unavailable";
    return false;
  }
  const auto [pw, ph] = ComputePictureSize(chosen.width, chosen.height, max_width_);
  const CaptureTarget target = MakeCaptureTarget(chosen, pw, ph);
  if (!source_->StartDisplay(chosen, target.pic_w, target.pic_h, frame_rate_, err_out)) {
    return false;
  }
  active_display_ = chosen;
  active_capture_target_ = target;
  capture_active_ = true;
  input_->SetDisplay(active_display_);
  input_->SetSuspended(false);

  ipc_->Log("capturing display " + std::to_string(active_display_.screen) + " (" +
            std::to_string(active_display_.width) + "x" + std::to_string(active_display_.height) + "@" +
            std::to_string(active_display_.refresh_hz) + "Hz) as " +
            std::to_string(active_capture_target_.pic_w) + "x" + std::to_string(active_capture_target_.pic_h) + " at " +
            std::to_string(frame_rate_) + " fps (codec=" + wanted_codec_ + ")");
  return true;
}

CaptureTarget ScreenSession::MakeCaptureTarget(const DisplayInfo& display, int pic_w, int pic_h) {
  return CaptureTarget{
      display.screen,
      pic_w,
      pic_h,
      display.bounds.left,
      display.bounds.top,
      display.width,
      display.height,
      reinterpret_cast<uintptr_t>(display.hmonitor),
      display.has_active_monitor,
  };
}

int ScreenSession::CurrentCeilingBps() const {
  const int w = capture_active_ ? active_capture_target_.pic_w : pic_w_;
  const int h = capture_active_ ? active_capture_target_.pic_h : pic_h_;
  int base = eased_bps_.value_or(tuning::MaxBitrateBps(w, h, frame_rate_));
  return relayed_ ? std::min(base, relay_kbps_ * 1000) : base;
}

void ScreenSession::ApplySenderParametersTo(
    const webrtc::scoped_refptr<webrtc::RtpTransceiverInterface>& tx,
    int ceiling_bps,
    int fps) {
  if (!tx) return;
  auto sender = tx->sender();
  if (!sender) return;
  auto params = sender->GetParameters();
  params.degradation_preference = webrtc::DegradationPreference::MAINTAIN_FRAMERATE;
  for (auto& enc : params.encodings) {
    enc.max_bitrate_bps = ceiling_bps;
    enc.max_framerate = static_cast<double>(fps);
    enc.network_priority = webrtc::Priority::kHigh;
  }
  sender->SetParameters(params);
}

void ScreenSession::ApplySenderParameters() {
  ApplySenderParametersTo(transceiver_, CurrentCeilingBps(), frame_rate_);
}

void ScreenSession::CreateOffer(bool ice_restart) {
  // Keep PcObserver alive strictly longer than local_pc (reverse destruction order) so libwebrtc
  // never dereferences a freed observer on an in-flight async SDP operation during Close().
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    offer_sent_ = false;
    offer_sent_ms_ = NowMillis();
    keep_obs = pc_observer_;
    pc = pc_;
  }
  webrtc::PeerConnectionInterface::RTCOfferAnswerOptions opts;
  opts.ice_restart = ice_restart;

  auto life = life_;
  auto obs = webrtc::make_ref_counted<CreateOfferAdapter>(
      [this, life, keep_obs](webrtc::SessionDescriptionInterface* desc) {
        std::shared_ptr<PcObserver> local_obs = keep_obs;
        webrtc::scoped_refptr<webrtc::PeerConnectionInterface> local_pc;
        {
          std::lock_guard<std::mutex> lk(life->mu);
          if (!life->alive || closed_.load() || !desc) {
            delete desc;
            return;
          }
          std::lock_guard<std::mutex> lock(mu_);
          if (pc_observer_) local_obs = pc_observer_;
          local_pc = pc_;
        }
        if (!local_pc) {
          delete desc;
          return;
        }
        std::string sdp;
        desc->ToString(&sdp);
        auto set_obs = webrtc::make_ref_counted<SetLocalAdapter>([this, life, local_obs, sdp](webrtc::RTCError err) {
          std::lock_guard<std::mutex> lk2(life->mu);
          if (!life->alive || closed_.load()) return;
          if (!err.ok()) {
            bool connected = false;
            {
              std::lock_guard<std::mutex> lock(mu_);
              connected = ever_connected_;
              if (connected) remote_description_set_ = true;
            }
            if (connected) {
              ipc_->Log(std::string("ICE-restart SetLocalDescription skipped: ") + err.message());
              return;
            }
            Fail(std::string("SetLocalDescription failed: ") + err.message());
            return;
          }
          ipc_->Emit({{"t", "rtc.offer"}, {"v", viewer_id_}, {"sdp", sdp}});
          std::vector<json> queued_local;
          {
            std::lock_guard<std::mutex> lock(mu_);
            offer_sent_ = true;
            queued_local = std::move(pending_local_ice_);
            pending_local_ice_.clear();
          }
          for (const auto& candidate : queued_local) {
            ipc_->Emit(candidate);
          }
        });
        local_pc->SetLocalDescription(std::unique_ptr<webrtc::SessionDescriptionInterface>(desc), set_obs);
      },
      [this, life, keep_obs](const std::string& err) {
        std::lock_guard<std::mutex> lk(life->mu);
        if (!life->alive || closed_.load()) return;
        bool connected = false;
        {
          std::lock_guard<std::mutex> lock(mu_);
          connected = ever_connected_;
          if (connected) remote_description_set_ = true;
        }
        if (connected) {
          ipc_->Log("ICE-restart CreateOffer skipped: " + err);
          return;
        }
        Fail("CreateOffer failed: " + err);
      });
  pc->CreateOffer(obs.get(), opts);
}

void ScreenSession::HandleAnswer(const std::string& sdp) {
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    keep_obs = pc_observer_;
    pc = pc_;
  }
  webrtc::SdpParseError parse_err;
  auto desc = webrtc::CreateSessionDescription(webrtc::SdpType::kAnswer, sdp, &parse_err);
  if (!desc) {
    Fail("Invalid answer SDP: " + parse_err.description);
    return;
  }
  auto life = life_;
  auto obs = webrtc::make_ref_counted<SetRemoteAdapter>([this, life, keep_obs](webrtc::RTCError err) {
    std::shared_ptr<PcObserver> local_obs = keep_obs;
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> local_pc;
    std::vector<std::unique_ptr<webrtc::IceCandidate>> queued_remote;
    {
      std::lock_guard<std::mutex> lk(life->mu);
      if (!life->alive || closed_.load()) return;
      if (!err.ok()) {
        bool connected = false;
        {
          std::lock_guard<std::mutex> lock(mu_);
          connected = ever_connected_;
          if (connected) remote_description_set_ = true;
        }
        if (connected) {
          ipc_->Log(std::string("ICE-restart SetRemoteDescription skipped: ") + err.message());
          return;
        }
        Fail(std::string("SetRemoteDescription failed: ") + err.message());
        return;
      }
      std::lock_guard<std::mutex> lock(mu_);
      remote_description_set_ = true;
      if (pc_observer_) local_obs = pc_observer_;
      local_pc = pc_;
      queued_remote = std::move(pending_remote_ice_);
      pending_remote_ice_.clear();
    }
    if (local_pc) {
      for (auto& ice : queued_remote) {
        if (ice) local_pc->AddIceCandidate(std::move(ice), [local_obs](webrtc::RTCError) {});
      }
    }
  });
  pc->SetRemoteDescription(std::move(desc), obs);
}

void ScreenSession::HandleIce(const json& msg) {
  std::string cand = msg.value("candidate", std::string{});
  if (cand.empty()) return;
  std::string mid = msg.contains("sdpMid") && msg["sdpMid"].is_string() ? msg["sdpMid"].get<std::string>() : "";
  int mline = msg.contains("sdpMLineIndex") && msg["sdpMLineIndex"].is_number_integer() ? msg["sdpMLineIndex"].get<int>() : 0;
  webrtc::SdpParseError err;
  auto ice = webrtc::IceCandidate::Create(mid, mline, cand, &err);
  if (!ice) return;
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    if (!remote_description_set_) {
      if (pending_remote_ice_.size() < 128) {
        pending_remote_ice_.push_back(std::move(ice));
      }
      return;
    }
    keep_obs = pc_observer_;
    pc = pc_;
  }
  pc->AddIceCandidate(std::move(ice), [keep_obs](webrtc::RTCError) {});
}

void ScreenSession::HandleReprobe() {
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !ever_connected_ || !remote_description_set_ || !pc_) return;
    if (pc_->signaling_state() != webrtc::PeerConnectionInterface::kStable) return;
    remote_description_set_ = false;
  }
  ipc_->Log("reprobing direct WebRTC path via ICE restart");
  CreateOffer(true);
}

void ScreenSession::HandleConfigure(const json& msg) {
  int fallback_screen = 0;
  int fallback_max_w = tuning::kDefaultMaxWidth;
  int fallback_max_fps = tuning::kFullFps;
  std::optional<int> superseded_req_id;
  bool was_held = false;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load()) return;
    if (matching_.load()) {
      if (held_configure_) {
        int prev_id = held_configure_->value("requestId", 0);
        int next_id = msg.value("requestId", 0);
        if (prev_id != 0 && prev_id != next_id) {
          superseded_req_id = prev_id;
        }
      }
      held_configure_ = msg;
      was_held = true;
    } else {
      fallback_screen = requested_screen_;
      fallback_max_w = max_width_;
      fallback_max_fps = max_fps_;
    }
  }
  if (superseded_req_id && !closed_.load()) {
    ipc_->Emit({{"t", "rtc.configure.error"}, {"v", viewer_id_}, {"requestId", *superseded_req_id}, {"message", "屏幕设置已被新请求覆盖"}});
  }
  if (was_held) return;

  int req_id = msg.value("requestId", 0);
  int next_screen = msg.value("screen", fallback_screen);
  int next_max_w = std::clamp(msg.value("maxWidth", fallback_max_w), tuning::kNarrowestPicture, tuning::kWidestPicture);
  int next_max_fps = msg.value("maxFps", fallback_max_fps);
  if (next_max_fps != 30 && next_max_fps != 60 && next_max_fps != 120) next_max_fps = fallback_max_fps;
  bool next_paused = msg.value("paused", false);
  std::optional<int64_t> next_gen;
  if (msg.contains("inputGeneration") && msg["inputGeneration"].is_number_integer()) {
    next_gen = msg["inputGeneration"].get<int64_t>();
  }

  auto chosen = FindDisplay(next_screen);
  if (!chosen || chosen->screen != next_screen) {
    ipc_->Emit({{"t", "rtc.configure.error"}, {"v", viewer_id_}, {"requestId", req_id}, {"message", "所选显示器已断开"}});
    return;
  }

  // Suspend and release input outside mu_ before changing display/pause state.
  input_->SetSuspended(true);
  input_->ReleaseAll();

  webrtc::scoped_refptr<ScreenVideoTrackSource> src;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> tx;
  int next_ceiling = 0;
  int applied_fps = 0;
  bool needs_restart = false;
  bool should_apply_params = false;
  CaptureTarget next_target{};
  DisplayInfo active_disp{};
  json ack;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !source_) return;
    src = source_;

    const auto [next_pic_w, next_pic_h] = ComputePictureSize(chosen->width, chosen->height, next_max_w);
    next_target = MakeCaptureTarget(*chosen, next_pic_w, next_pic_h);
    const int next_frame_rate = fixed_fps_.value_or(tuning::FullRate(next_max_fps, chosen->refresh_hz));

    requested_screen_ = next_screen;
    max_width_ = next_max_w;
    max_fps_ = next_max_fps;
    requested_display_ = *chosen;
    requested_target_ = next_target;
    pic_w_ = next_pic_w;
    pic_h_ = next_pic_h;
    frame_rate_ = next_frame_rate;
    fps_ctrl_ = (!fixed_fps_ && frame_rate_ > 30)
                    ? std::make_unique<FrameRateController>(frame_rate_, frame_rate_ > 60 ? 60 : 30, 30)
                    : nullptr;
    eased_bps_.reset();
    has_prev_stats_ = false;
    applied_fps = frame_rate_;

    if (next_paused) {
      // Do NOT mutate active_capture_target_, active_display_, or input target while paused:
      // the underlying capture worker still belongs to the previously active display until resume.
      paused_.store(true);
      awake_.reset();
    } else {
      needs_restart = !capture_active_ || active_capture_target_ != requested_target_;
      if (needs_restart) {
        paused_.store(true);
        capture_active_ = false;
      } else {
        active_disp = active_display_;
        paused_.store(false);
        if (!awake_) awake_ = std::make_unique<AwakeGuard>();
        tx = transceiver_;
        next_ceiling = CurrentCeilingBps();
        should_apply_params = true;
      }
    }

    ack = {
        {"t", "rtc.configured"},
        {"v", viewer_id_},
        {"requestId", req_id},
        {"screen", requested_target_.screen},
        {"width", requested_target_.pic_w},
        {"height", requested_target_.pic_h},
        {"maxFps", max_fps_},
        {"paused", next_paused},
    };
    if (next_gen) ack["generation"] = *next_gen;
  }

  if (next_paused) {
    src->SetPaused(true);
    if (!closed_.load()) ipc_->Emit(ack);
    return;
  }

  if (needs_restart) {
    // Restart capture outside mu_ so WorkerLoop::join() never deadlocks against callbacks taking mu_.
    std::string cap_err;
    if (!src->StartDisplay(*chosen, next_target.pic_w, next_target.pic_h, applied_fps, &cap_err)) {
      {
        std::lock_guard<std::mutex> lock(mu_);
        awake_.reset();
      }
      if (!closed_.load()) {
        ipc_->Emit({{"t", "rtc.configure.error"}, {"v", viewer_id_}, {"requestId", req_id}, {"message", "屏幕捕获失败：" + cap_err}});
      }
      return;
    }
    bool was_closed = false;
    {
      std::lock_guard<std::mutex> lock(mu_);
      was_closed = closed_.load();
      if (!was_closed) {
        active_display_ = *chosen;
        active_capture_target_ = next_target;
        capture_active_ = true;
        paused_.store(false);
        if (!awake_) awake_ = std::make_unique<AwakeGuard>();
        active_disp = active_display_;
        tx = transceiver_;
        next_ceiling = CurrentCeilingBps();
        applied_fps = frame_rate_;
        should_apply_params = true;
      }
    }
    if (was_closed) {
      src->Stop();
      return;
    }
  } else {
    src->SetTargetFps(applied_fps);
    src->SetPaused(false);
    src->ResendLatest();
  }

  input_->SetDisplay(active_disp);
  input_->SetGeneration(next_gen);
  input_->SetSuspended(false);

  // Apply RTP sender parameters outside `mu_` to prevent ABBA deadlock with libwebrtc signaling
  // callbacks (`OnStats`) that acquire `mu_` on the signaling thread.
  if (should_apply_params && tx && !closed_.load()) {
    ApplySenderParametersTo(tx, next_ceiling, applied_fps);
  }
  if (!closed_.load()) {
    ipc_->Emit(ack);
  }
}

void ScreenSession::SetAudio(bool enabled) {
  std::lock_guard<std::mutex> alock(audio_mu_);
  if (closed_.load()) return;
  {
    std::lock_guard<std::mutex> lock(mu_);
    audio_enabled_ = enabled;
  }
  if (enabled) {
    if (!audio_) {
      audio_ = std::make_unique<AudioCapturer>(
          [this](const uint8_t* data, size_t len) { SendAudioPacket(data, len); },
          [ipc = ipc_](const std::string& m) { ipc->Log(m); });
    }
    audio_->Start();
  } else if (audio_) {
    audio_->Stop();
  }
}

void ScreenSession::OnIceGatheringState(webrtc::PeerConnectionInterface::IceGatheringState state) {
  if (closed_.load()) return;
  if (state == webrtc::PeerConnectionInterface::kIceGatheringComplete) {
    int dropped = dropped_candidates_.exchange(0);
    if (dropped > 0) {
      ipc_->Log("gathering done: " + std::to_string(dropped) +
                " host candidate" + (dropped == 1 ? "" : "s") +
                " on a virtual/APIPA interface not offered");
    }
  }
}

void ScreenSession::OnIceCandidate(const webrtc::IceCandidate* candidate) {
  if (closed_.load() || !candidate) return;
  std::string cand_str = candidate->ToString();
  if (IsUselessHostCandidate(cand_str, useless_host_ips_)) {
    dropped_candidates_.fetch_add(1);
    return;
  }
  json payload = {
      {"t", "rtc.ice"},
      {"v", viewer_id_},
      {"candidate", cand_str},
      {"sdpMid", candidate->sdp_mid()},
      {"sdpMLineIndex", candidate->sdp_mline_index()},
  };
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load()) return;
    // Hold pooled local candidates (`ice_candidate_pool_size = 2`) until `rtc.offer` is emitted.
    if (!offer_sent_) {
      if (pending_local_ice_.size() < 128) {
        pending_local_ice_.push_back(std::move(payload));
      }
      return;
    }
  }
  ipc_->Emit(payload);
}

void ScreenSession::OnConnectionState(webrtc::PeerConnectionInterface::PeerConnectionState state) {
  if (closed_.load()) return;
  bool is_conn = (state == webrtc::PeerConnectionInterface::PeerConnectionState::kConnected);
  connected_.store(is_conn);
  if (is_conn) {
    ever_connected_.store(true);
    std::shared_ptr<PcObserver> keep_obs;
    webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
    webrtc::scoped_refptr<ScreenVideoTrackSource> src;
    {
      std::lock_guard<std::mutex> lock(mu_);
      keep_obs = pc_observer_;
      pc = pc_;
      src = source_;
    }
    // Immediately inspect the nominated candidate pair for path logging and relayed_ ceiling
    // ONLY (probe_only = true NEVER feeds LanFloor::Judge!).
    if (pc) {
      auto cb = webrtc::make_ref_counted<StatsCallback>(this, life_, keep_obs, /*probe_only=*/true);
      pc->GetStats(cb.get());
    }
    if (src && !paused_.load() && !matching_.load()) src->ResendLatest();
  }
  ipc_->Emit({{"t", "rtc.state"}, {"v", viewer_id_}, {"connection", ConnectionStateString(state)}});
}

void ScreenSession::HandleExternalInput(const json& event) {
  if (closed_.load() || !input_ || !event.is_object()) return;
  bool accepted = input_->HandleEvent(event, /*lossy=*/false);
  if (accepted) {
    int64_t now = NowMillis();
    if (now - last_activity_ms_ >= 5000) {
      last_activity_ms_ = now;
      ipc_->Emit({{"t", "rtc.activity"}, {"v", viewer_id_}});
    }
  }
}

void ScreenSession::OnDataChannelMessage(const std::string& label, const webrtc::DataBuffer& buffer) {
  if (closed_.load()) return;
  if (label != "input" && label != "pointer") return;
  if (buffer.binary || buffer.data.size() > tuning::kMaxEventBytes) return;
  std::string raw(reinterpret_cast<const char*>(buffer.data.data()), buffer.data.size());
  auto parsed = json::parse(raw, nullptr, false);
  if (parsed.is_discarded() || !parsed.is_object()) return;

  bool accepted = input_->HandleEvent(parsed, /*lossy=*/label == "pointer");
  if (accepted) {
    int64_t now = NowMillis();
    if (now - last_activity_ms_ >= 5000) {
      last_activity_ms_ = now;
      ipc_->Emit({{"t", "rtc.activity"}, {"v", viewer_id_}});
    }
  }
}

void ScreenSession::SendCursor(double x, double y) {
  if (!ch_cursor_ || ch_cursor_->state() != webrtc::DataChannelInterface::kOpen) return;
  if (ch_cursor_->buffered_amount() > 16384) return;
  json msg = {{"t", "cursor"}, {"x", x}, {"y", y}, {"i", ++cursor_seq_}};
  ch_cursor_->Send(webrtc::DataBuffer(msg.dump()));
}

void ScreenSession::SendShape(const CursorShapePayload& shape, bool force_full) {
  if (!ch_shape_ || ch_shape_->state() != webrtc::DataChannelInterface::kOpen) return;
  if (ch_shape_->buffered_amount() > 262'144) return;
  json msg = {{"t", "shape"}, {"id", shape.id}};
  if (!shape.png_base64.empty() || force_full) {
    msg["png"] = shape.png_base64;
    msg["w"] = shape.w;
    msg["h"] = shape.h;
    msg["hotX"] = shape.hot_x;
    msg["hotY"] = shape.hot_y;
    msg["scale"] = shape.scale;
    msg["displayW"] = shape.display_w;
    msg["displayH"] = shape.display_h;
  }
  ch_shape_->Send(webrtc::DataBuffer(msg.dump()));
}

void ScreenSession::SendAudioPacket(const uint8_t* data, size_t size) {
  if (closed_.load() || paused_.load()) return;
  webrtc::scoped_refptr<webrtc::DataChannelInterface> ch;
  {
    std::lock_guard<std::mutex> lock(mu_);
    ch = ch_audio_;
  }
  if (!ch || ch->state() != webrtc::DataChannelInterface::kOpen) return;
  if (ch->buffered_amount() > 262'144) return;
  webrtc::CopyOnWriteBuffer buf(data, size);
  ch->Send(webrtc::DataBuffer(buf, /*binary=*/true));
}

void ScreenSession::OnStats(const webrtc::scoped_refptr<const webrtc::RTCStatsReport>& report, bool probe_only) {
  if (closed_.load() || !report) return;

  std::optional<LanFloor::Endpoint> local_ep;
  std::optional<LanFloor::Endpoint> remote_ep;
  std::optional<double> rtt_ms;
  std::optional<double> avail_bps;
  std::optional<double> fraction_lost;
  std::optional<double> send_delay_ms;
  std::optional<double> encoded_fps;
  std::optional<double> sent_share;
  std::optional<std::string> limitation;
  std::string encoder_impl;
  int sent_w = 0, sent_h = 0;
  double bitrate_kbps = 0.0;
  bool is_relayed = false;

  std::string local_id, remote_id;
  for (const auto* pair : report->GetStatsOfType<webrtc::RTCIceCandidatePairStats>()) {
    if (pair->nominated.value_or(false) && pair->state.value_or("") == "succeeded") {
      if (pair->current_round_trip_time.has_value()) rtt_ms = (*pair->current_round_trip_time) * 1000.0;
      if (pair->available_outgoing_bitrate.has_value()) avail_bps = *pair->available_outgoing_bitrate;
      if (pair->local_candidate_id.has_value()) local_id = *pair->local_candidate_id;
      if (pair->remote_candidate_id.has_value()) remote_id = *pair->remote_candidate_id;
      break;
    }
  }
  if (!local_id.empty()) {
    if (const auto* s = report->GetAs<webrtc::RTCLocalIceCandidateStats>(local_id)) {
      local_ep = LanFloor::Endpoint{s->candidate_type.value_or(""), s->address.value_or("")};
      if (local_ep->type == "relay") is_relayed = true;
    }
  }
  if (!remote_id.empty()) {
    if (const auto* s = report->GetAs<webrtc::RTCRemoteIceCandidateStats>(remote_id)) {
      remote_ep = LanFloor::Endpoint{s->candidate_type.value_or(""), s->address.value_or("")};
      if (remote_ep->type == "relay") is_relayed = true;
    }
  }

  for (const auto* ri : report->GetStatsOfType<webrtc::RTCRemoteInboundRtpStreamStats>()) {
    if (ri->kind.value_or("") == "video" && ri->fraction_lost.has_value()) {
      fraction_lost = *ri->fraction_lost;
    }
  }

  bool has_video_out = false;
  uint64_t bytes = 0;
  uint32_t frames = 0;
  double enc_time = 0.0;
  double delay = 0.0;
  uint64_t pkts = 0;
  for (const auto* out : report->GetStatsOfType<webrtc::RTCOutboundRtpStreamStats>()) {
    if (out->kind.value_or("") != "video") continue;
    has_video_out = true;
    bytes = out->bytes_sent.value_or(0);
    frames = out->frames_encoded.value_or(0);
    enc_time = out->total_encode_time.value_or(0.0);
    delay = out->total_packet_send_delay.value_or(0.0);
    pkts = out->packets_sent.value_or(0);
    sent_w = static_cast<int>(out->frame_width.value_or(0));
    sent_h = static_cast<int>(out->frame_height.value_or(0));
    encoder_impl = out->encoder_implementation.value_or("");
    if (out->quality_limitation_reason.has_value()) limitation = *out->quality_limitation_reason;
    break;
  }

  std::string path_log;
  std::optional<bool> emit_relayed;
  bool apply_path_params = false;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> path_tx;
  int path_ceiling = 0;
  int path_fps = 0;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;

    if (!probe_only && has_video_out) {
      if (has_prev_stats_) {
        bitrate_kbps = static_cast<double>(bytes - prev_bytes_sent_) * 8.0 / 1000.0;
        encoded_fps = static_cast<double>(frames - prev_frames_encoded_);
        uint64_t dp = pkts > prev_packets_sent_ ? (pkts - prev_packets_sent_) : 0;
        if (dp > 0) send_delay_ms = ((delay - prev_send_delay_) / static_cast<double>(dp)) * 1000.0;
        (void)enc_time;
      }
      prev_bytes_sent_ = bytes;
      prev_frames_encoded_ = frames;
      prev_encode_time_ = enc_time;
      prev_send_delay_ = delay;
      prev_packets_sent_ = pkts;
      has_prev_stats_ = true;
    }

    // Report path change (LAN / direct / TURN relay).
    if (local_ep && remote_ep) {
      std::string desc = LanFloor::Describe(*local_ep, *remote_ep);
      if (desc != last_path_desc_) {
        last_path_desc_ = desc;
        path_log = "video path: " + desc;
      }
      if (is_relayed != relayed_) {
        relayed_ = is_relayed;
        emit_relayed = relayed_;
        apply_path_params = true;
        path_tx = transceiver_;
        path_ceiling = CurrentCeilingBps();
        path_fps = frame_rate_;
      }
    }
  }
  if (!path_log.empty()) ipc_->Log(path_log);
  if (emit_relayed.has_value()) {
    ipc_->Emit({{"t", "rtc.path"}, {"v", viewer_id_}, {"relayed", *emit_relayed}});
  }
  if (apply_path_params && path_tx && !closed_.load()) {
    ApplySenderParametersTo(path_tx, path_ceiling, path_fps);
  }

  // Probe-only stats (from OnConnectionState) MUST stop after path/relayed detection:
  // LanFloor assumes strict 1 Hz ticks with real send_delay_ms deltas and must NEVER be driven
  // by sub-second probes.
  if (probe_only) return;

  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> tx;
  webrtc::scoped_refptr<ScreenVideoTrackSource> src;
  std::optional<int> new_min_bitrate_bps;
  std::optional<int> new_source_fps;
  bool should_apply_params = false;
  int applied_ceiling = 0;
  int applied_fps = 0;
  std::vector<std::string> logs;
  json stats;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_ || !source_) return;
    keep_obs = pc_observer_;
    pc = pc_;
    tx = transceiver_;
    src = source_;

    // Clear one-second ease cap after frame-rate ramp-up.
    if (eased_bps_.has_value()) {
      eased_bps_.reset();
      should_apply_params = true;
    }

    // Judge Wi-Fi-safe LAN floor (8 Mbps floor, 4s window, 30s recalm, max 2 lifts; never slam
    // start_bitrate_bps so GCC ramps cleanly up to ceiling without blowing up home Wi-Fi AP buffers).
    if (connected_.load() && !paused_.load()) {
      const int ceiling = CurrentCeilingBps();
      LanFloor::Second lf_sec{local_ep, remote_ep, rtt_ms, fraction_lost, send_delay_ms};
      auto action = lan_floor_.Judge(lf_sec, ceiling);
      if (action.kind == LanFloor::ActionKind::kApply) {
        new_min_bitrate_bps = action.floor_bps;
        logs.push_back("LAN bitrate floor applied: " + std::to_string(action.floor_bps / 1000) + " kbps");
      } else if (action.kind == LanFloor::ActionKind::kLift) {
        new_min_bitrate_bps = 0;
        logs.push_back("LAN bitrate floor lifted: " + action.reason);
      }

      // Judge adaptive frame rate (120 -> 60 -> 30 fps without tearing down encoder).
      if (fps_ctrl_) {
        double captured = static_cast<double>(src->ConsumeCapturedFrames());
        const int active_w = capture_active_ ? active_capture_target_.pic_w : pic_w_;
        const int active_h = capture_active_ ? active_capture_target_.pic_h : pic_h_;
        if (sent_w > 0 && sent_h > 0 && active_w > 0 && active_h > 0) {
          sent_share = static_cast<double>(sent_w * sent_h) / static_cast<double>(active_w * active_h);
        }
        FrameRateController::Second fr_sec{captured, encoded_fps, sent_share, limitation, avail_bps, send_delay_ms};
        auto verdict = fps_ctrl_->Judge(fr_sec);
        if (verdict.kind == FrameRateController::VerdictKind::kDown ||
            verdict.kind == FrameRateController::VerdictKind::kUp) {
          logs.push_back("frame rate " + std::to_string(frame_rate_) + " -> " +
                         std::to_string(verdict.next_rate) + ": " + verdict.reason);
          if (verdict.kind == FrameRateController::VerdictKind::kUp) {
            eased_bps_ = std::max(static_cast<int>(bitrate_kbps * 1000.0 * tuning::kFrameRateEase),
                                  tuning::kFrameRateEaseFloorBps);
          } else {
            eased_bps_.reset();
          }
          frame_rate_ = verdict.next_rate;
          new_source_fps = frame_rate_;
          should_apply_params = true;
        }
      }
    }

    applied_ceiling = CurrentCeilingBps();
    applied_fps = frame_rate_;

    stats = {
        {"t", "rtc.stats"},
        {"v", viewer_id_},
        {"width", sent_w > 0 ? sent_w : (capture_active_ ? active_capture_target_.pic_w : pic_w_)},
        {"height", sent_h > 0 ? sent_h : (capture_active_ ? active_capture_target_.pic_h : pic_h_)},
        {"fps", encoded_fps.value_or(0.0)},
        {"bitrateKbps", bitrate_kbps},
        {"encoder", encoder_impl},
        {"backend", src->active_backend()},
    };
    if (rtt_ms) stats["rttMs"] = *rtt_ms;
    if (send_delay_ms) stats["sendDelayMs"] = *send_delay_ms;
  }

  // Execute blocking WebRTC/source operations strictly outside mu_.
  if (new_min_bitrate_bps.has_value() && pc && !closed_.load()) {
    webrtc::BitrateSettings bwe;
    bwe.min_bitrate_bps = *new_min_bitrate_bps;
    pc->SetBitrate(bwe);
  }
  if (new_source_fps.has_value() && src && !closed_.load()) {
    src->SetTargetFps(*new_source_fps);
  }
  if (should_apply_params && tx && !closed_.load()) {
    ApplySenderParametersTo(tx, applied_ceiling, applied_fps);
  }
  for (const auto& m : logs) {
    ipc_->Log(m);
  }
  if (!closed_.load()) {
    ipc_->Emit(stats);
  }
}

void ScreenSession::MonitorLoop() {
  int64_t last_shape_ms = 0;
  int64_t last_stats_ms = NowMillis();

  while (!closed_.load()) {
    int64_t now = NowMillis();

    if (connected_.load() && !paused_.load() && !matching_.load()) {
      if (auto pos = input_->PollCursor(false)) {
        SendCursor(pos->first, pos->second);
      }
      if (now - last_shape_ms >= tuning::kShapeIntervalMs) {
        last_shape_ms = now;
        if (auto sh = input_->PollShape(false)) {
          SendShape(*sh, false);
        }
      }
    }

    if (now - last_stats_ms >= 1000) {
      last_stats_ms = now;
      std::shared_ptr<PcObserver> keep_obs;
      webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
      int64_t sent_ms = 0;
      {
        std::lock_guard<std::mutex> lock(mu_);
        keep_obs = pc_observer_;
        pc = pc_;
        sent_ms = offer_sent_ms_;
      }
      if (pc && connected_.load()) {
        auto cb = webrtc::make_ref_counted<StatsCallback>(this, life_, keep_obs);
        pc->GetStats(cb.get());
      } else if (pc && !ever_connected_.load() && sent_ms > 0 &&
                 (now - sent_ms) >= tuning::kIceRestartAfterSeconds * 1000 &&
                 ice_restarts_ < tuning::kIceRestartLimit) {
        ice_restarts_ += 1;
        ipc_->Log("no path yet after " + std::to_string(tuning::kIceRestartAfterSeconds) +
                  " s: restarting ICE (attempt " + std::to_string(ice_restarts_) + ")");
        pc->RestartIce();
        CreateOffer(true);
      }
    }

    std::this_thread::sleep_for(std::chrono::milliseconds(tuning::kCursorIntervalMs));
  }
}

void ScreenSession::Fail(const std::string& message) {
  if (failed_.exchange(true)) return;
  // Never call Close() from here: Fail() runs on libwebrtc's signaling thread inside SDP
  // callbacks, where joining monitor_ (which proxies to signaling) would ABBA-deadlock.
  closed_.store(true);
  ipc_->Emit({{"t", "rtc.error"}, {"v", viewer_id_}, {"message", message}});
}

void ScreenSession::Close() {
  closed_.store(true);
  std::lock_guard<std::mutex> close_lock(close_mu_);
  if (cleaned_up_) return;
  cleaned_up_ = true;

  if (match_thread_.joinable() && match_thread_.get_id() != std::this_thread::get_id()) {
    match_thread_.join();
  }
  if (monitor_.joinable() && monitor_.get_id() != std::this_thread::get_id()) {
    monitor_.join();
  }
  {
    std::lock_guard<std::mutex> alock(audio_mu_);
    if (audio_) {
      audio_->Stop();
      audio_.reset();
    }
  }
  if (input_) {
    input_->ReleaseAll();
  }

  std::shared_ptr<PcObserver> keep_obs;
  std::vector<webrtc::scoped_refptr<webrtc::DataChannelInterface>> channels;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  webrtc::scoped_refptr<ScreenVideoTrackSource> src;
  {
    std::lock_guard<std::mutex> lock(mu_);
    keep_obs = pc_observer_;
    src = std::move(source_);
    source_ = nullptr;
    channels = std::move(channels_);
    channels_.clear();
    ch_cursor_ = nullptr;
    ch_shape_ = nullptr;
    ch_audio_ = nullptr;
    pc = std::move(pc_);
    pc_ = nullptr;
    transceiver_ = nullptr;
    capture_active_ = false;
    offer_sent_ = false;
    remote_description_set_ = false;
    pending_local_ice_.clear();
    pending_remote_ice_.clear();
  }
  if (src) {
    src->Stop();
    src = nullptr;
  }
  for (auto& ch : channels) {
    if (ch) {
      ch->UnregisterObserver();
      ch->Close();
    }
  }
  channels.clear();
  if (pc) {
    pc->Close();
    pc = nullptr;
  }
  {
    // Wait for any in-flight async WebRTC callbacks before allowing destruction.
    std::lock_guard<std::mutex> lk(life_->mu);
    life_->alive = false;
  }
  dc_observers_.clear();
  pc_observer_.reset();
  keep_obs.reset();
  awake_.reset();
  if (vdd_) {
    vdd_->EndMatch();
  }
}

}  // namespace linkshell
