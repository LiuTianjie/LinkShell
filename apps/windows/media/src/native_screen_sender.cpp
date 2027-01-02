#ifdef LINKSHELL_HAS_RUST_TRANSPORT

#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <avrt.h>
#include <mferror.h>

#include "native_screen_sender.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <thread>

namespace linkshell {

using Microsoft::WRL::ComPtr;

class SenderAsyncWaiter final : public IMFAsyncCallback {
 public:
  SenderAsyncWaiter() : event_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}
  ~SenderAsyncWaiter() {
    if (event_) CloseHandle(event_);
  }
  HANDLE event() const { return event_; }
  ComPtr<IMFAsyncResult> TakeResult() {
    std::lock_guard<std::mutex> lock(mu_);
    return std::move(result_);
  }
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) {
      *ppv = static_cast<IMFAsyncCallback*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&ref_); }
  STDMETHODIMP_(ULONG) Release() override {
    ULONG count = InterlockedDecrement(&ref_);
    if (count == 0) delete this;
    return count;
  }
  STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
  STDMETHODIMP Invoke(IMFAsyncResult* async_result) override {
    {
      std::lock_guard<std::mutex> lock(mu_);
      result_ = async_result;
    }
    if (event_) SetEvent(event_);
    return S_OK;
  }

 private:
  ULONG ref_ = 1;
  HANDLE event_ = nullptr;
  std::mutex mu_;
  ComPtr<IMFAsyncResult> result_;
};

namespace {

int64_t QpcNowMicros() {
  static const int64_t kFreq = []() {
    LARGE_INTEGER f{};
    QueryPerformanceFrequency(&f);
    return f.QuadPart > 0 ? f.QuadPart : 1'000'000LL;
  }();
  LARGE_INTEGER now{};
  QueryPerformanceCounter(&now);
  // Split quotient + remainder to avoid int64 overflow after long system uptime.
  const int64_t sec = now.QuadPart / kFreq;
  const int64_t rem = now.QuadPart % kFreq;
  return sec * 1'000'000LL + (rem * 1'000'000LL) / kFreq;
}

struct RawNalSpan {
  size_t nal_offset;
  size_t end;
};

std::vector<RawNalSpan> SplitRawAnnexB(const uint8_t* data, size_t len) {
  std::vector<RawNalSpan> spans;
  size_t i = 0;
  while (i + 3 <= len) {
    size_t sc = 0;
    if (i + 4 <= len && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) sc = 4;
    else if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) sc = 3;
    if (sc > 0) {
      if (!spans.empty()) spans.back().end = i;
      spans.push_back({i + sc, len});
      i += sc;
    } else {
      ++i;
    }
  }
  return spans;
}

void AppendStartCodeNal(std::vector<uint8_t>& dst, const std::vector<uint8_t>& nal) {
  if (nal.empty()) return;
  static constexpr uint8_t kSc[4] = {0, 0, 0, 1};
  dst.insert(dst.end(), kSc, kSc + 4);
  dst.insert(dst.end(), nal.begin(), nal.end());
}

bool ContainsKeyNal(const uint8_t* data, size_t len, bool hevc) {
  if (!data || len < 5) return false;
  for (size_t i = 0; i + 4 <= len; ++i) {
    size_t sc = 0;
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) sc = 3;
    else if (i + 4 < len && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) sc = 4;
    if (sc == 0 || i + sc >= len) continue;
    uint8_t hdr = data[i + sc];
    if (hevc) {
      uint8_t nal = (hdr >> 1) & 0x3F;
      if (nal == 19 || nal == 20 || nal == 21) return true;  // IDR_W_RADL / IDR_N_LP / CRA
    } else {
      uint8_t nal = hdr & 0x1F;
      if (nal == 5) return true;  // H.264 IDR
    }
    i += sc;
  }
  return false;
}

std::vector<std::string> DecodeModifiers(uint8_t mask) {
  std::vector<std::string> mods;
  if (mask & LS_MOD_CMD) mods.emplace_back("cmd");
  if (mask & LS_MOD_SHIFT) mods.emplace_back("shift");
  if (mask & LS_MOD_ALT) mods.emplace_back("alt");
  if (mask & LS_MOD_CTRL) mods.emplace_back("ctrl");
  return mods;
}

bool SetCodecBool(ICodecAPI* api, const GUID& key, bool value) {
  if (!api) return false;
  VARIANT var{};
  VariantInit(&var);
  var.vt = VT_BOOL;
  var.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
  return SUCCEEDED(api->SetValue(&key, &var));
}

bool SetCodecU32(ICodecAPI* api, const GUID& key, uint32_t value) {
  if (!api) return false;
  VARIANT var{};
  VariantInit(&var);
  var.vt = VT_UI4;
  var.ulVal = value;
  return SUCCEEDED(api->SetValue(&key, &var));
}

void ApplyCodecRateProperties(ICodecAPI* api, int bps) {
  if (!api) return;
  const uint32_t bps_u32 = static_cast<uint32_t>(std::clamp(bps, 300'000, 65'000'000));
  const uint32_t max_u32 = static_cast<uint32_t>(
      std::min<int64_t>(65'000'000LL, (static_cast<int64_t>(bps_u32) * 5LL) / 4LL));
  // ~125 ms VBV in bytes (bps / 8 / 8 = bps / 64) prevents oversized IDR spikes on Wi-Fi / TURN.
  const uint32_t vbv_u32 = std::max<uint32_t>(65536u, bps_u32 / 64u);
  SetCodecU32(api, CODECAPI_AVEncCommonMeanBitRate, bps_u32);
  SetCodecU32(api, CODECAPI_AVEncCommonMaxBitRate, max_u32);
  SetCodecU32(api, CODECAPI_AVEncCommonBufferSize, vbv_u32);
}

}  // namespace

// ── RawMfEncoder ────────────────────────────────────────────────────────────

bool NativeScreenSender::SupportsHardware444() {
  static const bool kSupported = []() {
    MFT_REGISTER_TYPE_INFO in_info{MFMediaType_Video, MFVideoFormat_AYUV};
    MFT_REGISTER_TYPE_INFO out_info{MFMediaType_Video, MFVideoFormat_HEVC};
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
        &in_info,
        &out_info,
        &activates,
        &count);
    bool found = SUCCEEDED(hr) && count > 0;
    if (activates) {
      for (UINT32 i = 0; i < count; ++i) {
        if (activates[i]) activates[i]->Release();
      }
      CoTaskMemFree(activates);
    }
    return found;
  }();
  return kSupported;
}

void NativeScreenSender::RawMfEncoder::Reset() {
  pending_waiter.Reset();
  if (mft) {
    mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    mft->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    ComPtr<IMFShutdown> shut;
    if (SUCCEEDED(mft.As(&shut)) && shut) {
      shut->Shutdown();
    }
  }
  event_gen.Reset();
  mft.Reset();
  codec_api.Reset();
  is_async = false;
  is_hardware = false;
  pending_need_input = 0;
  hevc = false;
  yuv444 = false;
  ltr_enabled = false;
  provides_samples = false;
  width = 0;
  height = 0;
  out_buf_size = 0;
  has_first_pts = false;
  last_cap_us = 0;
  last_pts_100ns = 0;
  cached_vps.clear();
  cached_sps.clear();
  cached_pps.clear();
  pending_meta.Clear();
}

