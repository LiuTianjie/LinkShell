#include "audio_capturer.hpp"

#include <audioclient.h>
#include <avrt.h>
#include <ksmedia.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <memory>
#include <vector>

#include "common.hpp"

namespace linkshell {

using Microsoft::WRL::ComPtr;

namespace {
constexpr uint8_t kAudioVersion = 1;
constexpr uint8_t kAudioCodecPcm16 = 2;
constexpr int kTargetRate = 48000;
constexpr int kTargetChannels = 2;
constexpr int kFrameSamples = 960;  // 20 ms at 48 kHz
constexpr size_t kFramePcmBytes = kFrameSamples * kTargetChannels * sizeof(int16_t);
constexpr size_t kHeaderBytes = 8;

inline int16_t FloatToPcm16(float v) {
  float clamped = std::clamp(v, -1.0f, 1.0f);
  int scaled = static_cast<int>(std::lrintf(clamped * 32767.0f));
  return static_cast<int16_t>(std::clamp(scaled, -32768, 32767));
}

enum class CaptureSampleFormat {
  kUnsupported,
  kFloat32,
  kPcm16,
  kPcm24,
  kPcm32,
};

inline float ReadSampleAsFloat(const uint8_t* frame_ptr, int ch, CaptureSampleFormat fmt) {
  switch (fmt) {
    case CaptureSampleFormat::kFloat32: {
      float v = 0.0f;
      std::memcpy(&v, frame_ptr + static_cast<size_t>(ch) * 4, sizeof(float));
      return v;
    }
    case CaptureSampleFormat::kPcm16: {
      int16_t v = 0;
      std::memcpy(&v, frame_ptr + static_cast<size_t>(ch) * 2, sizeof(int16_t));
      return static_cast<float>(v) / 32768.0f;
    }
    case CaptureSampleFormat::kPcm24: {
      const uint8_t* p = frame_ptr + static_cast<size_t>(ch) * 3;
      uint32_t u = static_cast<uint32_t>(p[0]) |
                   (static_cast<uint32_t>(p[1]) << 8) |
                   (static_cast<uint32_t>(p[2]) << 16);
      if (u & 0x800000u) u |= 0xFF000000u;
      return static_cast<float>(static_cast<int32_t>(u)) / 8388608.0f;
    }
    case CaptureSampleFormat::kPcm32: {
      int32_t v = 0;
      std::memcpy(&v, frame_ptr + static_cast<size_t>(ch) * 4, sizeof(int32_t));
      return static_cast<float>(v) / 2147483648.0f;
    }
    default:
      return 0.0f;
  }
}

void BuildDownmixGains(
    int src_channels,
    DWORD channel_mask,
    std::vector<float>* gain_l,
    std::vector<float>* gain_r) {
  gain_l->assign(static_cast<size_t>(src_channels), 0.0f);
  gain_r->assign(static_cast<size_t>(src_channels), 0.0f);
  if (src_channels <= 0) return;
  if (src_channels == 1) {
    (*gain_l)[0] = 1.0f;
    (*gain_r)[0] = 1.0f;
    return;
  }
  if (src_channels == 2) {
    (*gain_l)[0] = 1.0f;
    (*gain_r)[1] = 1.0f;
    return;
  }
  constexpr float kSurround = 0.70710678f;
  if (channel_mask != 0) {
    int ch = 0;
    bool any_gain = false;
    for (int bit = 0; bit < 32 && ch < src_channels; ++bit) {
      DWORD flag = 1u << bit;
      if ((channel_mask & flag) == 0) continue;
      if (flag == SPEAKER_FRONT_LEFT) {
        (*gain_l)[ch] = 1.0f;
        any_gain = true;
      } else if (flag == SPEAKER_FRONT_RIGHT) {
        (*gain_r)[ch] = 1.0f;
        any_gain = true;
      } else if (flag == SPEAKER_FRONT_CENTER) {
        (*gain_l)[ch] = kSurround;
        (*gain_r)[ch] = kSurround;
        any_gain = true;
      } else if (flag == SPEAKER_BACK_LEFT || flag == SPEAKER_SIDE_LEFT || flag == SPEAKER_FRONT_LEFT_OF_CENTER) {
        (*gain_l)[ch] = kSurround;
        any_gain = true;
      } else if (flag == SPEAKER_BACK_RIGHT || flag == SPEAKER_SIDE_RIGHT || flag == SPEAKER_FRONT_RIGHT_OF_CENTER) {
        (*gain_r)[ch] = kSurround;
        any_gain = true;
      } else if (flag == SPEAKER_BACK_CENTER) {
        (*gain_l)[ch] = 0.5f;
        (*gain_r)[ch] = 0.5f;
        any_gain = true;
      }
      ++ch;
    }
    if (any_gain) return;
  }
  // Standard Windows multi-channel layout fallback: FL, FR, FC, LFE, BL, BR, SL, SR.
  (*gain_l)[0] = 1.0f;
  (*gain_r)[1] = 1.0f;
  if (src_channels >= 3) {
    (*gain_l)[2] = kSurround;
    (*gain_r)[2] = kSurround;
  }
  if (src_channels >= 6) {
    (*gain_l)[4] = kSurround;
    (*gain_r)[5] = kSurround;
  }
  if (src_channels >= 8) {
    (*gain_l)[6] = kSurround;
    (*gain_r)[7] = kSurround;
  }
}

class DefaultRenderDeviceWatcher final : public IMMNotificationClient {
 public:
  explicit DefaultRenderDeviceWatcher(std::shared_ptr<std::atomic<bool>> changed)
      : changed_(std::move(changed)) {}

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
      changed_->store(true, std::memory_order_release);
    }
    return S_OK;
  }

