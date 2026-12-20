#include "fusion_session.hpp"

#include <algorithm>
#include <chrono>

#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/media_types.h"
#include "api/rtp_transceiver_direction.h"
#include "api/set_local_description_observer_interface.h"
#include "api/set_remote_description_observer_interface.h"
#include "display_info.hpp"

namespace linkshell {

namespace {

std::string UpperAscii(std::string s) {
  for (char& c : s) if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
  return s;
}

std::vector<webrtc::RtpCodecCapability> OrderFusionCodecs(
    const std::string& wanted,
    const std::vector<webrtc::RtpCodecCapability>& caps,
    bool* out_found) {
  std::string target = (wanted == "hevc") ? "H265" : "H264";
  bool found = false;
  auto rank = [&](const webrtc::RtpCodecCapability& c) -> int {
    std::string u = UpperAscii(c.name);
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

std::string PcStateName(webrtc::PeerConnectionInterface::PeerConnectionState s) {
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

class FusionOfferAdapter : public webrtc::CreateSessionDescriptionObserver {
 public:
  using OkFn = std::function<void(webrtc::SessionDescriptionInterface*)>;
  using ErrFn = std::function<void(const std::string&)>;
  FusionOfferAdapter(OkFn ok, ErrFn err) : ok_(std::move(ok)), err_(std::move(err)) {}
  void OnSuccess(webrtc::SessionDescriptionInterface* d) override { if (ok_) ok_(d); }
  void OnFailure(webrtc::RTCError e) override { if (err_) err_(e.message()); }
 private:
  OkFn ok_;
  ErrFn err_;
};

class FusionSetLocalAdapter : public webrtc::SetLocalDescriptionObserverInterface {
 public:
  explicit FusionSetLocalAdapter(std::function<void(webrtc::RTCError)> fn) : fn_(std::move(fn)) {}
  void OnSetLocalDescriptionComplete(webrtc::RTCError e) override { if (fn_) fn_(std::move(e)); }
 private:
  std::function<void(webrtc::RTCError)> fn_;
};

class FusionSetRemoteAdapter : public webrtc::SetRemoteDescriptionObserverInterface {
 public:
  explicit FusionSetRemoteAdapter(std::function<void(webrtc::RTCError)> fn) : fn_(std::move(fn)) {}
  void OnSetRemoteDescriptionComplete(webrtc::RTCError e) override { if (fn_) fn_(std::move(e)); }
 private:
  std::function<void(webrtc::RTCError)> fn_;
};

}  // namespace

class FusionSession::PcObserver : public webrtc::PeerConnectionObserver {
 public:
  PcObserver(FusionSession* owner, std::shared_ptr<FusionSession::Lifetime> life)
      : owner_(owner), life_(std::move(life)) {}
  void OnSignalingChange(webrtc::PeerConnectionInterface::SignalingState) override {}
  void OnDataChannel(webrtc::scoped_refptr<webrtc::DataChannelInterface>) override {}
  void OnIceGatheringChange(webrtc::PeerConnectionInterface::IceGatheringState) override {}
  void OnIceCandidate(const webrtc::IceCandidate* c) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnIceCandidate(c);
  }
  void OnConnectionChange(webrtc::PeerConnectionInterface::PeerConnectionState s) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnConnectionState(s);
  }
 private:
  FusionSession* owner_;
  std::shared_ptr<FusionSession::Lifetime> life_;
};

class FusionSession::DcObserver : public webrtc::DataChannelObserver {
 public:
  DcObserver(FusionSession* owner, std::shared_ptr<FusionSession::Lifetime> life, std::string label)
      : owner_(owner), life_(std::move(life)), label_(std::move(label)) {}
  void OnStateChange() override {}
  void OnMessage(const webrtc::DataBuffer& buf) override {
    std::lock_guard<std::mutex> lk(life_->mu);
    if (!life_->alive) return;
    owner_->OnDataChannelMessage(label_, buf);
  }
 private:
  FusionSession* owner_;
  std::shared_ptr<FusionSession::Lifetime> life_;
  std::string label_;
};

FusionSession::FusionSession(
    std::string session_id,
    webrtc::scoped_refptr<webrtc::PeerConnectionFactoryInterface> factory,
    std::shared_ptr<D3DContext> d3d,
    IpcChannel* ipc)
    : session_id_(std::move(session_id)),
      factory_(std::move(factory)),
      d3d_(std::move(d3d)),
      ipc_(ipc) {}

FusionSession::~FusionSession() {
  Close();
}

bool FusionSession::Open(const json& request) {
  wanted_codec_ = (request.value("codec", std::string("h264")) == "hevc") ? "hevc" : "h264";

  useless_host_ips_ = CollectUselessHostAddresses();

  webrtc::PeerConnectionInterface::RTCConfiguration config;
  config.sdp_semantics = webrtc::SdpSemantics::kUnifiedPlan;
  config.bundle_policy = webrtc::PeerConnectionInterface::kBundlePolicyMaxBundle;
  config.rtcp_mux_policy = webrtc::PeerConnectionInterface::kRtcpMuxPolicyRequire;
  config.continual_gathering_policy = webrtc::PeerConnectionInterface::GATHER_CONTINUALLY;
  config.disable_link_local_networks = true;
  config.prune_turn_ports = true;
  config.ice_candidate_pool_size = 2;
  config.set_dscp(true);

  if (request.contains("iceServers") && request["iceServers"].is_array()) {
    for (const auto& entry : request["iceServers"]) {
      if (!entry.is_object()) continue;
      webrtc::PeerConnectionInterface::IceServer s;
      if (entry.contains("urls")) {
        if (entry["urls"].is_array()) {
          for (const auto& u : entry["urls"]) if (u.is_string()) s.urls.push_back(u.get<std::string>());
        } else if (entry["urls"].is_string()) {
          s.urls.push_back(entry["urls"].get<std::string>());
        }
      }
      if (s.urls.empty()) continue;
      if (entry.contains("username") && entry["username"].is_string()) s.username = entry["username"].get<std::string>();
      if (entry.contains("credential") && entry["credential"].is_string()) s.password = entry["credential"].get<std::string>();
      config.servers.push_back(std::move(s));
    }
  }

  pc_observer_ = std::make_shared<PcObserver>(this, life_);
  webrtc::PeerConnectionDependencies deps(pc_observer_.get());
  auto pc_or = factory_->CreatePeerConnectionOrError(config, std::move(deps));
  if (!pc_or.ok()) {
    ipc_->Log(std::string("[fusion] PeerConnection failed: ") + pc_or.error().message());
    return false;
  }
  pc_ = pc_or.MoveValue();

  webrtc::BitrateSettings bwe;
  bwe.start_bitrate_bps = tuning::kStartBitrateBps;
  pc_->SetBitrate(bwe);

  struct ChanSpec { const char* label; bool lossy; };
  constexpr ChanSpec kSpecs[] = {{"input", false}, {"pointer", true}, {"cursor", true}, {"shape", false}};
  for (const auto& sp : kSpecs) {
    webrtc::DataChannelInit dci;
    if (sp.lossy) { dci.ordered = false; dci.maxRetransmits = 0; }
    else { dci.ordered = true; }
    auto dc_or = pc_->CreateDataChannelOrError(sp.label, &dci);
    if (!dc_or.ok()) continue;
    auto dc = dc_or.MoveValue();
    auto obs = std::make_shared<DcObserver>(this, life_, sp.label);
    dc->RegisterObserver(obs.get());
    if (std::string(sp.label) == "cursor") ch_cursor_ = dc;
    else if (std::string(sp.label) == "shape") ch_shape_ = dc;
    channels_.push_back(std::move(dc));
    dc_observers_.push_back(std::move(obs));
  }

  WantOffer();
  worker_ = std::thread([this]() { NegotiateLoop(); });
  return true;
}

void FusionSession::OpenStream(const json& msg) {
  std::string key = msg.value("key", std::string{});
  if (key.empty()) return;

  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> reused_tx;
  std::string wanted_codec;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_ || streams_.count(key)) return;
    keep_obs = pc_observer_;
    pc = pc_;
    wanted_codec = wanted_codec_;
    if (!spare_.empty()) {
      reused_tx = spare_.back();
      spare_.pop_back();
    }
  }

