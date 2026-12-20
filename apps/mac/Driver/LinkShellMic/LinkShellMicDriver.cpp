// LinkShellMicDriver.cpp
//
// CoreAudio HAL AudioServerPlugIn implementing a zero-dependency macOS virtual
// microphone ("LinkShell Microphone") fed by a hidden private output device
// ("LinkShell Mic Feeder") inside coreaudiod.
//
// Architecture:
//   - kObjectID_InputDevice  (UID: com.bd.linkshell.mic.input,  IsHidden = 0):
//       Public 48 kHz Mono Float32 virtual microphone visible to OpenAI Skydive,
//       Zoom, WeChat, System Settings -> Sound -> Input, etc.
//   - kObjectID_FeederDevice (UID: com.bd.linkshell.mic.feeder, IsHidden = 1):
//       Hidden 48 kHz Mono Float32 output device discovered only by UID from
//       LinkShell.app; never appears in Sound -> Output or Control Center.
//   - Both devices live inside coreaudiod and share the same mach_absolute_time
//     clock domain ('LSMC') and a lock-free SPSC Float32 ring buffer.

#include "LinkShellMicRingBuffer.hpp"

#include <CoreAudio/AudioHardware.h>
#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CoreFoundation.h>
#include <mach/mach_time.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <mutex>

namespace {

constexpr uint32_t kDriverProtocolVersion = 1;
constexpr Float64 kSampleRate = 48000.0;
constexpr UInt32 kChannels = 1;
constexpr UInt32 kZeroTimeStampPeriod = linkshell::LinkShellMicRingBuffer::kCapacity;
constexpr UInt32 kSafetyOffsetFrames = 64;
constexpr UInt32 kClockDomain = 0x4C534D43u;  // 'LSMC'
constexpr AudioObjectPropertySelector kLinkShellMicPropTelemetry = 0x6C736D73u;  // 'lsms'

constexpr Float32 kVolumeMinDb = -96.0f;
constexpr Float32 kVolumeMaxDb = 0.0f;

constexpr AudioObjectID kObjectID_Box = 2;
constexpr AudioObjectID kObjectID_InputDevice = 3;
constexpr AudioObjectID kObjectID_InputStream = 4;
constexpr AudioObjectID kObjectID_FeederDevice = 5;
constexpr AudioObjectID kObjectID_FeederStream = 6;
constexpr AudioObjectID kObjectID_InputVolume = 7;
constexpr AudioObjectID kObjectID_InputMute = 8;

constexpr const char* kBoxUID = "com.bd.linkshell.mic.box";
constexpr const char* kInputDeviceUID = "com.bd.linkshell.mic.input";
constexpr const char* kInputModelUID = "com.bd.linkshell.mic.input.model";
constexpr const char* kFeederDeviceUID = "com.bd.linkshell.mic.feeder";
constexpr const char* kFeederModelUID = "com.bd.linkshell.mic.feeder.model";

// Stable factory UUID matching Contents/Info.plist CFPlugInFactories.
// 7B3D2C10-5E6A-4D2B-9A47-9D2C4F81A201
static CFUUIDRef FactoryUUID() {
  return CFUUIDGetConstantUUIDWithBytes(
      kCFAllocatorSystemDefault,
      0x7B, 0x3D, 0x2C, 0x10,
      0x5E, 0x6A,
      0x4D, 0x2B,
      0x9A, 0x47,
      0x9D, 0x2C, 0x4F, 0x81, 0xA2, 0x01);
}

struct DriverState {
  std::mutex mu;
  std::atomic<ULONG> ref_count{1};
  AudioServerPlugInHostRef host = nullptr;

  double host_ticks_per_frame = 0.0;
  std::atomic<uint64_t> anchor_host_time{0};
  std::atomic<uint64_t> timestamp_seed{1};

  std::atomic<uint32_t> input_io_count{0};
  std::atomic<uint32_t> feeder_io_count{0};

  std::atomic<float> input_volume_scalar{1.0f};
  std::atomic<bool> input_muted{false};

  linkshell::LinkShellMicRingBuffer ring;

  void InitClock() {
    mach_timebase_info_data_t tb{};
    mach_timebase_info(&tb);
    const double ticks_per_sec =
        1.0e9 * static_cast<double>(tb.denom) / static_cast<double>(tb.numer ? tb.numer : 1);
    host_ticks_per_frame = ticks_per_sec / kSampleRate;
  }