 private:
  ~DefaultRenderDeviceWatcher() = default;
  std::atomic<uint32_t> refs_{1};
  std::shared_ptr<std::atomic<bool>> changed_;
};
}  // namespace

AudioCapturer::AudioCapturer(PacketCallback on_packet, LogFn log)
    : on_packet_(std::move(on_packet)), log_(std::move(log)) {}

AudioCapturer::~AudioCapturer() {
  Stop();
}

void AudioCapturer::Start() {
  if (running_.exchange(true)) return;
  thread_ = std::thread([this]() { RunLoop(); });
}

void AudioCapturer::Stop() {
  if (!running_.exchange(false)) return;
  if (thread_.joinable()) thread_.join();
}

void AudioCapturer::RunLoop() {
  HRESULT hr_co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  bool uninit = SUCCEEDED(hr_co);

  uint16_t seq = 0;
  int64_t next_ts_ms = 0;
  std::vector<int16_t> accum;
  accum.reserve(kFrameSamples * kTargetChannels * 4);
  std::vector<uint8_t> packet(kHeaderBytes + kFramePcmBytes);
  double resample_phase = 0.0;

  auto device_changed = std::make_shared<std::atomic<bool>>(false);
  ComPtr<IMMDeviceEnumerator> enumerator;
  ComPtr<DefaultRenderDeviceWatcher> watcher;
  bool watcher_registered = false;

  while (running_.load()) {
    if (!enumerator) {
      if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) ||
          !enumerator) {
        std::this_thread::sleep_for(std::chrono::milliseconds(500));
        continue;
      }
      watcher.Attach(new DefaultRenderDeviceWatcher(device_changed));
      watcher_registered = SUCCEEDED(enumerator->RegisterEndpointNotificationCallback(watcher.Get()));
    }

    device_changed->store(false, std::memory_order_release);

    ComPtr<IMMDevice> device;
    if (FAILED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) || !device) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    ComPtr<IAudioClient> client;
    if (FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client)) || !client) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    WAVEFORMATEX* mix = nullptr;
    if (FAILED(client->GetMixFormat(&mix)) || !mix) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    CaptureSampleFormat fmt = CaptureSampleFormat::kUnsupported;
    DWORD channel_mask = 0;
    const WORD bits = mix->wBitsPerSample;
    if (mix->wFormatTag == WAVE_FORMAT_IEEE_FLOAT && bits == 32) {
      fmt = CaptureSampleFormat::kFloat32;
    } else if (mix->wFormatTag == WAVE_FORMAT_PCM) {
      if (bits == 16) fmt = CaptureSampleFormat::kPcm16;
      else if (bits == 24) fmt = CaptureSampleFormat::kPcm24;
      else if (bits == 32) fmt = CaptureSampleFormat::kPcm32;
    } else if (mix->wFormatTag == WAVE_FORMAT_EXTENSIBLE && mix->cbSize >= 22) {
      auto* ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(mix);
      channel_mask = ext->dwChannelMask;
      if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) && bits == 32) {
        fmt = CaptureSampleFormat::kFloat32;
      } else if (IsEqualGUID(ext->SubFormat, KSDATAFORMAT_SUBTYPE_PCM)) {
        if (bits == 16) fmt = CaptureSampleFormat::kPcm16;
        else if (bits == 24) fmt = CaptureSampleFormat::kPcm24;
        else if (bits == 32) fmt = CaptureSampleFormat::kPcm32;
      }
    }

    int src_rate = static_cast<int>(mix->nSamplesPerSec);
    int src_channels = static_cast<int>(mix->nChannels);
    size_t src_frame_bytes = static_cast<size_t>(mix->nBlockAlign);

    HRESULT hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK,
        200'000,  // 20 ms buffer
        0,
        mix,
        nullptr);
    CoTaskMemFree(mix);
    const size_t bytes_per_sample =
        (fmt == CaptureSampleFormat::kPcm16) ? 2 : (fmt == CaptureSampleFormat::kPcm24) ? 3 : 4;
    if (FAILED(hr) || src_rate <= 0 || src_channels <= 0 ||
        fmt == CaptureSampleFormat::kUnsupported ||
        src_frame_bytes < static_cast<size_t>(src_channels) * bytes_per_sample) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    std::vector<float> gain_l;
    std::vector<float> gain_r;
    BuildDownmixGains(src_channels, channel_mask, &gain_l, &gain_r);

    ComPtr<IAudioCaptureClient> capture;
    if (FAILED(client->GetService(IID_PPV_ARGS(&capture))) || !capture) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    if (FAILED(client->Start())) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      continue;
    }

    if (log_) {
      log_("WASAPI loopback audio active (" + std::to_string(src_rate) + " Hz, " +
           std::to_string(src_channels) + " ch -> 48000 Hz stereo PCM16)");
    }

    accum.clear();
    resample_phase = 0.0;
    bool has_prev_sample = false;
    float prev_l = 0.0f;
    float prev_r = 0.0f;
    const double step = static_cast<double>(src_rate) / static_cast<double>(kTargetRate);

    while (running_.load() && !device_changed->load(std::memory_order_acquire)) {
      UINT32 next_frames = 0;
      hr = capture->GetNextPacketSize(&next_frames);
      if (FAILED(hr)) break;

      if (next_frames == 0) {
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
        continue;
      }

      while (next_frames > 0 && running_.load() && !device_changed->load(std::memory_order_acquire)) {
        BYTE* data = nullptr;
        UINT32 num_frames = 0;
        DWORD flags = 0;
        hr = capture->GetBuffer(&data, &num_frames, &flags, nullptr, nullptr);
        if (FAILED(hr)) break;

        if ((flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0) {
          has_prev_sample = false;
          resample_phase = 0.0;
        }

        if (num_frames > 0) {
          bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || !data;
          // Extract stereo float frames from source layout (with 5.1/7.1 downmix).
          std::vector<float> stereo(static_cast<size_t>(num_frames) * 2, 0.0f);
          if (!silent) {
            for (UINT32 i = 0; i < num_frames; ++i) {
              const uint8_t* frame_ptr = data + static_cast<size_t>(i) * src_frame_bytes;
              float l = 0.0f;
              float r = 0.0f;
              if (src_channels == 1) {
                l = r = ReadSampleAsFloat(frame_ptr, 0, fmt);
              } else if (src_channels == 2) {
                l = ReadSampleAsFloat(frame_ptr, 0, fmt);
                r = ReadSampleAsFloat(frame_ptr, 1, fmt);
              } else {
                for (int c = 0; c < src_channels; ++c) {
                  const float gl = gain_l[c];
                  const float gr = gain_r[c];
                  if (gl == 0.0f && gr == 0.0f) continue;
                  const float s = ReadSampleAsFloat(frame_ptr, c, fmt);
                  l += s * gl;
                  r += s * gr;
                }
              }
              stereo[static_cast<size_t>(i) * 2] = l;
              stereo[static_cast<size_t>(i) * 2 + 1] = r;
            }
          }

          if (src_rate == kTargetRate) {
            for (size_t i = 0; i < stereo.size(); ++i) accum.push_back(FloatToPcm16(stereo[i]));
          } else {
            // Click-free linear resampling to 48 kHz preserving previous boundary sample.
            double pos = has_prev_sample ? resample_phase : std::max(0.0, resample_phase);
            const double end_pos = static_cast<double>(num_frames) - 1.0;
            while (pos < end_pos) {
              float l = 0.0f;
              float r = 0.0f;
              if (pos < 0.0) {
                float frac = static_cast<float>(std::clamp(pos + 1.0, 0.0, 1.0));
                l = prev_l * (1.0f - frac) + stereo[0] * frac;
                r = prev_r * (1.0f - frac) + stereo[1] * frac;
              } else {
                size_t idx0 = static_cast<size_t>(pos);
                size_t idx1 = std::min<size_t>(idx0 + 1, static_cast<size_t>(num_frames) - 1);
                float frac = static_cast<float>(pos - static_cast<double>(idx0));
                l = stereo[idx0 * 2] * (1.0f - frac) + stereo[idx1 * 2] * frac;
                r = stereo[idx0 * 2 + 1] * (1.0f - frac) + stereo[idx1 * 2 + 1] * frac;
              }
              accum.push_back(FloatToPcm16(l));
              accum.push_back(FloatToPcm16(r));
              pos += step;
            }
            prev_l = stereo[(static_cast<size_t>(num_frames) - 1) * 2];
            prev_r = stereo[(static_cast<size_t>(num_frames) - 1) * 2 + 1];
            has_prev_sample = true;
            resample_phase = pos - static_cast<double>(num_frames);
          }

          while (accum.size() >= kFrameSamples * kTargetChannels) {
            int64_t now_ms = NowMillis();
            if (next_ts_ms == 0 || std::abs(now_ms - next_ts_ms) > 200) {
              next_ts_ms = now_ms;
            }
            uint32_t ts_ms = static_cast<uint32_t>(next_ts_ms & 0xFFFFFFFFu);
            next_ts_ms += 20;
            packet[0] = kAudioVersion;
            packet[1] = kAudioCodecPcm16;
            packet[2] = static_cast<uint8_t>((seq >> 8) & 0xFF);
            packet[3] = static_cast<uint8_t>(seq & 0xFF);
            packet[4] = static_cast<uint8_t>((ts_ms >> 24) & 0xFF);
            packet[5] = static_cast<uint8_t>((ts_ms >> 16) & 0xFF);
            packet[6] = static_cast<uint8_t>((ts_ms >> 8) & 0xFF);
            packet[7] = static_cast<uint8_t>(ts_ms & 0xFF);
            std::memcpy(packet.data() + kHeaderBytes, accum.data(), kFramePcmBytes);
            seq += 1;
            accum.erase(accum.begin(), accum.begin() + kFrameSamples * kTargetChannels);
            if (on_packet_) on_packet_(packet.data(), packet.size());
          }
        }

        capture->ReleaseBuffer(num_frames);
        hr = capture->GetNextPacketSize(&next_frames);
        if (FAILED(hr)) break;
      }

      if (hr == AUDCLNT_E_DEVICE_INVALIDATED) break;
    }

    client->Stop();
    if (running_.load()) {
      const bool switched = device_changed->load(std::memory_order_acquire) || hr == AUDCLNT_E_DEVICE_INVALIDATED;
      std::this_thread::sleep_for(std::chrono::milliseconds(switched ? 40 : 200));
    }
  }

  if (enumerator && watcher && watcher_registered) {
    enumerator->UnregisterEndpointNotificationCallback(watcher.Get());
  }
  watcher.Reset();
  enumerator.Reset();
  if (uninit) CoUninitialize();
}

}  // namespace linkshell
