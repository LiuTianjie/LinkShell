#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["oss2==2.19.1", "cryptography==46.0.3"]
# ///
"""Publish signed LinkShell desktop artifacts to Alibaba Cloud OSS (behind ESA),
verify public ESA downloads & signatures, optionally dual-sync to GitHub Releases
and GitHub Pages appcasts, and activate mutable update feeds.

Follows LinkShellReleasePublisher least-privilege constraints:
  - Always operates strictly under `linkshell/` prefix on bucket `itool-release`.
  - Omits `x-oss-object-acl` so uploads inherit the private bucket ACL.
  - Never prints credentials or signed request headers.
"""
from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

REPO_ROOT = Path(__file__).resolve().parent.parent
RELEASE_CONFIG = json.loads((REPO_ROOT / "apps/mac/config/desktop-release.json").read_text(encoding="utf-8"))
BUCKET_NAME = "itool-release"
REGION = "cn-beijing"
ENDPOINT = "https://oss-cn-beijing.aliyuncs.com"
PUBLIC_BASE = RELEASE_CONFIG.get("downloadsBaseURL", "https://downloads.itool.tech/linkshell").rstrip("/")
GITHUB_DOWNLOADS = "https://github.com/LiuTianjie/LinkShell/releases/download/"
PUBLIC_ED_KEY = RELEASE_CONFIG["publicEDKey"]
PREFIX = "linkshell"
IMMUTABLE = "public, max-age=31536000, immutable"
MUTABLE = "public, max-age=60, s-maxage=60"
SPARKLE_NS = "http://www.andymatuschak.org/xml-namespaces/sparkle"
ET.register_namespace("sparkle", SPARKLE_NS)


def semver_key(version: str) -> tuple[int, int, int, int, tuple]:
    m = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?", version)
    if not m:
        raise ValueError(f"Invalid version: {version}")
    major, minor, patch = int(m[1]), int(m[2]), int(m[3])
    pre = m[4]
    if not pre:
        return (major, minor, patch, 1, ())
    parts = tuple((0, int(p)) if p.isdigit() else (1, p) for p in pre.split("."))
    return (major, minor, patch, 0, parts)


