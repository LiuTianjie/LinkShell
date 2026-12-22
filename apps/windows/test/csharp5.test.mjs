import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Tokenizes C# source into code vs comments/strings while flagging C# 6+ interpolated strings ($"...").
 * Stripping normal string/char literals and comments prevents false positives inside literals/docs.
 */
function stripLiteralsAndComments(source) {
  const out = [];
  const violations = [];
  let line = 1;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '\n') {
      line++;
      out.push(ch);
      i++;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') { line++; out.push('\n'); }
        i++;
      }
      i += 2;
      out.push(' ');
      continue;
    }

    // C# 6+ interpolated string ($"...", $@"...", @$"...")
    if ((ch === '$' && (next === '"' || (next === '@' && source[i + 2] === '"'))) ||
        (ch === '@' && next === '$' && source[i + 2] === '"')) {
      violations.push({ line, rule: 'interpolated string ($"...")' });
      i += next === '@' || ch === '@' ? 3 : 2;
      const verbatim = next === '@' || ch === '@';
      while (i < source.length) {
        if (verbatim) {
          if (source[i] === '"' && source[i + 1] === '"') { i += 2; continue; }
          if (source[i] === '"') { i++; break; }
        } else {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '"') { i++; break; }
        }
        if (source[i] === '\n') { line++; out.push('\n'); }
        i++;
      }
      out.push('""');
      continue;
    }

    // Verbatim string literal @"..."
    if (ch === '@' && next === '"') {
      i += 2;
      while (i < source.length) {
        if (source[i] === '"' && source[i + 1] === '"') { i += 2; continue; }
        if (source[i] === '"') { i++; break; }
        if (source[i] === '\n') { line++; out.push('\n'); }
        i++;
      }
      out.push('""');
      continue;
    }

    // Regular string literal "..."
    if (ch === '"') {
      i++;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '"') { i++; break; }
        if (source[i] === '\n') { line++; out.push('\n'); }
        i++;
      }
      out.push('""');
      continue;
    }

    // Char literal '...'
    if (ch === "'") {
      i++;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === "'") { i++; break; }
        i++;
      }
      out.push("''");
      continue;
    }

    out.push(ch);
    i++;
  }

  return { code: out.join(''), violations };
}

