#pragma once

#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "helper/helper_core.hpp"
#include "json.hpp"

namespace linkshell {

using json = nlohmann::json;

// Exact parity with apps/mac/Sources/LinkShell/Tuning.swift.
namespace tuning {
inline constexpr int kDefaultMaxWidth = 1920;
inline constexpr int kWidestPicture = 3840;
inline constexpr int kNarrowestPicture = 160;
inline constexpr int kFullFps = 60;
inline constexpr int kReducedFps = 30;
inline constexpr int kMaxFps = 120;
inline constexpr int kMinFps = 1;

inline constexpr int kStartBitrateBps = 6'000'000;
inline constexpr int kRelayDefaultKbps = 3000;

inline constexpr int kLanFloorBps = 8'000'000;
inline constexpr int kLanFloorWindow = 4;
inline constexpr double kLanFloorRttMs = 20.0;
inline constexpr double kLanFloorLiftRttMs = 65.0;
inline constexpr double kLanFloorLoss = 0.01;
inline constexpr double kLanFloorLiftLoss = 0.05;
inline constexpr double kLanFloorSendDelayMs = 10.0;
inline constexpr double kLanFloorLiftSendDelayMs = 50.0;
inline constexpr int kLanFloorSettle = 5;
inline constexpr int kLanFloorLiftSendDelaySeconds = 3;
inline constexpr int kLanFloorRecalm = 30;
inline constexpr int kLanFloorMaxLifts = 2;

inline constexpr int kIceRestartAfterSeconds = 8;
inline constexpr int kIceRestartLimit = 2;

inline constexpr int kFrameRateSettle = 4;
inline constexpr int kFrameRateDownAfter = 3;
inline constexpr double kFrameRateShrunk = 0.9;
inline constexpr double kFrameRateBusy = 0.8;
inline constexpr double kFrameRateCarried = 0.75;
inline constexpr double kFrameRateQueueSlowMs = 50.0;
inline constexpr double kFrameRateQueueCalmMs = 10.0;
inline constexpr int kFrameRateCalm = 10;
inline constexpr int kFrameRateCalmMax = 160;
inline constexpr int kFrameRateHeld = 30;
inline constexpr double kFrameRateEase = 0.5;
inline constexpr int kFrameRateEaseFloorBps = 1'000'000;

inline constexpr double kPacerFactor = 2.5;
inline constexpr double kKeyFrameSendSeconds = 0.16;
inline constexpr double kSendQueueAdmitMs = 75.0;
inline constexpr int kSendQueueMaxConsecutiveSkips = 2;
inline constexpr int kSendQueueLowestRateBps = 300'000;

inline constexpr int kSettleRepeatMs = 100;
inline constexpr int kSettleWindowMs = 1000;
inline constexpr int kIdleRepeatMs = 250;

inline constexpr int kCursorIntervalMs = 8;  // ~120 Hz for ProMotion / high-refresh receivers
inline constexpr int kShapeIntervalMs = 33;  // ~30 Hz (change-detected via HCURSOR identity)
inline constexpr size_t kMaxEventBytes = 64'000;

inline int FullRate(int viewer_max_fps, int display_hz) {
  int maximum = std::min(viewer_max_fps, display_hz > 0 ? display_hz : 60);
  if (maximum >= 120) return 120;
  if (maximum >= 60) return 60;
  return std::max(1, std::min(30, maximum));
}

inline int MaxBitrateBps(int width, int height, int fps) {
  double pixels = static_cast<double>(std::max(1, width) * std::max(1, height)) / (1920.0 * 1080.0);
  double frame_factor = fps > 60 ? 1.6 * static_cast<double>(fps) / 60.0 : (fps > 30 ? 1.6 : 1.0);
  double scaled = pixels > 1.0 ? std::sqrt(pixels) : pixels;
  double rate = 10'000'000.0 * scaled * frame_factor;
  if (rate < 2'000'000.0) rate = 2'000'000.0;
  if (rate > 50'000'000.0) rate = 50'000'000.0;
  return static_cast<int>(rate);
}

inline int KeyFrameBudgetBytes(int bitrate_bps) {
  double bytes = static_cast<double>(std::max(bitrate_bps, kSendQueueLowestRateBps)) *
                 kPacerFactor * kKeyFrameSendSeconds / 8.0;
  return std::max(1024, static_cast<int>(bytes));
}
}  // namespace tuning

inline double NowSeconds() {
  using clock = std::chrono::steady_clock;
  static const auto kStart = clock::now();
  return std::chrono::duration<double>(clock::now() - kStart).count();
}

inline int64_t NowMicros() {
  using clock = std::chrono::steady_clock;
  static const auto kStart = clock::now();
  return std::chrono::duration_cast<std::chrono::microseconds>(clock::now() - kStart).count();
}

inline int64_t NowMillis() {
  return NowMicros() / 1000;
}

inline std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int needed = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

inline std::wstring Utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  if (needed <= 0) return {};
  std::wstring out(static_cast<size_t>(needed), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
  return out;
}

inline std::string Base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kTable[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) v |= static_cast<uint32_t>(data[i + 2]);
    out.push_back(kTable[(v >> 18) & 0x3F]);
    out.push_back(kTable[(v >> 12) & 0x3F]);
    out.push_back(i + 1 < len ? kTable[(v >> 6) & 0x3F] : '=');
    out.push_back(i + 2 < len ? kTable[v & 0x3F] : '=');
  }
  return out;
}