HRESULT NativeScreenSender::RawMfEncoder::GetAsyncEventWithTimeout(int timeout_ms, ComPtr<IMFMediaEvent>* out_ev) {
  if (!event_gen || !out_ev) return E_POINTER;
  out_ev->Reset();

  // Keep any timed-out BeginGetEvent alive so subsequent calls never fail with MF_E_MULTIPLE_BEGIN.
  if (pending_waiter) {
    DWORD w = WaitForSingleObject(pending_waiter->event(), static_cast<DWORD>(std::max(1, timeout_ms)));
    if (w != WAIT_OBJECT_0) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
    auto res = pending_waiter->TakeResult();
    pending_waiter.Reset();
    if (!res) return E_FAIL;
    return event_gen->EndGetEvent(res.Get(), out_ev->GetAddressOf());
  }

  HRESULT hr = event_gen->GetEvent(MF_EVENT_FLAG_NO_WAIT, out_ev->GetAddressOf());
  if (hr != MF_E_NO_EVENTS_AVAILABLE) return hr;

  ComPtr<SenderAsyncWaiter> waiter;
  waiter.Attach(new SenderAsyncWaiter());
  if (waiter->event() && SUCCEEDED(event_gen->BeginGetEvent(waiter.Get(), nullptr))) {
    DWORD w = WaitForSingleObject(waiter->event(), static_cast<DWORD>(std::max(1, timeout_ms)));
    if (w == WAIT_OBJECT_0) {
      auto res = waiter->TakeResult();
      if (res) return event_gen->EndGetEvent(res.Get(), out_ev->GetAddressOf());
      return E_FAIL;
    }
    pending_waiter = waiter;
    return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
  }

  const int64_t deadline_us = NowMicros() + static_cast<int64_t>(timeout_ms) * 1000;
  for (;;) {
    out_ev->Reset();
    hr = event_gen->GetEvent(MF_EVENT_FLAG_NO_WAIT, out_ev->GetAddressOf());
    if (hr != MF_E_NO_EVENTS_AVAILABLE) return hr;
    if (NowMicros() >= deadline_us) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
}

void NativeScreenSender::RawMfEncoder::CacheAndPrependParamSets(std::vector<uint8_t>* annex_b, bool* is_key) {
  if (!annex_b || annex_b->empty()) return;
  bool found_key = (is_key && *is_key);
  bool has_vps = !hevc;
  bool has_sps = false;
  bool has_pps = false;
  for (const auto& sp : SplitRawAnnexB(annex_b->data(), annex_b->size())) {
    if (sp.nal_offset >= sp.end) continue;
    const uint8_t* ptr = annex_b->data() + sp.nal_offset;
    size_t nlen = sp.end - sp.nal_offset;
    if (hevc) {
      uint8_t ntype = (ptr[0] >> 1) & 0x3F;
      if (ntype == 32) { cached_vps.assign(ptr, ptr + nlen); has_vps = true; }
      else if (ntype == 33) { cached_sps.assign(ptr, ptr + nlen); has_sps = true; }
      else if (ntype == 34) { cached_pps.assign(ptr, ptr + nlen); has_pps = true; }
      else if (ntype >= 16 && ntype <= 21) { found_key = true; }
    } else {
      uint8_t ntype = ptr[0] & 0x1F;
      if (ntype == 7) { cached_sps.assign(ptr, ptr + nlen); has_sps = true; }
      else if (ntype == 8) { cached_pps.assign(ptr, ptr + nlen); has_pps = true; }
      else if (ntype == 5) { found_key = true; }
    }
  }
  if (is_key) *is_key = found_key;
  if (found_key && !(has_vps && has_sps && has_pps) && !cached_sps.empty() && !cached_pps.empty() && (!hevc || !cached_vps.empty())) {
    std::vector<uint8_t> prefixed;
    prefixed.reserve(annex_b->size() + cached_vps.size() + cached_sps.size() + cached_pps.size() + 16);
    if (hevc) AppendStartCodeNal(prefixed, cached_vps);
    AppendStartCodeNal(prefixed, cached_sps);
    AppendStartCodeNal(prefixed, cached_pps);
    prefixed.insert(prefixed.end(), annex_b->begin(), annex_b->end());
    *annex_b = std::move(prefixed);
  }
}

bool NativeScreenSender::RawMfEncoder::DrainOutputSample(std::vector<EncodedFrameOutput>* out_frames) {
  if (!out_frames) return false;
  for (int attempt = 0; attempt < 4; ++attempt) {
    MFT_OUTPUT_DATA_BUFFER out_data{};
    ComPtr<IMFSample> alloc_sample;
    if (!provides_samples) {
      if (FAILED(MFCreateSample(&alloc_sample))) return false;
      ComPtr<IMFMediaBuffer> ob;
      if (FAILED(MFCreateMemoryBuffer(out_buf_size, &ob))) return false;
      alloc_sample->AddBuffer(ob.Get());
      out_data.pSample = alloc_sample.Get();
    }

    DWORD status = 0;
    HRESULT hr = mft->ProcessOutput(0, 1, &out_data, &status);
    if (out_data.pEvents) out_data.pEvents->Release();
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> new_type;
      if (SUCCEEDED(mft->GetOutputAvailableType(0, 0, &new_type))) {
        mft->SetOutputType(0, new_type.Get(), 0);
        MFT_OUTPUT_STREAM_INFO osi{};
        if (SUCCEEDED(mft->GetOutputStreamInfo(0, &osi))) {
          provides_samples = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
          out_buf_size = std::max<DWORD>(osi.cbSize, 1024 * 1024);
        }
      }
      continue;
    }
    if (FAILED(hr) || !out_data.pSample) {
      if (provides_samples && out_data.pSample) out_data.pSample->Release();
      return false;
    }

    ComPtr<IMFMediaBuffer> out_buf;
    bool ok = false;
    if (SUCCEEDED(out_data.pSample->ConvertToContiguousBuffer(&out_buf)) && out_buf) {
      BYTE* ptr = nullptr;
      DWORD cur_len = 0;
      if (SUCCEEDED(out_buf->Lock(&ptr, nullptr, &cur_len)) && ptr && cur_len > 0) {
        EncodedFrameOutput item{};
        item.meta = pending_meta.PopOrDefault();
        item.annex_b.assign(ptr, ptr + cur_len);
        // Determine keyframe strictly from actual bitstream NALs (never OR current force_key
        // onto a delayed async P-frame!).
        bool key = ContainsKeyNal(ptr, cur_len, hevc);
        CacheAndPrependParamSets(&item.annex_b, &key);
        item.is_key = key;
        out_frames->push_back(std::move(item));
        ok = true;
        out_buf->Unlock();
      }
    }
    if (provides_samples) out_data.pSample->Release();
    return ok;
  }
  return false;
}

