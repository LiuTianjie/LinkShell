#pragma once

#ifdef LINKSHELL_HAS_RUST_TRANSPORT

#include <strmif.h>
#include <codecapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "audio_capturer.hpp"
#include "common.hpp"
#include "d3d_context.hpp"
#include "display_info.hpp"
#include "dxgi_capturer.hpp"
#include "input_cursor.hpp"
#include "linkshell_transport.h"
#include "native_core.hpp"

namespace linkshell {

class SenderAsyncWaiter;

// Direct Rust UDP screen sender for Windows (`LinkShell.Media.exe`), bypassing libwebrtc on native
// links: DXGI Desktop Duplication (with dirty + move rects, QPC frame-rate cap, and UAC/Lock
// Screen secure-desktop pipe fallback) -> pooled D3D11 NV12 -> Media Foundation hardware encoder
// (H.264 / HEVC + LTR recovery + async PendingFrameMeta FIFO) -> linkshell_transport (XChaCha20-
// Poly1305 UDP + RS-FEC + desktop CC) + dedicated off-I/O-thread input queue -> InputCursorController.
class NativeScreenSender {
 public:
  NativeScreenSender(std::string viewer_id, std::shared_ptr<D3DContext> d3d, IpcChannel* ipc);
  ~NativeScreenSender();

  bool Open(const json& msg);
  void HandleAnswer(const std::string& answer_json);
  void HandleCandidate(const std::string& candidate_json);
  void HandleReprobe();
  void HandleConfigure(const json& msg);
  void SetAudio(bool enabled);
  void Close();

  static bool SupportsHardware444();

 private:
  struct EncodedFrameOutput {
    std::vector<uint8_t> annex_b;
    bool is_key = false;
    linkshell::native_core::PendingFrameMeta meta{};
  };

  struct RawMfEncoder {
    Microsoft::WRL::ComPtr<IMFTransform> mft;
    Microsoft::WRL::ComPtr<ICodecAPI> codec_api;
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> event_gen;
    Microsoft::WRL::ComPtr<SenderAsyncWaiter> pending_waiter;
    bool is_async = false;
    bool is_hardware = false;
    int pending_need_input = 0;
    bool hevc = false;
    bool yuv444 = false;
    bool ltr_enabled = false;
    bool provides_samples = false;
    int width = 0;
    int height = 0;
    int fps = 60;
    int bitrate_bps = 16'000'000;
    DWORD out_buf_size = 0;
    bool has_first_pts = false;
    int64_t last_cap_us = 0;
    int64_t last_pts_100ns = 0;
    std::vector<uint8_t> cached_vps;
    std::vector<uint8_t> cached_sps;
    std::vector<uint8_t> cached_pps;
    linkshell::native_core::PendingFrameMetaQueue pending_meta;

    bool Init(
        D3DContext* d3d,
        int w,
        int h,
        int target_fps,
        int target_bitrate,
        bool want_hevc,
        bool want_444,
        bool want_ltr);
    void SetBitrate(int bps);
    HRESULT GetAsyncEventWithTimeout(int timeout_ms, Microsoft::WRL::ComPtr<IMFMediaEvent>* out_ev);
    bool DrainOutputSample(std::vector<EncodedFrameOutput>* out_frames);
    void CacheAndPrependParamSets(std::vector<uint8_t>* annex_b, bool* is_key);
    bool EncodeTexture(
        D3DContext* d3d,
        ID3D11Texture2D* tex,
        const linkshell::native_core::PendingFrameMeta& input_meta,
        uint32_t use_ltr_slot,
        std::vector<EncodedFrameOutput>* out_frames,
        bool* out_input_accepted = nullptr);
    void Reset();
  };

  struct QueuedInputItem {
    bool is_release_all = false;
    bool is_lossy_pointer = false;
    bool is_pure_move = false;
    uint32_t generation = 0;
    json event;
  };

  static void OnTransportState(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void* user_data);
  static void OnEncoderAdvice(const LsEncoderAdvice* advice, void* user_data);
  static void OnLocalCandidate(const char* json_utf8, size_t len, void* user_data);
  static void OnPointerEvent(
      uint32_t generation,
      uint32_t seq,
      uint16_t x_u16,
      uint16_t y_u16,
      uint8_t buttons_mask,
      uint8_t mods_mask,
      int16_t scroll_dx,
      int16_t scroll_dy,
      uint8_t flags,
      void* user_data);
  static void OnInputEvent(
      uint32_t generation,
      uint32_t seq,
      uint8_t kind,
      const uint8_t* payload,
      size_t len,
      void* user_data);

  void CaptureThreadMain();
  void InputThreadMain();
  void CursorAndStatsThreadMain();
  void PublishRelayedIfChanged(bool relayed);
  void Emit(json payload);
  static std::string LocalCandidateIPsCsv();
  static std::optional<json> UnpackCompactInput(uint32_t generation, uint32_t seq, uint8_t kind, const uint8_t* payload, size_t len);

  std::string viewer_id_;
  std::shared_ptr<D3DContext> d3d_;
  IpcChannel* ipc_;

  std::unique_ptr<AwakeGuard> awake_;
  InputCursorController input_;
  std::mutex audio_mu_;
  std::unique_ptr<AudioCapturer> audio_;

  std::mutex transport_mu_;
  LsTransport* transport_ = nullptr;
  linkshell::native_core::EarlyCandidateQueue pending_remote_candidates_;

  std::mutex local_cand_mu_;
  bool offer_emitted_ = false;
  linkshell::native_core::EarlyCandidateQueue pending_local_candidates_;

  std::mutex path_mu_;
  linkshell::native_core::RelayedPathTracker relayed_tracker_;
  std::atomic<bool> path_check_needed_{false};
  std::atomic<bool> last_is_relayed_{false};
  std::atomic<int64_t> last_activity_emit_ms_{0};

  std::mutex cfg_mu_;
  DisplayInfo display_{};
  int screen_index_ = 0;
  int max_width_ = tuning::kDefaultMaxWidth;
  int max_fps_ = tuning::kFullFps;
  bool want_hevc_ = true;
  std::string chroma_pref_ = "auto";
  bool peer_hevc_ = true;
  bool peer_444_ = false;
  bool peer_ltr_ = true;
  bool paused_ = false;
  std::atomic<bool> paused_atomic_{false};
  bool audio_enabled_ = false;
  bool encoder_reinit_needed_ = true;
  bool force_next_key_ = true;
  uint32_t next_frame_id_ = 1;
  uint32_t next_ltr_token_ = 1;
  uint32_t cursor_seq_ = 1;

  std::mutex capture_wake_mu_;
  std::condition_variable capture_wake_cv_;
  uint64_t capture_wake_seq_ = 0;
  std::atomic<bool> urgent_recovery_requested_{false};

  std::mutex input_mu_;
  std::condition_variable input_cv_;
  std::deque<QueuedInputItem> input_queue_;
  std::atomic<bool> input_running_{false};
  std::thread input_thread_;

  std::atomic<bool> running_{false};
  std::atomic<bool> closed_{false};
  std::atomic<bool> connected_{false};
  std::atomic<uint32_t> last_rtt_us_{0};
  std::thread capture_thread_;
  std::thread aux_thread_;
};

}  // namespace linkshell

#endif  // LINKSHELL_HAS_RUST_TRANSPORT
