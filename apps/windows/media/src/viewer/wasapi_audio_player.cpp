#include "viewer/wasapi_audio_player.hpp"

#include <windows.h>
#include <audioclient.h>
#include <avrt.h>
#include <ksmedia.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfobjects.h>
#include <mftransform.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <memory>

#include "common.hpp"
#include "native_core.hpp"

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif

#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif

namespace linkshell::viewer {

namespace {

using Microsoft::WRL::ComPtr;

constexpr uint8_t kAudioVersion = 1;
constexpr uint8_t kAudioCodecOpusStereo = 1;
constexpr uint8_t kAudioCodecPcm16Stereo = 2;
constexpr uint8_t kAudioCodecOpusMono = 3;
constexpr uint8_t kAudioCodecPcm16Mono = 4;
constexpr size_t kAudioHeaderBytes = 8;
constexpr int kCanonicalRate = 48000;
constexpr size_t kMaxQueuedPackets = 6;
constexpr size_t kMaxPacketBytes = 16384;

// MFAudioFormat_Opus ({0000704F-0000-0010-8000-00AA00389B71}, WAVE_FORMAT_OPUS = 0x704F).
constexpr GUID kMfAudioFormatOpus = {
    0x0000704F, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};

inline int16_t FloatToPcm16(float sample) {
  float clamped = std::clamp(sample, -1.0f, 1.0f);
  int scaled = static_cast<int>(std::lrintf(clamped * 32767.0f));
  return static_cast<int16_t>(std::clamp(scaled, -32768, 32767));
}

inline float CatmullRom(float p0, float p1, float p2, float p3, float t) {
  const float t2 = t * t;
  const float t3 = t2 * t;
  return 0.5f * ((2.0f * p1) +
                 (-p0 + p2) * t +
                 (2.0f * p0 - 5.0f * p1 + 4.0f * p2 - p3) * t2 +
                 (-p0 + 3.0f * p1 - 3.0f * p2 + p3) * t3);
}

// Optional Media Foundation Opus decoder MFT wrapper. If Windows does not provide a registered
// MFAudioFormat_Opus decoder MFT, fails silently and never crashes.
class MfOpusDecoder {
 public:
  ~MfOpusDecoder() { Reset(); }

  void Reset() {
    if (mft_) {
      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
      mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
      ComPtr<IMFShutdown> shut;
      if (SUCCEEDED(mft_.As(&shut)) && shut) {
        shut->Shutdown();
      }
    }
    mft_.Reset();
    channels_ = 0;
    out_channels_ = 0;
    out_rate_ = kCanonicalRate;
    out_is_float_ = false;
    provides_samples_ = false;
    out_buf_size_ = 0;
    pts_100ns_ = 0;
    consecutive_errors_ = 0;
  }

