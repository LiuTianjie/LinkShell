import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertGlibcCompat,
  parseMaxGlibcVersion,
  parseSha256File,
  validateElfHeader,
  verifyLinuxBinary,
} from "./verify-linux-package.mjs";

function fakeElf(machine, size = 256 * 1024) {
  const buf = Buffer.alloc(size);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  buf.writeUInt16LE(3, 16); // ET_DYN (PIE)
  buf.writeUInt16LE(machine, 18);
  return buf;
}

test("validateElfHeader accepts matching x64 and arm64 64-bit ELF binaries and rejects mismatches", () => {
  assert.doesNotThrow(() => validateElfHeader(fakeElf(0x3e, 128), "x64"));
  assert.doesNotThrow(() => validateElfHeader(fakeElf(0xb7, 128), "arm64"));

  assert.throws(() => validateElfHeader(fakeElf(0xb7, 128), "x64"), /architecture mismatch/i);
  assert.throws(() => validateElfHeader(fakeElf(0x3e, 128), "arm64"), /architecture mismatch/i);
  assert.throws(() => validateElfHeader(Buffer.from("#!/bin/sh\necho hi\n".padEnd(128, " ")), "x64"), /not an ELF/i);
  assert.throws(() => validateElfHeader(Buffer.alloc(16), "x64"), /too short/i);
});

test("assertGlibcCompat accepts GLIBC <= 2.35 and rejects Ubuntu 24.04 GLIBC 2.38/2.39 symbols", () => {
  const okReadelf = `
Version needs section '.gnu.version_r' contains 2 entries:
  0x0000: Version: 1  File: libc.so.6  Cnt: 5
  0x0010:   Name: GLIBC_2.2.5  Flags: none  Version: 2
  0x0020:   Name: GLIBC_2.17  Flags: none  Version: 3
  0x0030:   Name: GLIBC_2.34  Flags: none  Version: 4
  0x0040:   Name: GLIBC_2.35  Flags: none  Version: 5
`;
  assert.deepEqual(parseMaxGlibcVersion(okReadelf), [2, 35, 0]);
  assert.deepEqual(assertGlibcCompat(okReadelf), [2, 35, 0]);

  const tooNew = `${okReadelf}\n  0x0050:   Name: GLIBC_2.38  Flags: none  Version: 6\n`;
  assert.deepEqual(parseMaxGlibcVersion(tooNew), [2, 38, 0]);
  assert.throws(() => assertGlibcCompat(tooNew), /GLIBC_2\.38/);

  assert.equal(parseSha256File("a".repeat(64) + "  linkshell-screen\n"), "a".repeat(64));
  assert.equal(parseSha256File("not-a-hash"), undefined);
});

test("verifyLinuxBinary validates ELF arch, size, SHA-256 sidecar, and restores 0755 permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "linkshell-verify-linux-"));
  try {
    const bin = join(dir, "linkshell-screen");
    const elf = fakeElf(0x3e, 220 * 1024);
    writeFileSync(bin, elf, { mode: 0o644 });
    chmodSync(bin, 0o644);
    const digest = createHash("sha256").update(elf).digest("hex");
    const shaFile = `${bin}.sha256`;
    writeFileSync(shaFile, `${digest}  linkshell-screen\n`);

    const result = verifyLinuxBinary({ arch: "x64", binaryPath: bin });
    assert.equal(result.arch, "x64");
    assert.equal(result.sha256, digest);
    if (process.platform !== "win32") {
      assert.equal(statSync(bin).mode & 0o111, 0o111);
    }

    // Wrong checksum must fail loudly.
    writeFileSync(shaFile, `${"0".repeat(64)}  linkshell-screen\n`);
    assert.throws(() => verifyLinuxBinary({ arch: "x64", binaryPath: bin }), /SHA-256 mismatch/);

    // Truncated binary must fail loudly.
    const tiny = join(dir, "tiny");
    writeFileSync(tiny, fakeElf(0x3e, 1024));
    assert.throws(() => verifyLinuxBinary({ arch: "x64", binaryPath: tiny }), /unexpectedly small/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