  auto return_spare = [&]() {
    if (!reused_tx) return;
    std::lock_guard<std::mutex> lock(mu_);
    if (!closed_.load()) spare_.push_back(reused_tx);
  };

  std::string kind = msg.value("kind", std::string("window"));
  int width = std::clamp(msg.value("width", 1920), 64, 3840);
  int height = std::clamp(msg.value("height", 1080), 64, 2160);
  int fps = std::clamp(msg.value("fps", 60), 1, 120);
  int bitrate = std::clamp(msg.value("bitrate", 6'000'000), 300'000, 24'000'000);
  std::string layout_json;
  if (msg.contains("layout") && !msg["layout"].is_null()) layout_json = msg["layout"].dump();

  auto source = webrtc::make_ref_counted<ScreenVideoTrackSource>(d3d_, [ipc = ipc_](const std::string& m) { ipc->Log("[fusion] " + m); });
  if (!layout_json.empty()) source->SetFusionLayout(layout_json);
  auto life = life_;
  source->SetOnStop([this, life, key](const std::string& reason) {
    std::lock_guard<std::mutex> lk(life->mu);
    if (life->alive && !closed_.load()) {
      ipc_->Emit({{"t", "fusion.error"}, {"id", session_id_}, {"key", key}, {"message", reason}});
    }
  });

  std::string err;
  bool started = false;
  if (kind == "monitor") {
    int screen = msg.value("screen", 0);
    auto disp = FindDisplay(screen);
    if (disp) {
      auto [pw, ph] = ComputePictureSize(disp->width, disp->height, width);
      started = source->StartDisplay(*disp, pw, ph, fps, &err);
    } else {
      err = "monitor not found";
    }
  } else {
    int64_t hwnd_val = msg.value("hwnd", int64_t{0});
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwnd_val));
    started = source->StartWindow(hwnd, width, height, fps, &err);
  }
  if (!started) {
    return_spare();
    ipc_->Emit({{"t", "fusion.error"}, {"id", session_id_}, {"key", key}, {"message", err.empty() ? "capture failed" : err}});
    return;
  }

  auto track = factory_->CreateVideoTrack(source, "fusion-" + key);
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> tx;
  if (reused_tx) {
    tx = reused_tx;
    tx->sender()->SetTrack(track.get());
    tx->SetDirectionWithError(webrtc::RtpTransceiverDirection::kSendOnly);
  } else {
    webrtc::RtpTransceiverInit init;
    init.direction = webrtc::RtpTransceiverDirection::kSendOnly;
    init.stream_ids = {"fusion"};
    webrtc::RtpEncodingParameters enc;
    enc.max_bitrate_bps = bitrate;
    enc.max_framerate = static_cast<double>(fps);
    enc.network_priority = webrtc::Priority::kHigh;
    init.send_encodings.push_back(enc);
    auto tx_or = pc->AddTransceiver(track, init);
    if (!tx_or.ok()) {
      source->Stop();
      ipc_->Emit({{"t", "fusion.error"}, {"id", session_id_}, {"key", key}, {"message", tx_or.error().message()}});
      return;
    }
    tx = tx_or.MoveValue();
  }

  // Honor session codec preference (HEVC when requested and available, else H.264 High -> Main -> Baseline).
  auto caps = factory_->GetRtpSenderCapabilities(webrtc::MediaType::VIDEO).codecs;
  bool codec_found = false;
  auto ordered = OrderFusionCodecs(wanted_codec, caps, &codec_found);
  if (!codec_found) ipc_->Log("[fusion] " + wanted_codec + " unavailable; offering H264");
  tx->SetCodecPreferences(ordered);

  auto params = tx->sender()->GetParameters();
  params.degradation_preference = webrtc::DegradationPreference::MAINTAIN_FRAMERATE;
  for (auto& e : params.encodings) {
    e.max_bitrate_bps = bitrate;
    e.max_framerate = static_cast<double>(fps);
  }
  tx->sender()->SetParameters(params);

  bool abort_stream = false;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_ || streams_.count(key)) {
      abort_stream = true;
    } else {
      streams_[key] = StreamEntry{key, tx, source, bitrate, fps};
      WantOffer();
    }
  }
  if (abort_stream) {
    source->Stop();
    tx->sender()->SetTrack(nullptr);
    tx->SetDirectionWithError(webrtc::RtpTransceiverDirection::kInactive);
    std::lock_guard<std::mutex> lock(mu_);
    if (!closed_.load()) spare_.push_back(tx);
  }
}

