#ifdef LINKSHELL_HAS_RUST_TRANSPORT

#include <winsock2.h>
#include <iphlpapi.h>
#include <ws2tcpip.h>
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

bool IsUselessIpv4(const std::string& ip) {
  if (ip.rfind("127.", 0) == 0 || ip.rfind("169.254.", 0) == 0 || ip == "0.0.0.0") return true;
  if (ip.rfind("198.18.", 0) == 0 || ip.rfind("198.19.", 0) == 0) return true;
  return false;
}

bool ContainsKeyNal(const uint8_t* data, size_t len, bool hevc) {
  if (!data || len < 5) return false;
  for (size_t i = 0; i + 4 < len; ++i) {
    size_t sc = 0;
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) sc = 3;
    else if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) sc = 4;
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

}  // namespace

// ── RawMfEncoder ────────────────────────────────────────────────────────────

bool NativeScreenSender::SupportsHardware444() {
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
  cached_vps.clear();
  cached_sps.clear();
  cached_pps.clear();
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

bool NativeScreenSender::RawMfEncoder::DrainOutputSample(std::vector<uint8_t>* out_annex_b, bool force_key, bool* out_is_key) {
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
        out_annex_b->assign(ptr, ptr + cur_len);
        bool key = force_key || ContainsKeyNal(ptr, cur_len, hevc);
        CacheAndPrependParamSets(out_annex_b, &key);
        if (out_is_key) *out_is_key = key;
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
      if (api) {
        auto set_bool = [&](const GUID& k, bool v) {
          VARIANT var{};
          VariantInit(&var);
          var.vt = VT_BOOL;
          var.boolVal = v ? VARIANT_TRUE : VARIANT_FALSE;
          return SUCCEEDED(api->SetValue(&k, &var));
        };
        auto set_u32 = [&](const GUID& k, uint32_t v) {
          VARIANT var{};
          VariantInit(&var);
          var.vt = VT_UI4;
          var.ulVal = v;
          return SUCCEEDED(api->SetValue(&k, &var));
        };
        set_u32(CODECAPI_AVScenarioInfo, eAVScenarioInfo_DisplayRemoting);
        set_bool(CODECAPI_AVLowLatencyMode, true);
        if (!(att.hw && set_u32(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_LowDelayVBR))) {
          set_u32(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
        }
        uint32_t bps_u32 = static_cast<uint32_t>(std::max(300'000, target_bitrate));
        set_u32(CODECAPI_AVEncCommonMeanBitRate, bps_u32);
        set_u32(CODECAPI_AVEncCommonMaxBitRate, std::min<uint32_t>(65'000'000u, bps_u32 * 5 / 4));
        set_u32(CODECAPI_AVEncCommonBufferSize, std::max<uint32_t>(65536u, bps_u32 / 8));
        set_u32(CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        set_u32(CODECAPI_AVEncVideoMaxNumRefFrame, 2);
        set_u32(CODECAPI_AVEncMPVGOPSize, 0xFFFFFFFFu);
        set_u32(CODECAPI_AVEncCommonQualityVsSpeed, 0);
        if (want_ltr) {
          // Request 2 Long-Term Reference slots + Trust-Until mode (bit 16 = 1), falling back to 2u.
          ltr_ok = set_u32(CODECAPI_AVEncVideoLTRBufferControl, (1u << 16) | 2u) ||
                   set_u32(CODECAPI_AVEncVideoLTRBufferControl, 2u);
        }
      }

      ComPtr<IMFMediaType> out_type;
      if (FAILED(MFCreateMediaType(&out_type))) {
        activates[i]->ShutdownObject();
        continue;
      }
      out_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
      out_type->SetGUID(MF_MT_SUBTYPE, out_sub);
      out_type->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(std::max(300'000, target_bitrate)));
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
      bitrate_bps = target_bitrate;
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
  VARIANT var{};
  VariantInit(&var);
  var.vt = VT_UI4;
  var.ulVal = static_cast<uint32_t>(bps);
  codec_api->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &var);
}

bool NativeScreenSender::RawMfEncoder::EncodeTexture(
    D3DContext* d3d,
    ID3D11Texture2D* tex,
    bool force_key,
    bool mark_ltr,
    uint32_t mark_ltr_slot,
    bool use_ltr_refresh,
    uint32_t use_ltr_slot,
    std::vector<uint8_t>* out_annex_b,
    bool* out_is_key) {
  if (!mft || !tex || !out_annex_b) return false;

  if (codec_api) {
    if (force_key) {
      VARIANT var{};
      VariantInit(&var);
      var.vt = VT_UI4;
      var.ulVal = 1;
      codec_api->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &var);
    }
    // Always apply LTR marking even on keyframes so the IDR itself becomes a confirmed LTR anchor!
    if (ltr_enabled) {
      if (!force_key && use_ltr_refresh) {
        VARIANT var{};
        VariantInit(&var);
        var.vt = VT_UI4;
        // Bits [0..15]: allowed LTR slot bitmap; bit 16 = 1 restricts subsequent frames from older STRs.
        var.ulVal = (1u << 16) | (1u << (use_ltr_slot & 1u));
        codec_api->SetValue(&CODECAPI_AVEncVideoUseLTRFrame, &var);
      }
      if (mark_ltr) {
        VARIANT var{};
        VariantInit(&var);
        var.vt = VT_UI4;
        var.ulVal = mark_ltr_slot & 1u;
        codec_api->SetValue(&CODECAPI_AVEncVideoMarkLTRFrame, &var);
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
  int64_t dur = 10'000'000 / std::max(1, fps);
  sample->SetSampleTime(next_pts_100ns);
  sample->SetSampleDuration(dur);
  next_pts_100ns += dur;

  if (is_async) {
    for (int tries = 0; tries < 32 && pending_need_input <= 0; ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(1000, &ev)) || !ev) return false;
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformNeedInput) {
        pending_need_input += 1;
      } else if (et == METransformHaveOutput) {
        std::vector<uint8_t> discard;
        DrainOutputSample(&discard, false, nullptr);
      } else if (et == MEError) {
        return false;
      }
    }
    if (pending_need_input <= 0) return false;
    pending_need_input -= 1;
    if (FAILED(mft->ProcessInput(0, sample.Get(), 0))) return false;

    for (int tries = 0; tries < 16; ++tries) {
      ComPtr<IMFMediaEvent> ev;
      if (FAILED(GetAsyncEventWithTimeout(1000, &ev)) || !ev) return false;
      MediaEventType et = MEUnknown;
      ev->GetType(&et);
      if (et == METransformHaveOutput) {
        return DrainOutputSample(out_annex_b, force_key, out_is_key);
      } else if (et == METransformNeedInput) {
        pending_need_input += 1;
        // 1-frame pipeline prime on very first frame: caller continues smoothly on next frame.
        return false;
      } else if (et == MEError) {
        return false;
      }
    }
    return false;
  }

  if (FAILED(mft->ProcessInput(0, sample.Get(), 0))) return false;
  return DrainOutputSample(out_annex_b, force_key, out_is_key);
}

// ── NativeScreenSender ──────────────────────────────────────────────────────

NativeScreenSender::NativeScreenSender(std::string viewer_id, std::shared_ptr<D3DContext> d3d, IpcChannel* ipc)
    : viewer_id_(std::move(viewer_id)),
      d3d_(std::move(d3d)),
      ipc_(ipc),
      input_([ipc](const std::string& m) { if (ipc) ipc->Log(m); }) {}

NativeScreenSender::~NativeScreenSender() {
  Close();
}

std::string NativeScreenSender::LocalCandidateIPsCsv() {
  ULONG size = 16 * 1024;
  std::vector<uint8_t> buf(size);
  auto* addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
  ULONG rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, nullptr, addrs, &size);
  if (rc == ERROR_BUFFER_OVERFLOW) {
    buf.resize(size);
    addrs = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data());
    rc = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER, nullptr, addrs, &size);
  }
  if (rc != NO_ERROR) return "127.0.0.1";

  std::vector<std::string> ips;
  for (auto* a = addrs; a; a = a->Next) {
    if (a->OperStatus != IfOperStatusUp || a->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
    for (auto* u = a->FirstUnicastAddress; u; u = u->Next) {
      if (!u->Address.lpSockaddr || u->Address.lpSockaddr->sa_family != AF_INET) continue;
      char str[INET_ADDRSTRLEN] = {};
      auto* sin = reinterpret_cast<const sockaddr_in*>(u->Address.lpSockaddr);
      if (!inet_ntop(AF_INET, &sin->sin_addr, str, sizeof(str))) continue;
      std::string ip(str);
      if (IsUselessIpv4(ip)) continue;
      if (std::find(ips.begin(), ips.end(), ip) == ips.end()) ips.push_back(ip);
    }
  }
  if (ips.empty()) return "127.0.0.1";
  std::string csv;
  for (size_t i = 0; i < ips.size(); ++i) {
    if (i > 0) csv.push_back(',');
    csv += ips[i];
  }
  return csv;
}

bool NativeScreenSender::Open(const json& msg) {
  screen_index_ = msg.value("screen", 0);
  max_width_ = std::clamp(msg.value("maxWidth", tuning::kDefaultMaxWidth), tuning::kNarrowestPicture, tuning::kWidestPicture);
  int req_fps = msg.value("maxFps", tuning::kFullFps);
  max_fps_ = (req_fps == 30 || req_fps == 60 || req_fps == 120) ? req_fps : tuning::kFullFps;
  want_hevc_ = msg.value("codec", std::string{"hevc"}) != "h264";
  chroma_pref_ = msg.value("chroma", std::string{"auto"});
  audio_enabled_ = msg.value("audio", false);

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
  cfg.handshake_timeout_ms = 2000;
  cfg.frame_deadline_ms = 150;
  cfg.supports_hevc = want_hevc_ ? 1 : 0;
  cfg.supports_yuv444 = offer_444 ? 1 : 0;
  cfg.supports_ltr = 1;

  LsTransportCallbacks cbs{};
  cbs.on_state_changed = &NativeScreenSender::OnTransportState;
  cbs.on_pointer_event = &NativeScreenSender::OnPointerEvent;
  cbs.on_input_event = &NativeScreenSender::OnInputEvent;

  LsTransport* tr = ls_transport_create_sender(&cfg, &cbs, this);
  if (!tr) {
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "native_udp_init_failed"}});
    return false;
  }

  char offer_buf[4096] = {};
  int32_t offer_len = ls_transport_sender_local_offer_json(tr, offer_buf, sizeof(offer_buf));
  if (offer_len <= 0) {
    ls_transport_destroy(tr);
    Emit({{"t", "native.state"}, {"state", "failed"}, {"reason", "native_offer_failed"}});
    return false;
  }

  {
    std::lock_guard<std::mutex> lock(transport_mu_);
    transport_ = tr;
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

  capture_thread_ = std::thread(&NativeScreenSender::CaptureThreadMain, this);
  aux_thread_ = std::thread(&NativeScreenSender::CursorAndStatsThreadMain, this);
  if (audio_enabled_) SetAudio(true);
  return true;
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
  if (!found) {
    Emit({{"t", "native.configure.error"}, {"requestId", req_id}, {"message", "所选屏幕不可用"}});
    return;
  }

  int out_w = std::min(req_width, std::max(2, found->width)) & ~1;
  int out_h = std::max(2, static_cast<int>(std::lround(static_cast<double>(out_w) * found->height / std::max(1, found->width)))) & ~1;

  {
    std::lock_guard<std::mutex> lock(cfg_mu_);
    screen_index_ = req_screen;
    display_ = *found;
    max_width_ = req_width;
    max_fps_ = (req_fps == 30 || req_fps == 60 || req_fps == 120) ? req_fps : max_fps_;
    paused_ = req_paused;
    encoder_reinit_needed_ = true;
    force_next_key_ = true;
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
      {"maxFps", max_fps_},
      {"paused", req_paused},
  };
  if (req_gen.has_value()) reply["generation"] = *req_gen;
  Emit(std::move(reply));
}

void NativeScreenSender::SetAudio(bool enabled) {
  audio_enabled_ = enabled;
  if (enabled) {
    if (!audio_) {
      audio_ = std::make_unique<AudioCapturer>(
          [this](const uint8_t* data, size_t size) {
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
  running_.store(false);
  connected_.store(false);
  if (audio_) {
    audio_->Stop();
    audio_.reset();
  }
  if (capture_thread_.joinable()) capture_thread_.join();
  if (aux_thread_.joinable()) aux_thread_.join();
  {
    std::lock_guard<std::mutex> lock(transport_mu_);
    if (transport_) {
      ls_transport_destroy(transport_);
      transport_ = nullptr;
    }
  }
  input_.ReleaseAll();
  awake_.reset();
}

void NativeScreenSender::OnTransportState(uint32_t state, uint32_t rtt_us, uint8_t is_lan, void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load()) return;

  const char* name = "idle";
  switch (state) {
    case LS_STATE_CONNECTING: name = "connecting"; break;
    case LS_STATE_CONNECTED: name = "connected"; break;
    case LS_STATE_DISCONNECTED: name = "disconnected"; break;
    case LS_STATE_FAILED: name = "failed"; break;
    default: break;
  }

  if (state == LS_STATE_CONNECTED) {
    self->connected_.store(true);
    std::lock_guard<std::mutex> lock(self->cfg_mu_);
    self->force_next_key_ = true;
  } else if (state == LS_STATE_FAILED || state == LS_STATE_DISCONNECTED) {
    self->connected_.store(false);
  }

  self->Emit({
      {"t", "native.state"},
      {"state", name},
      {"rttMs", static_cast<double>(rtt_us) / 1000.0},
      {"isLan", is_lan != 0},
  });
}

void NativeScreenSender::OnPointerEvent(
    uint32_t generation,
    uint32_t seq,
    uint16_t x_u16,
    uint16_t y_u16,
    uint8_t,
    uint8_t,
    int16_t,
    int16_t,
    uint8_t,
    void* user_data) {
  auto* self = static_cast<NativeScreenSender*>(user_data);
  if (!self || self->closed_.load()) return;
  json ev = {
      {"t", "move"},
      {"x", static_cast<double>(x_u16) / 65535.0},
      {"y", static_cast<double>(y_u16) / 65535.0},
      {"i", seq},
      {"screenGeneration", generation},
  };
  self->input_.HandleEvent(ev, true);
}

std::optional<json> NativeScreenSender::UnpackCompactInput(
    uint32_t generation,
    uint32_t seq,
    uint8_t kind,
    const uint8_t* payload,
    size_t len) {
  switch (kind) {
    case LS_INPUT_MOUSE_DOWN:
    case LS_INPUT_MOUSE_UP: {
      if (!payload || len < 3) return std::nullopt;
      const char* btn = payload[0] == 1 ? "left" : payload[0] == 2 ? "right" : payload[0] == 3 ? "middle" : nullptr;
      if (!btn) return std::nullopt;
      json ev = {
          {"t", kind == LS_INPUT_MOUSE_DOWN ? "down" : "up"},
          {"b", btn},
          {"n", std::clamp<int>(payload[1], 1, 3)},
          {"i", seq},
          {"screenGeneration", generation},
      };
      auto mods = DecodeModifiers(payload[2]);
      if (!mods.empty()) ev["m"] = mods;
      return ev;
    }
    case LS_INPUT_SCROLL: {
      if (!payload || len < 5) return std::nullopt;
      int16_t dxi = static_cast<int16_t>((static_cast<uint16_t>(payload[0]) << 8) | payload[1]);
      int16_t dyi = static_cast<int16_t>((static_cast<uint16_t>(payload[2]) << 8) | payload[3]);
      json ev = {
          {"t", "scroll"},
          {"dx", static_cast<double>(dxi) / 10.0},
          {"dy", static_cast<double>(dyi) / 10.0},
          {"i", seq},
          {"screenGeneration", generation},
      };
      auto mods = DecodeModifiers(payload[4]);
      if (!mods.empty()) ev["m"] = mods;
      return ev;
    }
    case LS_INPUT_KEY_DOWN:
    case LS_INPUT_KEY_UP: {
      if (!payload || len < 2) return std::nullopt;
      std::string code(reinterpret_cast<const char*>(payload + 1), len - 1);
      json ev = {
          {"t", kind == LS_INPUT_KEY_DOWN ? "keydown" : "keyup"},
          {"c", code},
          {"i", seq},
          {"screenGeneration", generation},
      };
      if (payload[0] != 0) ev["r"] = true;
      return ev;
    }
    case LS_INPUT_KEY_PRESS: {
      if (!payload || len < 2) return std::nullopt;
      std::string key(reinterpret_cast<const char*>(payload + 1), len - 1);
      json ev = {{"t", "key"}, {"k", key}, {"i", seq}, {"screenGeneration", generation}};
      auto mods = DecodeModifiers(payload[0]);
      if (!mods.empty()) ev["m"] = mods;
      return ev;
    }
    case LS_INPUT_TEXT: {
      if (!payload || len == 0) return std::nullopt;
      std::string s(reinterpret_cast<const char*>(payload), len);
      return json{{"t", "text"}, {"s", s}, {"i", seq}, {"screenGeneration", generation}};
    }
    case LS_INPUT_RELEASE_ALL:
      return json{{"t", "releaseAll"}};
    case LS_INPUT_JSON_COMPAT: {
      if (!payload || len == 0) return std::nullopt;
      auto parsed = json::parse(payload, payload + len, nullptr, false);
      if (parsed.is_object()) return parsed;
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
  if (ev->value("t", std::string{}) == "releaseAll") {
    self->input_.ReleaseAll();
    return;
  }
  self->input_.HandleEvent(*ev, false);
}

void NativeScreenSender::CaptureThreadMain() {
  DWORD task_idx = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task_idx);

  DxgiDuplicationCapturer dxgi(d3d_);
  GdiAndSecureCapturer gdi;
  RawMfEncoder encoder;
  int opened_screen = -1;
  bool dxgi_open = false;
  std::vector<uint8_t> annex_b;
  ComPtr<ID3D11Texture2D> last_nv12_tex;
  int last_out_w = 0;
  int last_out_h = 0;
  uint32_t ltr_slot_tokens[2] = {0, 0};
  uint32_t confirmed_ltr_slot = 0;
  bool has_confirmed_ltr = false;

  while (running_.load()) {
    DisplayInfo disp{};
    int max_w = 1920;
    int target_fps = 60;
    bool paused = false;
    bool use_hevc = true;
    bool use_444 = false;
    bool use_ltr = true;
    bool reinit_enc = false;
    bool force_key = false;
    {
      std::lock_guard<std::mutex> lock(cfg_mu_);
      disp = display_;
      max_w = max_width_;
      target_fps = max_fps_;
      paused = paused_;
      use_hevc = want_hevc_ && peer_hevc_;
      use_444 = use_hevc && chroma_pref_ != "420" && peer_444_ && SupportsHardware444();
      use_ltr = peer_ltr_;
      reinit_enc = encoder_reinit_needed_;
      encoder_reinit_needed_ = false;
      force_key = force_next_key_;
    }

    if (paused || !connected_.load()) {
      Sleep(10);
      continue;
    }

    if (opened_screen != disp.screen || !dxgi_open) {
      dxgi.Close();
      dxgi_open = dxgi.Open(disp, nullptr);
      opened_screen = disp.screen;
      last_nv12_tex.Reset();
    }

    int out_w = std::min(max_w, std::max(2, disp.width)) & ~1;
    int out_h = std::max(2, static_cast<int>(std::lround(static_cast<double>(out_w) * disp.height / std::max(1, disp.width)))) & ~1;

    ComPtr<ID3D11Texture2D> gpu_frame;
    int cap_w = 0, cap_h = 0;
    uint8_t dirty_pct = 100;
    int wait_ms = std::max(4, 1000 / std::max(1, target_fps));
    bool timed_out = false;

    if (dxgi_open) {
      HRESULT hr = dxgi.Acquire(wait_ms, &gpu_frame, &cap_w, &cap_h, &dirty_pct);
      if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
        timed_out = true;
        dirty_pct = 0;
      } else if (FAILED(hr)) {
        dxgi_open = false;
      }
    }

    // Query transport advice BEFORE skipping idle timeouts so packet loss on a still desktop
    // immediately triggers an LTR refresh or IDR using the cached GPU texture instead of freezing!
    LsEncoderAdvice advice{};
    {
      std::lock_guard<std::mutex> lock(transport_mu_);
      if (!transport_ || ls_transport_query_encoder_advice(transport_, dirty_pct, &advice) != 0) continue;
    }

    bool need_key = force_key || (advice.request_keyframe != 0);
    bool need_ltr_refresh = !need_key && (advice.request_ltr_refresh != 0) && use_ltr;
    if (timed_out && !need_key && !need_ltr_refresh) {
      continue;
    }

    ComPtr<ID3D11Texture2D> nv12_tex;
    if (gpu_frame) {
      nv12_tex = d3d_->ConvertBgraToNv12(gpu_frame.Get(), cap_w, cap_h, out_w, out_h);
      if (nv12_tex) {
        last_nv12_tex = nv12_tex;
        last_out_w = out_w;
        last_out_h = out_h;
      }
    } else if (timed_out && last_nv12_tex && last_out_w == out_w && last_out_h == out_h) {
      nv12_tex = last_nv12_tex;
    } else {
      const uint8_t* ptr = nullptr;
      int gw = 0, gh = 0;
      if (gdi.CaptureGdiDirect(disp.bounds, &ptr, &gw, &gh) && ptr) {
        nv12_tex = d3d_->UploadBgraToNv12(ptr, gw, gh, gw * 4, out_w, out_h);
        if (nv12_tex) {
          last_nv12_tex = nv12_tex;
          last_out_w = out_w;
          last_out_h = out_h;
        }
        dirty_pct = 100;
      } else {
        Sleep(wait_ms);
        continue;
      }
    }
    if (!nv12_tex) continue;

    if (!advice.admit_frame && !need_key && !need_ltr_refresh) continue;

    if (reinit_enc || !encoder.mft || encoder.width != out_w || encoder.height != out_h) {
      // Currently NV12 zero-copy texture feeds hardware MFT; AYUV 4:4:4 falls back seamlessly if input format differs.
      encoder.Init(d3d_.get(), out_w, out_h, target_fps, static_cast<int>(advice.target_bitrate_bps), use_hevc, false, use_ltr);
      has_confirmed_ltr = false;
      ltr_slot_tokens[0] = 0;
      ltr_slot_tokens[1] = 0;
      need_key = true;
      need_ltr_refresh = false;
    }
    if (!encoder.mft) continue;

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

    bool mark_ltr = encoder.ltr_enabled && (need_key || (next_frame_id_ % 30 == 0));
    uint32_t mark_slot = has_confirmed_ltr ? (confirmed_ltr_slot ^ 1u) : 0u;
    uint32_t this_ltr_token = 0;
    if (mark_ltr) {
      this_ltr_token = next_ltr_token_++;
      if (this_ltr_token == 0) this_ltr_token = next_ltr_token_++;
    }

    bool is_key = false;
    annex_b.clear();
    if (!encoder.EncodeTexture(
            d3d_.get(),
            nv12_tex.Get(),
            need_key,
            mark_ltr,
            mark_slot,
            need_ltr_refresh,
            confirmed_ltr_slot,
            &annex_b,
            &is_key) ||
        annex_b.empty()) {
      continue;
    }
    if (mark_ltr && this_ltr_token != 0) {
      ltr_slot_tokens[mark_slot & 1u] = this_ltr_token;
    }
    if (is_key) {
      if (!mark_ltr) has_confirmed_ltr = false;
      std::lock_guard<std::mutex> lock(cfg_mu_);
      force_next_key_ = false;
    }

    uint8_t flags = 0;
    if (is_key) flags |= LS_FRAME_FLAG_KEY;
    if (need_ltr_refresh && !is_key) flags |= LS_FRAME_FLAG_LTR_REFRESH;
    if (mark_ltr) flags |= LS_FRAME_FLAG_LTR_MARK;
    if (encoder.yuv444) flags |= LS_FRAME_FLAG_YUV444;

    LsVideoFrameMeta meta{};
    meta.frame_id = next_frame_id_++;
    meta.ltr_token = this_ltr_token;
    meta.captured_us = static_cast<uint64_t>(NowMicros());
    meta.width = static_cast<uint16_t>(out_w);
    meta.height = static_cast<uint16_t>(out_h);
    meta.codec = encoder.hevc ? LS_CODEC_HEVC : LS_CODEC_H264;
    meta.chroma = encoder.yuv444 ? LS_CHROMA_444 : LS_CHROMA_420;
    meta.flags = flags;
    meta.dirty_pct = dirty_pct;

    std::lock_guard<std::mutex> lock(transport_mu_);
    if (transport_) {
      ls_transport_send_video_frame(transport_, &meta, annex_b.data(), annex_b.size(), nullptr);
    }
  }

  encoder.Reset();
  dxgi.Close();
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
}

void NativeScreenSender::CursorAndStatsThreadMain() {
  int64_t last_shape_ms = 0;
  int64_t last_stats_ms = 0;
  while (running_.load()) {
    Sleep(tuning::kCursorIntervalMs);
    if (!connected_.load() || !running_.load()) continue;
    int64_t now = NowMillis();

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

    if (now - last_stats_ms >= 1000) {
      last_stats_ms = now;
      LsTransportStats st{};
      bool ok = false;
      {
        std::lock_guard<std::mutex> lock(transport_mu_);
        ok = transport_ && ls_transport_get_stats(transport_, &st) == 0;
      }
      if (ok) {
        Emit({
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
        });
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
