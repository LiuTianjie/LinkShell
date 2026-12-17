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
constexpr size_t kMaxQueuedPackets = 8;
constexpr size_t kMaxPacketBytes = 16384;

// MFAudioFormat_Opus ({0000704F-0000-0010-8000-00AA00389B71}, WAVE_FORMAT_OPUS = 0x704F).
constexpr GUID kMfAudioFormatOpus = {
    0x0000704F, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}};

inline int16_t FloatToPcm16(float sample) {
  float clamped = std::clamp(sample, -1.0f, 1.0f);
  int scaled = static_cast<int>(std::lrintf(clamped * 32767.0f));
  return static_cast<int16_t>(std::clamp(scaled, -32768, 32767));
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

      // Skip asynchronous MFTs on the synchronous playback path.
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

      // Standard RFC 7845 19-byte OpusHead extradata.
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
          size_t idx0 = static_cast<size_t>(pos);
          size_t idx1 = std::min(idx0 + 1, frames - 1);
          float frac = static_cast<float>(pos - static_cast<double>(idx0));
          float l = static_cast<float>(temp[idx0 * 2]) * (1.0f - frac) + static_cast<float>(temp[idx1 * 2]) * frac;
          float r =
              static_cast<float>(temp[idx0 * 2 + 1]) * (1.0f - frac) + static_cast<float>(temp[idx1 * 2 + 1]) * frac;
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

struct WasapiOutput {
  ComPtr<IAudioClient> client;
  ComPtr<IAudioRenderClient> render;
  UINT32 buffer_frames = 0;
  int rate = kCanonicalRate;
  int channels = 2;
  bool is_float = false;
  bool autoconvert_pcm16 = false;
  bool started = false;
  double resample_phase = 0.0;

  void Close() {
    if (client && started) {
      client->Stop();
    }
    started = false;
    render.Reset();
    client.Reset();
    buffer_frames = 0;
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

  bool Open() {
    Close();
    ComPtr<IMMDeviceEnumerator> enumerator;
    if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) ||
        !enumerator) {
      return false;
    }
    ComPtr<IMMDevice> device;
    if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) || !device) {
      return false;
    }
    if (FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client)) || !client) {
      return false;
    }

    // Prefer Windows 10/11 WASAPI automatic PCM conversion at canonical 48 kHz stereo PCM16
    // (60 ms shared buffer for jitter resilience without adding audible latency).
    WAVEFORMATEX wfx{};
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 2;
    wfx.nSamplesPerSec = static_cast<DWORD>(kCanonicalRate);
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = 4;
    wfx.nAvgBytesPerSec = static_cast<DWORD>(kCanonicalRate * 4);
    wfx.cbSize = 0;

    HRESULT hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        600'000,
        0,
        &wfx,
        nullptr);
    if (SUCCEEDED(hr)) {
      rate = kCanonicalRate;
      channels = 2;
      is_float = false;
      autoconvert_pcm16 = true;
    } else {
      // Re-activate a fresh IAudioClient on fallback so a failed AUTOCONVERTPCM Initialize
      // cannot leave driver state dirty, and validate the mix format before calling Initialize.
      client.Reset();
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
      hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 600'000, 0, mix, nullptr);
      CoTaskMemFree(mix);
      if (FAILED(hr)) {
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

  bool EnsureStarted() {
    if (!client || !render) return false;
    if (!started) {
      if (FAILED(client->Start())) {
        Close();
        return false;
      }
      started = true;
    }
    return true;
  }

  bool WriteStereo48kPcm16(
      const int16_t* stereo_pcm,
      size_t in_frames,
      const std::atomic<bool>& running,
      const std::atomic<bool>& muted,
      const std::atomic<bool>& flush_requested) {
    if (!stereo_pcm || in_frames == 0) return true;
    if (!EnsureStarted()) return false;

    // Resample to endpoint rate if running on the mix-format fallback path.
    std::vector<int16_t> resampled;
    const int16_t* src_pcm = stereo_pcm;
    size_t total_frames = in_frames;
    if (!autoconvert_pcm16 && rate != kCanonicalRate) {
      const double step = static_cast<double>(kCanonicalRate) / static_cast<double>(rate);
      double pos = resample_phase;
      const double limit = static_cast<double>(in_frames);
      resampled.reserve(static_cast<size_t>(std::ceil(limit / step) + 4) * 2);
      while (pos < limit) {
        size_t idx0 = static_cast<size_t>(pos);
        size_t idx1 = std::min(idx0 + 1, in_frames - 1);
        float frac = static_cast<float>(pos - static_cast<double>(idx0));
        float l =
            static_cast<float>(stereo_pcm[idx0 * 2]) * (1.0f - frac) + static_cast<float>(stereo_pcm[idx1 * 2]) * frac;
        float r = static_cast<float>(stereo_pcm[idx0 * 2 + 1]) * (1.0f - frac) +
                  static_cast<float>(stereo_pcm[idx1 * 2 + 1]) * frac;
        resampled.push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(l)), -32768, 32767)));
        resampled.push_back(static_cast<int16_t>(std::clamp(static_cast<int>(std::lrintf(r)), -32768, 32767)));
        pos += step;
      }
      resample_phase = pos - limit;
      src_pcm = resampled.data();
      total_frames = resampled.size() / 2;
      if (total_frames == 0) return true;
    }

    size_t written = 0;
    int waits = 0;
    while (written < total_frames && running.load() && !muted.load() && !flush_requested.load()) {
      UINT32 padding = 0;
      HRESULT hr = client->GetCurrentPadding(&padding);
      if (FAILED(hr)) {
        Close();
        return false;
      }
      UINT32 avail = (buffer_frames > padding) ? (buffer_frames - padding) : 0;
      if (avail == 0) {
        if (++waits > 8) {
          // Drop excess audio rather than accumulating latency behind live video.
          break;
        }
        Sleep(3);
        continue;
      }
      UINT32 chunk = std::min<UINT32>(avail, static_cast<UINT32>(total_frames - written));
      BYTE* dst = nullptr;
      hr = render->GetBuffer(chunk, &dst);
      if (FAILED(hr) || !dst) {
        Close();
        return false;
      }

      if (autoconvert_pcm16) {
        std::memcpy(dst, src_pcm + written * 2, static_cast<size_t>(chunk) * 2 * sizeof(int16_t));
      } else if (is_float) {
        float* out = reinterpret_cast<float*>(dst);
        std::memset(out, 0, static_cast<size_t>(chunk) * static_cast<size_t>(channels) * sizeof(float));
        for (UINT32 i = 0; i < chunk; ++i) {
          float l = static_cast<float>(src_pcm[(written + i) * 2]) / 32768.0f;
          float r = static_cast<float>(src_pcm[(written + i) * 2 + 1]) / 32768.0f;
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
        std::memset(out, 0, static_cast<size_t>(chunk) * static_cast<size_t>(channels) * sizeof(int16_t));
        for (UINT32 i = 0; i < chunk; ++i) {
          int16_t l = src_pcm[(written + i) * 2];
          int16_t r = src_pcm[(written + i) * 2 + 1];
          int16_t* frame = out + static_cast<size_t>(i) * static_cast<size_t>(channels);
          if (channels == 1) {
            frame[0] = static_cast<int16_t>((static_cast<int>(l) + static_cast<int>(r)) / 2);
          } else {
            frame[0] = l;
            frame[1] = r;
          }
        }
      }

      hr = render->ReleaseBuffer(chunk, 0);
      if (FAILED(hr)) {
        Close();
        return false;
      }
      written += chunk;
    }
    return true;
  }
};

}  // namespace