void FusionSession::UpdateLayout(const json& msg) {
  webrtc::scoped_refptr<ScreenVideoTrackSource> src;
  {
    std::lock_guard<std::mutex> lock(mu_);
    std::string key = msg.value("key", std::string{});
    auto it = streams_.find(key);
    if (it == streams_.end() || !it->second.source) return;
    src = it->second.source;
  }
  if (msg.contains("layout") && !msg["layout"].is_null()) {
    src->SetFusionLayout(msg["layout"].dump());
  }
}

void FusionSession::CloseStream(const std::string& key) {
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<ScreenVideoTrackSource> src;
  webrtc::scoped_refptr<webrtc::RtpTransceiverInterface> tx;
  {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = streams_.find(key);
    if (it == streams_.end()) return;
    keep_obs = pc_observer_;
    src = std::move(it->second.source);
    tx = std::move(it->second.transceiver);
    streams_.erase(it);
  }
  if (src) src->Stop();
  if (tx) {
    tx->sender()->SetTrack(nullptr);
    tx->SetDirectionWithError(webrtc::RtpTransceiverDirection::kInactive);
  }
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (!closed_.load()) {
      if (tx) spare_.push_back(std::move(tx));
      WantOffer();
    }
  }
}

void FusionSession::WantOffer() {
  offer_wanted_ = true;
  if (offer_due_ms_ == 0) offer_due_ms_ = NowMillis() + 50;
}