bool NativeScreenSender::RawMfEncoder::Init(
    D3DContext* d3d,
    int w,
    int h,
    int target_fps,
    int target_bitrate,
    bool want_hevc,
    bool want_444,
    bool want_ltr) {
  Reset();
  if (!d3d || w < 64 || h < 64) return false;
  w &= ~1;
  h &= ~1;

  struct Attempt {
    bool use_hevc;
    bool use_444;
    bool hw;
    UINT32 enum_flags;
  };
  std::vector<Attempt> attempts;
  if (!d3d->is_warp()) {
    if (want_hevc && want_444) {
      attempts.push_back({true, true, true, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER});
    }
    if (want_hevc) {
      attempts.push_back({true, false, true, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER});
    }
    attempts.push_back({false, false, true, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER});
  }
  attempts.push_back({false, false, false, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER});

  for (const auto& att : attempts) {
    const GUID out_sub = att.use_hevc ? MFVideoFormat_HEVC : MFVideoFormat_H264;
    const GUID in_sub = att.use_444 ? MFVideoFormat_AYUV : MFVideoFormat_NV12;
    MFT_REGISTER_TYPE_INFO out_info{MFMediaType_Video, out_sub};
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, att.enum_flags, nullptr, &out_info, &activates, &count)) ||
        count == 0 || !activates) {
      continue;
    }

    for (UINT32 i = 0; i < count && !mft; ++i) {
      ComPtr<IMFTransform> cand;
      if (FAILED(activates[i]->ActivateObject(IID_PPV_ARGS(&cand))) || !cand) continue;

      ComPtr<IMFAttributes> attrs;
      ComPtr<IMFMediaEventGenerator> ev_gen;
      bool async = false;
      if (SUCCEEDED(cand->GetAttributes(&attrs)) && attrs) {
        UINT32 is_async_val = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &is_async_val)) && is_async_val) {
          if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
            activates[i]->ShutdownObject();
            continue;
          }
          if (FAILED(cand.As(&ev_gen)) || !ev_gen) {
            activates[i]->ShutdownObject();
            continue;
          }
          async = true;
        }
        if (att.hw && d3d->dxgi_manager()) {
          UINT32 d3d11_aware = 0;
          if (FAILED(attrs->GetUINT32(MF_SA_D3D11_AWARE, &d3d11_aware)) || d3d11_aware == 0 ||
              FAILED(cand->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(d3d->dxgi_manager())))) {
            activates[i]->ShutdownObject();
            continue;
          }
        }
      } else if (att.hw) {
        activates[i]->ShutdownObject();
        continue;
      }

      ComPtr<ICodecAPI> api;
      cand.As(&api);
      bool ltr_ok = false;
      auto apply_low_latency_props = [&]() {
        if (!api) return;
        SetCodecU32(api.Get(), CODECAPI_AVScenarioInfo, eAVScenarioInfo_DisplayRemoting);
        SetCodecBool(api.Get(), CODECAPI_AVLowLatencyMode, true);
        if (!(att.hw && SetCodecU32(api.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_LowDelayVBR))) {
          SetCodecU32(api.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
        }
        ApplyCodecRateProperties(api.Get(), target_bitrate);
        SetCodecU32(api.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        SetCodecU32(api.Get(), CODECAPI_AVEncVideoMaxNumRefFrame, 2);
        SetCodecU32(api.Get(), CODECAPI_AVEncMPVGOPSize, 0xFFFFFFFFu);
        SetCodecU32(api.Get(), CODECAPI_AVEncCommonQualityVsSpeed, 0);
        if (want_ltr && !ltr_ok) {
          // Request 2 Long-Term Reference slots + Trust-Until mode (bit 16 = 1), falling back to 2u.
          ltr_ok = SetCodecU32(api.Get(), CODECAPI_AVEncVideoLTRBufferControl, (1u << 16) | 2u) ||
                   SetCodecU32(api.Get(), CODECAPI_AVEncVideoLTRBufferControl, 2u);
        }
      };

      apply_low_latency_props();

      ComPtr<IMFMediaType> out_type;
      if (FAILED(MFCreateMediaType(&out_type))) {
        activates[i]->ShutdownObject();
        continue;
      }
      out_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
      out_type->SetGUID(MF_MT_SUBTYPE, out_sub);
      out_type->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(std::clamp(target_bitrate, 300'000, 65'000'000)));
      MFSetAttributeSize(out_type.Get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(w), static_cast<UINT32>(h));
      MFSetAttributeRatio(out_type.Get(), MF_MT_FRAME_RATE, static_cast<UINT32>(std::max(1, target_fps)), 1);
      MFSetAttributeRatio(out_type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
      out_type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
      if (att.use_hevc) {
        out_type->SetUINT32(MF_MT_MPEG2_PROFILE, att.use_444 ? 5u : static_cast<UINT32>(eAVEncH265VProfile_Main_420_8));
      } else {
        out_type->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
      }
      HRESULT ohr = cand->SetOutputType(0, out_type.Get(), 0);
      if (FAILED(ohr) && !att.use_444) {
        out_type->DeleteItem(MF_MT_MPEG2_PROFILE);
        ohr = cand->SetOutputType(0, out_type.Get(), 0);
      }
      if (FAILED(ohr)) {
        activates[i]->ShutdownObject();
        continue;
      }

      ComPtr<IMFMediaType> in_type;
      if (FAILED(MFCreateMediaType(&in_type))) {
        activates[i]->ShutdownObject();
        continue;
      }
      in_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
      in_type->SetGUID(MF_MT_SUBTYPE, in_sub);
      in_type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
      in_type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
      in_type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
      in_type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
      MFSetAttributeSize(in_type.Get(), MF_MT_FRAME_SIZE, static_cast<UINT32>(w), static_cast<UINT32>(h));
      MFSetAttributeRatio(in_type.Get(), MF_MT_FRAME_RATE, static_cast<UINT32>(std::max(1, target_fps)), 1);
      MFSetAttributeRatio(in_type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
      in_type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
      HRESULT ihr = cand->SetInputType(0, in_type.Get(), 0);
      if (FAILED(ihr)) {
        in_type->DeleteItem(MF_MT_YUV_MATRIX);
        in_type->DeleteItem(MF_MT_VIDEO_PRIMARIES);
        in_type->DeleteItem(MF_MT_TRANSFER_FUNCTION);
        in_type->DeleteItem(MF_MT_VIDEO_NOMINAL_RANGE);
        ihr = cand->SetInputType(0, in_type.Get(), 0);
      }
      if (FAILED(ihr)) {
        activates[i]->ShutdownObject();
        continue;
      }

      // Re-apply low-latency, 0-B-frame, GOP, and VBV properties AFTER SetOutputType/SetInputType
      // (matching mf_encoder.cpp:435-446; required by Intel QSV & AMD AMF so drivers do not revert
      // to multi-frame lookahead and B-frames!).
      apply_low_latency_props();

      MFT_OUTPUT_STREAM_INFO osi{};
      cand->GetOutputStreamInfo(0, &osi);
      cand->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
      cand->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);

      mft = cand;
      codec_api = api;
      event_gen = ev_gen;
      is_async = async;
      is_hardware = att.hw;
      pending_need_input = 0;
      hevc = att.use_hevc;
      yuv444 = att.use_444;
      ltr_enabled = ltr_ok;
      provides_samples = (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
      out_buf_size = std::max<DWORD>(osi.cbSize, 1024 * 1024);
      width = w;
      height = h;
      fps = target_fps;
      bitrate_bps = std::clamp(target_bitrate, 300'000, 65'000'000);
      pending_meta.Clear();
    }

    for (UINT32 i = 0; i < count; ++i) {
      if (activates[i]) activates[i]->Release();
    }
    CoTaskMemFree(activates);
    if (mft) return true;
  }
  return false;
}

void NativeScreenSender::RawMfEncoder::SetBitrate(int bps) {
  bps = std::clamp(bps, 300'000, 65'000'000);
  if (!codec_api || std::abs(bps - bitrate_bps) * 10 < std::max(1, bitrate_bps)) return;
  bitrate_bps = bps;
  // Update MeanBitRate, MaxBitRate, AND VBV BufferSize together (preventing stale 25 Mbps caps).
  ApplyCodecRateProperties(codec_api.Get(), bps);
}

bool NativeScreenSender::RawMfEncoder::EncodeTexture(
    D3DContext* d3d,
    ID3D11Texture2D* tex,
    const linkshell::native_core::PendingFrameMeta& input_meta,
    uint32_t use_ltr_slot,
    std::vector<EncodedFrameOutput>* out_frames,
    bool* out_input_accepted) {
  if (out_input_accepted) *out_input_accepted = false;
  if (!mft || !tex || !out_frames) return false;

  if (codec_api) {
    if (input_meta.force_key) {
      SetCodecU32(codec_api.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
    }
    // Always apply LTR marking even on keyframes so the IDR itself becomes a confirmed LTR anchor!
    if (ltr_enabled) {
      if (!input_meta.force_key && input_meta.use_ltr_refresh) {
        // Bits [0..15]: allowed LTR slot bitmap; bit 16 = 1 restricts subsequent frames from older STRs.
        SetCodecU32(codec_api.Get(), CODECAPI_AVEncVideoUseLTRFrame, (1u << 16) | (1u << (use_ltr_slot & 1u)));
      }
      if (input_meta.mark_ltr) {
        SetCodecU32(codec_api.Get(), CODECAPI_AVEncVideoMarkLTRFrame, input_meta.mark_ltr_slot & 1u);
      }
    }
  }

  ComPtr<IMFSample> sample;
  if (FAILED(MFCreateSample(&sample))) return false;

  if (is_hardware) {
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), tex, 0, FALSE, &buf))) {
      return false;
    }
    ComPtr<IMF2DBuffer> buf2d;
    if (SUCCEEDED(buf.As(&buf2d)) && buf2d) {
      DWORD len = 0;
      if (SUCCEEDED(buf2d->GetContiguousLength(&len))) buf->SetCurrentLength(len);
    }
    sample->AddBuffer(buf.Get());
  } else {
    if (!d3d) return false;
    auto i420 = d3d->CopyNv12ToI420(tex, width, height);
    if (!i420) return false;
    size_t y_bytes = static_cast<size_t>(width) * static_cast<size_t>(height);
    size_t uv_bytes = y_bytes / 2;
    ComPtr<IMFMediaBuffer> mem_buf;
    if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(y_bytes + uv_bytes), &mem_buf))) return false;
    BYTE* dst = nullptr;
    if (FAILED(mem_buf->Lock(&dst, nullptr, nullptr)) || !dst) return false;
    for (int row = 0; row < height; ++row) {
      std::memcpy(dst + static_cast<size_t>(row) * width, i420->DataY() + row * i420->StrideY(), width);
    }
    uint8_t* uv_dst = dst + y_bytes;
    int half_w = width / 2;
    int half_h = height / 2;
    for (int row = 0; row < half_h; ++row) {
      const uint8_t* u_row = i420->DataU() + row * i420->StrideU();
      const uint8_t* v_row = i420->DataV() + row * i420->StrideV();
      uint8_t* out_row = uv_dst + static_cast<size_t>(row) * width;
      for (int col = 0; col < half_w; ++col) {
        out_row[col * 2] = u_row[col];
        out_row[col * 2 + 1] = v_row[col];
      }
    }
    mem_buf->Unlock();
    mem_buf->SetCurrentLength(static_cast<DWORD>(y_bytes + uv_bytes));
    sample->AddBuffer(mem_buf.Get());
  }
  // Strictly monotonic wall-clock capture PTS (100ns units) so variable-rate desktop capture
  // never starves low-fps frames under MF VBV rate control (parity with MediaFoundationVideoEncoder).
  int64_t cap_us = input_meta.captured_us > 0 ? static_cast<int64_t>(input_meta.captured_us) : NowMicros();
  int64_t default_dur = 10'000'000 / std::max(1, fps);
  int64_t dur = default_dur;
  int64_t pts_100ns = 0;
  if (!has_first_pts) {
    has_first_pts = true;
    last_cap_us = cap_us;
    last_pts_100ns = 0;
    pts_100ns = 0;
  } else {
    int64_t delta_100ns = std::clamp<int64_t>((cap_us - last_cap_us) * 10, 10'000, 2'500'000);
    last_cap_us = cap_us;
    last_pts_100ns += delta_100ns;
    pts_100ns = last_pts_100ns;
    dur = delta_100ns;
  }
  sample->SetSampleTime(pts_100ns);
  sample->SetSampleDuration(dur);

  if (is_async) {
    for (int tries = 0; tries < 32 && pending_need_input <= 0; ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(500, &ev)) || !ev) return !out_frames->empty();
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformNeedInput) {
        pending_need_input += 1;
      } else if (et == METransformHaveOutput) {
        // Capture delayed FIFO output instead of discarding it!
        DrainOutputSample(out_frames);
      } else if (et == MEError) {
        return !out_frames->empty();
      }
    }
    if (pending_need_input <= 0) return !out_frames->empty();
    pending_need_input -= 1;
    if (FAILED(mft->ProcessInput(0, sample.Get(), 0))) return !out_frames->empty();
    if (out_input_accepted) *out_input_accepted = true;
    pending_meta.Push(input_meta);

    for (int tries = 0; tries < 16; ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(500, &ev)) || !ev) break;
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformHaveOutput) {
        DrainOutputSample(out_frames);
        break;
      } else if (et == METransformNeedInput) {
        pending_need_input += 1;
        // 1-frame pipeline prime on very first frame: input_meta remains at front of FIFO
        // so frame #1's keyframe + LTR metadata matches when output arrives on the next call!
        break;
      } else if (et == MEError) {
        break;
      }
    }
    return !out_frames->empty();
  }

  if (FAILED(mft->ProcessInput(0, sample.Get(), 0))) return false;
  if (out_input_accepted) *out_input_accepted = true;
  pending_meta.Push(input_meta);
  return DrainOutputSample(out_frames);
}

// ── NativeScreenSender ──────────────────────────────────────────────────────

NativeScreenSender::NativeScreenSender(std::string viewer_id, std::shared_ptr<D3DContext> d3d, IpcChannel* ipc)
    : viewer_id_(std::move(viewer_id)),
      d3d_(std::move(d3d)),
      ipc_(ipc),
      input_([ipc](const std::string& m) { if (ipc) ipc->Log(m); }) {
  input_.SetElevatedBlockedCallback([this](const std::string& message) {
    if (closed_.load()) return;
    Emit({{"t", "control.hint"}, {"code", "windows_elevated_window"}, {"message", message}});
  });
}

NativeScreenSender::~NativeScreenSender() {
  Close();
}