  void Flush() {
    if (mft_) {
      mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    consecutive_errors_ = 0;
  }

  bool DecodeToStereo48kPcm16(
      const uint8_t* payload,
      size_t payload_len,
      int channels,
      std::vector<int16_t>* out_stereo) {
    if (!payload || payload_len == 0 || !out_stereo || (channels != 1 && channels != 2)) {
      return false;
    }
    out_stereo->clear();
    if (unsupported_for_channels_[channels]) {
      return false;
    }
    if (!mft_ || channels_ != channels) {
      if (!Init(channels)) {
        unsupported_for_channels_[channels] = true;
        return false;
      }
    }

    ComPtr<IMFSample> in_sample;
    ComPtr<IMFMediaBuffer> in_buf;
    if (FAILED(MFCreateSample(&in_sample)) ||
        FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(payload_len), &in_buf))) {
      return false;
    }
    BYTE* dst = nullptr;
    if (FAILED(in_buf->Lock(&dst, nullptr, nullptr)) || !dst) return false;
    std::memcpy(dst, payload, payload_len);
    in_buf->Unlock();
    in_buf->SetCurrentLength(static_cast<DWORD>(payload_len));
    in_sample->AddBuffer(in_buf.Get());
    in_sample->SetSampleTime(pts_100ns_);
    in_sample->SetSampleDuration(200'000);  // 20 ms
    pts_100ns_ += 200'000;

    auto drain_output = [&]() -> bool {
      for (int attempt = 0; attempt < 4; ++attempt) {
        MFT_OUTPUT_DATA_BUFFER out_data{};
        ComPtr<IMFSample> alloc_sample;
        if (!provides_samples_) {
          if (FAILED(MFCreateSample(&alloc_sample))) break;
          ComPtr<IMFMediaBuffer> ob;
          DWORD cap = std::max<DWORD>(out_buf_size_, 16384);
          if (FAILED(MFCreateMemoryBuffer(cap, &ob))) break;
          alloc_sample->AddBuffer(ob.Get());
          out_data.pSample = alloc_sample.Get();
        }

        DWORD status = 0;
        HRESULT ohr = mft_->ProcessOutput(0, 1, &out_data, &status);
        if (out_data.pEvents) out_data.pEvents->Release();

        if (ohr == MF_E_TRANSFORM_STREAM_CHANGE) {
          if (provides_samples_ && out_data.pSample) out_data.pSample->Release();
          if (!ConfigureOutputType(channels)) {
            Reset();
            unsupported_for_channels_[channels] = true;
            return false;
          }
          continue;
        }
        if (ohr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
          if (provides_samples_ && out_data.pSample) out_data.pSample->Release();
          break;
        }
        if (FAILED(ohr) || !out_data.pSample) {
          if (provides_samples_ && out_data.pSample) out_data.pSample->Release();
          if (++consecutive_errors_ >= 6) {
            Reset();
            unsupported_for_channels_[channels] = true;
          }
          break;
        }

        AppendDecodedSample(out_data.pSample, out_stereo);
        if (provides_samples_) out_data.pSample->Release();
        consecutive_errors_ = 0;
      }
      return true;
    };

    HRESULT ihr = mft_->ProcessInput(0, in_sample.Get(), 0);
    if (ihr == MF_E_NOTACCEPTING) {
      if (!drain_output()) return false;
      ihr = mft_->ProcessInput(0, in_sample.Get(), 0);
    }
    if (FAILED(ihr) && ihr != MF_E_NOTACCEPTING) {
      if (++consecutive_errors_ >= 6) {
        Reset();
        unsupported_for_channels_[channels] = true;
      }
      return false;
    }

    if (!drain_output()) return false;
    return !out_stereo->empty();
  }

 private:
  bool ConfigureOutputType(int preferred_channels) {
    if (!mft_) return false;
    const GUID preferred_subs[] = {MFAudioFormat_PCM, MFAudioFormat_Float};
    for (const GUID& target : preferred_subs) {
      for (DWORD idx = 0;; ++idx) {
        ComPtr<IMFMediaType> out_type;
        HRESULT hr = mft_->GetOutputAvailableType(0, idx, &out_type);
        if (hr == MF_E_NO_MORE_TYPES || FAILED(hr) || !out_type) break;
        GUID sub{};
        UINT32 ch = 0;
        UINT32 rate = 0;
        UINT32 bits = 0;
        if (FAILED(out_type->GetGUID(MF_MT_SUBTYPE, &sub)) || sub != target) continue;
        out_type->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &ch);
        out_type->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate);
        out_type->GetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE, &bits);
        if (target == MFAudioFormat_PCM && bits != 16) continue;
        if (target == MFAudioFormat_Float && bits != 32) continue;
        if (ch == 0) ch = static_cast<UINT32>(preferred_channels);
        if (rate == 0) rate = static_cast<UINT32>(kCanonicalRate);
        if (SUCCEEDED(mft_->SetOutputType(0, out_type.Get(), 0))) {
          out_channels_ = static_cast<int>(ch);
          out_rate_ = static_cast<int>(rate);
          out_is_float_ = (target == MFAudioFormat_Float);
          MFT_OUTPUT_STREAM_INFO osi{};
          if (SUCCEEDED(mft_->GetOutputStreamInfo(0, &osi))) {
            provides_samples_ =
                (osi.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
            out_buf_size_ = osi.cbSize;
          }
          return true;
        }
      }
    }
    return false;
  }

  bool Init(int channels) {
    Reset();
    MFT_REGISTER_TYPE_INFO in_info{MFMediaType_Audio, kMfAudioFormatOpus};
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    HRESULT hr = MFTEnumEx(
        MFT_CATEGORY_AUDIO_DECODER,
        MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
        &in_info,
        nullptr,
        &activates,
        &count);
    if (FAILED(hr) || count == 0 || !activates) return false;

    bool ok = false;
    for (UINT32 i = 0; i < count && !ok; ++i) {
      if (!activates[i]) continue;
      ComPtr<IMFTransform> cand;
      if (FAILED(activates[i]->ActivateObject(IID_PPV_ARGS(&cand))) || !cand) continue;

      ComPtr<IMFAttributes> attrs;
      UINT32 is_async = 0;
      if (SUCCEEDED(cand->GetAttributes(&attrs)) && attrs &&
          SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &is_async)) && is_async != 0) {
        activates[i]->ShutdownObject();
        continue;
      }