void FusionSession::NegotiateLoop() {
  while (!closed_.load()) {
    bool should_offer = false;
    {
      std::lock_guard<std::mutex> lock(mu_);
      int64_t now = NowMillis();
      if (negotiating_ && offer_deadline_ms_ > 0 && now >= offer_deadline_ms_) {
        ipc_->Log("[fusion] media offer timed out; offering again");
        negotiating_ = false;
        offer_wanted_ = true;
        offer_due_ms_ = now;
      }
      if (!negotiating_ && offer_wanted_ && now >= offer_due_ms_) {
        offer_wanted_ = false;
        offer_due_ms_ = 0;
        negotiating_ = true;
        offer_deadline_ms_ = now + 10'000;
        should_offer = true;
      }
    }
    if (should_offer) DoOffer();
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
  }
}

void FusionSession::DoOffer() {
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    keep_obs = pc_observer_;
    pc = pc_;
  }
  webrtc::PeerConnectionInterface::RTCOfferAnswerOptions opts;
  auto life = life_;
  auto obs = webrtc::make_ref_counted<FusionOfferAdapter>(
      [this, life, keep_obs](webrtc::SessionDescriptionInterface* desc) {
        std::shared_ptr<PcObserver> local_obs = keep_obs;
        webrtc::scoped_refptr<webrtc::PeerConnectionInterface> local_pc;
        {
          std::lock_guard<std::mutex> lk(life->mu);
          if (!life->alive || closed_.load() || !desc) { delete desc; return; }
          std::lock_guard<std::mutex> lock(mu_);
          if (pc_observer_) local_obs = pc_observer_;
          local_pc = pc_;
        }
        if (!local_pc) { delete desc; return; }
        std::string sdp;
        desc->ToString(&sdp);
        auto set_obs = webrtc::make_ref_counted<FusionSetLocalAdapter>([this, life, local_obs, sdp](webrtc::RTCError err) {
          std::lock_guard<std::mutex> lk2(life->mu);
          if (!life->alive || closed_.load()) return;
          if (!err.ok()) {
            {
              std::lock_guard<std::mutex> lock(mu_);
              negotiating_ = false;
            }
            ipc_->Log(std::string("[fusion] SetLocalDescription failed: ") + err.message());
            return;
          }
          // Emit mid mapping strictly before offer so the receiver maps incoming tracks immediately.
          // Copy transceiver refs under mu_ and query mid() outside mu_ to avoid signaling lock inversion.
          std::vector<std::pair<std::string, webrtc::scoped_refptr<webrtc::RtpTransceiverInterface>>> snapshot;
          {
            std::lock_guard<std::mutex> lock(mu_);
            snapshot.reserve(streams_.size());
            for (const auto& [k, entry] : streams_) {
              if (entry.transceiver) snapshot.emplace_back(k, entry.transceiver);
            }
          }
          json stream_map = json::array();
          for (const auto& [k, tx] : snapshot) {
            auto mid = tx->mid();
            if (mid.has_value()) {
              stream_map.push_back({{"k", k}, {"mid", *mid}});
            }
          }
          ipc_->Emit({{"t", "fusion.streams"}, {"id", session_id_}, {"streams", stream_map}});
          ipc_->Emit({{"t", "fusion.offer"}, {"id", session_id_}, {"sdp", sdp}});
        });
        local_pc->SetLocalDescription(std::unique_ptr<webrtc::SessionDescriptionInterface>(desc), set_obs);
      },
      [this, life, keep_obs](const std::string& err) {
        std::lock_guard<std::mutex> lk(life->mu);
        if (!life->alive || closed_.load()) return;
        {
          std::lock_guard<std::mutex> lock(mu_);
          negotiating_ = false;
        }
        ipc_->Log("[fusion] CreateOffer failed: " + err);
      });
  pc->CreateOffer(obs.get(), opts);
}