def sha256_path(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def canonical_json_bytes(payload: dict) -> bytes:
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def verify_ed25519(data: bytes, signature_b64: str, label: str) -> None:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    sig = base64.b64decode(signature_b64, validate=True)
    if len(sig) != 64:
        raise ValueError(f"Invalid Ed25519 signature length for {label}")
    pub = Ed25519PublicKey.from_public_bytes(base64.b64decode(PUBLIC_ED_KEY, validate=True))
    pub.verify(sig, data)


def artifact_url(version: str, name: str) -> str:
    return f"{PUBLIC_BASE}/{version}/{urllib.parse.quote(name)}"


def bucket_client():
    import oss2
    from oss2.credentials import EnvironmentVariableCredentialsProvider
    cred_path = Path(os.environ.get("ITOOL_RELEASE_CREDENTIALS", "~/.config/itool-release/credentials.json")).expanduser()
    if cred_path.exists():
        if cred_path.stat().st_mode & 0o077:
            raise ValueError(f"Restrict credential permissions first: chmod 600 {cred_path}")
        values = json.loads(cred_path.read_text(encoding="utf-8"))
        for field, env in (
            ("access_key_id", "OSS_ACCESS_KEY_ID"),
            ("access_key_secret", "OSS_ACCESS_KEY_SECRET"),
            ("security_token", "OSS_SESSION_TOKEN"),
        ):
            if values.get(field):
                os.environ.setdefault(env, values[field])
    if not os.environ.get("OSS_ACCESS_KEY_ID") or not os.environ.get("OSS_ACCESS_KEY_SECRET"):
        raise ValueError(f"Configure OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET or {cred_path}")
    auth = oss2.ProviderAuthV4(EnvironmentVariableCredentialsProvider())
    return oss2.Bucket(auth, ENDPOINT, BUCKET_NAME, region=REGION, connect_timeout=60)


def read_object(bucket, key: str) -> bytes | None:
    import oss2
    try:
        return bucket.get_object(key).read()
    except oss2.exceptions.NoSuchKey:
        return None


def upload_object(bucket, key: str, value: Path | bytes, *, immutable: bool, scratch: Path) -> None:
    import oss2
    if not key.startswith(f"{PREFIX}/"):
        raise ValueError(f"Refusing to write outside {PREFIX}/: {key}")
    if isinstance(value, Path):
        sha, size = sha256_path(value), value.stat().st_size
    else:
        sha, size = hashlib.sha256(value).hexdigest(), len(value)
    try:
        existing = bucket.head_object(key)
    except oss2.exceptions.NoSuchKey:
        existing = None
    if immutable and existing is not None:
        if existing.headers.get("x-oss-meta-sha256") != sha or existing.content_length != size:
            raise ValueError(f"Refusing to replace immutable object with different bytes: {key}")
        print(f"Already verified in OSS: {key} ({size:,} bytes)", flush=True)
        return
    content_type = mimetypes.guess_type(key)[0] or "application/octet-stream"
    if key.endswith(".xml"):
        content_type = "application/xml; charset=utf-8"
    elif key.endswith(".json"):
        content_type = "application/json; charset=utf-8"
    elif key.endswith((".txt", ".sha256")):
        content_type = "text/plain; charset=utf-8"
    # IMPORTANT: Omit x-oss-object-acl so uploads inherit the private bucket ACL.
    headers = {
        "Cache-Control": IMMUTABLE if immutable else MUTABLE,
        "Content-Type": content_type,
        "x-oss-meta-sha256": sha,
    }
    if key.endswith((".html", ".json", ".xml", ".txt", ".sha256")):
        headers["Content-Disposition"] = "inline"
    else:
        headers["Content-Disposition"] = f'attachment; filename="{Path(key).name}"'
    if immutable:
        headers["x-oss-forbid-overwrite"] = "true"
    if isinstance(value, Path):
        oss2.resumable_upload(
            bucket,
            key,
            str(value),
            headers=headers,
            store=oss2.ResumableStore(root=str(scratch)),
            multipart_threshold=16 * 1024**2,
            part_size=8 * 1024**2,
            num_threads=4,
        )
    else:
        headers["Content-MD5"] = base64.b64encode(hashlib.md5(value).digest()).decode()
        bucket.put_object(key, value, headers=headers)
    remote = bucket.head_object(key)
    if remote.content_length != size or remote.headers.get("x-oss-meta-sha256") != sha:
        raise ValueError(f"Remote OSS metadata verification failed: {key}")
    print(f"Uploaded to OSS: {key} ({size:,} bytes)", flush=True)


def verify_esa_download(url: str, expected_size: int, expected_sha256: str, name: str) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "LinkShell-release/1"})
    sha, size = hashlib.sha256(), 0
    with urllib.request.urlopen(req, timeout=180) as response:
        if response.status != 200:
            raise ValueError(f"ESA GET returned HTTP {response.status} for {name}")
        while chunk := response.read(1024**2):
            sha.update(chunk)
            size += len(chunk)
    if size != expected_size or sha.hexdigest() != expected_sha256:
        raise ValueError(f"ESA download checksum/size mismatch for {name}: got {size} bytes / {sha.hexdigest()}")
    # Verify Range request & repeat request cacheability on binaries.
    if expected_size >= 1024:
        range_end = min(expected_size - 1, 65535)
        range_req = urllib.request.Request(url, headers={"User-Agent": "LinkShell-release/1", "Range": f"bytes=0-{range_end}"})
        with urllib.request.urlopen(range_req, timeout=30) as r:
            if r.status not in (200, 206):
                raise ValueError(f"ESA Range check failed ({r.status}) for {name}")
            cache_status = r.headers.get("X-Cache") or r.headers.get("X-Swift-CacheTime") or r.headers.get("CF-Cache-Status") or "-"
            print(f"ESA verified: {name} ({size:,} bytes, SHA-256 ok, range={r.status}, cache={cache_status})", flush=True)
    else:
        print(f"ESA verified: {name} ({size:,} bytes, SHA-256 ok)", flush=True)