      ComPtr<IMFMediaType> in_type;
      if (FAILED(MFCreateMediaType(&in_type))) {
        activates[i]->ShutdownObject();
        continue;
      }
      in_type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
      in_type->SetGUID(MF_MT_SUBTYPE, kMfAudioFormatOpus);
      in_type->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, static_cast<UINT32>(kCanonicalRate));
      in_type->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS, static_cast<UINT32>(channels));

      const uint8_t opus_head[19] = {
          'O', 'p', 'u', 's', 'H', 'e', 'a', 'd',
          1,
          static_cast<uint8_t>(channels),
          0x38, 0x01,              // pre-skip = 312
          0x80, 0xBB, 0x00, 0x00,  // 48000 Hz LE
          0x00, 0x00,              // output gain = 0
          0,                       // channel mapping family = 0
      };
      in_type->SetBlob(MF_MT_USER_DATA, opus_head, sizeof(opus_head));

      HRESULT shr = cand->SetInputType(0, in_type.Get(), 0);
      if (FAILED(shr)) {
        in_type->DeleteItem(MF_MT_USER_DATA);
        shr = cand->SetInputType(0, in_type.Get(), 0);
      }
      if (FAILED(shr)) {
        activates[i]->ShutdownObject();
        continue;
      }

      mft_ = cand;
      if (!ConfigureOutputType(channels)) {
        Reset();
        activates[i]->ShutdownObject();
        continue;
      }

      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
      mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
      channels_ = channels;
      ok = true;
    }

    for (UINT32 i = 0; i < count; ++i) {
      if (activates[i]) activates[i]->Release();
    }
    CoTaskMemFree(activates);
    return ok;
  }

  void AppendDecodedSample(IMFSample* sample, std::vector<int16_t>* out_stereo) const {
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) return;
    BYTE* ptr = nullptr;
    DWORD cur_len = 0;
    if (FAILED(buf->Lock(&ptr, nullptr, &cur_len)) || !ptr || cur_len == 0) return;

    const int ch = std::max(1, out_channels_);
    const size_t bytes_per_frame = static_cast<size_t>(ch) * (out_is_float_ ? sizeof(float) : sizeof(int16_t));
    const size_t frames = bytes_per_frame > 0 ? (static_cast<size_t>(cur_len) / bytes_per_frame) : 0;

    if (frames > 0) {
      std::vector<int16_t> temp;
      temp.reserve(frames * 2);
      for (size_t i = 0; i < frames; ++i) {
        int16_t l = 0;
        int16_t r = 0;
        if (out_is_float_) {
          const float* f = reinterpret_cast<const float*>(ptr) + i * static_cast<size_t>(ch);
          l = FloatToPcm16(f[0]);
          r = FloatToPcm16(ch >= 2 ? f[1] : f[0]);
        } else {
          const int16_t* s = reinterpret_cast<const int16_t*>(ptr) + i * static_cast<size_t>(ch);
          l = s[0];
          r = (ch >= 2) ? s[1] : s[0];
        }
        temp.push_back(l);
        temp.push_back(r);
      }

      if (out_rate_ == kCanonicalRate || out_rate_ <= 0) {
        out_stereo->insert(out_stereo->end(), temp.begin(), temp.end());
      } else {
        const double step = static_cast<double>(out_rate_) / static_cast<double>(kCanonicalRate);
        for (double pos = 0.0; pos < static_cast<double>(frames); pos += step) {
          size_t idx1 = static_cast<size_t>(pos);
          size_t idx0 = idx1 > 0 ? idx1 - 1 : 0;
          size_t idx2 = std::min(idx1 + 1, frames - 1);
          size_t idx3 = std::min(idx1 + 2, frames - 1);
          float frac = static_cast<float>(pos - static_cast<double>(idx1));
          float l = CatmullRom(
              static_cast<float>(temp[idx0 * 2]),
              static_cast<float>(temp[idx1 * 2]),
              static_cast<float>(temp[idx2 * 2]),
              static_cast<float>(temp[idx3 * 2]),
              frac);
          float r = CatmullRom(
              static_cast<float>(temp[idx0 * 2 + 1]),
              static_cast<float>(temp[idx1 * 2 + 1]),
              static_cast<float>(temp[idx2 * 2 + 1]),
              static_cast<float>(temp[idx3 * 2 + 1]),
              frac);
          out_stereo->push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(l)), -32768, 32767)));
          out_stereo->push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(r)), -32768, 32767)));
        }
      }
    }
    buf->Unlock();
  }

  ComPtr<IMFTransform> mft_;
  int channels_ = 0;
  int out_channels_ = 0;
  int out_rate_ = kCanonicalRate;
  bool out_is_float_ = false;
  bool provides_samples_ = false;
  DWORD out_buf_size_ = 0;
  int64_t pts_100ns_ = 0;
  int consecutive_errors_ = 0;
  bool unsupported_for_channels_[3] = {false, false, false};
};