WasapiAudioPlayer::WasapiAudioPlayer() = default;

WasapiAudioPlayer::~WasapiAudioPlayer() {
  Stop();
}

void WasapiAudioPlayer::Start(bool initially_muted) {
  muted_.store(initially_muted);
  flush_requested_.store(false);
  if (running_.exchange(true)) return;
  thread_ = std::thread(&WasapiAudioPlayer::RunLoop, this);
}

void WasapiAudioPlayer::Stop() {
  if (!running_.exchange(false)) return;
  {
    std::lock_guard<std::mutex> lock(queue_mu_);
    queue_.clear();
  }
  queue_cv_.notify_all();
  if (thread_.joinable()) {
    thread_.join();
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
  queue_cv_.notify_all();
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
  queue_cv_.notify_one();
}

void WasapiAudioPlayer::RunLoop() {
  HRESULT hr_co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  bool uninit = SUCCEEDED(hr_co);
  DWORD task_idx = 0;
  HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Pro Audio", &task_idx);

  WasapiOutput output;
  MfOpusDecoder opus;
  std::vector<int16_t> pcm_stereo;
  auto last_open_fail = std::chrono::steady_clock::time_point::min();

  while (running_.load()) {
    if (flush_requested_.exchange(false) || (muted_.load() && output.started)) {
      output.ResetStream();
      opus.Flush();
    }

    std::vector<uint8_t> packet;
    bool idle_timeout = false;
    {
      std::unique_lock<std::mutex> lock(queue_mu_);
      auto ready = [this]() {
        return !running_.load() || flush_requested_.load() || (!muted_.load() && !queue_.empty());
      };
      if (!ready()) {
        if (!muted_.load() && output.started) {
          // Only arm the 150 ms idle timer while WASAPI is actively streaming so muted/idle
          // sessions sleep with zero timer wakeups.
          queue_cv_.wait_for(lock, std::chrono::milliseconds(150), ready);
        } else {
          queue_cv_.wait(lock, ready);
        }
      }
      if (!running_.load()) break;
      if (flush_requested_.load() || muted_.load()) {
        queue_.clear();
        continue;
      }
      if (queue_.empty()) {
        idle_timeout = true;
      } else {
        packet = std::move(queue_.front());
        queue_.pop_front();
      }
    }

    if (idle_timeout) {
      // Stop WASAPI outside queue_mu_ so COM audio IPC never blocks EnqueuePacket on the UDP thread.
      output.ResetStream();
      continue;
    }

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
      // Unknown / unsupported codec: ignore gracefully.
      continue;
    }

    if (pcm_stereo.empty()) continue;

    if (!output.client) {
      auto now = std::chrono::steady_clock::now();
      if (last_open_fail != std::chrono::steady_clock::time_point::min() &&
          now - last_open_fail < std::chrono::milliseconds(500)) {
        continue;
      }
      if (!output.Open()) {
        last_open_fail = now;
        continue;
      }
      last_open_fail = std::chrono::steady_clock::time_point::min();
    }

    if (!output.WriteStereo48kPcm16(pcm_stereo.data(), pcm_stereo.size() / 2, running_, muted_, flush_requested_)) {
      last_open_fail = std::chrono::steady_clock::now();
    }
  }

  output.Close();
  opus.Reset();
  if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
  if (uninit) CoUninitialize();
}

}  // namespace linkshell::viewer