std::string NativeScreenSender::LocalCandidateIPsCsv() {
  ULONG size = 64 * 1024;
  std::vector<uint8_t> buf(size);
  auto* addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
  const ULONG flags =
      GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS;
  ULONG rc = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, addrs, &size);
  if (rc == ERROR_BUFFER_OVERFLOW && size > 0 && size <= 4 * 1024 * 1024) {
    buf.resize(size);
    addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
    rc = GetAdaptersAddresses(AF_UNSPEC, flags, nullptr, addrs, &size);
  }
  if (rc != NO_ERROR) return "127.0.0.1";

  std::vector<linkshell::native_core::CandidateIpEntry> entries;
  for (auto* a = addrs; a; a = a->Next) {
    if (a->OperStatus != IfOperStatusUp || a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
    const bool is_tunnel = (a->IfType == IF_TYPE_TUNNEL);
    const bool has_gw = (a->FirstGatewayAddress != nullptr);
    const std::string friendly = a->FriendlyName ? WideToUtf8(a->FriendlyName) : std::string{};
    const std::string desc = a->Description ? WideToUtf8(a->Description) : std::string{};
    for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
      if (!u->Address.lpSockaddr) continue;
      const ADDRESS_FAMILY family = u->Address.lpSockaddr->sa_family;
      if (family == AF_INET) {
        char str[INET_ADDRSTRLEN] = {};
        auto* sin = reinterpret_cast<const sockaddr_in*>(u->Address.lpSockaddr);
        if (!inet_ntop(AF_INET, &sin->sin_addr, str, sizeof(str))) continue;
        entries.push_back({std::string(str), friendly, desc, is_tunnel, has_gw});
      } else if (family == AF_INET6) {
        if (u->DadState != IpDadStatePreferred) continue;
        char str[INET6_ADDRSTRLEN] = {};
        auto* sin6 = reinterpret_cast<const sockaddr_in6*>(u->Address.lpSockaddr);
        if (!inet_ntop(AF_INET6, &sin6->sin6_addr, str, sizeof(str))) continue;
        entries.push_back({std::string(str), friendly, desc, is_tunnel, has_gw});
      }
    }
  }
  auto selected = linkshell::native_core::SelectCandidateIPs(entries, 10);
  if (selected.empty()) return "127.0.0.1";
  return linkshell::native_core::JoinCandidateIPsCsv(selected);
}

bool NativeScreenSender::Open(const json& msg) {
  screen_index_ = msg.value("screen", 0);
  max_width_ = std::clamp(msg.value("maxWidth", tuning::kDefaultMaxWidth), tuning::kNarrowestPicture, tuning::kWidestPicture);
  int req_fps = msg.value("maxFps", tuning::kFullFps);
  max_fps_ = (req_fps == 30 || req_fps == 60 || req_fps == 120) ? req_fps : tuning::kFullFps;
  want_hevc_ = msg.value("codec", std::string{"hevc"}) != "h264";
  chroma_pref_ = msg.value("chroma", std::string{"auto"});
  audio_enabled_ = msg.value("audio", false);

  std::string turn_servers_json;
  linkshell::native_core::ParsedIceServers parsed_ice;
  if (msg.contains("turnServers") && msg["turnServers"].is_array() && !msg["turnServers"].empty()) {
    std::vector<linkshell::native_core::IceServerSpec> specs;
    for (const auto& item : msg["turnServers"]) {
      if (!item.is_object()) continue;
      linkshell::native_core::IceServerSpec spec;
      if (item.contains("urls")) {
        if (item["urls"].is_string()) {
          spec.urls.push_back(item["urls"].get<std::string>());
        } else if (item["urls"].is_array()) {
          for (const auto& u : item["urls"]) {
            if (u.is_string()) spec.urls.push_back(u.get<std::string>());
          }
        }
      }
      if (item.contains("username") && item["username"].is_string()) {
        spec.username = item["username"].get<std::string>();
      }
      if (item.contains("credential") && item["credential"].is_string()) {
        spec.credential = item["credential"].get<std::string>();
      }
      if (!spec.urls.empty()) specs.push_back(std::move(spec));
    }
    parsed_ice = linkshell::native_core::InspectIceServers(specs);
    if (parsed_ice.has_turn_relay) {
      turn_servers_json = msg["turnServers"].dump();
    }
  }
  uint32_t turn_max_kbps = 0;
  if (msg.contains("relayKbps") && msg["relayKbps"].is_number()) {
    turn_max_kbps = linkshell::native_core::SanitizeTurnMaxKbps(
        static_cast<int64_t>(std::llround(msg["relayKbps"].get<double>())));
  }

  auto found = FindDisplay(screen_index_);
  if (!found) found = FindDisplay(0);
  if (!found) {
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "no_display"}});
    return false;
  }
  display_ = *found;
  input_.SetDisplay(display_);

  // Windows sender currently feeds zero-copy NV12 textures to hardware MF encoders; keep 4:4:4 honest.
  const bool offer_444 = false;
  std::string ips_csv = LocalCandidateIPsCsv();

  LsTransportConfig cfg{};
  cfg.bind_addr = "0.0.0.0:0";
  cfg.advertised_ips = ips_csv.c_str();
  cfg.initial_bitrate_bps = 20'000'000;
  cfg.min_bitrate_bps = 350'000;
  cfg.max_bitrate_bps = 65'000'000;
  cfg.handshake_timeout_ms = parsed_ice.has_turn_relay ? 6000 : 2000;
  cfg.frame_deadline_ms = 400;
  cfg.supports_hevc = want_hevc_ ? 1 : 0;
  cfg.supports_yuv444 = offer_444 ? 1 : 0;
  cfg.supports_ltr = 1;
  cfg.stun_servers = parsed_ice.stun_servers_csv.empty() ? nullptr : parsed_ice.stun_servers_csv.c_str();
  cfg.turn_servers_json = turn_servers_json.empty() ? nullptr : turn_servers_json.c_str();
  cfg.turn_max_kbps = turn_max_kbps;

  LsTransportCallbacks cbs{};
  cbs.on_state_changed = &NativeScreenSender::OnTransportState;
  cbs.on_encoder_advice = &NativeScreenSender::OnEncoderAdvice;
  cbs.on_pointer_event = &NativeScreenSender::OnPointerEvent;
  cbs.on_input_event = &NativeScreenSender::OnInputEvent;
  cbs.on_local_candidate = &NativeScreenSender::OnLocalCandidate;

  {
    std::lock_guard<std::mutex> lock(local_cand_mu_);
    offer_emitted_ = false;
    pending_local_candidates_.Clear();
  }
  {
    std::lock_guard<std::mutex> lock(path_mu_);
    relayed_tracker_.Reset();
  }
  last_is_relayed_.store(false);
  path_check_needed_.store(false);

  // Start dedicated off-I/O-thread input thread BEFORE creating transport so incoming UDP
  // input callbacks never invoke SendInput synchronously on the Rust UDP I/O thread.
  input_running_.store(true);
  input_thread_ = std::thread(&NativeScreenSender::InputThreadMain, this);

  LsTransport* tr = ls_transport_create_sender(&cfg, &cbs, this);
  if (!tr) {
    input_running_.store(false);
    input_cv_.notify_all();
    if (input_thread_.joinable()) input_thread_.join();
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "native_udp_init_failed"}});
    return false;
  }
  if (msg.value("fastRelay", false)) {
    ls_transport_enable_relay_fast_start(tr);
  }

  char offer_buf[4096] = {};
  int32_t offer_len = ls_transport_sender_local_offer_json(tr, offer_buf, sizeof(offer_buf));
  if (offer_len <= 0) {
    ls_transport_destroy(tr);
    input_running_.store(false);
    input_cv_.notify_all();
    if (input_thread_.joinable()) input_thread_.join();
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "native_offer_failed"}});
    return false;
  }

  {
    std::lock_guard<std::mutex> lock(transport_mu_);
    transport_ = tr;
    for (const auto& cand : pending_remote_candidates_.Drain()) {
      ls_transport_add_remote_candidate_json(transport_, cand.data(), cand.size());
    }
  }

  awake_ = std::make_unique<AwakeGuard>();
  running_.store(true);

  Emit({
      {"t", "native.offer"},
      {"offer", std::string(offer_buf, static_cast<size_t>(offer_len))},
      {"codec", want_hevc_ ? "hevc" : "h264"},
      {"chroma", offer_444 ? "444" : "420"},
      {"ltr", true},
  });

  // Flush any async local STUN/TURN/UPnP candidates that arrived between local_offer_json() and
  // Emit("native.offer"), preserving strict offer-before-candidate signaling order.
  std::vector<std::string> early_locals;
  {
    std::lock_guard<std::mutex> lock(local_cand_mu_);
    offer_emitted_ = true;
    early_locals = pending_local_candidates_.Drain();
  }
  for (auto& cand : early_locals) {
    Emit({{"t", "native.candidate"}, {"candidate", std::move(cand)}});
  }

  capture_thread_ = std::thread(&NativeScreenSender::CaptureThreadMain, this);
  aux_thread_ = std::thread(&NativeScreenSender::CursorAndStatsThreadMain, this);
  if (audio_enabled_) SetAudio(true);
  return true;
}

void NativeScreenSender::HandleCandidate(const std::string& candidate_json) {
  if (closed_.load() || candidate_json.empty()) return;
  std::lock_guard<std::mutex> lock(transport_mu_);
  if (transport_) {
    ls_transport_add_remote_candidate_json(transport_, candidate_json.data(), candidate_json.size());
  } else {
    pending_remote_candidates_.Push(candidate_json);
  }
}

void NativeScreenSender::HandleReprobe() {
  if (closed_.load()) return;
  std::lock_guard<std::mutex> lock(transport_mu_);
  if (transport_) {
    ls_transport_reprobe_direct(transport_);
  }
}

void NativeScreenSender::OnLocalCandidate(const char* json_utf8, size_t len, void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load() || !json_utf8 || len == 0) return;
  std::string cand(json_utf8, len);
  {
    std::lock_guard<std::mutex> lock(self->local_cand_mu_);
    if (!self->offer_emitted_) {
      self->pending_local_candidates_.Push(std::move(cand));
      return;
    }
  }
  self->Emit({{"t", "native.candidate"}, {"candidate", std::move(cand)}});
}

void NativeScreenSender::PublishRelayedIfChanged(bool relayed) {
  last_is_relayed_.store(relayed);
  std::optional<bool> emit_relayed;
  {
    std::lock_guard<std::mutex> lock(path_mu_);
    emit_relayed = relayed_tracker_.Observe(relayed);
  }
  if (emit_relayed.has_value()) {
    Emit({{"t", "native.path"}, {"relayed", *emit_relayed}});
  }
}