class IpcChannel {
 public:
  void Emit(const json& message) {
    std::string line = message.dump(-1, ' ', false, json::error_handler_t::replace);
    line.push_back('\n');
    std::lock_guard<std::mutex> lock(mu_);
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fflush(stdout);
  }

  void Log(const std::string& msg) {
    Emit({{"t", "log"}, {"message", msg.size() > 2000 ? msg.substr(0, 2000) : msg}});
  }

 private:
  std::mutex mu_;
};

// Keep the Windows display awake while a viewer is actively watching (RAII).
// Uses kernel Power Requests instead of thread-local SetThreadExecutionState so creating and
// destroying AwakeGuard across different threads (e.g. Open() vs match_thread_ vs Close())
// never leaks or drops sleep inhibition, and the kernel cleans up automatically on hard exit.
class AwakeGuard {
 public:
  AwakeGuard() {
    REASON_CONTEXT ctx{};
    ctx.Version = POWER_REQUEST_CONTEXT_VERSION;
    ctx.Flags = POWER_REQUEST_CONTEXT_SIMPLE_STRING;
    wchar_t reason[] = L"LinkShell remote screen active";
    ctx.Reason.SimpleReasonString = reason;
    handle_ = PowerCreateRequest(&ctx);
    if (handle_ && handle_ != INVALID_HANDLE_VALUE) {
      display_set_ = (PowerSetRequest(handle_, PowerRequestDisplayRequired) != FALSE);
      system_set_ = (PowerSetRequest(handle_, PowerRequestSystemRequired) != FALSE);
    } else {
      handle_ = nullptr;
    }
  }
  ~AwakeGuard() {
    if (handle_) {
      if (display_set_) PowerClearRequest(handle_, PowerRequestDisplayRequired);
      if (system_set_) PowerClearRequest(handle_, PowerRequestSystemRequired);
      CloseHandle(handle_);
      handle_ = nullptr;
    }
  }
  AwakeGuard(const AwakeGuard&) = delete;
  AwakeGuard& operator=(const AwakeGuard&) = delete;

 private:
  HANDLE handle_ = nullptr;
  bool display_set_ = false;
  bool system_set_ = false;
};

// Parses optional `--parent-pid <pid>` or `--parent-pid=<pid>` CLI flag (returns 0 if absent/invalid/self).
inline uint32_t ParseParentPidArg(int argc, char** argv) {
  return linkshell::helper::ParseParentPidArgs(argc, argv, static_cast<uint32_t>(GetCurrentProcessId()));
}

