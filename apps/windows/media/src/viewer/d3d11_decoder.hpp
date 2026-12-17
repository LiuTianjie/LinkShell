#pragma once

#include <d3d11.h>
#include <d3d11_1.h>
#include <dxgi1_4.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfobjects.h>
#include <mftransform.h>
#include <codecapi.h>
#include <wrl/client.h>

#include <cstdint>
#include <memory>
#include <mutex>
#include <string>

#include "linkshell_transport.h"

namespace linkshell::viewer {

using Microsoft::WRL::ComPtr;

class DecoderAsyncWaiter;

// Decoded frame kept 100% in GPU VRAM (zero CPU readback).
struct DecodedGpuFrame {
  ComPtr<ID3D11Texture2D> texture;
  UINT subresource_index = 0;
  int width = 0;
  int height = 0;
  bool is_444 = false;
  bool is_hardware = true;
  uint32_t frame_id = 0;
  uint64_t captured_us = 0;
  std::shared_ptr<void> ring_lease;
};

// Native Windows D3D11VA / Media Foundation low-latency hardware video decoder.
// Decodes H.264, HEVC (4:2:0), and HEVC Range Extensions (4:4:4 AYUV where supported by GPU)
// directly into ID3D11Texture2D surfaces shared with DxgiPresenter on the same D3D11 device.
class D3D11VideoDecoder {
 public:
  D3D11VideoDecoder();
  ~D3D11VideoDecoder();

  bool Initialize(std::string* error = nullptr);
  void Reset();
  void Shutdown();

  // Probes whether this GPU provides a hardware Media Foundation decoder MFT for HEVC or 4:4:4.
  static bool SupportsHardwareHevc();
  static bool SupportsHardware444();

  // Decodes a complete Annex-B access unit. Returns true when a VRAM frame was produced in `out_frame`,
  // or when the frame was buffered/accepted cleanly (`out_frame->texture` may be null if awaiting keyframe).
  // Sets `*decode_ok = false` on fatal/corrupt decode so the caller can immediately trigger LTR/IDR recovery.
  bool Decode(
      const uint8_t* annex_b,
      size_t len,
      LsVideoCodec codec,
      LsChromaMode chroma,
      int width,
      int height,
      uint32_t frame_id,
      uint64_t captured_us,
      DecodedGpuFrame* out_frame,
      bool* decode_ok);

  ID3D11Device* device() const { return device_.Get(); }
  ID3D11DeviceContext* context() const { return context_.Get(); }
  ID3D11VideoDevice* video_device() const { return video_device_.Get(); }
  ID3D11VideoContext* video_context() const { return video_context_.Get(); }
  bool has_terminal_failure() const { return terminal_failure_; }
  bool is_hardware() const { return is_hardware_; }

 private:
  bool CreateDecoderMft(LsVideoCodec codec, LsChromaMode chroma, int width, int height);
  bool ConfigureOutputType(LsChromaMode preferred_chroma);
  void DestroyMft();
  bool ExtractFrameFromSample(IMFSample* sample, int fallback_w, int fallback_h, DecodedGpuFrame* out);
  HRESULT GetAsyncEventWithTimeout(int timeout_ms, ComPtr<IMFMediaEvent>* out_ev);
  bool DrainOutputOnce(
      LsChromaMode chroma,
      int width,
      int height,
      uint32_t frame_id,
      uint64_t captured_us,
      DecodedGpuFrame* out_frame,
      bool* got_frame,
      bool* need_more_input);

  std::mutex mu_;
  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<ID3D11VideoDevice> video_device_;
  ComPtr<ID3D11VideoContext> video_context_;
  ComPtr<IMFDXGIDeviceManager> dxgi_manager_;
  UINT reset_token_ = 0;

  ComPtr<IMFTransform> mft_;
  ComPtr<IMFAttributes> mft_attrs_;
  ComPtr<IMFMediaEventGenerator> event_gen_;
  ComPtr<DecoderAsyncWaiter> pending_waiter_;
  bool is_async_ = false;
  int pending_need_input_ = 0;

  static constexpr int kOutputRingSize = 3;
  // 3-slot standalone VRAM texture ring decoupled from the decoder's internal DPB array so
  // releasing IMFSample never lets Decode() overwrite a texture currently held by DxgiPresenter's
  // last_frame or pending_frame_ mailbox.
  ComPtr<ID3D11Texture2D> output_ring_[kOutputRingSize];
  std::weak_ptr<void> output_ring_leases_[kOutputRingSize];
  UINT output_ring_w_ = 0;
  UINT output_ring_h_ = 0;
  DXGI_FORMAT output_ring_fmt_ = DXGI_FORMAT_UNKNOWN;
  int output_ring_idx_ = 0;
  LsVideoCodec active_codec_ = LS_CODEC_H264;
  LsChromaMode active_chroma_ = LS_CHROMA_420;
  int active_width_ = 0;
  int active_height_ = 0;
  bool is_hardware_ = false;
  bool mft_provides_samples_ = false;
  bool active_output_444_ = false;
  bool terminal_failure_ = false;
  int consecutive_errors_ = 0;
  int64_t sample_time_100ns_ = 0;
};

}  // namespace linkshell::viewer