void NativeScreenSender::HandleAnswer(const std::string& answer_json) {
  if (closed_.load()) return;
  auto parsed = json::parse(answer_json, nullptr, false);
  if (parsed.is_object()) {
    std::lock_guard<std::mutex> lock(cfg_mu_);
    peer_hevc_ = parsed.value("hevc", false);
    peer_444_ = parsed.value("yuv444", false);
    peer_ltr_ = parsed.value("ltr", false);
    encoder_reinit_needed_ = true;
    force_next_key_ = true;
  }
  std::lock_guard<std::mutex> lock(transport_mu_);
  if (!transport_ || ls_transport_sender_accept_answer_json(transport_, answer_json.data(), answer_json.size()) != 0) {
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "invalid_native_answer"}});
  }
}

void NativeScreenSender::HandleConfigure(const json& msg) {
  if (closed_.load()) return;
  int req_id = msg.value("requestId", -1);
  int req_screen = msg.value("screen", screen_index_);
  int req_width = std::clamp(msg.value("maxWidth", max_width_), tuning::kNarrowestPicture, tuning::kWidestPicture);
  int req_fps = msg.value("maxFps", max_fps_);
  bool req_paused = msg.value("paused", false);
  std::optional<int64_t> req_gen;
  if (msg.contains("inputGeneration") && msg["inputGeneration"].is_number_integer()) {
    req_gen = msg["inputGeneration"].get<int64_t>();
  }

  auto found = FindDisplay(req_screen);
  if (!found || found->screen != req_screen) {
    Emit({{"t", "native.configure.error"}, {"requestId", req_id}, {"message", "所选屏幕不可用"}});
    return;
  }

  auto [out_w, out_h] = ComputePictureSize(found->width, found->height, req_width);
  int applied_fps = max_fps_;
  bool want_audio = false;
  {
    std::lock_guard<std::mutex> lock(cfg_mu_);
    screen_index_ = req_screen;
    display_ = *found;
    max_width_ = req_width;
    max_fps_ = (req_fps == 30 || req_fps == 60 || req_fps == 120) ? req_fps : max_fps_;
    applied_fps = max_fps_;
    paused_ = req_paused;
    paused_atomic_.store(req_paused);
    want_audio = audio_enabled_;
    encoder_reinit_needed_ = true;
    force_next_key_ = true;
  }
  {
    std::lock_guard<std::mutex> lock(capture_wake_mu_);
    ++capture_wake_seq_;
  }
  capture_wake_cv_.notify_one();

  // Stop audio, sleep inhibition, and input while paused; restore them cleanly on resume.
  if (req_paused) {
    awake_.reset();
    std::lock_guard<std::mutex> alock(audio_mu_);
    if (audio_) audio_->Stop();
  } else {
    if (!awake_) awake_ = std::make_unique<AwakeGuard>();
    if (want_audio) SetAudio(true);
  }

  input_.SetDisplay(*found);
  input_.SetSuspended(req_paused);
  if (req_gen.has_value()) input_.SetGeneration(req_gen);

  {
    std::lock_guard<std::mutex> lock(transport_mu_);
    if (transport_) {
      ls_transport_reset_recovery(transport_);
      if (req_gen.has_value()) {
        ls_transport_set_input_generation(transport_, static_cast<uint32_t>(*req_gen), req_paused ? 0 : 1);
      }
    }
  }

  json reply = {
      {"t", "native.configured"},
      {"requestId", req_id},
      {"screen", req_screen},
      {"width", out_w},
      {"height", out_h},
      {"maxFps", applied_fps},
      {"paused", req_paused},
  };
  if (req_gen.has_value()) reply["generation"] = *req_gen;
  Emit(std::move(reply));
}

void NativeScreenSender::SetAudio(bool enabled) {
  {
    std::lock_guard<std::mutex> lock(cfg_mu_);
    audio_enabled_ = enabled;
  }
  std::lock_guard<std::mutex> alock(audio_mu_);
  if (closed_.load()) return;
  if (enabled && !paused_atomic_.load()) {
    if (!audio_) {
      audio_ = std::make_unique<AudioCapturer>(
          [this](const uint8_t* data, size_t size) {
            if (paused_atomic_.load() || closed_.load()) return;
            std::lock_guard<std::mutex> lock(transport_mu_);
            if (transport_ && connected_.load()) {
              ls_transport_send_audio(transport_, 0, data, size);
            }
          },
          [this](const std::string& m) { if (ipc_) ipc_->Log(m); });
    }
    audio_->Start();
  } else if (audio_) {
    audio_->Stop();
  }
}

void NativeScreenSender::Close() {
  if (closed_.exchange(true)) return;
  {
    std::lock_guard<std::mutex> lock(capture_wake_mu_);
    running_.store(false);
    connected_.store(false);
    ++capture_wake_seq_;
  }
  capture_wake_cv_.notify_all();
  {
    std::lock_guard<std::mutex> alock(audio_mu_);
    if (audio_) {
      audio_->Stop();
      audio_.reset();
    }
  }
  if (capture_thread_.joinable()) capture_thread_.join();
  if (aux_thread_.joinable()) aux_thread_.join();

  // Destroy transport outside transport_mu_ so in-flight callbacks cannot deadlock during teardown.
  LsTransport* tr = nullptr;
  {
    std::lock_guard<std::mutex> lock(transport_mu_);
    tr = transport_;
    transport_ = nullptr;
    pending_remote_candidates_.Clear();
  }
  if (tr) {
    ls_transport_destroy(tr);
  }
  {
    std::lock_guard<std::mutex> lock(local_cand_mu_);
    offer_emitted_ = false;
    pending_local_candidates_.Clear();
  }
  {
    std::lock_guard<std::mutex> lock(path_mu_);
    relayed_tracker_.Reset();
  }
  last_is_relayed_.store(false);
  path_check_needed_.store(false);

  // Now no transport input callbacks can fire; stop and join the dedicated input thread.
  {
    std::lock_guard<std::mutex> lock(input_mu_);
    input_running_.store(false);
    input_queue_.clear();
  }
  input_cv_.notify_all();
  if (input_thread_.joinable()) input_thread_.join();

  input_.ReleaseAll();
  awake_.reset();
}

void NativeScreenSender::OnTransportState(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load()) return;

  self->last_rtt_us_.store(rtt_us);
  const char* name = "idle";
  switch (state) {
    case LS_STATE_CONNECTING: name = "connecting"; break;
    case LS_STATE_CONNECTED: name = "connected"; break;
    case LS_STATE_DISCONNECTED: name = "disconnected"; break;
    case LS_STATE_FAILED: name = "failed"; break;
    default: break;
  }

  if (state == LS_STATE_CONNECTED) {
    {
      std::lock_guard<std::mutex> lock(self->cfg_mu_);
      self->force_next_key_ = true;
    }
    {
      std::lock_guard<std::mutex> lock(self->capture_wake_mu_);
      self->connected_.store(true);
      ++self->capture_wake_seq_;
    }
    self->path_check_needed_.store(true);
    self->capture_wake_cv_.notify_one();
  } else if (state == LS_STATE_FAILED || state == LS_STATE_DISCONNECTED) {
    std::lock_guard<std::mutex> lock(self->capture_wake_mu_);
    self->connected_.store(false);
    ++self->capture_wake_seq_;
  }

  self->Emit({
      {"t", "native.state"},
      {"state", name},
      {"rttMs", static_cast<double>(rtt_us) / 1000.0},
      {"isLan", is_lan != 0},
  });
}

void NativeScreenSender::OnEncoderAdvice(const LsEncoderAdvice* advice, void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load() || !advice) return;
  if (advice->request_keyframe != 0 || advice->request_ltr_refresh != 0) {
    {
      std::lock_guard<std::mutex> lock(self->capture_wake_mu_);
      self->urgent_recovery_requested_.store(true);
      ++self->capture_wake_seq_;
    }
    self->capture_wake_cv_.notify_one();
  }
}

// Runs on the Rust UDP I/O thread: enqueue onto dedicated input_thread_ immediately so
// Win32 SendInput / service pipe writes never stall UDP packet I/O.
void NativeScreenSender::OnPointerEvent(
    uint32_t generation,
    uint32_t seq,
    uint16_t x_u16,
    uint16_t y_u16,
    uint8_t,
    uint8_t mods_mask,
    int16_t scroll_dx,
    int16_t scroll_dy,
    uint8_t flags,
    void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load()) return;

  const double nx = static_cast<double>(x_u16) / 65535.0;
  const double ny = static_cast<double>(y_u16) / 65535.0;
  const bool has_scroll = ((flags & LS_POINTER_FLAG_HAS_SCROLL) != 0) || scroll_dx != 0 || scroll_dy != 0;

  QueuedInputItem item{};
  item.is_lossy_pointer = true;
  item.generation = generation;
  // Rust InputReceiverGate already enforces monotonic ordering independently for pointer_seq and
  // reliable_seq, and input_thread_ processes queued events in strict FIFO order. Do NOT stamp
  // `"i": seq` here: pointer_seq and reliable_seq are separate counters, so mixing them into
  // InputCursorController's shared `newest_event_` drops every mouse move after reliable clicks/keys!
  (void)seq;
  if (has_scroll) {
    item.is_pure_move = false;
    item.event = {
        {"t", "scroll"},
        {"x", nx},
        {"y", ny},
        {"dx", linkshell::native_core::DecodeScrollFromI16(scroll_dx)},
        {"dy", linkshell::native_core::DecodeScrollFromI16(scroll_dy)},
        {"screenGeneration", generation},
    };
    auto mods = DecodeModifiers(mods_mask);
    if (!mods.empty()) item.event["m"] = std::move(mods);
  } else {
    item.is_pure_move = true;
    item.event = {
        {"t", "move"},
        {"x", nx},
        {"y", ny},
        {"screenGeneration", generation},
    };
  }

  {
    std::lock_guard<std::mutex> lock(self->input_mu_);
    if (!self->input_running_.load()) return;
    if (item.is_pure_move && !self->input_queue_.empty() &&
        self->input_queue_.back().is_pure_move &&
        self->input_queue_.back().generation == generation) {
      // Latest-state coalescing for replaceable pointer moves.
      self->input_queue_.back() = std::move(item);
    } else {
      if (self->input_queue_.size() >= 256) {
        // Shed oldest lossy pointer event first so reliable key/click events are preserved.
        auto it = std::find_if(self->input_queue_.begin(), self->input_queue_.end(), [](const QueuedInputItem& q) {
          return q.is_lossy_pointer;
        });
        if (it != self->input_queue_.end()) {
          self->input_queue_.erase(it);
        } else {
          self->input_queue_.pop_front();
        }
      }
      self->input_queue_.push_back(std::move(item));
    }
  }
  self->input_cv_.notify_one();
}