// OS-level parent-death watchdog: waits on the parent process handle (SYNCHRONIZE) so that even if
// LinkShell.exe or node.exe crashes or is force-killed (and stdin stays open due to handle inheritance),
// this native helper unblocks stdin for clean teardown and enforces a bounded hard exit (`std::_Exit(0)`).
class ParentProcessWatchdog {
 public:
  ParentProcessWatchdog() = default;
  ~ParentProcessWatchdog() { Stop(); }
  ParentProcessWatchdog(const ParentProcessWatchdog&) = delete;
  ParentProcessWatchdog& operator=(const ParentProcessWatchdog&) = delete;

  bool ParentExited() const noexcept { return parent_exited_.load(std::memory_order_acquire); }

  // Returns false ONLY if `parent_pid` was supplied and the parent process has ALREADY exited.
  bool Start(uint32_t parent_pid, DWORD graceful_timeout_ms = 1500) {
    if (parent_pid == 0) return true;
    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(parent_pid));
    if (!parent) {
      // ERROR_INVALID_PARAMETER (87) indicates the parent PID no longer exists.
      if (GetLastError() == ERROR_INVALID_PARAMETER) {
        parent_exited_.store(true, std::memory_order_release);
        return false;
      }
      return true;
    }
    // A dead parent whose handle is still open elsewhere (e.g. InstallerUpdate) succeeds OpenProcess
    // with an already-signaled handle; detect that immediately before spawning threads or GPU init.
    if (WaitForSingleObject(parent, 0) == WAIT_OBJECT_0) {
      CloseHandle(parent);
      parent_exited_.store(true, std::memory_order_release);
      return false;
    }
    HANDLE stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stop_event) {
      CloseHandle(parent);
      return true;
    }
    HANDLE main_thread = nullptr;
    DuplicateHandle(
        GetCurrentProcess(),
        GetCurrentThread(),
        GetCurrentProcess(),
        &main_thread,
        0,
        FALSE,
        DUPLICATE_SAME_ACCESS);

    parent_handle_ = parent;
    stop_event_ = stop_event;
    main_thread_ = main_thread;
    graceful_timeout_ms_ = graceful_timeout_ms;

    thread_ = std::thread([this]() {
      HANDLE handles[2] = {stop_event_, parent_handle_};
      DWORD wait = WaitForMultipleObjects(2, handles, FALSE, INFINITE);
      if (wait == WAIT_OBJECT_0 + 1) {
        parent_exited_.store(true, std::memory_order_release);
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(graceful_timeout_ms_);
        for (;;) {
          if (main_thread_) {
            CancelSynchronousIo(main_thread_);
          }
          HANDLE stdin_handle = GetStdHandle(STD_INPUT_HANDLE);
          if (stdin_handle && stdin_handle != INVALID_HANDLE_VALUE) {
            CancelIoEx(stdin_handle, nullptr);
          }
          auto remaining_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
              deadline - std::chrono::steady_clock::now()).count();
          if (remaining_ms <= 0) {
            std::_Exit(0);
          }
          DWORD slice = static_cast<DWORD>(std::min<int64_t>(50, remaining_ms));
          if (WaitForSingleObject(stop_event_, slice) == WAIT_OBJECT_0) {
            break;
          }
        }
      }
    });
    return true;
  }

  void Stop() {
    if (stop_event_) {
      SetEvent(stop_event_);
    }
    if (thread_.joinable()) {
      thread_.join();
    }
    if (main_thread_) {
      CloseHandle(main_thread_);
      main_thread_ = nullptr;
    }
    if (stop_event_) {
      CloseHandle(stop_event_);
      stop_event_ = nullptr;
    }
    if (parent_handle_) {
      CloseHandle(parent_handle_);
      parent_handle_ = nullptr;
    }
  }

 private:
  std::atomic<bool> parent_exited_{false};
  HANDLE parent_handle_ = nullptr;
  HANDLE stop_event_ = nullptr;
  HANDLE main_thread_ = nullptr;
  DWORD graceful_timeout_ms_ = 1500;
  std::thread thread_;
};

}  // namespace linkshell