void FusionSession::HandleAnswer(const std::string& sdp) {
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    keep_obs = pc_observer_;
    pc = pc_;
  }
  webrtc::SdpParseError err;
  auto desc = webrtc::CreateSessionDescription(webrtc::SdpType::kAnswer, sdp, &err);
  if (!desc) return;
  auto life = life_;
  auto obs = webrtc::make_ref_counted<FusionSetRemoteAdapter>([this, life, keep_obs](webrtc::RTCError e) {
    std::lock_guard<std::mutex> lk(life->mu);
    if (!life->alive || closed_.load()) return;
    {
      std::lock_guard<std::mutex> lock(mu_);
      negotiating_ = false;
      offer_deadline_ms_ = 0;
    }
    if (!e.ok()) ipc_->Log(std::string("[fusion] SetRemoteDescription failed: ") + e.message());
  });
  pc->SetRemoteDescription(std::move(desc), obs);
}

void FusionSession::HandleIce(const json& msg) {
  std::shared_ptr<PcObserver> keep_obs;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load() || !pc_) return;
    keep_obs = pc_observer_;
    pc = pc_;
  }
  std::string cand = msg.value("candidate", std::string{});
  if (cand.empty()) return;
  std::string mid = msg.contains("sdpMid") && msg["sdpMid"].is_string() ? msg["sdpMid"].get<std::string>() : "";
  int mline = msg.contains("sdpMLineIndex") && msg["sdpMLineIndex"].is_number_integer() ? msg["sdpMLineIndex"].get<int>() : 0;
  webrtc::SdpParseError err;
  auto ice = webrtc::IceCandidate::Create(mid, mline, cand, &err);
  if (ice) pc->AddIceCandidate(std::move(ice), [keep_obs](webrtc::RTCError) {});
}

void FusionSession::SendShape(const json& shape) {
  webrtc::scoped_refptr<webrtc::DataChannelInterface> ch;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load()) return;
    ch = ch_shape_;
  }
  if (!ch || ch->state() != webrtc::DataChannelInterface::kOpen) return;
  if (ch->buffered_amount() > 262'144) return;
  json msg = shape;
  msg["t"] = "shape";
  ch->Send(webrtc::DataBuffer(msg.dump()));
}