std::optional<json> NativeScreenSender::UnpackCompactInput(
    uint32_t generation,
    uint32_t seq,
    uint8_t kind,
    const uint8_t* payload,
    size_t len) {
  (void)seq;
  switch (kind) {
    case LS_INPUT_MOUSE_DOWN:
    case LS_INPUT_MOUSE_UP: {
      linkshell::native_core::ClickPayload click{};
      if (!linkshell::native_core::UnpackClickPayload(payload, len, &click)) return std::nullopt;
      const char* btn = click.button == 1 ? "left" : click.button == 2 ? "right" : click.button == 3 ? "middle" : nullptr;
      if (!btn) return std::nullopt;
      json ev = {
          {"t", kind == LS_INPUT_MOUSE_DOWN ? "down" : "up"},
          {"b", btn},
          {"n", static_cast<int>(click.clicks)},
          {"screenGeneration", generation},
      };
      if (click.has_coords) {
        ev["x"] = static_cast<double>(click.x_u16) / 65535.0;
        ev["y"] = static_cast<double>(click.y_u16) / 65535.0;
      }
      auto mods = DecodeModifiers(click.mods);
      if (!mods.empty()) ev["m"] = std::move(mods);
      return ev;
    }
    case LS_INPUT_SCROLL: {
      if (!payload || len < 5) return std::nullopt;
      int16_t dxi = static_cast<int16_t>((static_cast<uint16_t>(payload[0]) << 8) | payload[1]);
      int16_t dyi = static_cast<int16_t>((static_cast<uint16_t>(payload[2]) << 8) | payload[3]);
      json ev = {
          {"t", "scroll"},
          {"dx", linkshell::native_core::DecodeScrollFromI16(dxi)},
          {"dy", linkshell::native_core::DecodeScrollFromI16(dyi)},
          {"screenGeneration", generation},
      };
      auto mods = DecodeModifiers(payload[4]);
      if (!mods.empty()) ev["m"] = std::move(mods);
      return ev;
    }
    case LS_INPUT_KEY_DOWN:
    case LS_INPUT_KEY_UP: {
      if (!payload || len < 2) return std::nullopt;
      std::string code(reinterpret_cast<const char*>(payload + 1), len - 1);
      json ev = {
          {"t", kind == LS_INPUT_KEY_DOWN ? "keydown" : "keyup"},
          {"c", code},
          {"screenGeneration", generation},
      };
      if (payload[0] != 0) ev["r"] = true;
      return ev;
    }
    case LS_INPUT_KEY_PRESS: {
      if (!payload || len < 2) return std::nullopt;
      std::string key(reinterpret_cast<const char*>(payload + 1), len - 1);
      json ev = {{"t", "key"}, {"k", key}, {"screenGeneration", generation}};
      auto mods = DecodeModifiers(payload[0]);
      if (!mods.empty()) ev["m"] = std::move(mods);
      return ev;
    }
    case LS_INPUT_TEXT: {
      if (!payload || len == 0) return std::nullopt;
      std::string s(reinterpret_cast<const char*>(payload), len);
      return json{{"t", "text"}, {"s", s}, {"screenGeneration", generation}};
    }
    case LS_INPUT_RELEASE_ALL:
      return json{{"t", "releaseAll"}};
    case LS_INPUT_JSON_COMPAT: {
      if (!payload || len == 0) return std::nullopt;
      auto parsed = json::parse(payload, payload + len, nullptr, false);
      if (parsed.is_object()) {
        parsed.erase("i");
        return parsed;
      }
      return std::nullopt;
    }
    default:
      return std::nullopt;
  }
}

void NativeScreenSender::OnInputEvent(
    uint32_t generation,
    uint32_t seq,
    uint8_t kind,
    const uint8_t* payload,
    size_t len,
    void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load()) return;
  auto ev = UnpackCompactInput(generation, seq, kind, payload, len);
  if (!ev.has_value()) return;

  QueuedInputItem item{};
  item.is_release_all = (ev->value("t", std::string{}) == "releaseAll");
  item.is_lossy_pointer = false;
  item.is_pure_move = false;
  item.generation = generation;
  item.event = std::move(*ev);

  {
    std::lock_guard<std::mutex> lock(self->input_mu_);
    if (!self->input_running_.load()) return;
    if (item.is_release_all) {
      self->input_queue_.clear();
    } else if (self->input_queue_.size() >= 256) {
      auto it = std::find_if(self->input_queue_.begin(), self->input_queue_.end(), [](const QueuedInputItem& q) {
        return q.is_lossy_pointer;
      });
      if (it != self->input_queue_.end()) {
        self->input_queue_.erase(it);
      } else {
        self->input_queue_.pop_front();
      }
    }
    self->input_queue_.push_back(std::move(item));
  }
  self->input_cv_.notify_one();
}

void NativeScreenSender::InputThreadMain() {
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
  while (true) {
    QueuedInputItem item{};
    {
      std::unique_lock<std::mutex> lock(input_mu_);
      input_cv_.wait(lock, [this]() { return !input_running_.load() || !input_queue_.empty(); });
      if (!input_running_.load() && input_queue_.empty()) break;
      if (input_queue_.empty()) continue;
      item = std::move(input_queue_.front());
      input_queue_.pop_front();
    }
    if (item.is_release_all) {
      input_.ReleaseAll();
    } else if (input_.HandleEvent(item.event, item.is_lossy_pointer)) {
      const int64_t now_ms = NowMillis();
      int64_t prev_act = last_activity_emit_ms_.load();
      if (now_ms - prev_act >= 5000 && last_activity_emit_ms_.compare_exchange_strong(prev_act, now_ms)) {
        Emit({{"t", "native.activity"}});
      }
    }
  }
}