  float EffectiveInputGain() const noexcept {
    if (input_muted.load(std::memory_order_relaxed)) return 0.0f;
    const float scalar = input_volume_scalar.load(std::memory_order_relaxed);
    if (scalar <= 0.0001f) return 0.0f;
    if (scalar >= 0.9999f) return 1.0f;
    const float db = kVolumeMinDb + scalar * (kVolumeMaxDb - kVolumeMinDb);
    return std::pow(10.0f, db / 20.0f);
  }
};

DriverState gState;

AudioStreamBasicDescription CanonicalFormat() {
  AudioStreamBasicDescription asbd{};
  asbd.mSampleRate = kSampleRate;
  asbd.mFormatID = kAudioFormatLinearPCM;
  asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked;
  asbd.mBytesPerPacket = sizeof(float) * kChannels;
  asbd.mFramesPerPacket = 1;
  asbd.mBytesPerFrame = sizeof(float) * kChannels;
  asbd.mChannelsPerFrame = kChannels;
  asbd.mBitsPerChannel = 32;
  return asbd;
}

AudioStreamRangedDescription CanonicalRangedFormat() {
  AudioStreamRangedDescription desc{};
  desc.mFormat = CanonicalFormat();
  desc.mSampleRateRange.mMinimum = kSampleRate;
  desc.mSampleRateRange.mMaximum = kSampleRate;
  return desc;
}

CFStringRef MakeCFString(const char* utf8) {
  return CFStringCreateWithCString(kCFAllocatorDefault, utf8, kCFStringEncodingUTF8);
}

CFDictionaryRef CreateTelemetryDictionary() {
  CFMutableDictionaryRef dict = CFDictionaryCreateMutable(
      kCFAllocatorDefault, 4, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  if (!dict) return nullptr;

  auto putInt = [dict](const char* key, int64_t val) {
    CFStringRef k = MakeCFString(key);
    CFNumberRef n = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt64Type, &val);
    if (k && n) CFDictionarySetValue(dict, k, n);
    if (k) CFRelease(k);
    if (n) CFRelease(n);
  };

  putInt("version", kDriverProtocolVersion);
  putInt("inputClients", gState.input_io_count.load(std::memory_order_relaxed));
  putInt("feederRunning", gState.feeder_io_count.load(std::memory_order_relaxed) > 0 ? 1 : 0);
  putInt("ringLevel", gState.ring.AvailableFrames());
  return dict;
}

template <typename T>
OSStatus WriteValue(UInt32 inDataSize, UInt32* outDataSize, void* outData, const T& value) {
  if (inDataSize < sizeof(T)) return kAudioHardwareBadPropertySizeError;
  std::memcpy(outData, &value, sizeof(T));
  *outDataSize = sizeof(T);
  return kAudioHardwareNoError;
}

template <typename T>
OSStatus WriteArray(UInt32 inDataSize, UInt32* outDataSize, void* outData, const T* items, size_t count) {
  const size_t max_items = inDataSize / sizeof(T);
  const size_t n = std::min(count, max_items);
  if (n > 0) std::memcpy(outData, items, n * sizeof(T));
  *outDataSize = static_cast<UInt32>(n * sizeof(T));
  return kAudioHardwareNoError;
}

OSStatus WriteCFString(UInt32 inDataSize, UInt32* outDataSize, void* outData, const char* utf8) {
  if (inDataSize < sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError;
  CFStringRef str = MakeCFString(utf8);
  if (!str) return kAudioHardwareUnspecifiedError;
  std::memcpy(outData, &str, sizeof(CFStringRef));
  *outDataSize = sizeof(CFStringRef);
  return kAudioHardwareNoError;
}

bool MatchesInputScope(AudioObjectPropertyScope scope) {
  return scope == kAudioObjectPropertyScopeGlobal || scope == kAudioObjectPropertyScopeInput;
}

bool MatchesOutputScope(AudioObjectPropertyScope scope) {
  return scope == kAudioObjectPropertyScopeGlobal || scope == kAudioObjectPropertyScopeOutput;
}

// Forward declaration for COM vtable.
extern AudioServerPlugInDriverInterface gDriverInterface;
AudioServerPlugInDriverInterface* gDriverInterfacePtr = &gDriverInterface;

// ── IUnknown ────────────────────────────────────────────────────────────────

HRESULT LinkShell_QueryInterface(void* inDriver, REFIID inUUID, LPVOID* outInterface) {
  if (!outInterface) return E_POINTER;
  CFUUIDRef requested = CFUUIDCreateFromUUIDBytes(kCFAllocatorDefault, inUUID);
  const bool ok =
      CFEqual(requested, IUnknownUUID) || CFEqual(requested, kAudioServerPlugInDriverInterfaceUUID);
  CFRelease(requested);
  if (ok) {
    gState.ref_count.fetch_add(1, std::memory_order_relaxed);
    *outInterface = inDriver;
    return S_OK;
  }
  *outInterface = nullptr;
  return E_NOINTERFACE;
}

ULONG LinkShell_AddRef(void*) {
  return gState.ref_count.fetch_add(1, std::memory_order_relaxed) + 1;
}

ULONG LinkShell_Release(void*) {
  ULONG prev = gState.ref_count.load(std::memory_order_relaxed);
  while (prev > 1 && !gState.ref_count.compare_exchange_weak(prev, prev - 1, std::memory_order_relaxed)) {}
  return prev > 1 ? prev - 1 : 1;
}

// ── Lifecycle & Device Management ───────────────────────────────────────────

OSStatus LinkShell_Initialize(AudioServerPlugInDriverRef, AudioServerPlugInHostRef inHost) {
  std::lock_guard<std::mutex> lk(gState.mu);
  gState.host = inHost;
  gState.InitClock();
  gState.ring.Reset();
  return kAudioHardwareNoError;
}

OSStatus LinkShell_CreateDevice(
    AudioServerPlugInDriverRef, CFDictionaryRef, const AudioServerPlugInClientInfo*, AudioObjectID*) {
  return kAudioHardwareUnsupportedOperationError;
}

OSStatus LinkShell_DestroyDevice(AudioServerPlugInDriverRef, AudioObjectID) {
  return kAudioHardwareUnsupportedOperationError;
}

OSStatus LinkShell_AddDeviceClient(AudioServerPlugInDriverRef, AudioObjectID, const AudioServerPlugInClientInfo*) {
  return kAudioHardwareNoError;
}

OSStatus LinkShell_RemoveDeviceClient(AudioServerPlugInDriverRef, AudioObjectID, const AudioServerPlugInClientInfo*) {
  return kAudioHardwareNoError;
}

OSStatus LinkShell_PerformDeviceConfigurationChange(
    AudioServerPlugInDriverRef, AudioObjectID, UInt64, void*) {
  return kAudioHardwareNoError;
}

OSStatus LinkShell_AbortDeviceConfigurationChange(
    AudioServerPlugInDriverRef, AudioObjectID, UInt64, void*) {
  return kAudioHardwareNoError;
}

// ── Property Dispatch Helpers ───────────────────────────────────────────────

Boolean HasPlugInProperty(const AudioObjectPropertyAddress* addr) {
  if (addr->mScope != kAudioObjectPropertyScopeGlobal) return false;
  switch (addr->mSelector) {
    case kAudioObjectPropertyBaseClass:
    case kAudioObjectPropertyClass:
    case kAudioObjectPropertyOwner:
    case kAudioObjectPropertyManufacturer:
    case kAudioObjectPropertyOwnedObjects:
    case kAudioPlugInPropertyBoxList:
    case kAudioPlugInPropertyTranslateUIDToBox:
    case kAudioPlugInPropertyDeviceList:
    case kAudioPlugInPropertyTranslateUIDToDevice:
    case kAudioPlugInPropertyResourceBundle:
    case kAudioObjectPropertyCustomPropertyInfoList:
    case kLinkShellMicPropTelemetry:
      return true;
    default:
      return false;
  }
}

Boolean HasBoxProperty(const AudioObjectPropertyAddress* addr) {
  if (addr->mScope != kAudioObjectPropertyScopeGlobal) return false;
  switch (addr->mSelector) {
    case kAudioObjectPropertyBaseClass:
    case kAudioObjectPropertyClass:
    case kAudioObjectPropertyOwner:
    case kAudioObjectPropertyName:
    case kAudioObjectPropertyManufacturer:
    case kAudioObjectPropertyOwnedObjects:
    case kAudioBoxPropertyBoxUID:
    case kAudioBoxPropertyTransportType:
    case kAudioBoxPropertyHasAudio:
    case kAudioBoxPropertyHasVideo:
    case kAudioBoxPropertyHasMIDI:
    case kAudioBoxPropertyIsProtected:
    case kAudioBoxPropertyAcquired:
    case kAudioBoxPropertyAcquisitionFailed:
    case kAudioBoxPropertyDeviceList:
      return true;
    default:
      return false;
  }
}

Boolean HasDeviceProperty(AudioObjectID obj, const AudioObjectPropertyAddress* addr) {
  const bool isInput = (obj == kObjectID_InputDevice);
  switch (addr->mSelector) {
    case kAudioObjectPropertyBaseClass:
    case kAudioObjectPropertyClass:
    case kAudioObjectPropertyOwner:
    case kAudioObjectPropertyName:
    case kAudioObjectPropertyManufacturer:
    case kAudioObjectPropertyOwnedObjects:
    case kAudioDevicePropertyDeviceUID:
    case kAudioDevicePropertyModelUID:
    case kAudioDevicePropertyTransportType:
    case kAudioDevicePropertyRelatedDevices:
    case kAudioDevicePropertyClockDomain:
    case kAudioDevicePropertyClockIsStable:
    case kAudioDevicePropertyClockAlgorithm:
    case kAudioDevicePropertyDeviceIsAlive:
    case kAudioDevicePropertyDeviceIsRunning:
    case kAudioDevicePropertyDeviceCanBeDefaultDevice:
    case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
    case kAudioDevicePropertyLatency:
    case kAudioDevicePropertyStreams:
    case kAudioObjectPropertyControlList:
    case kAudioDevicePropertySafetyOffset:
    case kAudioDevicePropertyNominalSampleRate:
    case kAudioDevicePropertyAvailableNominalSampleRates:
    case kAudioDevicePropertyIsHidden:
    case kAudioDevicePropertyZeroTimeStampPeriod:
    case kAudioDevicePropertyStreamConfiguration:
      return true;
    case kAudioDevicePropertyPreferredChannelsForStereo:
    case kAudioDevicePropertyPreferredChannelLayout:
      return isInput ? MatchesInputScope(addr->mScope) : MatchesOutputScope(addr->mScope);
    case kAudioObjectPropertyCustomPropertyInfoList:
    case kLinkShellMicPropTelemetry:
      return isInput && addr->mScope == kAudioObjectPropertyScopeGlobal;
    default:
      return false;
  }
}

Boolean HasStreamProperty(const AudioObjectPropertyAddress* addr) {
  switch (addr->mSelector) {
    case kAudioObjectPropertyBaseClass:
    case kAudioObjectPropertyClass:
    case kAudioObjectPropertyOwner:
    case kAudioObjectPropertyName:
    case kAudioStreamPropertyIsActive:
    case kAudioStreamPropertyDirection:
    case kAudioStreamPropertyTerminalType:
    case kAudioStreamPropertyStartingChannel:
    case kAudioStreamPropertyLatency:
    case kAudioStreamPropertyVirtualFormat:
    case kAudioStreamPropertyAvailableVirtualFormats:
    case kAudioStreamPropertyPhysicalFormat:
    case kAudioStreamPropertyAvailablePhysicalFormats:
      return true;
    default:
      return false;
  }
}

Boolean HasControlProperty(AudioObjectID obj, const AudioObjectPropertyAddress* addr) {
  switch (addr->mSelector) {
    case kAudioObjectPropertyBaseClass:
    case kAudioObjectPropertyClass:
    case kAudioObjectPropertyOwner:
    case kAudioControlPropertyScope:
    case kAudioControlPropertyElement:
      return true;
    case kAudioLevelControlPropertyScalarValue:
    case kAudioLevelControlPropertyDecibelValue:
    case kAudioLevelControlPropertyDecibelRange:
    case kAudioLevelControlPropertyConvertScalarToDecibels:
    case kAudioLevelControlPropertyConvertDecibelsToScalar:
      return obj == kObjectID_InputVolume;
    case kAudioBooleanControlPropertyValue:
      return obj == kObjectID_InputMute;
    default:
      return false;
  }
}

Boolean LinkShell_HasProperty(
    AudioServerPlugInDriverRef,
    AudioObjectID inObjectID,
    pid_t,
    const AudioObjectPropertyAddress* inAddress) {
  if (!inAddress) return false;
  switch (inObjectID) {
    case kAudioObjectPlugInObject: return HasPlugInProperty(inAddress);
    case kObjectID_Box: return HasBoxProperty(inAddress);
    case kObjectID_InputDevice:
    case kObjectID_FeederDevice: return HasDeviceProperty(inObjectID, inAddress);
    case kObjectID_InputStream:
    case kObjectID_FeederStream: return HasStreamProperty(inAddress);
    case kObjectID_InputVolume:
    case kObjectID_InputMute: return HasControlProperty(inObjectID, inAddress);
    default: return false;
  }
}

OSStatus LinkShell_IsPropertySettable(
    AudioServerPlugInDriverRef,
    AudioObjectID inObjectID,
    pid_t,
    const AudioObjectPropertyAddress* inAddress,
    Boolean* outIsSettable) {
  if (!inAddress || !outIsSettable) return kAudioHardwareIllegalOperationError;
  *outIsSettable = false;

  if (inObjectID == kObjectID_Box && inAddress->mSelector == kAudioBoxPropertyAcquired) {
    *outIsSettable = true;
    return kAudioHardwareNoError;
  }
  if ((inObjectID == kObjectID_InputDevice || inObjectID == kObjectID_FeederDevice) &&
      inAddress->mSelector == kAudioDevicePropertyNominalSampleRate) {
    *outIsSettable = true;
    return kAudioHardwareNoError;
  }
  if ((inObjectID == kObjectID_InputStream || inObjectID == kObjectID_FeederStream) &&
      (inAddress->mSelector == kAudioStreamPropertyVirtualFormat ||
       inAddress->mSelector == kAudioStreamPropertyPhysicalFormat)) {
    *outIsSettable = true;
    return kAudioHardwareNoError;
  }
  if (inObjectID == kObjectID_InputVolume &&
      (inAddress->mSelector == kAudioLevelControlPropertyScalarValue ||
       inAddress->mSelector == kAudioLevelControlPropertyDecibelValue)) {
    *outIsSettable = true;
    return kAudioHardwareNoError;
  }
  if (inObjectID == kObjectID_InputMute &&
      inAddress->mSelector == kAudioBooleanControlPropertyValue) {
    *outIsSettable = true;
    return kAudioHardwareNoError;
  }
  return kAudioHardwareNoError;
}

OSStatus LinkShell_GetPropertyDataSize(
    AudioServerPlugInDriverRef,
    AudioObjectID inObjectID,
    pid_t,
    const AudioObjectPropertyAddress* inAddress,
    UInt32,
    const void*,
    UInt32* outDataSize) {
  if (!inAddress || !outDataSize) return kAudioHardwareIllegalOperationError;

  // ── PlugIn ──
  if (inObjectID == kAudioObjectPlugInObject) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
      case kAudioObjectPropertyClass:
      case kAudioObjectPropertyOwner:
        *outDataSize = sizeof(AudioClassID);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyManufacturer:
      case kAudioPlugInPropertyResourceBundle:
        *outDataSize = sizeof(CFStringRef);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyOwnedObjects:
        *outDataSize = 3 * sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      case kAudioPlugInPropertyBoxList:
        *outDataSize = sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      case kAudioPlugInPropertyDeviceList:
        *outDataSize = 2 * sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      case kAudioPlugInPropertyTranslateUIDToBox:
      case kAudioPlugInPropertyTranslateUIDToDevice:
        *outDataSize = sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyCustomPropertyInfoList:
        *outDataSize = sizeof(AudioServerPlugInCustomPropertyInfo);
        return kAudioHardwareNoError;
      case kLinkShellMicPropTelemetry:
        *outDataSize = sizeof(CFDictionaryRef);
        return kAudioHardwareNoError;
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Box ──
  if (inObjectID == kObjectID_Box) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
      case kAudioObjectPropertyClass:
      case kAudioObjectPropertyOwner:
      case kAudioBoxPropertyTransportType:
      case kAudioBoxPropertyHasAudio:
      case kAudioBoxPropertyHasVideo:
      case kAudioBoxPropertyHasMIDI:
      case kAudioBoxPropertyIsProtected:
      case kAudioBoxPropertyAcquired:
      case kAudioBoxPropertyAcquisitionFailed:
        *outDataSize = sizeof(UInt32);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyName:
      case kAudioObjectPropertyManufacturer:
      case kAudioBoxPropertyBoxUID:
        *outDataSize = sizeof(CFStringRef);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyOwnedObjects:
        *outDataSize = 0;
        return kAudioHardwareNoError;
      case kAudioBoxPropertyDeviceList:
        *outDataSize = 2 * sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Devices ──
  if (inObjectID == kObjectID_InputDevice || inObjectID == kObjectID_FeederDevice) {
    const bool isInput = (inObjectID == kObjectID_InputDevice);
    const bool hasStreamInScope =
        isInput ? MatchesInputScope(inAddress->mScope) : MatchesOutputScope(inAddress->mScope);

    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
      case kAudioObjectPropertyClass:
      case kAudioObjectPropertyOwner:
      case kAudioDevicePropertyTransportType:
      case kAudioDevicePropertyClockDomain:
      case kAudioDevicePropertyClockIsStable:
      case kAudioDevicePropertyClockAlgorithm:
      case kAudioDevicePropertyDeviceIsAlive:
      case kAudioDevicePropertyDeviceIsRunning:
      case kAudioDevicePropertyDeviceCanBeDefaultDevice:
      case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
      case kAudioDevicePropertyLatency:
      case kAudioDevicePropertySafetyOffset:
      case kAudioDevicePropertyIsHidden:
      case kAudioDevicePropertyZeroTimeStampPeriod:
        *outDataSize = sizeof(UInt32);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyName:
      case kAudioObjectPropertyManufacturer:
      case kAudioDevicePropertyDeviceUID:
      case kAudioDevicePropertyModelUID:
        *outDataSize = sizeof(CFStringRef);
        return kAudioHardwareNoError;
      case kAudioDevicePropertyRelatedDevices:
        *outDataSize = sizeof(AudioObjectID);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyOwnedObjects:
        if (isInput) {
          *outDataSize = MatchesInputScope(inAddress->mScope) ? (3 * sizeof(AudioObjectID)) : 0;
        } else {
          *outDataSize = MatchesOutputScope(inAddress->mScope) ? sizeof(AudioObjectID) : 0;
        }
        return kAudioHardwareNoError;
      case kAudioDevicePropertyStreams:
        *outDataSize = hasStreamInScope ? sizeof(AudioObjectID) : 0;
        return kAudioHardwareNoError;
      case kAudioObjectPropertyControlList:
        *outDataSize = (isInput && MatchesInputScope(inAddress->mScope)) ? (2 * sizeof(AudioObjectID)) : 0;
        return kAudioHardwareNoError;
      case kAudioDevicePropertyStreamConfiguration: {
        const bool match =
            isInput ? (inAddress->mScope == kAudioObjectPropertyScopeInput)
                    : (inAddress->mScope == kAudioObjectPropertyScopeOutput);
        *outDataSize = match ? static_cast<UInt32>(offsetof(AudioBufferList, mBuffers[1]))
                             : static_cast<UInt32>(offsetof(AudioBufferList, mBuffers[0]));
        return kAudioHardwareNoError;
      }
      case kAudioDevicePropertyNominalSampleRate:
        *outDataSize = sizeof(Float64);
        return kAudioHardwareNoError;
      case kAudioDevicePropertyAvailableNominalSampleRates:
        *outDataSize = sizeof(AudioValueRange);
        return kAudioHardwareNoError;
      case kAudioDevicePropertyPreferredChannelsForStereo:
        *outDataSize = 2 * sizeof(UInt32);
        return kAudioHardwareNoError;
      case kAudioDevicePropertyPreferredChannelLayout:
        *outDataSize = static_cast<UInt32>(offsetof(AudioChannelLayout, mChannelDescriptions[0]));
        return kAudioHardwareNoError;
      case kAudioObjectPropertyCustomPropertyInfoList:
        *outDataSize = isInput ? sizeof(AudioServerPlugInCustomPropertyInfo) : 0;
        return kAudioHardwareNoError;
      case kLinkShellMicPropTelemetry:
        if (!isInput) return kAudioHardwareUnknownPropertyError;
        *outDataSize = sizeof(CFDictionaryRef);
        return kAudioHardwareNoError;
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Streams ──
  if (inObjectID == kObjectID_InputStream || inObjectID == kObjectID_FeederStream) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
      case kAudioObjectPropertyClass:
      case kAudioObjectPropertyOwner:
      case kAudioStreamPropertyIsActive:
      case kAudioStreamPropertyDirection:
      case kAudioStreamPropertyTerminalType:
      case kAudioStreamPropertyStartingChannel:
      case kAudioStreamPropertyLatency:
        *outDataSize = sizeof(UInt32);
        return kAudioHardwareNoError;
      case kAudioObjectPropertyName:
        *outDataSize = sizeof(CFStringRef);
        return kAudioHardwareNoError;
      case kAudioStreamPropertyVirtualFormat:
      case kAudioStreamPropertyPhysicalFormat:
        *outDataSize = sizeof(AudioStreamBasicDescription);
        return kAudioHardwareNoError;
      case kAudioStreamPropertyAvailableVirtualFormats:
      case kAudioStreamPropertyAvailablePhysicalFormats:
        *outDataSize = sizeof(AudioStreamRangedDescription);
        return kAudioHardwareNoError;
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Controls ──
  if (inObjectID == kObjectID_InputVolume || inObjectID == kObjectID_InputMute) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
      case kAudioObjectPropertyClass:
      case kAudioObjectPropertyOwner:
      case kAudioControlPropertyScope:
      case kAudioControlPropertyElement:
      case kAudioBooleanControlPropertyValue:
        *outDataSize = sizeof(UInt32);
        return kAudioHardwareNoError;
      case kAudioLevelControlPropertyScalarValue:
      case kAudioLevelControlPropertyDecibelValue:
      case kAudioLevelControlPropertyConvertScalarToDecibels:
      case kAudioLevelControlPropertyConvertDecibelsToScalar:
        *outDataSize = sizeof(Float32);
        return kAudioHardwareNoError;
      case kAudioLevelControlPropertyDecibelRange:
        *outDataSize = sizeof(AudioValueRange);
        return kAudioHardwareNoError;
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  return kAudioHardwareBadObjectError;
}

OSStatus LinkShell_GetPropertyData(
    AudioServerPlugInDriverRef,
    AudioObjectID inObjectID,
    pid_t,
    const AudioObjectPropertyAddress* inAddress,
    UInt32 inQualifierDataSize,
    const void* inQualifierData,
    UInt32 inDataSize,
    UInt32* outDataSize,
    void* outData) {
  if (!inAddress || !outDataSize || (!outData && inDataSize > 0)) {
    return kAudioHardwareIllegalOperationError;
  }

  // ── PlugIn ──
  if (inObjectID == kAudioObjectPlugInObject) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioObjectClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioPlugInClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, kAudioObjectUnknown);
      case kAudioObjectPropertyManufacturer:
        return WriteCFString(inDataSize, outDataSize, outData, "LinkShell");
      case kAudioPlugInPropertyResourceBundle:
        return WriteCFString(inDataSize, outDataSize, outData, "");
      case kAudioObjectPropertyOwnedObjects: {
        const AudioObjectID ids[3] = {kObjectID_Box, kObjectID_InputDevice, kObjectID_FeederDevice};
        return WriteArray(inDataSize, outDataSize, outData, ids, 3);
      }
      case kAudioPlugInPropertyBoxList: {
        const AudioObjectID ids[1] = {kObjectID_Box};
        return WriteArray(inDataSize, outDataSize, outData, ids, 1);
      }
      case kAudioPlugInPropertyDeviceList: {
        const AudioObjectID ids[2] = {kObjectID_InputDevice, kObjectID_FeederDevice};
        return WriteArray(inDataSize, outDataSize, outData, ids, 2);
      }
      case kAudioPlugInPropertyTranslateUIDToBox: {
        AudioObjectID found = kAudioObjectUnknown;
        if (inQualifierDataSize >= sizeof(CFStringRef) && inQualifierData) {
          CFTypeRef rawUid = nullptr;
          std::memcpy(&rawUid, inQualifierData, sizeof(CFTypeRef));
          if (rawUid && CFGetTypeID(rawUid) == CFStringGetTypeID()) {
            CFStringRef uid = static_cast<CFStringRef>(rawUid);
            CFStringRef boxUid = MakeCFString(kBoxUID);
            if (boxUid) {
              if (CFStringCompare(uid, boxUid, 0) == kCFCompareEqualTo) found = kObjectID_Box;
              CFRelease(boxUid);
            }
          }
        }
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, found);
      }
      case kAudioPlugInPropertyTranslateUIDToDevice: {
        AudioObjectID found = kAudioObjectUnknown;
        if (inQualifierDataSize >= sizeof(CFStringRef) && inQualifierData) {
          CFTypeRef rawUid = nullptr;
          std::memcpy(&rawUid, inQualifierData, sizeof(CFTypeRef));
          if (rawUid && CFGetTypeID(rawUid) == CFStringGetTypeID()) {
            CFStringRef uid = static_cast<CFStringRef>(rawUid);
            CFStringRef inUid = MakeCFString(kInputDeviceUID);
            CFStringRef fdUid = MakeCFString(kFeederDeviceUID);
            if (inUid && CFStringCompare(uid, inUid, 0) == kCFCompareEqualTo) {
              found = kObjectID_InputDevice;
            } else if (fdUid && CFStringCompare(uid, fdUid, 0) == kCFCompareEqualTo) {
              found = kObjectID_FeederDevice;
            }
            if (inUid) CFRelease(inUid);
            if (fdUid) CFRelease(fdUid);
          }
        }
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, found);
      }
      case kAudioObjectPropertyCustomPropertyInfoList: {
        AudioServerPlugInCustomPropertyInfo info{};
        info.mSelector = kLinkShellMicPropTelemetry;
        info.mPropertyDataType = kAudioServerPlugInCustomPropertyDataTypeCFPropertyList;
        info.mQualifierDataType = kAudioServerPlugInCustomPropertyDataTypeNone;
        return WriteValue(inDataSize, outDataSize, outData, info);
      }
      case kLinkShellMicPropTelemetry: {
        if (inDataSize < sizeof(CFDictionaryRef)) return kAudioHardwareBadPropertySizeError;
        CFDictionaryRef dict = CreateTelemetryDictionary();
        if (!dict) return kAudioHardwareUnspecifiedError;
        std::memcpy(outData, &dict, sizeof(CFDictionaryRef));
        *outDataSize = sizeof(CFDictionaryRef);
        return kAudioHardwareNoError;
      }
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Box ──
  if (inObjectID == kObjectID_Box) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioObjectClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioBoxClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, kAudioObjectPlugInObject);
      case kAudioObjectPropertyName:
        return WriteCFString(inDataSize, outDataSize, outData, "LinkShell Audio");
      case kAudioObjectPropertyManufacturer:
        return WriteCFString(inDataSize, outDataSize, outData, "LinkShell");
      case kAudioBoxPropertyBoxUID:
        return WriteCFString(inDataSize, outDataSize, outData, kBoxUID);
      case kAudioBoxPropertyTransportType:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kAudioDeviceTransportTypeVirtual);
      case kAudioBoxPropertyHasAudio:
      case kAudioBoxPropertyAcquired:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 1);
      case kAudioBoxPropertyHasVideo:
      case kAudioBoxPropertyHasMIDI:
      case kAudioBoxPropertyIsProtected:
      case kAudioBoxPropertyAcquisitionFailed:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 0);
      case kAudioObjectPropertyOwnedObjects:
        *outDataSize = 0;
        return kAudioHardwareNoError;
      case kAudioBoxPropertyDeviceList: {
        const AudioObjectID ids[2] = {kObjectID_InputDevice, kObjectID_FeederDevice};
        return WriteArray(inDataSize, outDataSize, outData, ids, 2);
      }
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Devices ──
  if (inObjectID == kObjectID_InputDevice || inObjectID == kObjectID_FeederDevice) {
    const bool isInput = (inObjectID == kObjectID_InputDevice);
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioObjectClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioDeviceClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, kAudioObjectPlugInObject);
      case kAudioObjectPropertyName:
        return WriteCFString(
            inDataSize, outDataSize, outData, isInput ? "LinkShell Microphone" : "LinkShell Mic Feeder");
      case kAudioObjectPropertyManufacturer:
        return WriteCFString(inDataSize, outDataSize, outData, "LinkShell");
      case kAudioDevicePropertyDeviceUID:
        return WriteCFString(
            inDataSize, outDataSize, outData, isInput ? kInputDeviceUID : kFeederDeviceUID);
      case kAudioDevicePropertyModelUID:
        return WriteCFString(
            inDataSize, outDataSize, outData, isInput ? kInputModelUID : kFeederModelUID);
      case kAudioDevicePropertyTransportType:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kAudioDeviceTransportTypeVirtual);
      case kAudioDevicePropertyRelatedDevices:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, inObjectID);
      case kAudioDevicePropertyClockDomain:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kClockDomain);
      case kAudioDevicePropertyClockIsStable:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 1);
      case kAudioDevicePropertyClockAlgorithm:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kAudioDeviceClockAlgorithmSimpleIIR);
      case kAudioDevicePropertyDeviceIsAlive:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 1);
      case kAudioDevicePropertyDeviceIsRunning: {
        const UInt32 running = isInput
            ? (gState.input_io_count.load(std::memory_order_relaxed) > 0 ? 1u : 0u)
            : (gState.feeder_io_count.load(std::memory_order_relaxed) > 0 ? 1u : 0u);
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, running);
      }
      case kAudioDevicePropertyDeviceCanBeDefaultDevice: {
        const UInt32 canDefault =
            (isInput && MatchesInputScope(inAddress->mScope)) ? 1u : 0u;
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, canDefault);
      }
      case kAudioDevicePropertyDeviceCanBeDefaultSystemDevice:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 0);
      case kAudioDevicePropertyIsHidden:
        // Public microphone (0), hidden private feeder output (1).
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, isInput ? 0u : 1u);
      case kAudioDevicePropertyLatency:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 0);
      case kAudioDevicePropertySafetyOffset:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kSafetyOffsetFrames);
      case kAudioDevicePropertyZeroTimeStampPeriod:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, kZeroTimeStampPeriod);
      case kAudioDevicePropertyNominalSampleRate:
        return WriteValue<Float64>(inDataSize, outDataSize, outData, kSampleRate);
      case kAudioDevicePropertyAvailableNominalSampleRates: {
        AudioValueRange range{kSampleRate, kSampleRate};
        return WriteValue(inDataSize, outDataSize, outData, range);
      }
      case kAudioObjectPropertyOwnedObjects: {
        if (isInput) {
          if (!MatchesInputScope(inAddress->mScope)) {
            *outDataSize = 0;
            return kAudioHardwareNoError;
          }
          const AudioObjectID ids[3] = {kObjectID_InputStream, kObjectID_InputVolume, kObjectID_InputMute};
          return WriteArray(inDataSize, outDataSize, outData, ids, 3);
        }
        if (!MatchesOutputScope(inAddress->mScope)) {
          *outDataSize = 0;
          return kAudioHardwareNoError;
        }
        const AudioObjectID ids[1] = {kObjectID_FeederStream};
        return WriteArray(inDataSize, outDataSize, outData, ids, 1);
      }
      case kAudioDevicePropertyStreams: {
        const bool match =
            isInput ? MatchesInputScope(inAddress->mScope) : MatchesOutputScope(inAddress->mScope);
        if (!match) {
          *outDataSize = 0;
          return kAudioHardwareNoError;
        }
        const AudioObjectID streamId = isInput ? kObjectID_InputStream : kObjectID_FeederStream;
        return WriteArray(inDataSize, outDataSize, outData, &streamId, 1);
      }
      case kAudioObjectPropertyControlList: {
        if (!isInput || !MatchesInputScope(inAddress->mScope)) {
          *outDataSize = 0;
          return kAudioHardwareNoError;
        }
        const AudioObjectID ids[2] = {kObjectID_InputVolume, kObjectID_InputMute};
        return WriteArray(inDataSize, outDataSize, outData, ids, 2);
      }
      case kAudioDevicePropertyStreamConfiguration: {
        const bool match =
            isInput ? (inAddress->mScope == kAudioObjectPropertyScopeInput)
                    : (inAddress->mScope == kAudioObjectPropertyScopeOutput);
        if (!match) {
          const UInt32 needed = static_cast<UInt32>(offsetof(AudioBufferList, mBuffers[0]));
          if (inDataSize < needed) return kAudioHardwareBadPropertySizeError;
          auto* abl = reinterpret_cast<AudioBufferList*>(outData);
          abl->mNumberBuffers = 0;
          *outDataSize = needed;
          return kAudioHardwareNoError;
        }
        const UInt32 needed = static_cast<UInt32>(offsetof(AudioBufferList, mBuffers[1]));
        if (inDataSize < needed) return kAudioHardwareBadPropertySizeError;
        auto* abl = reinterpret_cast<AudioBufferList*>(outData);
        abl->mNumberBuffers = 1;
        abl->mBuffers[0].mNumberChannels = kChannels;
        abl->mBuffers[0].mDataByteSize = 0;
        abl->mBuffers[0].mData = nullptr;
        *outDataSize = needed;
        return kAudioHardwareNoError;
      }
      case kAudioDevicePropertyPreferredChannelsForStereo: {
        const UInt32 ch[2] = {1, 1};
        return WriteArray(inDataSize, outDataSize, outData, ch, 2);
      }
      case kAudioDevicePropertyPreferredChannelLayout: {
        const UInt32 needed = static_cast<UInt32>(offsetof(AudioChannelLayout, mChannelDescriptions[0]));
        if (inDataSize < needed) return kAudioHardwareBadPropertySizeError;
        auto* layout = reinterpret_cast<AudioChannelLayout*>(outData);
        layout->mChannelLayoutTag = kAudioChannelLayoutTag_Mono;
        layout->mChannelBitmap = 0;
        layout->mNumberChannelDescriptions = 0;
        *outDataSize = needed;
        return kAudioHardwareNoError;
      }
      case kAudioObjectPropertyCustomPropertyInfoList: {
        if (!isInput) {
          *outDataSize = 0;
          return kAudioHardwareNoError;
        }
        AudioServerPlugInCustomPropertyInfo info{};
        info.mSelector = kLinkShellMicPropTelemetry;
        info.mPropertyDataType = kAudioServerPlugInCustomPropertyDataTypeCFPropertyList;
        info.mQualifierDataType = kAudioServerPlugInCustomPropertyDataTypeNone;
        return WriteValue(inDataSize, outDataSize, outData, info);
      }
      case kLinkShellMicPropTelemetry: {
        if (!isInput) return kAudioHardwareUnknownPropertyError;
        if (inDataSize < sizeof(CFDictionaryRef)) return kAudioHardwareBadPropertySizeError;
        CFDictionaryRef dict = CreateTelemetryDictionary();
        if (!dict) return kAudioHardwareUnspecifiedError;
        std::memcpy(outData, &dict, sizeof(CFDictionaryRef));
        *outDataSize = sizeof(CFDictionaryRef);
        return kAudioHardwareNoError;
      }
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Streams ──
  if (inObjectID == kObjectID_InputStream || inObjectID == kObjectID_FeederStream) {
    const bool isInput = (inObjectID == kObjectID_InputStream);
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioObjectClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioStreamClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(
            inDataSize, outDataSize, outData, isInput ? kObjectID_InputDevice : kObjectID_FeederDevice);
      case kAudioObjectPropertyName:
        return WriteCFString(
            inDataSize, outDataSize, outData, isInput ? "LinkShell Mic Input" : "LinkShell Mic Feeder Output");
      case kAudioStreamPropertyIsActive:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 1);
      case kAudioStreamPropertyDirection:
        // CoreAudio convention: 1 = input, 0 = output.
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, isInput ? 1u : 0u);
      case kAudioStreamPropertyTerminalType:
        return WriteValue<UInt32>(
            inDataSize, outDataSize, outData, isInput ? kAudioStreamTerminalTypeMicrophone : kAudioStreamTerminalTypeUnknown);
      case kAudioStreamPropertyStartingChannel:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 1);
      case kAudioStreamPropertyLatency:
        return WriteValue<UInt32>(inDataSize, outDataSize, outData, 0);
      case kAudioStreamPropertyVirtualFormat:
      case kAudioStreamPropertyPhysicalFormat:
        return WriteValue(inDataSize, outDataSize, outData, CanonicalFormat());
      case kAudioStreamPropertyAvailableVirtualFormats:
      case kAudioStreamPropertyAvailablePhysicalFormats:
        return WriteValue(inDataSize, outDataSize, outData, CanonicalRangedFormat());
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Volume Control ──
  if (inObjectID == kObjectID_InputVolume) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioLevelControlClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioVolumeControlClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, kObjectID_InputDevice);
      case kAudioControlPropertyScope:
        return WriteValue<AudioObjectPropertyScope>(inDataSize, outDataSize, outData, kAudioObjectPropertyScopeInput);
      case kAudioControlPropertyElement:
        return WriteValue<AudioObjectPropertyElement>(inDataSize, outDataSize, outData, kAudioObjectPropertyElementMain);
      case kAudioLevelControlPropertyScalarValue:
        return WriteValue<Float32>(
            inDataSize, outDataSize, outData, gState.input_volume_scalar.load(std::memory_order_relaxed));
      case kAudioLevelControlPropertyDecibelValue: {
        const float s = gState.input_volume_scalar.load(std::memory_order_relaxed);
        const Float32 db = kVolumeMinDb + s * (kVolumeMaxDb - kVolumeMinDb);
        return WriteValue<Float32>(inDataSize, outDataSize, outData, db);
      }
      case kAudioLevelControlPropertyDecibelRange: {
        AudioValueRange range{kVolumeMinDb, kVolumeMaxDb};
        return WriteValue(inDataSize, outDataSize, outData, range);
      }
      case kAudioLevelControlPropertyConvertScalarToDecibels: {
        if (inDataSize < sizeof(Float32)) return kAudioHardwareBadPropertySizeError;
        float s = std::clamp(*reinterpret_cast<Float32*>(outData), 0.0f, 1.0f);
        *reinterpret_cast<Float32*>(outData) = kVolumeMinDb + s * (kVolumeMaxDb - kVolumeMinDb);
        *outDataSize = sizeof(Float32);
        return kAudioHardwareNoError;
      }
      case kAudioLevelControlPropertyConvertDecibelsToScalar: {
        if (inDataSize < sizeof(Float32)) return kAudioHardwareBadPropertySizeError;
        float db = std::clamp(*reinterpret_cast<Float32*>(outData), kVolumeMinDb, kVolumeMaxDb);
        *reinterpret_cast<Float32*>(outData) = (db - kVolumeMinDb) / (kVolumeMaxDb - kVolumeMinDb);
        *outDataSize = sizeof(Float32);
        return kAudioHardwareNoError;
      }
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  // ── Mute Control ──
  if (inObjectID == kObjectID_InputMute) {
    switch (inAddress->mSelector) {
      case kAudioObjectPropertyBaseClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioBooleanControlClassID);
      case kAudioObjectPropertyClass:
        return WriteValue<AudioClassID>(inDataSize, outDataSize, outData, kAudioMuteControlClassID);
      case kAudioObjectPropertyOwner:
        return WriteValue<AudioObjectID>(inDataSize, outDataSize, outData, kObjectID_InputDevice);
      case kAudioControlPropertyScope:
        return WriteValue<AudioObjectPropertyScope>(inDataSize, outDataSize, outData, kAudioObjectPropertyScopeInput);
      case kAudioControlPropertyElement:
        return WriteValue<AudioObjectPropertyElement>(inDataSize, outDataSize, outData, kAudioObjectPropertyElementMain);
      case kAudioBooleanControlPropertyValue:
        return WriteValue<UInt32>(
            inDataSize, outDataSize, outData, gState.input_muted.load(std::memory_order_relaxed) ? 1u : 0u);
      default:
        return kAudioHardwareUnknownPropertyError;
    }
  }

  return kAudioHardwareBadObjectError;
}

