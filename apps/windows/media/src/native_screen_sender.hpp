#pragma once

#ifdef LINKSHELL_HAS_RUST_TRANSPORT

#include <strmif.h>
#include <codecapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>

#include <atomic>
#include <cstdint>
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

namespace linkshell {

class SenderAsyncWaiter;

// Direct Rust UDP screen sender for Windows (`LinkShell.Media.exe`), bypassing libwebrtc on native
// links: DXGI Desktop Duplication (with dirty rects) -> D3D11 NV12/AYUV -> Media Foundation
// hardware encoder (H.264 / HEVC / HEVC 4:4:4 + LTR recovery) -> linkshell_transport (XChaCha20-Poly1305
// UDP + RS-FEC + desktop burst CC) + direct compact binary input -> InputCursorController.
class NativeScreenSender {
 public:
  NativeScreenSender(std::string viewer_id, std::shared_ptr<D3DContext> d3d, IpcChannel* ipc);
  ~NativeScreenSender();

  bool Open(const json& msg);
  void HandleAnswer(const std::string& answer_json);
  void HandleConfigure(const json& msg);
  void SetAudio(bool enabled);
  void Close();

  static bool SupportsHardware444();

 private:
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
    int64_t next_pts_100ns = 0;
    std::vector<uint8_t> cached_vps;
    std::vector<uint8_t> cached_sps;
    std::vector<uint8_t> cached_pps;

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
    bool DrainOutputSample(std::vector<uint8_t>* out_annex_b, bool force_key, bool* out_is_key);
    void CacheAndPrependParamSets(std::vector<uint8_t>* annex_b, bool* is_key);
    bool EncodeTexture(
        D3DContext* d3d,
        ID3D11Texture2D* tex,
        bool force_key,
        bool mark_ltr,
        uint32_t mark_ltr_slot,
        bool use_ltr_refresh,
        uint32_t use_ltr_slot,
        std::vector<uint8_t>* out_annex_b,
        bool* out_is_key);
    void Reset();
  };

  static void OnTransportState(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void* user_data);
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
  void CursorAndStatsThreadMain();
  void Emit(json payload);
  static std::string LocalCandidateIPsCsv();
  static std::optional<json> UnpackCompactInput(uint32_t generation, uint32_t seq, uint8_t kind, const uint8_t* payload, size_t len);

  std::string viewer_id_;
  std::shared_ptr<D3DContext> d3d_;
  IpcChannel* ipc_;

  std::unique_ptr<AwakeGuard> awake_;
  InputCursorController input_;
  std::unique_ptr<AudioCapturer> audio_;

  std::mutex transport_mu_;
  LsTransport* transport_ = nullptr;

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
  bool audio_enabled_ = false;
  bool encoder_reinit_needed_ = true;
  bool force_next_key_ = true;
  uint32_t next_frame_id_ = 1;
  uint32_t next_ltr_token_ = 1;
  uint32_t cursor_seq_ = 1;

  std::atomic<bool> running_{false};
  std::atomic<bool> closed_{false};
  std::atomic<bool> connected_{false};
  std::thread capture_thread_;
  std::thread aux_thread_;
};

}  // namespace linkshell

#endif  // LINKSHELL_HAS_RUST_TRANSPORT