void NativeScreenSender::CaptureThreadMain() {
  DWORD task_idx = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task_idx);

  std::shared_ptr<D3DContext> active_d3d = d3d_;
  auto dxgi = std::make_unique<DxgiDuplicationCapturer>(active_d3d);
  GdiAndSecureCapturer gdi;
  RawMfEncoder encoder;
  linkshell::native_core::FrameRateCapper fps_capper;
  int opened_screen = -1;
  bool dxgi_open = false;
  bool using_secure = false;
  int dxgi_fail_streak = 0;
  int64_t next_dxgi_retry_ms = 0;
  int enc_fail_count = 0;
  int64_t next_enc_retry_ms = 0;
  std::vector<uint8_t> secure_bgra;
  std::vector<EncodedFrameOutput> encoded_outputs;
  D3DContext::PooledNv12 last_nv12_slot{};
  int last_out_w = 0;
  int last_out_h = 0;
  uint32_t ltr_slot_tokens[2] = {0, 0};
  uint32_t confirmed_ltr_slot = 0;
  bool has_confirmed_ltr = false;
  int64_t last_recovery_tx_us = 0;

  auto release_last_slot = [&]() {
    if (last_nv12_slot.texture && active_d3d) {
      active_d3d->ReleaseNv12(std::move(last_nv12_slot));
    }
    last_nv12_slot = {};
    last_out_w = 0;
    last_out_h = 0;
  };

  auto recover_d3d_device = [&](const char* reason) {
    if (ipc_) ipc_->Log(std::string("native sender recovering D3D11 device after ") + reason);
    release_last_slot();
    encoder.Reset();
    dxgi->Close();
    dxgi_open = false;
    opened_screen = -1;
    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    std::string d3d_err;
    auto fresh = D3DContext::Create(-1, &d3d_err);
    if (fresh) {
      active_d3d = std::move(fresh);
      dxgi = std::make_unique<DxgiDuplicationCapturer>(active_d3d);
    } else if (ipc_) {
      ipc_->Log("native sender D3D11 recreate failed: " + d3d_err);
    }
    has_confirmed_ltr = false;
    ltr_slot_tokens[0] = 0;
    ltr_slot_tokens[1] = 0;
    std::lock_guard<std::mutex> lock(cfg_mu_);
    encoder_reinit_needed_ = true;
    force_next_key_ = true;
  };

  while (running_.load()) {
    uint64_t wake_seq = 0;
    {
      std::lock_guard<std::mutex> wlock(capture_wake_mu_);
      wake_seq = capture_wake_seq_;
    }
    DisplayInfo disp{};
    int max_w = 1920;
    int req_fps = 60;
    bool paused = false;
    bool use_hevc = true;
    bool use_ltr = true;
    bool reinit_enc = false;
    bool force_key = false;
    {
      std::lock_guard<std::mutex> lock(cfg_mu_);
      disp = display_;
      max_w = max_width_;
      req_fps = max_fps_;
      paused = paused_;
      use_hevc = want_hevc_ && peer_hevc_;
      use_ltr = peer_ltr_;
      reinit_enc = encoder_reinit_needed_;
      encoder_reinit_needed_ = false;
      force_key = force_next_key_;
    }

    if (paused || !connected_.load()) {
      std::unique_lock<std::mutex> wlock(capture_wake_mu_);
      capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(10), [this, wake_seq]() {
        return !running_.load() || capture_wake_seq_ != wake_seq;
      });
      continue;
    }

    // Clamp target_fps to both viewer's max_fps_ and monitor refresh rate so 60Hz hosts aren't
    // bitrate-starved and 144Hz/240Hz monitors honor max_fps_ via QPC pacing.
    const int target_fps = std::clamp(
        disp.refresh_hz > 0 ? std::min(req_fps, disp.refresh_hz) : req_fps,
        1,
        tuning::kMaxFps);

    const auto [out_w, out_h] = ComputePictureSize(disp.width, disp.height, max_w);

    // Precise QPC frame-rate pacing: wait until next frame slot BEFORE acquiring DXGI so high-Hz
    // monitors (144/240Hz) coalesce intermediate frames in the OS without burning GPU/encoder work,
    // while waking immediately on urgent recovery requests.
    const bool urgent_now = force_key || urgent_recovery_requested_.load();
    if (!urgent_now) {
      const int64_t rem_us = fps_capper.RemainingWaitUs(QpcNowMicros(), target_fps);
      if (rem_us > 0) {
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::microseconds(rem_us), [this, wake_seq]() {
          return !running_.load() || urgent_recovery_requested_.load() || capture_wake_seq_ != wake_seq;
        });
        if (!running_.load()) break;
      }
    }

    // Handle UAC / Lock Screen Secure Desktop transitions via LinkShellScreenService pipe.
    const bool default_desk = IsDefaultDesktopActive();
    if (!default_desk && !using_secure) {
      dxgi->Close();
      dxgi_open = false;
      if (gdi.OpenSecurePipe(disp.screen, out_w, out_h, std::min(30, target_fps))) {
        using_secure = true;
        if (ipc_) ipc_->Log("native sender switched to LinkShellScreenService secure desktop capture (UAC/Lock Screen)");
      } else {
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(100));
        continue;
      }
    } else if (default_desk && using_secure) {
      gdi.CloseSecurePipe();
      using_secure = false;
      dxgi_open = false;
      opened_screen = -1;
      dxgi_fail_streak = 0;
      next_dxgi_retry_ms = 0;
      if (auto refreshed = FindDisplay(disp.screen)) {
        disp = *refreshed;
        input_.SetDisplay(disp);
        std::lock_guard<std::mutex> lock(cfg_mu_);
        display_ = disp;
      }
      if (ipc_) ipc_->Log("native sender returned from secure desktop; resuming DXGI capture");
    }

    ComPtr<ID3D11Texture2D> gpu_frame;
    int cap_w = 0, cap_h = 0;
    uint8_t dirty_pct = 100;
    const int wait_ms = std::clamp(1000 / std::max(1, target_fps), 4, 33);
    bool timed_out = false;
    bool got_secure_frame = false;

    if (using_secure) {
      int sw = 0, sh = 0;
      if (gdi.ReadSecureFrame(&secure_bgra, &sw, &sh) && !secure_bgra.empty()) {
        cap_w = sw;
        cap_h = sh;
        dirty_pct = 100;
        got_secure_frame = true;
      } else {
        using_secure = false;
        gdi.CloseSecurePipe();
        // Reset DXGI/display state on secure pipe EOF so returning to the Default desktop
        // immediately re-opens DXGI on refreshed monitor geometry.
        dxgi_open = false;
        opened_screen = -1;
        dxgi_fail_streak = 0;
        next_dxgi_retry_ms = 0;
        if (IsDefaultDesktopActive()) {
          if (auto refreshed = FindDisplay(disp.screen)) {
            disp = *refreshed;
            input_.SetDisplay(disp);
            std::lock_guard<std::mutex> lock(cfg_mu_);
            display_ = disp;
          }
        }
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(100));
        continue;
      }
    } else {
      const int64_t now_ms = NowMillis();
      if ((opened_screen != disp.screen || !dxgi_open) && now_ms >= next_dxgi_retry_ms) {
        dxgi->Close();
        dxgi_open = dxgi->Open(disp, nullptr);
        opened_screen = disp.screen;
        release_last_slot();
        fps_capper.Reset();
        if (!dxgi_open) {
          dxgi_fail_streak += 1;
          next_dxgi_retry_ms = now_ms + std::min(1500, 100 * dxgi_fail_streak);
        } else {
          dxgi_fail_streak = 0;
        }
      }
      if (dxgi_open) {
        HRESULT hr = dxgi->Acquire(wait_ms, &gpu_frame, &cap_w, &cap_h, &dirty_pct);
        if (SUCCEEDED(hr)) {
          dxgi_fail_streak = 0;
        } else if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
          timed_out = true;
          dirty_pct = 0;
        } else {
          dxgi->Close();
          dxgi_open = false;
          if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET ||
              (active_d3d && active_d3d->IsDeviceRemoved())) {
            recover_d3d_device("DXGI Acquire device removed/reset");
            if (auto refreshed = FindDisplay(disp.screen)) {
              disp = *refreshed;
              input_.SetDisplay(disp);
              std::lock_guard<std::mutex> lock(cfg_mu_);
              display_ = disp;
            }
            continue;
          }
          // Mode switch / display change (DXGI_ERROR_ACCESS_LOST): re-enumerate displays cleanly.
          dxgi_fail_streak += 1;
          next_dxgi_retry_ms = NowMillis() + std::min(500, 50 * dxgi_fail_streak);
          if (auto refreshed = FindDisplay(disp.screen)) {
            disp = *refreshed;
            input_.SetDisplay(disp);
            std::lock_guard<std::mutex> lock(cfg_mu_);
            display_ = disp;
          }
        }
      }
    }

    // Query transport advice BEFORE skipping idle timeouts so packet loss on a still desktop
    // immediately triggers an LTR refresh or IDR using the cached pooled GPU texture!
    urgent_recovery_requested_.store(false);
    LsEncoderAdvice advice{};
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (!transport_ || ls_transport_query_encoder_advice(transport_, dirty_pct, &advice) != 0) continue;
    }

    const int64_t now_qpc_us = QpcNowMicros();
    const int64_t recovery_cooldown_us = std::max<int64_t>(120'000, static_cast<int64_t>(last_rtt_us_.load()) * 2);
    const bool recovery_allowed = (now_qpc_us - last_recovery_tx_us) >= recovery_cooldown_us;

    bool need_key = force_key || (advice.request_keyframe != 0 && recovery_allowed);
    bool need_ltr_refresh = !need_key && (advice.request_ltr_refresh != 0 && recovery_allowed) && use_ltr;
    if (timed_out && !need_key && !need_ltr_refresh) {
      continue;
    }

    // Enforce QPC frame-rate cap on non-urgent frames.
    if (!fps_capper.TryConsume(now_qpc_us, target_fps, need_key || need_ltr_refresh)) {
      continue;
    }

    // Acquire a pooled NV12 slot (zero per-frame D3D11 texture/view allocations!) or reuse last_nv12_slot on idle recovery.
    D3DContext::PooledNv12 current_slot{};
    ID3D11Texture2D* encode_tex = nullptr;
    bool using_fresh_slot = false;

    if (got_secure_frame) {
      if (active_d3d && active_d3d->UploadBgraToNv12Slot(
              secure_bgra.data(), cap_w, cap_h, cap_w * 4, out_w, out_h, false, 0, 0, &current_slot) &&
          current_slot.texture) {
        encode_tex = current_slot.texture.Get();
        using_fresh_slot = true;
      }
    } else if (gpu_frame) {
      if (active_d3d && active_d3d->ConvertBgraToNv12Slot(
              gpu_frame.Get(), cap_w, cap_h, out_w, out_h, false, 0, 0, &current_slot) &&
          current_slot.texture) {
        encode_tex = current_slot.texture.Get();
        using_fresh_slot = true;
      }
    } else if (timed_out && last_nv12_slot.texture && last_out_w == out_w && last_out_h == out_h) {
      encode_tex = last_nv12_slot.texture.Get();
    } else {
      const uint8_t* ptr = nullptr;
      int gw = 0, gh = 0;
      if (gdi.CaptureGdiDirect(disp.bounds, &ptr, &gw, &gh) && ptr) {
        if (active_d3d && active_d3d->UploadBgraToNv12Slot(ptr, gw, gh, gw * 4, out_w, out_h, false, 0, 0, &current_slot) &&
            current_slot.texture) {
          encode_tex = current_slot.texture.Get();
          using_fresh_slot = true;
          dirty_pct = 100;
        }
      } else {
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(wait_ms));
        continue;
      }
    }

    if (!encode_tex) {
      if (using_fresh_slot && active_d3d) active_d3d->ReleaseNv12(std::move(current_slot));
      if (active_d3d && active_d3d->IsDeviceRemoved()) {
        recover_d3d_device("NV12 conversion device removed");
      } else {
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(50));
      }
      continue;
    }

    if (!advice.admit_frame && !need_key && !need_ltr_refresh) {
      if (using_fresh_slot) {
        // Keep the newest surface cached for any imminent idle recovery while recycling the previous slot.
        release_last_slot();
        last_nv12_slot = std::move(current_slot);
        last_out_w = out_w;
        last_out_h = out_h;
      }
      continue;
    }

    if (reinit_enc || !encoder.mft || encoder.width != out_w || encoder.height != out_h || encoder.fps != target_fps) {
      const int64_t now_ms = NowMillis();
      if (!reinit_enc && !encoder.mft && now_ms < next_enc_retry_ms) {
        if (using_fresh_slot && active_d3d) active_d3d->ReleaseNv12(std::move(current_slot));
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(std::min<int64_t>(100, next_enc_retry_ms - now_ms)),
                                  [this, wake_seq]() { return !running_.load() || capture_wake_seq_ != wake_seq; });
        continue;
      }
      if (encoder.Init(active_d3d.get(), out_w, out_h, target_fps, static_cast<int>(advice.target_bitrate_bps), use_hevc, false, use_ltr)) {
        enc_fail_count = 0;
        next_enc_retry_ms = 0;
      } else {
        enc_fail_count += 1;
        const int backoff_ms = std::min(2000, 100 << std::min(enc_fail_count - 1, 4));
        next_enc_retry_ms = NowMillis() + backoff_ms;
        if (ipc_ && (enc_fail_count == 1 || (enc_fail_count % 10) == 0)) {
          ipc_->Log("native sender MF encoder init failed (attempt " + std::to_string(enc_fail_count) +
                    ", backoff=" + std::to_string(backoff_ms) + "ms)");
        }
        if (active_d3d && active_d3d->IsDeviceRemoved()) {
          if (using_fresh_slot) active_d3d->ReleaseNv12(std::move(current_slot));
          recover_d3d_device("encoder init device removed");
          continue;
        }
      }
      has_confirmed_ltr = false;
      ltr_slot_tokens[0] = 0;
      ltr_slot_tokens[1] = 0;
      need_key = true;
      need_ltr_refresh = false;
    }
    if (!encoder.mft) {
      if (using_fresh_slot && active_d3d) active_d3d->ReleaseNv12(std::move(current_slot));
      std::unique_lock<std::mutex> wlock(capture_wake_mu_);
      capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(100),
                                [this, wake_seq]() { return !running_.load() || capture_wake_seq_ != wake_seq; });
      continue;
    }

    encoder.SetBitrate(static_cast<int>(advice.target_bitrate_bps));
    if (advice.has_acked_ltr != 0 && advice.acked_ltr_token != 0) {
      if (advice.acked_ltr_token == ltr_slot_tokens[0]) {
        confirmed_ltr_slot = 0;
        has_confirmed_ltr = true;
      } else if (advice.acked_ltr_token == ltr_slot_tokens[1]) {
        confirmed_ltr_slot = 1;
        has_confirmed_ltr = true;
      }
    }
    if (need_ltr_refresh && !has_confirmed_ltr) {
      // No confirmed LTR slot yet: fall back to IDR rather than referencing an unacked slot.
      need_key = true;
      need_ltr_refresh = false;
    }

    const bool mark_ltr = encoder.ltr_enabled && (need_key || (next_frame_id_ % 30 == 0));
    const uint32_t mark_slot = has_confirmed_ltr ? (confirmed_ltr_slot ^ 1u) : 0u;
    uint32_t this_ltr_token = 0;
    if (mark_ltr) {
      this_ltr_token = next_ltr_token_++;
      if (this_ltr_token == 0) this_ltr_token = next_ltr_token_++;
    }

    linkshell::native_core::PendingFrameMeta in_meta{};
    in_meta.force_key = need_key;
    in_meta.mark_ltr = mark_ltr;
    in_meta.mark_ltr_slot = mark_slot;
    in_meta.ltr_token = this_ltr_token;
    in_meta.use_ltr_refresh = need_ltr_refresh;
    in_meta.captured_us = static_cast<uint64_t>(NowMicros());
    in_meta.dirty_pct = dirty_pct;

    encoded_outputs.clear();
    bool input_accepted = false;
    const bool produced = encoder.EncodeTexture(
        active_d3d.get(), encode_tex, in_meta, confirmed_ltr_slot, &encoded_outputs, &input_accepted);

    // Recycle the previous pooled NV12 texture and retain current_slot for idle recovery resend.
    if (using_fresh_slot) {
      release_last_slot();
      last_nv12_slot = std::move(current_slot);
      last_out_w = out_w;
      last_out_h = out_h;
    }

    if (input_accepted && in_meta.force_key) {
      // Clear force_next_key_ as soon as the IDR input is accepted (including 1-frame async
      // pipeline prime) so Frame #2 does not request a redundant second back-to-back IDR!
      last_recovery_tx_us = now_qpc_us;
      std::lock_guard<std::mutex> lock(cfg_mu_);
      force_next_key_ = false;
    }

    if (!input_accepted && !produced) {
      enc_fail_count += 1;
      if (active_d3d && active_d3d->IsDeviceRemoved()) {
        recover_d3d_device("EncodeTexture device removed");
      } else if (enc_fail_count >= 5) {
        if (ipc_) ipc_->Log("native sender MF encoder stalled repeatedly; re-initializing encoder");
        encoder.Reset();
        enc_fail_count = 0;
        next_enc_retry_ms = NowMillis() + 200;
      } else {
        std::unique_lock<std::mutex> wlock(capture_wake_mu_);
        capture_wake_cv_.wait_for(wlock, std::chrono::milliseconds(50));
      }
      continue;
    }
    enc_fail_count = 0;

    if (!produced || encoded_outputs.empty()) {
      continue;
    }

    for (const auto& out : encoded_outputs) {
      if (out.annex_b.empty()) continue;

      if (out.meta.mark_ltr && out.meta.ltr_token != 0) {
        ltr_slot_tokens[out.meta.mark_ltr_slot & 1u] = out.meta.ltr_token;
      }
      if (out.is_key) {
        if (!out.meta.mark_ltr) has_confirmed_ltr = false;
        last_recovery_tx_us = now_qpc_us;
        std::lock_guard<std::mutex> lock(cfg_mu_);
        force_next_key_ = false;
      } else if (out.meta.use_ltr_refresh && encoder.ltr_enabled) {
        last_recovery_tx_us = now_qpc_us;
      }

      uint8_t flags = 0;
      if (out.is_key) flags |= LS_FRAME_FLAG_KEY;
      if (out.meta.use_ltr_refresh && !out.is_key && encoder.ltr_enabled) flags |= LS_FRAME_FLAG_LTR_REFRESH;
      if (out.meta.mark_ltr) flags |= LS_FRAME_FLAG_LTR_MARK;
      if (encoder.yuv444) flags |= LS_FRAME_FLAG_YUV444;

      LsVideoFrameMeta meta{};
      meta.frame_id = next_frame_id_++;
      meta.ltr_token = out.meta.ltr_token;
      meta.captured_us = out.meta.captured_us > 0 ? out.meta.captured_us : static_cast<uint64_t>(NowMicros());
      meta.width = static_cast<uint16_t>(out_w);
      meta.height = static_cast<uint16_t>(out_h);
      meta.codec = encoder.hevc ? LS_CODEC_HEVC : LS_CODEC_H264;
      meta.chroma = encoder.yuv444 ? LS_CHROMA_444 : LS_CHROMA_420;
      meta.flags = flags;
      meta.dirty_pct = out.meta.dirty_pct;

      std::lock_guard<std::mutex> lock(transport_mu_);
      if (transport_) {
        ls_transport_send_video_frame(transport_, &meta, out.annex_b.data(), out.annex_b.size(), nullptr);
      }
    }
  }

  release_last_slot();
  gdi.CloseSecurePipe();
  encoder.Reset();
  dxgi->Close();
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
}