def validate_mac_appcast(xml_path: Path, arch: str, version: str, files: dict[str, Path]) -> tuple[bytes, set[str]]:
    raw = xml_path.read_bytes()
    root = ET.fromstring(raw)
    items = root.findall("./channel/item")
    if len(items) != 1:
        raise ValueError(f"Appcast {xml_path.name} must contain exactly one <item>")
    item = items[0]
    short_ver = (item.findtext(f"{{{SPARKLE_NS}}}shortVersionString") or "").strip()
    if short_ver != version:
        raise ValueError(f"Appcast {xml_path.name} shortVersionString {short_ver!r} != {version!r}")
    enclosures = list(item.findall("enclosure")) + list(item.findall(f"{{{SPARKLE_NS}}}deltas/enclosure"))
    if not enclosures:
        raise ValueError(f"Appcast {xml_path.name} has no <enclosure>")
    referenced: set[str] = set()
    for enc in enclosures:
        url = enc.get("url", "")
        name = urllib.parse.unquote(Path(urllib.parse.urlparse(url).path).name)
        expected_url = artifact_url(version, name)
        if url != expected_url:
            raise ValueError(f"Appcast {xml_path.name} enclosure URL {url!r} must be {expected_url!r}")
        if name not in files:
            raise ValueError(f"Appcast {xml_path.name} references missing --file {name}")
        file_path = files[name]
        declared_len = int(enc.get("length", "-1"))
        actual_len = file_path.stat().st_size
        if declared_len != actual_len:
            raise ValueError(f"Appcast {xml_path.name} length mismatch for {name}: {declared_len} != {actual_len}")
        sig = enc.get(f"{{{SPARKLE_NS}}}edSignature", "")
        verify_ed25519(file_path.read_bytes(), sig, f"{arch}:{name}")
        referenced.add(name)
    return raw, referenced


def validate_win_manifest(json_path: Path, arch: str, version: str, files: dict[str, Path]) -> bytes:
    raw = json_path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    sig = data.get("signature")
    if not isinstance(sig, str) or not sig:
        raise ValueError(f"Windows manifest {json_path.name} missing signature")
    payload = {k: v for k, v in data.items() if k != "signature"}
    verify_ed25519(canonical_json_bytes(payload), sig, f"win-{arch}:{json_path.name}")
    if data.get("schema") != 1 or data.get("product") != "linkshell" or data.get("platform") != "windows" or data.get("arch") != arch:
        raise ValueError(f"Windows manifest {json_path.name} metadata mismatch")
    matched = False
    for channel in ("stable", "beta"):
        entry = data.get(channel)
        if not entry:
            continue
        if entry.get("version") != version:
            continue
        matched = True
        name = f"LinkShell-Setup-{version}-windows-{arch}.exe"
        if entry.get("name") != name:
            raise ValueError(f"Windows manifest {json_path.name} unexpected name {entry.get('name')!r}")
        if entry.get("url") != artifact_url(version, name):
            raise ValueError(f"Windows manifest {json_path.name} URL mismatch: {entry.get('url')!r}")
        expected_fb = f"{GITHUB_DOWNLOADS}desktop-v{version}/{name}"
        if entry.get("fallbackUrl") and entry.get("fallbackUrl") != expected_fb:
            raise ValueError(f"Windows manifest {json_path.name} fallbackUrl mismatch: {entry.get('fallbackUrl')!r}")
        if name not in files:
            raise ValueError(f"Windows manifest {json_path.name} references missing --file {name}")
        actual_size = files[name].stat().st_size
        actual_sha = sha256_path(files[name])
        if entry.get("size") != actual_size or entry.get("sha256") != actual_sha:
            raise ValueError(f"Windows manifest {json_path.name} size/sha256 mismatch for {name}")
    if not matched:
        raise ValueError(f"Windows manifest {json_path.name} does not contain version {version}")
    return raw