struct EndpointWatcherState {
  std::mutex mu;
  HANDLE wake_event = nullptr;
  std::atomic<bool> device_changed{false};
};

class RenderEndpointWatcher final : public IMMNotificationClient {
 public:
  explicit RenderEndpointWatcher(std::shared_ptr<EndpointWatcherState> state)
      : state_(std::move(state)) {}

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(refs_.fetch_add(1, std::memory_order_relaxed) + 1);
  }
  ULONG STDMETHODCALLTYPE Release() override {
    ULONG n = static_cast<ULONG>(refs_.fetch_sub(1, std::memory_order_acq_rel) - 1);
    if (n == 0) delete this;
    return n;
  }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMMNotificationClient)) {
      *ppv = static_cast<IMMNotificationClient*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }

  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
    if (flow == eRender && role == eConsole) {
      state_->device_changed.store(true, std::memory_order_release);
      std::lock_guard<std::mutex> lock(state_->mu);
      if (state_->wake_event) {
        SetEvent(state_->wake_event);
      }
    }
    return S_OK;
  }

 private:
  ~RenderEndpointWatcher() = default;
  std::atomic<uint32_t> refs_{1};
  std::shared_ptr<EndpointWatcherState> state_;
};

struct WasapiOutput {
  ComPtr<IAudioClient> client;
  ComPtr<IAudioRenderClient> render;
  HANDLE sample_ready_event = nullptr;
  UINT32 buffer_frames = 0;
  int rate = kCanonicalRate;
  int channels = 2;
  bool is_float = false;
  bool autoconvert_pcm16 = false;
  bool event_driven = false;
  bool started = false;
  double resample_phase = 0.0;
  std::vector<int16_t> pull_scratch;
  std::vector<int16_t> resampled_scratch;

  ~WasapiOutput() { Close(); }

  void Close() {
    if (client && started) {
      client->Stop();
    }
    started = false;
    render.Reset();
    client.Reset();
    if (sample_ready_event) {
      CloseHandle(sample_ready_event);
      sample_ready_event = nullptr;
    }
    buffer_frames = 0;
    event_driven = false;
    resample_phase = 0.0;
  }

  void ResetStream() {
    if (client) {
      if (started) {
        client->Stop();
        started = false;
      }
      client->Reset();
    }
    resample_phase = 0.0;
  }