void FusionSession::SendCursor(double x, double y) {
  webrtc::scoped_refptr<webrtc::DataChannelInterface> ch;
  int seq = 0;
  {
    std::lock_guard<std::mutex> lock(mu_);
    if (closed_.load()) return;
    ch = ch_cursor_;
    seq = ++cursor_seq_;
  }
  if (!ch || ch->state() != webrtc::DataChannelInterface::kOpen) return;
  if (ch->buffered_amount() > 16384) return;
  json msg = {{"t", "cursor"}, {"x", x}, {"y", y}, {"i", seq}};
  ch->Send(webrtc::DataBuffer(msg.dump()));
}

void FusionSession::OnIceCandidate(const webrtc::IceCandidate* c) {
  if (closed_.load() || !c) return;
  std::string cand_str = c->ToString();
  if (IsUselessHostCandidate(cand_str, useless_host_ips_)) return;
  ipc_->Emit({
      {"t", "fusion.ice"},
      {"id", session_id_},
      {"candidate", cand_str},
      {"sdpMid", c->sdp_mid()},
      {"sdpMLineIndex", c->sdp_mline_index()},
  });
}

void FusionSession::OnConnectionState(webrtc::PeerConnectionInterface::PeerConnectionState state) {
  if (closed_.load()) return;
  bool is_conn = (state == webrtc::PeerConnectionInterface::PeerConnectionState::kConnected);
  connected_.store(is_conn);
  if (is_conn) {
    std::vector<webrtc::scoped_refptr<ScreenVideoTrackSource>> sources;
    {
      std::lock_guard<std::mutex> lock(mu_);
      sources.reserve(streams_.size());
      for (auto& [k, entry] : streams_) {
        if (entry.source) sources.push_back(entry.source);
      }
    }
    for (auto& src : sources) {
      src->ResendLatest();
    }
  }
  ipc_->Emit({{"t", "fusion.state"}, {"id", session_id_}, {"connection", PcStateName(state)}});
}

void FusionSession::OnDataChannelMessage(const std::string& label, const webrtc::DataBuffer& buf) {
  if (closed_.load() || buf.binary || buf.data.size() > tuning::kMaxEventBytes) return;
  if (label != "input" && label != "pointer") return;
  std::string raw(reinterpret_cast<const char*>(buf.data.data()), buf.data.size());
  auto parsed = json::parse(raw, nullptr, false);
  if (parsed.is_discarded() || !parsed.is_object()) return;
  ipc_->Emit({
      {"t", "fusion.input"},
      {"id", session_id_},
      {"lossy", label == "pointer"},
      {"message", parsed},
  });
}

void FusionSession::Close() {
  closed_.store(true);
  std::lock_guard<std::mutex> close_lock(close_mu_);
  if (cleaned_up_) return;
  cleaned_up_ = true;

  if (worker_.joinable() && worker_.get_id() != std::this_thread::get_id()) worker_.join();
  std::shared_ptr<PcObserver> keep_obs;
  std::vector<webrtc::scoped_refptr<ScreenVideoTrackSource>> sources;
  std::vector<webrtc::scoped_refptr<webrtc::DataChannelInterface>> channels;
  webrtc::scoped_refptr<webrtc::PeerConnectionInterface> pc;
  {
    std::lock_guard<std::mutex> lock(mu_);
    keep_obs = pc_observer_;
    for (auto& [k, entry] : streams_) {
      if (entry.source) sources.push_back(entry.source);
    }
    streams_.clear();
    spare_.clear();
    channels = std::move(channels_);
    channels_.clear();
    ch_cursor_ = nullptr;
    ch_shape_ = nullptr;
    pc = std::move(pc_);
    pc_ = nullptr;
  }
  for (auto& src : sources) {
    src->Stop();
  }
  sources.clear();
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
    std::lock_guard<std::mutex> lk(life_->mu);
    life_->alive = false;
  }
  dc_observers_.clear();
  pc_observer_.reset();
  keep_obs.reset();
}

}  // namespace linkshell