def check_feed_not_downgrade(old_bytes: bytes | None, new_version: str, kind: str, allow_same: bool) -> None:
    if not old_bytes:
        return
    old_ver: str | None = None
    if kind == "xml":
        root = ET.fromstring(old_bytes)
        old_ver = (root.findtext(f"./channel/item/{{{SPARKLE_NS}}}shortVersionString") or "").strip() or None
    else:
        parsed = json.loads(old_bytes.decode("utf-8"))
        stable = parsed.get("stable")
        if isinstance(stable, dict) and isinstance(stable.get("version"), str):
            old_ver = stable["version"]
    if not old_ver:
        return
    if semver_key(new_version) < semver_key(old_ver):
        raise ValueError(f"Refusing to downgrade feed from {old_ver} to {new_version}")
    if not allow_same and semver_key(new_version) == semver_key(old_ver):
        print(f"Note: feed already at version {old_ver}; pass --allow-same-version to refresh it in place", file=sys.stderr)
        raise ValueError(f"Feed already at version {old_ver}")


def sync_github_release(version: str, files: dict[str, Path]) -> None:
    tag = f"desktop-v{version}"
    view = subprocess.run(["gh", "release", "view", tag, "--json", "assets"], capture_output=True, text=True)
    existing: dict[str, int] = {}
    if view.returncode == 0:
        for asset in json.loads(view.stdout).get("assets", []):
            existing[asset["name"]] = int(asset["size"])
    else:
        subprocess.run(["gh", "release", "create", tag, "--latest=false", "--title", f"LinkShell Desktop {version}", "--notes", f"LinkShell Desktop {version}"], check=True)
    to_upload = []
    for name, path in sorted(files.items()):
        size = path.stat().st_size
        if name in existing:
            if existing[name] != size:
                raise ValueError(f"GitHub Release {tag} already has {name} with different size ({existing[name]} != {size})")
            print(f"Already on GitHub Release {tag}: {name} ({size:,} bytes)", flush=True)
            continue
        to_upload.append(str(path))
    if to_upload:
        subprocess.run(["gh", "release", "upload", tag, *to_upload], check=True)
        print(f"Uploaded {len(to_upload)} asset(s) to GitHub Release {tag}", flush=True)


def purge_esa() -> None:
    control_run = Path.home() / ".config/itool-release/reference/control-run.sh"
    purge_script = REPO_ROOT / "scripts/purge-desktop-cdn.py"
    if not control_run.exists():
        raise FileNotFoundError(f"Missing Luma control helper: {control_run}")
    subprocess.run(["bash", str(control_run), str(purge_script)], check=True)


def check_credentials() -> None:
    bucket = bucket_client()
    key = f"{PREFIX}/health.txt"
    origin = bucket.get_object(key).read()
    with urllib.request.urlopen(f"{PUBLIC_BASE}/health.txt", timeout=15) as r:
        public_body = r.read()
        if r.status != 200 or origin != public_body or origin != b"LinkShell downloads OK\n":
            raise ValueError("Health check mismatch between OSS origin and ESA public URL")
    print("LinkShell OSS + ESA credentials and origin verified.")


WINDOWS_BINARY = re.compile(r"LinkShell-(?:Setup-)?\d+\.\d+\.\d+-windows-(?:x64|arm64)\.(?:exe|zip)")


def ensure_windows_checksum_sidecars(files: dict[str, Path]) -> None:
    # Windows builds 0.10.81-0.10.185 (and the GitHub fallback of later ones) only offer a release that has
    # `<installer>.sha256` next to the installer; 0.10.189 shipped without them and those users stalled at 0.10.186.
    sidecar_dir: Path | None = None
    for name, path in sorted(files.items()):
        if not WINDOWS_BINARY.fullmatch(name):
            continue
        digest = sha256_path(path)
        sidecar = f"{name}.sha256"
        if sidecar in files:
            recorded = files[sidecar].read_text("utf-8").split()
            if not recorded or recorded[0].lower() != digest:
                raise ValueError(f"{sidecar} does not match {name}")
            continue
        if sidecar_dir is None:
            sidecar_dir = Path(tempfile.mkdtemp(prefix="linkshell-sha256-"))
        out = sidecar_dir / sidecar
        out.write_text(f"{digest}  {name}\n", "utf-8")
        files[sidecar] = out
        print(f"Generated {sidecar}", flush=True)