  bool Open(IMMDeviceEnumerator* shared_enumerator = nullptr) {
    Close();
    ComPtr<IMMDeviceEnumerator> owned_enumerator;
    IMMDeviceEnumerator* enumerator = shared_enumerator;
    if (!enumerator) {
      if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&owned_enumerator))) ||
          !owned_enumerator) {
        return false;
      }
      enumerator = owned_enumerator.Get();
    }
    ComPtr<IMMDevice> device;
    if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) || !device) {
      return false;
    }
    sample_ready_event = CreateEventW(nullptr, FALSE, FALSE, nullptr);

    // Prefer Windows 10/11 event-driven WASAPI shared mode with automatic PCM conversion at
    // canonical 48 kHz stereo PCM16 (hnsBufferDuration = 0 selects the minimum engine period,
    // typically 10-20 ms, replacing the legacy 60 ms polling spin loop).
    WAVEFORMATEX wfx{};
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 2;
    wfx.nSamplesPerSec = static_cast<DWORD>(kCanonicalRate);
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = 4;
    wfx.nAvgBytesPerSec = static_cast<DWORD>(kCanonicalRate * 4);
    wfx.cbSize = 0;

    bool initialized = false;
    if (sample_ready_event &&
        SUCCEEDED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client)) &&
        client) {
      DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
                    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                    AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
      HRESULT hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &wfx, nullptr);
      if (SUCCEEDED(hr) && SUCCEEDED(client->SetEventHandle(sample_ready_event))) {
        rate = kCanonicalRate;
        channels = 2;
        is_float = false;
        autoconvert_pcm16 = true;
        event_driven = true;
        initialized = true;
      } else {
        client.Reset();
      }
    }

    // Fallback 1: event-driven shared mode on the endpoint's native mix format.
    if (!initialized) {
      if (FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client)) || !client) {
        Close();
        return false;
      }
      WAVEFORMATEX* mix = nullptr;
      if (FAILED(client->GetMixFormat(&mix)) || !mix) {
        Close();
        return false;
      }
      bool fmt_float = (mix->wFormatTag == WAVE_FORMAT_IEEE_FLOAT);
      bool fmt_pcm16 = (mix->wFormatTag == WAVE_FORMAT_PCM && mix->wBitsPerSample == 16);
      if (mix->wFormatTag == WAVE_FORMAT_EXTENSIBLE && mix->cbSize >= 22) {
        auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mix);
        if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)) {
          fmt_float = true;
        } else if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_PCM) && mix->wBitsPerSample == 16) {
          fmt_pcm16 = true;
        }
      }
      rate = static_cast<int>(mix->nSamplesPerSec);
      channels = static_cast<int>(mix->nChannels);
      is_float = fmt_float;
      autoconvert_pcm16 = false;
      if (rate <= 0 || channels <= 0 || (!fmt_float && !fmt_pcm16)) {
        CoTaskMemFree(mix);
        Close();
        return false;
      }

      HRESULT hr = E_FAIL;
      if (sample_ready_event) {
        hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 0, 0, mix, nullptr);
        if (SUCCEEDED(hr) && SUCCEEDED(client->SetEventHandle(sample_ready_event))) {
          event_driven = true;
          initialized = true;
        } else {
          client.Reset();
        }
      }
      if (!initialized) {
        if (SUCCEEDED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client)) && client) {
          hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 250'000, 0, mix, nullptr);
          if (SUCCEEDED(hr)) {
            event_driven = false;
            initialized = true;
          }
        }
      }
      CoTaskMemFree(mix);
      if (!initialized) {
        Close();
        return false;
      }
    }

    if (FAILED(client->GetBufferSize(&buffer_frames)) || buffer_frames == 0 ||
        FAILED(client->GetService(IID_PPV_ARGS(&render))) || !render) {
      Close();
      return false;
    }
    return true;
  }

  bool EnsureStarted(bool* out_device_invalidated = nullptr) {
    if (!client || !render) return false;
    if (!started) {
      HRESULT hr = client->Start();
      if (FAILED(hr)) {
        if (hr == AUDCLNT_E_DEVICE_INVALIDATED && out_device_invalidated) {
          *out_device_invalidated = true;
        }
        Close();
        return false;
      }
      started = true;
    }
    return true;
  }

  // Pulls exactly the available frames WASAPI is ready for right now from the adaptive jitter
  // buffer and writes them with zero Sleep() calls.
  bool PumpFromJitterBuffer(
      linkshell::native_core::AudioJitterBuffer* jb,
      bool* out_wrote_any,
      bool* out_device_invalidated = nullptr) {
    if (out_wrote_any) *out_wrote_any = false;
    if (out_device_invalidated) *out_device_invalidated = false;
    if (!client || !render || !jb || !jb->primed()) return true;

    UINT32 padding = 0;
    HRESULT hr = client->GetCurrentPadding(&padding);
    if (FAILED(hr)) {
      if (hr == AUDCLNT_E_DEVICE_INVALIDATED && out_device_invalidated) {
        *out_device_invalidated = true;
      }
      Close();
      return false;
    }
    const UINT32 avail = (buffer_frames > padding) ? (buffer_frames - padding) : 0;
    if (avail == 0) return true;

    // Limit maximum pre-fill in the WASAPI endpoint buffer to keep total latency <= 40 ms
    // even if a virtual audio device reports a larger shared buffer.
    const UINT32 max_endpoint_frames = std::max<UINT32>(1, static_cast<UINT32>(rate / 40));  // ~25 ms
    UINT32 want_out = avail;
    if (padding >= max_endpoint_frames) return true;
    want_out = std::min<UINT32>(avail, max_endpoint_frames - padding);
    if (want_out == 0) return true;

    const int16_t* write_pcm = nullptr;
    UINT32 write_frames = 0;
    const size_t buffered = jb->BufferedFrames();

    if (autoconvert_pcm16 || rate == kCanonicalRate) {
      if (buffered == 0) {
        // If WASAPI still has audio queued in its endpoint ring buffer (`padding > 0`), wait
        // cleanly for the next incoming packet without emitting silence or unpriming!
        if (padding > 0) return true;
        // True endpoint underrun (`padding == 0 && buffered == 0`): emit a short 2 ms fade-out
        // tail and transition cleanly to re-priming.
        const UINT32 fade_frames = std::min<UINT32>(want_out, std::max<UINT32>(1, static_cast<UINT32>(rate / 100)));
        pull_scratch.resize(static_cast<size_t>(fade_frames) * 2);
        size_t faded = jb->EmitUnderrunFadeOut(pull_scratch.data(), fade_frames);
        if (faded == 0) return true;
        write_pcm = pull_scratch.data();
        write_frames = static_cast<UINT32>(faded);
      } else {
        const UINT32 pull_frames = static_cast<UINT32>(std::min<size_t>(want_out, buffered));
        pull_scratch.resize(static_cast<size_t>(pull_frames) * 2);
        size_t got = jb->PullAvailableStereoFrames(pull_scratch.data(), pull_frames);
        if (got == 0) return true;
        write_pcm = pull_scratch.data();
        write_frames = static_cast<UINT32>(got);
      }
    } else {
      // Catmull-Rom cubic resample from 48 kHz canonical jitter buffer to native endpoint rate.
      const double step = static_cast<double>(kCanonicalRate) / static_cast<double>(rate);
      const size_t max_out_from_buf =
          (static_cast<double>(buffered) > resample_phase)
              ? static_cast<size_t>(std::floor((static_cast<double>(buffered) - resample_phase) / step))
              : 0;
      const size_t out_count = std::min<size_t>(want_out, max_out_from_buf);

      if (out_count == 0) {
        if (padding > 0) return true;
        const UINT32 fade_frames = std::min<UINT32>(want_out, std::max<UINT32>(1, static_cast<UINT32>(rate / 100)));
        pull_scratch.resize(static_cast<size_t>(fade_frames) * 2);
        size_t faded = jb->EmitUnderrunFadeOut(pull_scratch.data(), fade_frames);
        if (faded == 0) return true;
        resample_phase = 0.0;
        write_pcm = pull_scratch.data();
        write_frames = static_cast<UINT32>(faded);
      } else {
        const double end_pos = resample_phase + static_cast<double>(out_count) * step;
        const size_t consume_in = std::min<size_t>(buffered, std::max<size_t>(1, static_cast<size_t>(std::floor(end_pos))));
        pull_scratch.resize(consume_in * 2);
        size_t got_in = jb->PullAvailableStereoFrames(pull_scratch.data(), consume_in);
        if (got_in == 0) return true;

        resampled_scratch.clear();
        resampled_scratch.reserve(out_count * 2);
        double pos = resample_phase;
        for (size_t o = 0; o < out_count; ++o) {
          size_t idx1 = std::min(static_cast<size_t>(pos), got_in - 1);
          size_t idx0 = idx1 > 0 ? idx1 - 1 : 0;
          size_t idx2 = std::min(idx1 + 1, got_in - 1);
          size_t idx3 = std::min(idx1 + 2, got_in - 1);
          float frac = static_cast<float>(std::clamp(pos - static_cast<double>(idx1), 0.0, 1.0));
          float l = CatmullRom(
              static_cast<float>(pull_scratch[idx0 * 2]),
              static_cast<float>(pull_scratch[idx1 * 2]),
              static_cast<float>(pull_scratch[idx2 * 2]),
              static_cast<float>(pull_scratch[idx3 * 2]),
              frac);
          float r = CatmullRom(
              static_cast<float>(pull_scratch[idx0 * 2 + 1]),
              static_cast<float>(pull_scratch[idx1 * 2 + 1]),
              static_cast<float>(pull_scratch[idx2 * 2 + 1]),
              static_cast<float>(pull_scratch[idx3 * 2 + 1]),
              frac);
          resampled_scratch.push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(l)), -32768, 32767)));
          resampled_scratch.push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(r)), -32768, 32767)));
          pos += step;
        }
        resample_phase = std::max(0.0, pos - static_cast<double>(got_in));
        if (resampled_scratch.empty()) return true;
        write_pcm = resampled_scratch.data();
        write_frames = static_cast<UINT32>(resampled_scratch.size() / 2);
      }
    }

    BYTE* dst = nullptr;
    hr = render->GetBuffer(write_frames, &dst);
    if (FAILED(hr) || !dst) {
      if (hr == AUDCLNT_E_DEVICE_INVALIDATED && out_device_invalidated) {
        *out_device_invalidated = true;
      }
      Close();
      return false;
    }

    if (autoconvert_pcm16) {
      std::memcpy(dst, write_pcm, static_cast<size_t>(write_frames) * 2 * sizeof(int16_t));
    } else if (is_float) {
      float* out = reinterpret_cast<float*>(dst);
      std::memset(out, 0, static_cast<size_t>(write_frames) * static_cast<size_t>(channels) * sizeof(float));
      for (UINT32 i = 0; i < write_frames; ++i) {
        float l = static_cast<float>(write_pcm[i * 2]) / 32768.0f;
        float r = static_cast<float>(write_pcm[i * 2 + 1]) / 32768.0f;
        float* frame = out + static_cast<size_t>(i) * static_cast<size_t>(channels);
        if (channels == 1) {
          frame[0] = 0.5f * (l + r);
        } else {
          frame[0] = l;
          frame[1] = r;
        }
      }
    } else {
      int16_t* out = reinterpret_cast<int16_t*>(dst);
      std::memset(out, 0, static_cast<size_t>(write_frames) * static_cast<size_t>(channels) * sizeof(int16_t));
      for (UINT32 i = 0; i < write_frames; ++i) {
        int16_t l = write_pcm[i * 2];
        int16_t r = write_pcm[i * 2 + 1];
        int16_t* frame = out + static_cast<size_t>(i) * static_cast<size_t>(channels);
        if (channels == 1) {
          frame[0] = static_cast<int16_t>((static_cast<int>(l) + static_cast<int>(r)) / 2);
        } else {
          frame[0] = l;
          frame[1] = r;
        }
      }
    }

    hr = render->ReleaseBuffer(write_frames, 0);
    if (FAILED(hr)) {
      if (hr == AUDCLNT_E_DEVICE_INVALIDATED && out_device_invalidated) {
        *out_device_invalidated = true;
      }
      Close();
      return false;
    }
    if (out_wrote_any) *out_wrote_any = true;
    return EnsureStarted(out_device_invalidated);
  }
};

}  // namespace

