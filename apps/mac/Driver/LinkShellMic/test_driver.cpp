// test_driver.cpp — In-process verification of LinkShellMic.driver's CoreAudio
// AudioServerPlugIn contract and lock-free SPSC ring buffer (no sudo required).

#include "LinkShellMicRingBuffer.hpp"

#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CoreFoundation.h>

#include <atomic>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <thread>
#include <vector>

extern "C" void* LinkShellMicPlugInFactory(CFAllocatorRef, CFUUIDRef inRequestedTypeUUID);

static void TestRingBufferBehavior() {
  linkshell::LinkShellMicRingBuffer ring;
  ring.Reset();

  // 1. Write 480 samples of a known ramp and verify exact readback.
  std::vector<float> src(480);
  for (size_t i = 0; i < src.size(); ++i) src[i] = std::sin(static_cast<float>(i) * 0.1f) * 0.5f;
  ring.Write(src.data(), static_cast<uint32_t>(src.size()));
  assert(ring.AvailableFrames() == 480);

  std::vector<float> dst(480, 0.0f);
  ring.Read(dst.data(), static_cast<uint32_t>(dst.size()), 1.0f, true);
  for (size_t i = 0; i < dst.size(); ++i) {
    assert(std::fabs(dst[i] - src[i]) < 1e-5f);
  }
  assert(ring.AvailableFrames() == 0);

  // 2. Underrun fades smoothly to exact zero silence instead of hard step.
  std::vector<float> tail(256, 99.0f);
  ring.Read(tail.data(), static_cast<uint32_t>(tail.size()), 1.0f, false);
  assert(std::fabs(tail.back()) < 1e-6f);
  for (size_t i = linkshell::LinkShellMicRingBuffer::kFadeFrames; i < tail.size(); ++i) {
    assert(tail[i] == 0.0f);
  }

  // 3. Overflow backlog trims cleanly to kTargetLeadFrames (20 ms).
  std::vector<float> burst(6000, 0.25f);
  ring.Write(burst.data(), static_cast<uint32_t>(burst.size()));
  std::vector<float> afterBurst(480, 0.0f);
  ring.Read(afterBurst.data(), static_cast<uint32_t>(afterBurst.size()), 1.0f, true);
  assert(ring.AvailableFrames() <= linkshell::LinkShellMicRingBuffer::kTargetLeadFrames);

  // 4. NaN/Inf clamping protects CoreAudio pipeline.
  ring.Reset();
  float bad[3] = {NAN, INFINITY, -5.0f};
  ring.Write(bad, 3);
  float clean[3] = {};
  ring.Read(clean, 3, 1.0f, true);
  assert(clean[0] == 0.0f && clean[1] == 0.0f && clean[2] == -1.0f);

  // 5. SPSC free-space guard: Write() must never overwrite unread samples past kCapacity.
  ring.Reset();
  std::vector<float> full(linkshell::LinkShellMicRingBuffer::kCapacity, 0.25f);
  ring.Write(full.data(), static_cast<uint32_t>(full.size()));
  assert(ring.AvailableFrames() == linkshell::LinkShellMicRingBuffer::kCapacity);
  std::vector<float> extra(512, 0.9f);
  ring.Write(extra.data(), static_cast<uint32_t>(extra.size()));
  assert(ring.AvailableFrames() == linkshell::LinkShellMicRingBuffer::kCapacity);

  // 6. Concurrent SPSC stress test (single writer thread + single reader thread).
  ring.Reset();
  std::atomic<bool> writerDone{false};
  std::thread writer([&]() {
    std::vector<float> block(480, 0.42f);
    for (int i = 0; i < 2000; ++i) {
      ring.Write(block.data(), static_cast<uint32_t>(block.size()));
    }
    writerDone.store(true, std::memory_order_release);
  });
  std::vector<float> sink(480, 0.0f);
  while (!writerDone.load(std::memory_order_acquire) || ring.AvailableFrames() > 0) {
    ring.Read(sink.data(), static_cast<uint32_t>(sink.size()), 1.0f, true);
    for (float s : sink) {
      assert(std::isfinite(s) && s >= -1.0f && s <= 1.0f);
    }
  }
  writer.join();

  std::printf("[ok] LinkShellMicRingBuffer tests passed\n");
}