def publish(args: argparse.Namespace) -> None:
    semver_key(args.version)
    files: dict[str, Path] = {}
    for raw in args.file or []:
        path = Path(raw).resolve(strict=True)
        if not path.is_file() or path.stat().st_size == 0:
            raise ValueError(f"Missing or empty release file: {path}")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]*", path.name):
            raise ValueError(f"Unsafe release filename: {path.name}")
        if path.name in files:
            raise ValueError(f"Duplicate release filename: {path.name}")
        files[path.name] = path
    if not files:
        raise ValueError("Provide at least one --file to upload")
    ensure_windows_checksum_sidecars(files)

    mutable_feeds: dict[str, tuple[bytes, str]] = {}
    mac_refs: dict[str, set[str]] = {}
    if args.mac_appcast_arm64:
        raw, refs = validate_mac_appcast(Path(args.mac_appcast_arm64).resolve(strict=True), "arm64", args.version, files)
        mutable_feeds[f"{PREFIX}/appcast-arm64.xml"] = (raw, "xml")
        mac_refs["arm64"] = refs
    if args.mac_appcast_x64:
        raw, refs = validate_mac_appcast(Path(args.mac_appcast_x64).resolve(strict=True), "x64", args.version, files)
        mutable_feeds[f"{PREFIX}/appcast-x64.xml"] = (raw, "xml")
        mac_refs["x64"] = refs
    if "arm64" in mac_refs and "x64" in mac_refs:
        overlap = mac_refs["arm64"] & mac_refs["x64"]
        if overlap:
            raise ValueError(f"arm64 and x64 appcasts reference overlapping filenames: {sorted(overlap)}")
    if args.win_manifest_x64:
        raw = validate_win_manifest(Path(args.win_manifest_x64).resolve(strict=True), "x64", args.version, files)
        mutable_feeds[f"{PREFIX}/latest-win-x64.json"] = (raw, "json")
    if args.win_manifest_arm64:
        raw = validate_win_manifest(Path(args.win_manifest_arm64).resolve(strict=True), "arm64", args.version, files)
        mutable_feeds[f"{PREFIX}/latest-win-arm64.json"] = (raw, "json")

    artifacts = [
        {"name": name, "size": path.stat().st_size, "sha256": sha256_path(path), "url": artifact_url(args.version, name)}
        for name, path in sorted(files.items())
    ]
    sums_text = "".join(f"{a['sha256']}  {a['name']}\n" for a in artifacts if not a["name"].endswith((".sha256", ".txt")))
    sums_bytes = sums_text.encode("utf-8")

    plan = {
        "version": args.version,
        "immutableObjects": [f"{PREFIX}/{args.version}/{a['name']}" for a in artifacts] + [f"{PREFIX}/{args.version}/SHA256SUMS.txt"],
        "mutableFeeds": sorted(mutable_feeds.keys()) if not args.prepare else [],
        "syncPages": bool(args.sync_pages and not args.prepare),
        "githubSync": bool(args.github_sync),
        "purge": bool(args.purge and not args.prepare),
    }
    print(json.dumps(plan, ensure_ascii=False, indent=2), flush=True)
    if args.dry_run:
        return

    bucket = bucket_client()
    lock_dir = Path.home() / ".cache/itool-release"
    lock_dir.mkdir(parents=True, exist_ok=True)
    with (lock_dir / "linkshell.lock").open("w") as lock, tempfile.TemporaryDirectory(prefix="linkshell-release-") as tmp:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        scratch = Path(tmp)

        if args.github_sync:
            sync_github_release(args.version, files)

        version_prefix = f"{PREFIX}/{args.version}/"
        for a in artifacts:
            upload_object(bucket, version_prefix + a["name"], files[a["name"]], immutable=True, scratch=scratch)
        upload_object(bucket, version_prefix + "SHA256SUMS.txt", sums_bytes, immutable=True, scratch=scratch)

        # Public ESA download verification gate BEFORE touching any mutable feed.
        for a in artifacts:
            verify_esa_download(a["url"], a["size"], a["sha256"], a["name"])
        verify_esa_download(
            artifact_url(args.version, "SHA256SUMS.txt"),
            len(sums_bytes),
            hashlib.sha256(sums_bytes).hexdigest(),
            "SHA256SUMS.txt",
        )

        if args.prepare or not mutable_feeds:
            print("Prepared and verified via ESA. Mutable update feeds were not changed.", flush=True)
            return

        # Read previous feeds for downgrade guard & rollback.
        previous: dict[str, bytes | None] = {}
        for feed_key, (_, kind) in mutable_feeds.items():
            old_val = read_object(bucket, feed_key)
            check_feed_not_downgrade(old_val, args.version, kind, args.allow_same_version)
            previous[feed_key] = old_val

        written: list[str] = []
        try:
            for feed_key, (raw_bytes, _) in mutable_feeds.items():
                upload_object(bucket, feed_key, raw_bytes, immutable=False, scratch=scratch)
                written.append(feed_key)
        except Exception:
            for feed_key in written:
                if previous.get(feed_key) is not None:
                    upload_object(bucket, feed_key, previous[feed_key], immutable=False, scratch=scratch)
            raise

        if args.sync_pages:
            pages_dir = REPO_ROOT / "docs/site/updates/mac"
            pages_dir.mkdir(parents=True, exist_ok=True)
            for arch in ("arm64", "x64"):
                key = f"{PREFIX}/appcast-{arch}.xml"
                if key in mutable_feeds:
                    out = pages_dir / f"appcast-{arch}.xml"
                    out.write_bytes(mutable_feeds[key][0])
                    print(f"Synced legacy GitHub Pages appcast: {out.relative_to(REPO_ROOT)}", flush=True)

        if args.purge:
            try:
                purge_esa()
            except Exception as exc:
                print(
                    f"Warning: Feeds are live in OSS, but ESA purge failed ({exc}). Feeds will refresh automatically within 60s.",
                    file=sys.stderr,
                )

        print(f"Activated LinkShell {args.version} on {PUBLIC_BASE}/", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-credentials", action="store_true", help="Verify OSS + ESA access without writing")
    parser.add_argument("--version", help="Release version (e.g. 0.10.186)")
    parser.add_argument("--file", action="append", help="Release artifact file to upload (repeatable)")
    parser.add_argument("--mac-appcast-arm64", help="Signed macOS arm64 Sparkle appcast XML")
    parser.add_argument("--mac-appcast-x64", help="Signed macOS x64 Sparkle appcast XML")
    parser.add_argument("--win-manifest-x64", help="Signed Windows x64 JSON manifest")
    parser.add_argument("--win-manifest-arm64", help="Signed Windows arm64 JSON manifest")
    parser.add_argument("--prepare", action="store_true", help="Upload and verify versioned artifacts without activating feeds")
    parser.add_argument("--dry-run", action="store_true", help="Validate locally and print upload plan without network writes")
    parser.add_argument("--sync-pages", action="store_true", help="Also write verified macOS appcasts to docs/site/updates/mac/")
    parser.add_argument("--github-sync", action="store_true", help="Ensure the same binaries exist on GitHub Release desktop-v<version>")
    parser.add_argument("--purge", action="store_true", help="Purge LinkShell mutable manifest paths on ESA via Luma Control")
    parser.add_argument("--allow-same-version", action="store_true", help="Allow refreshing mutable feeds at the same version")
    args = parser.parse_args()
    try:
        if args.check_credentials:
            check_credentials()
            return
        if not args.version:
            parser.error("--version is required unless --check-credentials is set")
        publish(args)
    except Exception as exc:
        if type(exc).__module__.startswith("oss2"):
            print(f"OSS failed: {type(exc).__name__} HTTP {getattr(exc, 'status', '?')} {getattr(exc, 'code', '')}", file=sys.stderr)
        else:
            print(f"Publish failed: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