WasapiAudioPlayer::WasapiAudioPlayer() = default;

WasapiAudioPlayer::~WasapiAudioPlayer() {
  Stop();
}

void WasapiAudioPlayer::SignalWake() {
  if (wake_event_) {
    SetEvent(static_cast<HANDLE>(wake_event_));
  }
}

void WasapiAudioPlayer::Start(bool initially_muted) {
  muted_.store(initially_muted);
  flush_requested_.store(false);
  if (running_.exchange(true)) return;
  wake_event_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  thread_ = std::thread(&WasapiAudioPlayer::RunLoop, this);
}

void WasapiAudioPlayer::Stop() {
  if (!running_.exchange(false)) return;
  {
    std::lock_guard<std::mutex> lock(queue_mu_);
    queue_.clear();
  }
  SignalWake();
  if (thread_.joinable()) {
    thread_.join();
  }
  if (wake_event_) {
    CloseHandle(static_cast<HANDLE>(wake_event_));
    wake_event_ = nullptr;
  }
}

void WasapiAudioPlayer::SetMuted(bool muted) {
  {
    std::lock_guard<std::mutex> lock(queue_mu_);
    muted_.store(muted);
    if (muted) {
      flush_requested_.store(true);
      queue_.clear();
    }
  }
  SignalWake();
}