static void TestAudioServerPlugInContract() {
  auto* driver = reinterpret_cast<AudioServerPlugInDriverRef>(
      LinkShellMicPlugInFactory(nullptr, kAudioServerPlugInTypeUUID));
  assert(driver != nullptr && *driver != nullptr);
  auto* iface = *driver;

  AudioServerPlugInHostInterface fakeHost{};
  assert(iface->Initialize(driver, &fakeHost) == kAudioHardwareNoError);

  // Check BoxList & DeviceList
  UInt32 size = 0;
  AudioObjectPropertyAddress boxListAddr = {
      kAudioPlugInPropertyBoxList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  assert(iface->HasProperty(driver, kAudioObjectPlugInObject, 0, &boxListAddr));
  assert(iface->GetPropertyDataSize(driver, kAudioObjectPlugInObject, 0, &boxListAddr, 0, nullptr, &size) ==
         kAudioHardwareNoError);
  assert(size == sizeof(AudioObjectID));

  AudioObjectID boxId = kAudioObjectUnknown;
  assert(iface->GetPropertyData(driver, kAudioObjectPlugInObject, 0, &boxListAddr, 0, nullptr, size, &size, &boxId) ==
         kAudioHardwareNoError);
  assert(boxId == 2);

  // Translate UID -> DeviceID for both public input and hidden feeder.
  auto translate = [&](const char* uidStr) -> AudioObjectID {
    CFStringRef cf = CFStringCreateWithCString(kCFAllocatorDefault, uidStr, kCFStringEncodingUTF8);
    AudioObjectPropertyAddress addr = {
        kAudioPlugInPropertyTranslateUIDToDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioObjectID outId = kAudioObjectUnknown;
    UInt32 outSize = sizeof(AudioObjectID);
    OSStatus st = iface->GetPropertyData(
        driver, kAudioObjectPlugInObject, 0, &addr, sizeof(CFStringRef), &cf, sizeof(outId), &outSize, &outId);
    CFRelease(cf);
    assert(st == kAudioHardwareNoError);
    return outId;
  };
  const AudioObjectID inputId = translate("com.bd.linkshell.mic.input");
  const AudioObjectID feederId = translate("com.bd.linkshell.mic.feeder");
  assert(inputId == 3);
  assert(feederId == 5);

  // Non-CFString qualifier passed to TranslateUIDToDevice / TranslateUIDToBox must not crash
  // and must resolve cleanly to kAudioObjectUnknown.
  {
    int64_t bogus = 12345;
    CFNumberRef cfNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt64Type, &bogus);
    AudioObjectID outId = 999;
    UInt32 outSize = sizeof(outId);
    AudioObjectPropertyAddress devAddr = {
        kAudioPlugInPropertyTranslateUIDToDevice, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    assert(iface->GetPropertyData(
               driver, kAudioObjectPlugInObject, 0, &devAddr, sizeof(CFTypeRef), &cfNum, sizeof(outId), &outSize,
               &outId) == kAudioHardwareNoError);
    assert(outId == kAudioObjectUnknown);
    outId = 999;
    AudioObjectPropertyAddress boxAddr = {
        kAudioPlugInPropertyTranslateUIDToBox, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    assert(iface->GetPropertyData(
               driver, kAudioObjectPlugInObject, 0, &boxAddr, sizeof(CFTypeRef), &cfNum, sizeof(outId), &outSize,
               &outId) == kAudioHardwareNoError);
    assert(outId == kAudioObjectUnknown);
    CFRelease(cfNum);
  }

  // Verify public input IsHidden == 0 and private feeder IsHidden == 1.
  auto getUInt32 = [&](AudioObjectID obj, AudioObjectPropertySelector sel, AudioObjectPropertyScope scope) -> UInt32 {
    AudioObjectPropertyAddress addr = {sel, scope, kAudioObjectPropertyElementMain};
    UInt32 val = 999, outSz = sizeof(UInt32);
    assert(iface->GetPropertyData(driver, obj, 0, &addr, 0, nullptr, sizeof(val), &outSz, &val) ==
           kAudioHardwareNoError);
    return val;
  };
  assert(getUInt32(inputId, kAudioDevicePropertyIsHidden, kAudioObjectPropertyScopeGlobal) == 0);
  assert(getUInt32(feederId, kAudioDevicePropertyIsHidden, kAudioObjectPropertyScopeGlobal) == 1);
  assert(getUInt32(inputId, kAudioObjectPropertyOwner, kAudioObjectPropertyScopeGlobal) == kAudioObjectPlugInObject);
  assert(getUInt32(feederId, kAudioObjectPropertyOwner, kAudioObjectPropertyScopeGlobal) == kAudioObjectPlugInObject);
  assert(getUInt32(inputId, kAudioDevicePropertyDeviceCanBeDefaultDevice, kAudioObjectPropertyScopeInput) == 1);
  assert(getUInt32(inputId, kAudioDevicePropertyDeviceCanBeDefaultDevice, kAudioObjectPropertyScopeOutput) == 0);
  assert(getUInt32(feederId, kAudioDevicePropertyDeviceCanBeDefaultDevice, kAudioObjectPropertyScopeOutput) == 0);
  assert(getUInt32(inputId, kAudioDevicePropertyClockIsStable, kAudioObjectPropertyScopeGlobal) == 1);

  // Box must expose devices via kAudioBoxPropertyDeviceList, NOT kAudioObjectPropertyOwnedObjects (PlugIn owns them).
  {
    AudioObjectPropertyAddress ownedAddr = {
        kAudioObjectPropertyOwnedObjects, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    UInt32 sz = 999;
    assert(iface->GetPropertyDataSize(driver, 2, 0, &ownedAddr, 0, nullptr, &sz) == kAudioHardwareNoError);
    assert(sz == 0);
    AudioObjectPropertyAddress boxDevsAddr = {
        kAudioBoxPropertyDeviceList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    assert(iface->GetPropertyDataSize(driver, 2, 0, &boxDevsAddr, 0, nullptr, &sz) == kAudioHardwareNoError);
    assert(sz == 2 * sizeof(AudioObjectID));
  }

  // StartIO -> WriteMix -> ReadInput end-to-end audio path.
  assert(iface->StartIO(driver, feederId, 100) == kAudioHardwareNoError);
  assert(iface->StartIO(driver, inputId, 200) == kAudioHardwareNoError);

  Boolean willDo = false, inPlace = false;
  assert(iface->WillDoIOOperation(driver, feederId, 100, kAudioServerPlugInIOOperationWriteMix, &willDo, &inPlace) ==
         kAudioHardwareNoError);
  assert(willDo);
  assert(iface->WillDoIOOperation(driver, inputId, 200, kAudioServerPlugInIOOperationReadInput, &willDo, &inPlace) ==
         kAudioHardwareNoError);
  assert(willDo);

  std::vector<float> inSamples(512);
  for (size_t i = 0; i < inSamples.size(); ++i) inSamples[i] = 0.35f;
  AudioServerPlugInIOCycleInfo cycle{};
  assert(iface->DoIOOperation(
             driver, feederId, 6, 100, kAudioServerPlugInIOOperationWriteMix, 512, &cycle, inSamples.data(), nullptr) ==
         kAudioHardwareNoError);

  std::vector<float> outSamples(512, 0.0f);
  assert(iface->DoIOOperation(
             driver, inputId, 4, 200, kAudioServerPlugInIOOperationReadInput, 512, &cycle, outSamples.data(), nullptr) ==
         kAudioHardwareNoError);
  for (size_t i = 0; i < outSamples.size(); ++i) {
    assert(std::fabs(outSamples[i] - 0.35f) < 1e-5f);
  }

  // Test Mute control silences output immediately.
  UInt32 muteVal = 1;
  AudioObjectPropertyAddress muteAddr = {
      kAudioBooleanControlPropertyValue, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  assert(iface->SetPropertyData(driver, 8, 0, &muteAddr, 0, nullptr, sizeof(muteVal), &muteVal) ==
         kAudioHardwareNoError);
  assert(iface->DoIOOperation(
             driver, feederId, 6, 100, kAudioServerPlugInIOOperationWriteMix, 512, &cycle, inSamples.data(), nullptr) ==
         kAudioHardwareNoError);
  assert(iface->DoIOOperation(
             driver, inputId, 4, 200, kAudioServerPlugInIOOperationReadInput, 512, &cycle, outSamples.data(), nullptr) ==
         kAudioHardwareNoError);
  for (size_t i = 0; i < outSamples.size(); ++i) {
    assert(outSamples[i] == 0.0f);
  }
  muteVal = 0;
  assert(iface->SetPropertyData(driver, 8, 0, &muteAddr, 0, nullptr, sizeof(muteVal), &muteVal) ==
         kAudioHardwareNoError);

  // Telemetry dictionary reports active input client & feeder state.
  AudioObjectPropertyAddress telemAddr = {
      0x6C736D73u, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  CFDictionaryRef telem = nullptr;
  UInt32 telemSize = sizeof(CFDictionaryRef);
  assert(iface->GetPropertyData(driver, inputId, 0, &telemAddr, 0, nullptr, sizeof(telem), &telemSize, &telem) ==
         kAudioHardwareNoError);
  assert(telem != nullptr);
  int64_t clients = 0;
  CFNumberRef nClients = reinterpret_cast<CFNumberRef>(CFDictionaryGetValue(telem, CFSTR("inputClients")));
  assert(nClients != nullptr && CFNumberGetValue(nClients, kCFNumberSInt64Type, &clients));
  assert(clients == 1);
  CFRelease(telem);

  // ZeroTimeStamp sanity check + seed increment on restart
  Float64 sampleTime = -1;
  UInt64 hostTime = 0, seed = 0;
  assert(iface->GetZeroTimeStamp(driver, inputId, 200, &sampleTime, &hostTime, &seed) == kAudioHardwareNoError);
  assert(sampleTime >= 0.0 && hostTime > 0 && seed >= 2);

  assert(iface->StopIO(driver, inputId, 200) == kAudioHardwareNoError);
  assert(iface->StopIO(driver, feederId, 100) == kAudioHardwareNoError);

  assert(iface->StartIO(driver, inputId, 201) == kAudioHardwareNoError);
  UInt64 seedAfterRestart = 0;
  assert(iface->GetZeroTimeStamp(driver, inputId, 201, &sampleTime, &hostTime, &seedAfterRestart) == kAudioHardwareNoError);
  assert(seedAfterRestart == seed + 1);
  assert(iface->StopIO(driver, inputId, 201) == kAudioHardwareNoError);

  std::printf("[ok] LinkShellMic AudioServerPlugIn contract tests passed\n");
}

int main() {
  TestRingBufferBehavior();
  TestAudioServerPlugInContract();
  return 0;
}