export function findCSharp6PlusViolations(source) {
  const { code, violations } = stripLiteralsAndComments(source);
  const lineAt = index => code.slice(0, index).split('\n').length;

  const patterns = [
    { rule: 'null-conditional operator (?.)', regex: /\?\./g },
    { rule: 'null-conditional indexer (?[)', regex: /\?\[/g },
    { rule: 'null-coalescing assignment (??=)', regex: /\?\?=/g },
    { rule: 'nameof(...) operator', regex: /\bnameof\s*\(/g },
    { rule: 'using static directive', regex: /\busing\s+static\b/g },
    { rule: 'inline out var declaration', regex: /\bout\s+var\s+[A-Za-z_][A-Za-z0-9_]*/g },
    { rule: 'auto-property initializer', regex: /\{\s*(?:get|set)\s*;\s*(?:(?:private|protected|internal)\s+)?(?:get|set)?\s*;?\s*\}\s*=/g },
    { rule: 'switch expression', regex: /\bswitch\s*\{/g },
    { rule: 'pattern matching is-expression', regex: /\bis\s+(?:not\b|(?!null\b|true\b|false\b)[A-Za-z_][A-Za-z0-9_.<>]*\s+[a-z_][A-Za-z0-9_]*\b)/g },
    { rule: 'expression-bodied member', regex: /(?:^|[;{}])\s*(?:(?:public|private|protected|internal|static|virtual|override|sealed|new|async|extern)\s+)*[A-Za-z_][A-Za-z0-9_<>[\],\s]*\s+[A-Za-z_][A-Za-z0-9_]*(?:\([^;{}]*\))?\s*=>/gm },
  ];

  for (const { rule, regex } of patterns) {
    for (const match of code.matchAll(regex)) {
      violations.push({ line: lineAt(match.index), rule, snippet: match[0].trim() });
    }
  }

  // Detect C# 7+ inline `out Type name` at call sites while permitting C# 1-5 formal `out Type name` parameters.
  const outRegex = /\bout\s+(?:int|uint|long|ulong|short|ushort|byte|sbyte|bool|float|double|decimal|char|string|object|IntPtr|UIntPtr|[A-Z][A-Za-z0-9_<>]*)\s+[A-Za-z_][A-Za-z0-9_]*/g;
  for (const match of code.matchAll(outRegex)) {
    // Walk backwards to find the enclosing `(` of this parameter/argument list.
    let depth = 0;
    let openParen = -1;
    for (let j = match.index - 1; j >= 0; j--) {
      if (code[j] === ')') depth++;
      else if (code[j] === '(') {
        if (depth === 0) { openParen = j; break; }
        depth--;
      }
    }
    // Look backwards from openParen to the previous statement/member boundary (`;`, `{`, `}`).
    let boundary = 0;
    for (let j = openParen - 1; j >= 0; j--) {
      if (code[j] === ';' || code[j] === '{' || code[j] === '}') { boundary = j + 1; break; }
    }
    const header = code.slice(boundary, openParen).replace(/\[[^\]]*\]/g, ' ').trim();
    // A formal parameter declaration has modifiers/return type before the method/delegate name
    // (at least 2 tokens, no dots, no `new`/`return`/`=`/`(`/`,`/`:`).
    const isSignature = !/[.=(),?:]|(?:\b(?:new|return|if|while|for|else|case|throw)\b)/.test(header)
      && /^(?:[A-Za-z_][A-Za-z0-9_<>[\]]*\s+)+[A-Za-z_][A-Za-z0-9_]*$/.test(header);
    if (!isSignature) {
      violations.push({ line: lineAt(match.index), rule: 'inline out variable declaration', snippet: match[0].trim() });
    }
  }
  return violations;
}

test('remaining WPF installer C# files in apps/windows/src use strict C# 5 syntax and runtime helpers are migrated to C++20', () => {
  const srcDir = resolve('src');
  const files = readdirSync(srcDir).filter(name => name.endsWith('.cs')).sort();
  assert.deepEqual(files, ['Installer.cs', 'InstallerEngine.cs', 'InstallerText.cs', 'InstallerUpdate.cs']);
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), 'utf8');
    const violations = findCSharp6PlusViolations(content);
    assert.deepEqual(violations, [], `${file} contains forbidden C# 6+ syntax: ${JSON.stringify(violations)}`);
  }
});

test('C# 5 static validator catches forbidden C# 6+ constructs while ignoring comments and strings', () => {
  const forbidden = [
    'var s = $"hello {x}";',
    'var y = a?.Prop;',
    'var z = arr?[0];',
    'x ??= 1;',
    'var n = nameof(Foo);',
    'using static System.Math;',
    'if (Int32.TryParse(s, out int v)) {}',
    'TryGetValue(k, out var val);',
    'Method(out int x);',
    'new Mutex(true, "x", out bool created);',
    'public int Count { get; set; } = 1;',
    'var r = x switch { 1 => "a", _ => "b" };',
    'if (obj is string text) {}',
    'public int Value => 42;',
    'static string Name(int id) => id.ToString();',
  ];
  for (const line of forbidden) {
    assert.ok(findCSharp6PlusViolations(line).length > 0, `Expected violation for: ${line}`);
  }

  const validCSharp5 = `
    // comment with $"" and ?. and nameof(x) and out int v
    class Demo {
      public int Count { get; set; }
      string msg = "literal ?. nameof(x) $" + String.Format("{0}", 1);
      Func<int, int> fn = x => x + 1;
      void Parse(string s) {
        int v;
        if (Int32.TryParse(s, out v) && s is string) {}
      }
    }
  `;
  assert.deepEqual(findCSharp6PlusViolations(validCSharp5), []);
});