void WasapiAudioPlayer::EnqueuePacket(const uint8_t* data, size_t len) {
  if (!running_.load() || muted_.load() || !data || len <= kAudioHeaderBytes || len > kMaxPacketBytes) {
    return;
  }
  {
    std::lock_guard<std::mutex> lock(queue_mu_);
    while (queue_.size() >= kMaxQueuedPackets) {
      queue_.pop_front();
    }
    queue_.emplace_back(data, data + len);
  }
  SignalWake();
}

void WasapiAudioPlayer::RunLoop() {
  HRESULT hr_co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  bool uninit = SUCCEEDED(hr_co);
  DWORD task_idx = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task_idx);

  WasapiOutput output;
  MfOpusDecoder opus;
  linkshell::native_core::AudioJitterBuffer jitter_buf;
  std::vector<int16_t> pcm_stereo;
  std::deque<std::vector<uint8_t>> local_packets;
  int64_t last_open_fail_ms = -10'000;
  int64_t last_audio_ms = 0;

  auto watcher_state = std::make_shared<EndpointWatcherState>();
  watcher_state->wake_event = static_cast<HANDLE>(wake_event_);
  ComPtr<IMMDeviceEnumerator> enumerator;
  ComPtr<RenderEndpointWatcher> watcher;
  bool watcher_registered = false;
  if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) &&
      enumerator) {
    watcher.Attach(new RenderEndpointWatcher(watcher_state));
    watcher_registered = SUCCEEDED(enumerator->RegisterEndpointNotificationCallback(watcher.Get()));
  }

  while (running_.load()) {
    if (watcher_state->device_changed.exchange(false, std::memory_order_acq_rel)) {
      output.Close();
      last_open_fail_ms = -10'000;
    }
    if (flush_requested_.exchange(false) || (muted_.load() && (output.started || jitter_buf.BufferedFrames() > 0))) {
      output.ResetStream();
      opus.Flush();
      jitter_buf.Reset();
    }

    // Drain any queued incoming packets into the adaptive 20-40 ms jitter buffer.
    {
      std::lock_guard<std::mutex> lock(queue_mu_);
      if (!muted_.load() && !queue_.empty()) {
        local_packets.swap(queue_);
      } else if (muted_.load()) {
        queue_.clear();
      }
    }

    while (!local_packets.empty()) {
      auto packet = std::move(local_packets.front());
      local_packets.pop_front();
      if (packet.size() <= kAudioHeaderBytes || packet[0] != kAudioVersion) continue;
      const uint8_t codec = packet[1];
      const uint8_t* payload = packet.data() + kAudioHeaderBytes;
      const size_t payload_len = packet.size() - kAudioHeaderBytes;

      pcm_stereo.clear();
      if (codec == kAudioCodecPcm16Stereo) {
        const size_t sample_count = (payload_len / sizeof(int16_t)) & ~size_t(1);
        if (sample_count == 0) continue;
        pcm_stereo.resize(sample_count);
        std::memcpy(pcm_stereo.data(), payload, sample_count * sizeof(int16_t));
      } else if (codec == kAudioCodecPcm16Mono) {
        const size_t mono_count = payload_len / sizeof(int16_t);
        if (mono_count == 0) continue;
        pcm_stereo.reserve(mono_count * 2);
        const auto* mono = reinterpret_cast<const int16_t*>(payload);
        for (size_t i = 0; i < mono_count; ++i) {
          pcm_stereo.push_back(mono[i]);
          pcm_stereo.push_back(mono[i]);
        }
      } else if (codec == kAudioCodecOpusStereo) {
        if (!opus.DecodeToStereo48kPcm16(payload, payload_len, 2, &pcm_stereo)) continue;
      } else if (codec == kAudioCodecOpusMono) {
        if (!opus.DecodeToStereo48kPcm16(payload, payload_len, 1, &pcm_stereo)) continue;
      } else {
        continue;
      }

      if (!pcm_stereo.empty()) {
        jitter_buf.PushStereoFrames(pcm_stereo.data(), pcm_stereo.size() / 2, NowMicros());
        last_audio_ms = NowMillis();
      }
    }

    // Open WASAPI lazily once primed audio is ready, and pump available frames.
    if (!muted_.load() && jitter_buf.primed()) {
      if (!output.client) {
        int64_t now_ms = NowMillis();
        if (now_ms - last_open_fail_ms >= 500) {
          if (!output.Open(enumerator.Get())) {
            last_open_fail_ms = now_ms;
          }
        }
      }
      if (output.client) {
        bool wrote = false;
        bool device_invalidated = false;
        if (!output.PumpFromJitterBuffer(&jitter_buf, &wrote, &device_invalidated)) {
          if (device_invalidated) {
            // Re-open immediately on the newly active default playback endpoint.
            if (!output.Open(enumerator.Get()) || !output.PumpFromJitterBuffer(&jitter_buf, &wrote)) {
              last_open_fail_ms = NowMillis();
            }
          } else {
            last_open_fail_ms = NowMillis();
          }
        }
      }
    } else if (output.started && last_audio_ms > 0 && (NowMillis() - last_audio_ms) >= 180) {
      // Idle silence: stop WASAPI so the thread sleeps with zero timer wakeups until audio resumes.
      output.ResetStream();
      jitter_buf.Reset();
    }

    if (!running_.load()) break;

    // Wait event-driven on BOTH incoming packets (wake_event_) AND WASAPI buffer callbacks
    // (sample_ready_event) — zero polling spin loops!
    HANDLE handles[2] = {};
    DWORD count = 0;
    if (wake_event_) handles[count++] = static_cast<HANDLE>(wake_event_);
    if (output.started && output.event_driven && output.sample_ready_event) {
      handles[count++] = output.sample_ready_event;
    }

    DWORD timeout_ms = INFINITE;
    if (output.started) {
      timeout_ms = output.event_driven ? 150 : 8;
    }
    if (count > 0) {
      WaitForMultipleObjects(count, handles, FALSE, timeout_ms);
    } else {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  }

  if (enumerator && watcher && watcher_registered) {
    enumerator->UnregisterEndpointNotificationCallback(watcher.Get());
  }
  {
    std::lock_guard<std::mutex> lock(watcher_state->mu);
    watcher_state->wake_event = nullptr;
  }
  watcher.Reset();
  enumerator.Reset();
  output.Close();
  opus.Reset();
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
  if (uninit) CoUninitialize();
}

}  // namespace linkshell::viewer