OSStatus LinkShell_SetPropertyData(
    AudioServerPlugInDriverRef,
    AudioObjectID inObjectID,
    pid_t,
    const AudioObjectPropertyAddress* inAddress,
    UInt32,
    const void*,
    UInt32 inDataSize,
    const void* inData) {
  if (!inAddress || !inData) return kAudioHardwareIllegalOperationError;

  if (inObjectID == kObjectID_Box && inAddress->mSelector == kAudioBoxPropertyAcquired) {
    return kAudioHardwareNoError;
  }

  if ((inObjectID == kObjectID_InputDevice || inObjectID == kObjectID_FeederDevice) &&
      inAddress->mSelector == kAudioDevicePropertyNominalSampleRate) {
    if (inDataSize < sizeof(Float64)) return kAudioHardwareBadPropertySizeError;
    const Float64 sr = *reinterpret_cast<const Float64*>(inData);
    return (std::fabs(sr - kSampleRate) < 1.0) ? kAudioHardwareNoError : kAudioDeviceUnsupportedFormatError;
  }

  if ((inObjectID == kObjectID_InputStream || inObjectID == kObjectID_FeederStream) &&
      (inAddress->mSelector == kAudioStreamPropertyVirtualFormat ||
       inAddress->mSelector == kAudioStreamPropertyPhysicalFormat)) {
    if (inDataSize < sizeof(AudioStreamBasicDescription)) return kAudioHardwareBadPropertySizeError;
    const auto* fmt = reinterpret_cast<const AudioStreamBasicDescription*>(inData);
    if (std::fabs(fmt->mSampleRate - kSampleRate) >= 1.0 ||
        fmt->mFormatID != kAudioFormatLinearPCM ||
        fmt->mChannelsPerFrame != kChannels) {
      return kAudioDeviceUnsupportedFormatError;
    }
    return kAudioHardwareNoError;
  }

  if (inObjectID == kObjectID_InputVolume) {
    if (inDataSize < sizeof(Float32)) return kAudioHardwareBadPropertySizeError;
    Float32 nextScalar = gState.input_volume_scalar.load(std::memory_order_relaxed);
    if (inAddress->mSelector == kAudioLevelControlPropertyScalarValue) {
      nextScalar = std::clamp(*reinterpret_cast<const Float32*>(inData), 0.0f, 1.0f);
    } else if (inAddress->mSelector == kAudioLevelControlPropertyDecibelValue) {
      const float db = std::clamp(*reinterpret_cast<const Float32*>(inData), kVolumeMinDb, kVolumeMaxDb);
      nextScalar = (db - kVolumeMinDb) / (kVolumeMaxDb - kVolumeMinDb);
    } else {
      return kAudioHardwareUnknownPropertyError;
    }
    gState.input_volume_scalar.store(nextScalar, std::memory_order_relaxed);
    if (gState.host && gState.host->PropertiesChanged) {
      AudioObjectPropertyAddress changed[2] = {
          {kAudioLevelControlPropertyScalarValue, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain},
          {kAudioLevelControlPropertyDecibelValue, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain},
      };
      gState.host->PropertiesChanged(gState.host, kObjectID_InputVolume, 2, changed);
    }
    return kAudioHardwareNoError;
  }

  if (inObjectID == kObjectID_InputMute && inAddress->mSelector == kAudioBooleanControlPropertyValue) {
    if (inDataSize < sizeof(UInt32)) return kAudioHardwareBadPropertySizeError;
    const bool muted = (*reinterpret_cast<const UInt32*>(inData)) != 0;
    gState.input_muted.store(muted, std::memory_order_relaxed);
    if (gState.host && gState.host->PropertiesChanged) {
      AudioObjectPropertyAddress changed = {
          kAudioBooleanControlPropertyValue, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
      gState.host->PropertiesChanged(gState.host, kObjectID_InputMute, 1, &changed);
    }
    return kAudioHardwareNoError;
  }

  return kAudioHardwareUnsupportedOperationError;
}

// ── Real-Time IO ────────────────────────────────────────────────────────────

OSStatus LinkShell_StartIO(AudioServerPlugInDriverRef, AudioObjectID inDeviceObjectID, UInt32) {
  std::lock_guard<std::mutex> lk(gState.mu);
  const uint32_t totalBefore =
      gState.input_io_count.load(std::memory_order_relaxed) +
      gState.feeder_io_count.load(std::memory_order_relaxed);
  if (totalBefore == 0) {
    gState.anchor_host_time.store(mach_absolute_time(), std::memory_order_release);
    gState.timestamp_seed.fetch_add(1, std::memory_order_acq_rel);
  }
  if (inDeviceObjectID == kObjectID_InputDevice) {
    const uint32_t prev = gState.input_io_count.fetch_add(1, std::memory_order_acq_rel);
    if (prev == 0) {
      gState.ring.AlignReaderToFresh();
    }
    return kAudioHardwareNoError;
  }
  if (inDeviceObjectID == kObjectID_FeederDevice) {
    const uint32_t prev = gState.feeder_io_count.fetch_add(1, std::memory_order_acq_rel);
    if (prev == 0 && gState.input_io_count.load(std::memory_order_acquire) == 0) {
      gState.ring.Reset();
    }
    return kAudioHardwareNoError;
  }
  return kAudioHardwareBadObjectError;
}

OSStatus LinkShell_StopIO(AudioServerPlugInDriverRef, AudioObjectID inDeviceObjectID, UInt32) {
  std::lock_guard<std::mutex> lk(gState.mu);
  if (inDeviceObjectID == kObjectID_InputDevice) {
    uint32_t cur = gState.input_io_count.load(std::memory_order_relaxed);
    if (cur > 0) gState.input_io_count.store(cur - 1, std::memory_order_release);
    return kAudioHardwareNoError;
  }
  if (inDeviceObjectID == kObjectID_FeederDevice) {
    uint32_t cur = gState.feeder_io_count.load(std::memory_order_relaxed);
    if (cur > 0) gState.feeder_io_count.store(cur - 1, std::memory_order_release);
    return kAudioHardwareNoError;
  }
  return kAudioHardwareBadObjectError;
}

OSStatus LinkShell_GetZeroTimeStamp(
    AudioServerPlugInDriverRef,
    AudioObjectID inDeviceObjectID,
    UInt32,
    Float64* outSampleTime,
    UInt64* outHostTime,
    UInt64* outSeed) {
  if ((inDeviceObjectID != kObjectID_InputDevice && inDeviceObjectID != kObjectID_FeederDevice) ||
      !outSampleTime || !outHostTime || !outSeed) {
    return kAudioHardwareIllegalOperationError;
  }
  const uint64_t anchor = gState.anchor_host_time.load(std::memory_order_acquire);
  const uint64_t now = mach_absolute_time();
  const uint64_t elapsed = (now >= anchor) ? (now - anchor) : 0;
  const double ticks_per_ring = gState.host_ticks_per_frame * static_cast<double>(kZeroTimeStampPeriod);
  const uint64_t cycle =
      (ticks_per_ring > 0.0) ? static_cast<uint64_t>(static_cast<double>(elapsed) / ticks_per_ring) : 0;
  *outSampleTime = static_cast<Float64>(cycle * kZeroTimeStampPeriod);
  *outHostTime = anchor + static_cast<UInt64>(static_cast<double>(cycle) * ticks_per_ring);
  *outSeed = gState.timestamp_seed.load(std::memory_order_acquire);
  return kAudioHardwareNoError;
}

OSStatus LinkShell_WillDoIOOperation(
    AudioServerPlugInDriverRef,
    AudioObjectID inDeviceObjectID,
    UInt32,
    UInt32 inOperationID,
    Boolean* outWillDo,
    Boolean* outWillDoInPlace) {
  if (!outWillDo || !outWillDoInPlace) return kAudioHardwareIllegalOperationError;
  *outWillDo = false;
  *outWillDoInPlace = true;
  if (inDeviceObjectID == kObjectID_InputDevice && inOperationID == kAudioServerPlugInIOOperationReadInput) {
    *outWillDo = true;
  } else if (inDeviceObjectID == kObjectID_FeederDevice && inOperationID == kAudioServerPlugInIOOperationWriteMix) {
    *outWillDo = true;
  }
  return kAudioHardwareNoError;
}

OSStatus LinkShell_BeginIOOperation(
    AudioServerPlugInDriverRef, AudioObjectID, UInt32, UInt32, UInt32, const AudioServerPlugInIOCycleInfo*) {
  return kAudioHardwareNoError;
}

OSStatus LinkShell_DoIOOperation(
    AudioServerPlugInDriverRef,
    AudioObjectID inDeviceObjectID,
    AudioObjectID,
    UInt32,
    UInt32 inOperationID,
    UInt32 inIOBufferFrameSize,
    const AudioServerPlugInIOCycleInfo*,
    void* ioMainBuffer,
    void*) {
  if (!ioMainBuffer || inIOBufferFrameSize == 0) return kAudioHardwareNoError;

  if (inDeviceObjectID == kObjectID_FeederDevice &&
      inOperationID == kAudioServerPlugInIOOperationWriteMix) {
    if (gState.input_io_count.load(std::memory_order_acquire) > 0) {
      gState.ring.Write(reinterpret_cast<const float*>(ioMainBuffer), inIOBufferFrameSize);
    }
    return kAudioHardwareNoError;
  }

  if (inDeviceObjectID == kObjectID_InputDevice &&
      inOperationID == kAudioServerPlugInIOOperationReadInput) {
    const bool feederRunning = gState.feeder_io_count.load(std::memory_order_acquire) > 0;
    gState.ring.Read(
        reinterpret_cast<float*>(ioMainBuffer),
        inIOBufferFrameSize,
        gState.EffectiveInputGain(),
        feederRunning);
    return kAudioHardwareNoError;
  }

  return kAudioHardwareNoError;
}

OSStatus LinkShell_EndIOOperation(
    AudioServerPlugInDriverRef, AudioObjectID, UInt32, UInt32, UInt32, const AudioServerPlugInIOCycleInfo*) {
  return kAudioHardwareNoError;
}

AudioServerPlugInDriverInterface gDriverInterface = {
    nullptr,
    LinkShell_QueryInterface,
    LinkShell_AddRef,
    LinkShell_Release,
    LinkShell_Initialize,
    LinkShell_CreateDevice,
    LinkShell_DestroyDevice,
    LinkShell_AddDeviceClient,
    LinkShell_RemoveDeviceClient,
    LinkShell_PerformDeviceConfigurationChange,
    LinkShell_AbortDeviceConfigurationChange,
    LinkShell_HasProperty,
    LinkShell_IsPropertySettable,
    LinkShell_GetPropertyDataSize,
    LinkShell_GetPropertyData,
    LinkShell_SetPropertyData,
    LinkShell_StartIO,
    LinkShell_StopIO,
    LinkShell_GetZeroTimeStamp,
    LinkShell_WillDoIOOperation,
    LinkShell_BeginIOOperation,
    LinkShell_DoIOOperation,
    LinkShell_EndIOOperation,
};

}  // namespace

extern "C" __attribute__((visibility("default"))) void* LinkShellMicPlugInFactory(
    CFAllocatorRef, CFUUIDRef inRequestedTypeUUID) {
  if (inRequestedTypeUUID && CFEqual(inRequestedTypeUUID, kAudioServerPlugInTypeUUID)) {
    (void)FactoryUUID();
    return &gDriverInterfacePtr;
  }
  return nullptr;
}