void NativeScreenSender::CursorAndStatsThreadMain() {
  int64_t last_shape_ms = 0;
  int64_t last_stats_ms = 0;
  while (running_.load()) {
    Sleep(tuning::kCursorIntervalMs);
    if (!connected_.load() || !running_.load()) continue;
    int64_t now = NowMillis();

    if (!paused_atomic_.load()) {
      if (auto pos = input_.PollCursor(false); pos.has_value()) {
        uint16_t x_u16 = static_cast<uint16_t>(std::lround(std::clamp(pos->first, 0.0, 1.0) * 65535.0));
        uint16_t y_u16 = static_cast<uint16_t>(std::lround(std::clamp(pos->second, 0.0, 1.0) * 65535.0));
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_) ls_transport_send_cursor(transport_, cursor_seq_++, x_u16, y_u16, 0);
      }

      if (now - last_shape_ms >= tuning::kShapeIntervalMs) {
        last_shape_ms = now;
        if (auto shape = input_.PollShape(false); shape.has_value()) {
          json payload = {{"t", "shape"}, {"id", shape->id}};
          if (!shape->png_base64.empty()) {
            payload["png"] = shape->png_base64;
            payload["w"] = shape->w;
            payload["h"] = shape->h;
            payload["hotX"] = shape->hot_x;
            payload["hotY"] = shape->hot_y;
            payload["scale"] = shape->scale;
            payload["displayW"] = shape->display_w;
            payload["displayH"] = shape->display_h;
          }
          std::string s = payload.dump();
          std::lock_guard<std::mutex> lock(transport_mu_);
          if (transport_) {
            ls_transport_send_control(transport_, reinterpret_cast<const uint8_t*>(s.data()), s.size());
          }
        }
      }
    }

    const bool check_path = path_check_needed_.exchange(false);
    const bool emit_stats = (now - last_stats_ms >= 1000);
    if (check_path || emit_stats) {
      if (emit_stats) last_stats_ms = now;
      LsTransportStats st{};
      char peer_buf[128] = {};
      int32_t peer_len = 0;
      bool ok = false;
      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        if (transport_ && ls_transport_get_stats(transport_, &st) == 0) {
          ok = true;
          peer_len = ls_transport_active_peer_addr(transport_, peer_buf, sizeof(peer_buf));
        }
      }
      if (ok) {
        const bool relayed = (st.is_relayed != 0);
        PublishRelayedIfChanged(relayed);
        if (emit_stats) {
          json stats_msg = {
              {"t", "native.stats"},
              {"rttMs", static_cast<double>(st.rtt_us) / 1000.0},
              {"owdExcessMs", static_cast<double>(st.owd_excess_us) / 1000.0},
              {"targetKbps", static_cast<int>(st.target_bitrate_bps / 1000)},
              {"deliveredKbps", static_cast<int>(st.delivered_bitrate_bps / 1000)},
              {"fecPct", static_cast<int>(st.fec_overhead_pct)},
              {"ltrRecoveries", st.ltr_recoveries},
              {"keyframeRecoveries", st.keyframe_recoveries},
              {"nackRetransmits", st.nack_retransmits},
              {"fecRecovered", st.fec_recovered_shards},
              {"framesSent", st.frames_sent},
              {"isLan", st.is_lan != 0},
              {"relayed", relayed},
              {"path", linkshell::native_core::PathLabel(st.is_lan != 0, relayed)},
          };
          if (peer_len > 0) {
            stats_msg["peer"] = std::string(peer_buf, static_cast<size_t>(peer_len));
          }
          Emit(std::move(stats_msg));
        }
      }
    }
  }
}

void NativeScreenSender::Emit(json payload) {
  if (!ipc_) return;
  payload["v"] = viewer_id_;
  ipc_->Emit(payload);
}

}  // namespace linkshell

#endif  // LINKSHELL_HAS_RUST_TRANSPORT