test('Windows native C++20 helpers and WPF setup engine maintain multi-GPU, dynamic display, monotonic tick, COM RAII, SDDL and PerMonitorV2 invariants', () => {
  const readSrc = name => readFileSync(resolve('src', name), 'utf8');
  const readMedia = name => readFileSync(resolve('media', name), 'utf8');

  const screenCommon = readMedia('src/helper/screen_common.cpp');
  assert.match(screenCommon, /\bEnumDisplayMonitors\b/);
  assert.match(screenCommon, /\bDisplayHasActiveMonitor\b/);
  assert.match(screenCommon, /\bNudgeDesktopForCapture\b/);
  assert.match(screenCommon, /\bEnsureSharingEnabled\b/);
  assert.match(screenCommon, /\bIsDefaultDesktopActive\b/);
  assert.match(screenCommon, /\bWaitForDefaultDesktop\b/);
  assert.match(screenCommon, /std::chrono::steady_clock/);

  const jpegCapture = readMedia('src/helper/jpeg_capture.cpp');
  assert.match(jpegCapture, /\bCreateDXGIFactory1\b/);
  assert.match(jpegCapture, /\bEnumAdapters1\b/);
  assert.match(jpegCapture, /\bPrimaryVendor\b/);
  assert.match(jpegCapture, /\bHALFTONE\b/);
  assert.match(jpegCapture, /LINKSHELL_WINDOWS_PROFILE/);
  assert.match(jpegCapture, /24000000/);
  assert.match(jpegCapture, /scale_mode=bicubic/);
  assert.match(jpegCapture, /flags=bilinear/);
  assert.match(jpegCapture, /gfxcapture=/);
  assert.match(jpegCapture, /-f gdigrab/);
  assert.match(jpegCapture, /bt709/);
  assert.match(jpegCapture, /-rc vbr -cq 19/);
  assert.match(jpegCapture, /scale_d3d11=width=.*:format=nv12/);
  assert.match(jpegCapture, /\bIsDesktopAccessLostLine\b/);
  assert.match(jpegCapture, /\bTryStreamSecureDesktopVideo\b/);
  assert.doesNotMatch(jpegCapture, /-force_key_frames/);
  assert.doesNotMatch(jpegCapture, /-header_spacing\s+1/);

  const screenService = readMedia('src/helper/screen_service.cpp');
  assert.match(screenService, /LinkShellScreenService/);
  assert.match(screenService, /\bConstantTimeEquals\b/);
  assert.match(screenService, /\bApplyAdminOnlyDirectoryAcl\b/);
  assert.match(screenService, /\bCreateProcessAsUserW\b/);
  assert.match(screenService, /\bServiceAttachActiveDesktop\b/);
  assert.match(screenService, /vdd-enable/);
  assert.match(screenService, /vdd-disable/);
  assert.match(screenService, /vdd-configure/);

  const vddInstaller = readMedia('src/helper/vdd_installer.cpp');
  assert.match(vddInstaller, /Root\\\\MttVDD/);
  assert.match(vddInstaller, /L"TrustedPublisher"/);
  assert.doesNotMatch(vddInstaller, /L"Root"/);
  assert.match(vddInstaller, /UpdateDriverForPlugAndPlayDevicesW/);
  assert.match(vddInstaller, /pnputil\.exe/);
  assert.match(vddInstaller, /\bCM_Enable_DevNode\b/);
  assert.match(vddInstaller, /\bCM_Disable_DevNode\b/);

  const fusionHelper = readMedia('src/helper/fusion_helper.cpp');
  assert.doesNotMatch(fusionHelper, /\bGetTickCount\b/);
  assert.doesNotMatch(fusionHelper, /\bGetTickCount64\b/);
  assert.match(fusionHelper, /\bComPtr</);
  assert.match(fusionHelper, /ExcludeClipboardContentFromMonitorProcessing/);

  const cmake = readMedia('CMakeLists.txt');
  assert.match(cmake, /add_executable\(LinkShell\.Screen\b/);
  // Security invariant: LinkShell.Screen.exe (which can be installed as LocalSystem) must never link webrtc.lib.
  const screenTargetBlock = cmake.slice(cmake.indexOf('add_executable(LinkShell.Screen'), cmake.indexOf('if(LINKSHELL_BUILD_MEDIA)'));
  assert.doesNotMatch(screenTargetBlock, /webrtc\.lib/);

  const screenManifest = readMedia('LinkShell.Screen.manifest');
  assert.match(screenManifest, /PerMonitorV2/);
  assert.match(screenManifest, /level="asInvoker"/);

  const installerEngine = readSrc('InstallerEngine.cs');
  assert.match(installerEngine, /\bQueryFullProcessImageNameW\b/);
  assert.match(installerEngine, /catch\s*\(Win32Exception\)/);
  assert.match(installerEngine, /LinkShell\.Media\.exe/);
  assert.match(installerEngine, /LINKSHELL_WINDOWS_MEDIA/);
  assert.match(installerEngine, /"LinkShell\.Viewer"/);
  assert.match(installerEngine, /LINKSHELL_WINDOWS_VIEWER/);

  const installerUpdate = readSrc('InstallerUpdate.cs');
  assert.match(installerUpdate, /"LinkShell\.Viewer"/);
  assert.match(installerUpdate, /"LinkShell\.Viewer\.exe"/);
  // DesktopRunning runs BEFORE InstallerEngine's prepare-update stops the Host; waiting on Host-owned
  // LinkShell.Media.exe / LinkShell.Screen.exe here would deadlock Windows auto-updates for 60s.
  const desktopRunningBlock = installerUpdate.slice(
    installerUpdate.indexOf('bool DesktopRunning()'),
    installerUpdate.indexOf('internal void Launch()'),
  );
  assert.doesNotMatch(desktopRunningBlock, /LinkShell\.Media/);
  assert.doesNotMatch(desktopRunningBlock, /LinkShell\.Screen/);

  const mediaCommon = readMedia('src/common.hpp');
  assert.match(mediaCommon, /\bParentProcessWatchdog\b/);
  assert.match(mediaCommon, /\bOpenProcess\s*\(\s*SYNCHRONIZE\b/);
  assert.match(mediaCommon, /WaitForSingleObject\s*\(\s*parent\s*,\s*0\s*\)/);
  assert.match(mediaCommon, /ParseParentPidArgs/);
  const mediaMain = readMedia('src/main.cpp');
  assert.match(mediaMain, /\bParseParentPidArg\b/);
  assert.match(mediaMain, /\bParentProcessWatchdog\b/);
  assert.match(mediaMain, /type\s*==\s*"native\.candidate"/);
  assert.match(mediaMain, /HandleCandidate\s*\(/);
  const mediaEngineBlock = mediaMain.slice(mediaMain.indexOf('Persistent JSON-lines engine mode'));
  assert.ok(
    mediaEngineBlock.indexOf('parent_watchdog.Start(parent_pid)') >= 0 &&
      mediaEngineBlock.indexOf('parent_watchdog.Start(parent_pid)') < mediaEngineBlock.indexOf('D3DContext::Create(-1, &d3d_err)'),
    'LinkShell.Media.exe --engine mode must start ParentProcessWatchdog before GPU/WebRTC initialization',
  );
  const viewerMain = readMedia('src/viewer/viewer_main.cpp');
  assert.match(viewerMain, /\bParseParentPidArg\b/);
  assert.match(viewerMain, /\bParentProcessWatchdog\b/);
  assert.match(viewerMain, /ParentExited\(\)/);
  assert.match(viewerMain, /\bDecodeThreadMain\b/);
  assert.match(viewerMain, /\bVideoDecodeQueue\b/);
  assert.match(viewerMain, /ls_transport_notify_frame_decoded\s*\([^)]*decode_status\s*\)/);
  assert.match(viewerMain, /cbs\.on_cursor_event\s*=/);
  assert.match(viewerMain, /type\s*==\s*"fullscreen"/);
  assert.match(viewerMain, /\bSelectCandidateIPs\b/);
  assert.match(viewerMain, /\bAF_UNSPEC\b/);
  assert.match(viewerMain, /\bAF_INET6\b/);
  assert.match(viewerMain, /cfg\.stun_servers\s*=/);
  assert.match(viewerMain, /cfg\.turn_servers_json\s*=/);
  assert.match(viewerMain, /\bInspectIceServers\b/);
  assert.match(viewerMain, /has_turn_relay\s*\?\s*6000\s*:\s*1800/);
  assert.match(viewerMain, /cfg\.turn_max_kbps\s*=/);
  assert.match(viewerMain, /cbs\.on_local_candidate\s*=/);
  assert.match(viewerMain, /\bls_transport_add_remote_candidate_json\b/);
  assert.match(viewerMain, /\bls_transport_active_peer_addr\b/);
  assert.match(viewerMain, /kind\s*==\s*"config"/);
  assert.match(viewerMain, /kind\s*==\s*"candidate"/);
  assert.match(viewerMain, /"native\.path"/);
  assert.match(viewerMain, /st\.is_relayed/);

  const d3dDecoder = readMedia('src/viewer/d3d11_decoder.cpp');
  assert.match(d3dDecoder, /\bMFVideoFormat_Y410\b/);
  assert.match(d3dDecoder, /\bDXGI_FORMAT_Y410\b/);
  assert.match(d3dDecoder, /gate_\.ShouldAccept/);
  assert.match(d3dDecoder, /gate_\.OnReset/);
  assert.match(d3dDecoder, /\bkDecodeSoftDiscontinuity\b/);

  const dxgiPresenter = readMedia('src/viewer/dxgi_presenter.cpp');
  assert.match(dxgiPresenter, /\bCreateSwapChainForComposition\b/);
  assert.match(dxgiPresenter, /\bIDCompositionVisual\b/);
  assert.match(dxgiPresenter, /\bDXGI_ERROR_DEVICE_REMOVED\b/);
  assert.match(dxgiPresenter, /\bShouldUseAllowTearing\b/);
  assert.match(dxgiPresenter, /\bGetOrCreateInputView\b/);
  assert.match(dxgiPresenter, /\bGetOrCreateOutputView\b/);
  assert.match(dxgiPresenter, /\bSelectInputColorSpace\b/);
  assert.match(dxgiPresenter, /\bkWmApplyCursor\b/);
  assert.match(dxgiPresenter, /frame\.device_gen\s*!=\s*device_gen_\.load\(\)/);

  const rawInput = readMedia('src/viewer/raw_input_handler.cpp');
  assert.match(rawInput, /\bPackClickPayload\b/);
  assert.match(rawInput, /\bLS_POINTER_FLAG_HAS_SCROLL\b/);
  assert.match(rawInput, /\bMultiClickTracker\b|click_tracker_/);
  assert.match(rawInput, /\bpointer_coalescer_\b/);
  assert.match(rawInput, /\bVK_F11\b/);
  assert.match(rawInput, /\bVK_PROCESSKEY\b/);
  assert.match(rawInput, /\bWM_IME_STARTCOMPOSITION\b/);
  assert.match(rawInput, /ime_composing_\s*\|\|\s*is_non_ascii/);
  assert.match(rawInput, /clamp_to_content/);

  const wasapiPlayer = readMedia('src/viewer/wasapi_audio_player.cpp');
  assert.match(wasapiPlayer, /\bAUDCLNT_STREAMFLAGS_EVENTCALLBACK\b/);
  assert.match(wasapiPlayer, /\bSetEventHandle\b/);
  assert.match(wasapiPlayer, /\bAudioJitterBuffer\b/);
  assert.match(wasapiPlayer, /\bPullAvailableStereoFrames\b/);
  assert.match(wasapiPlayer, /\bEmitUnderrunFadeOut\b/);
  assert.doesNotMatch(wasapiPlayer, /\bSleep\s*\(\s*3\s*\)/);

  const nativeSenderHpp = readMedia('src/native_screen_sender.hpp');
  assert.match(nativeSenderHpp, /#include\s+<strmif\.h>/);
  assert.match(cmake, /synchronization\.lib/);

  const nativeSenderCpp = readMedia('src/native_screen_sender.cpp');
  assert.match(nativeSenderCpp, /static const bool kSupported/);
  assert.match(nativeSenderCpp, /\bQpcNowMicros\b/);
  assert.match(nativeSenderCpp, /\bConvertBgraToNv12Slot\b/);
  assert.match(nativeSenderCpp, /\bReleaseNv12\b/);
  assert.match(nativeSenderCpp, /\bPendingFrameMeta\b/);
  assert.match(nativeSenderCpp, /\bInputThreadMain\b/);
  assert.match(nativeSenderCpp, /\bUnpackClickPayload\b/);
  assert.match(nativeSenderCpp, /\bOpenSecurePipe\b/);
  assert.match(nativeSenderCpp, /\bCODECAPI_AVEncCommonMaxBitRate\b/);
  assert.match(nativeSenderCpp, /\bCODECAPI_AVEncCommonBufferSize\b/);
  assert.match(nativeSenderCpp, /\bcapture_wake_seq_\b/);
  assert.match(nativeSenderCpp, /\bAF_UNSPEC\b/);
  assert.match(nativeSenderCpp, /\bAF_INET6\b/);
  assert.match(nativeSenderCpp, /cfg\.stun_servers\s*=/);
  assert.match(nativeSenderCpp, /cfg\.turn_servers_json\s*=/);
  assert.match(nativeSenderCpp, /\bInspectIceServers\b/);
  assert.match(nativeSenderCpp, /parsed_ice\.has_turn_relay\s*\?\s*6000\s*:\s*2000/);
  assert.match(nativeSenderCpp, /cfg\.turn_max_kbps\s*=/);
  assert.match(nativeSenderCpp, /cbs\.on_local_candidate\s*=/);
  assert.match(nativeSenderCpp, /\bls_transport_add_remote_candidate_json\b/);
  assert.match(nativeSenderCpp, /\bls_transport_active_peer_addr\b/);
  assert.match(nativeSenderCpp, /"native\.candidate"/);
  assert.match(nativeSenderCpp, /"native\.path"/);
  assert.match(nativeSenderCpp, /"native\.activity"/);
  assert.match(nativeSenderCpp, /st\.is_relayed/);

  const dxgiCapturer = readMedia('src/dxgi_capturer.cpp');
  assert.match(dxgiCapturer, /\bGetFrameMoveRects\b/);
  assert.match(dxgiCapturer, /\bComputeCombinedDirtyPct\b/);

  assert.match(mediaCommon, /kLanFloorBps\s*=\s*8'000'000/);
  assert.match(mediaCommon, /kLanFloorWindow\s*=\s*4/);
  assert.match(mediaCommon, /kLanFloorRecalm\s*=\s*30/);
  assert.match(mediaCommon, /kLanFloorMaxLifts\s*=\s*2/);

  const screenSession = readMedia('src/screen_session.cpp');
  assert.match(screenSession, /presume_writable_when_fully_relayed\s*=\s*false/);
  assert.match(screenSession, /ice_candidate_pool_size\s*=\s*0/);
  assert.match(screenSession, /\bhas_turn\b/);
  assert.doesNotMatch(screenSession, /\blan_jumpstarted_\b/);
  assert.doesNotMatch(screenSession, /\bearly_probe_at_ms_\b/);
  assert.ok(
    screenSession.indexOf('if (probe_only) return;') >= 0 &&
      screenSession.indexOf('if (probe_only) return;') < screenSession.indexOf('lan_floor_.Judge('),
    'ScreenSession::OnStats must return early on probe_only before calling lan_floor_.Judge()',
  );

  const manifest = readSrc('app.manifest');
  assert.match(manifest, /PerMonitorV2/);
});
