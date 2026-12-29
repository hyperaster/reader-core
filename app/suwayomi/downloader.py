"""Suwayomi server and Temurin JRE 21 downloader."""
from __future__ import annotations
import fnmatch, hashlib, json, os, platform, re, shutil, subprocess, tarfile, time
import urllib.request
from pathlib import Path, PurePosixPath
from typing import Any, Callable
_UA = "ReaderHub-Suwayomi/1.0"
_RELEASE = "https://api.github.com/repos/Suwayomi/Suwayomi-Server/releases/latest"
_CHUNK = 64 * 1024
def _open(req: urllib.request.Request, proxy: str, timeout: int):
    if proxy:
        return urllib.request.build_opener(urllib.request.ProxyHandler(
            {"http": proxy, "https": proxy})).open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)
def find_java_21(jre_dir: Path) -> tuple[str | None, str]:
    candidates = [str(jre_dir / "bin" / "java")]
    if jre_dir.is_dir():
        candidates.extend(str(p) for p in sorted(jre_dir.rglob("bin/java")))
    if which := shutil.which("java"):
        candidates.append(which)
    for candidate in dict.fromkeys(candidates):
        try:
            proc = subprocess.run([candidate, "-version"], capture_output=True,
                                  text=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            continue
        output = f"{proc.stderr or ''}\n{proc.stdout or ''}"
        m = re.search(r'(?:version\s+"|openjdk\s+|java\s+)"?(\d+(?:\.\d+)*)', output, re.I)
        if m and int(m.group(1).split(".")[0]) >= 21:
            return candidate, m.group(1)
    return None, ""
def _apply_mirror(url: str, mirror: str) -> str:
    base = (mirror or "").strip().rstrip("/")
    if not base or not url.startswith("https://github.com/"):
        return url
    prefix = base + "/"
    return url if url.startswith(prefix) else prefix + url
def _stream_download(url: str, dst: Path, proxy_url: str,
                     on_progress: Callable[[int, int], None] | None = None,
                     timeout: int = 300) -> str:
    dst.parent.mkdir(parents=True, exist_ok=True)
    proxy = (proxy_url or "").strip()
    if proxy.lower().startswith("socks"):
        subprocess.run(["curl", "-fsSL", "--proxy", proxy, "-o", str(dst), url],
                       check=True, timeout=timeout)
        size = dst.stat().st_size
        if on_progress:
            on_progress(size, size)
    else:
        req = urllib.request.Request(url, headers={"User-Agent": _UA})
        with _open(req, proxy, timeout) as resp, dst.open("wb") as f:
            length = resp.headers.get("Content-Length") or "0"
            total = int(length) if str(length).isdigit() else 0
            downloaded = 0
            while chunk := resp.read(_CHUNK):
                f.write(chunk)
                downloaded += len(chunk)
                if on_progress:
                    on_progress(downloaded, total)
    digest = hashlib.sha256()
    with dst.open("rb") as f:
        while chunk := f.read(_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()

def _fetch_bytes(url: str, proxy_url: str, timeout: int = 30) -> bytes:
    proxy = (proxy_url or "").strip()
    if proxy.lower().startswith("socks"):
        return subprocess.run(["curl", "-fsSL", "--proxy", proxy, url],
                              capture_output=True, check=True, timeout=timeout).stdout
    req = urllib.request.Request(url, headers={
        "User-Agent": _UA, "Accept": "application/vnd.github+json"})
    with _open(req, proxy, timeout) as resp:
        return resp.read()
def _remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.exists():
        shutil.rmtree(path)

def _safe_extract(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    with tarfile.open(archive, "r:*") as tar:
        members = tar.getmembers()
        for m in members:
            name = PurePosixPath(m.name)
            target = (root / m.name).resolve()
            if name.is_absolute() or ".." in name.parts or not target.is_relative_to(root):
                raise RuntimeError(f"Unsafe path in JRE archive: {m.name}")
            if m.issym() or m.islnk():
                link = PurePosixPath(m.linkname)
                base = target.parent if m.issym() else root
                if (not m.linkname or link.is_absolute() or
                        not (base / str(link)).resolve().is_relative_to(root)):
                    raise RuntimeError(f"Unsafe link in JRE archive: {m.name}")
        tar.extractall(dest, members=members, filter="data")

def download_jre_21(jre_dir: Path, proxy_url: str = "",
                    on_progress: Callable[[int, int], None] | None = None
                    ) -> tuple[str, str]:
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "aarch64",
            "arm64": "aarch64"}.get(platform.machine().lower())
    if not arch:
        raise RuntimeError(f"Unsupported architecture for JRE 21: {platform.machine()}")
    url = (f"https://api.adoptium.net/v3/binary/latest/21/ga/linux/"
           f"{arch}/jre/hotspot/normal/eclipse")
    parent = jre_dir.parent
    parent.mkdir(parents=True, exist_ok=True)
    archive, extract = parent / ".tmp_jre.tar.gz", parent / ".tmp_jre_extract"
    backup = jre_dir.with_name(jre_dir.name + ".bak")
    try:
        archive.unlink(missing_ok=True); _remove_path(extract)
        _stream_download(url, archive, proxy_url, on_progress)
        _safe_extract(archive, extract)
        java = next((p for p in sorted(extract.rglob("bin/java")) if p.is_file()), None)
        if java is None:
            raise RuntimeError("Downloaded JRE archive does not contain bin/java")
        had_old = jre_dir.exists() or jre_dir.is_symlink()
        if had_old:
            _remove_path(backup); os.replace(jre_dir, backup)
        try:
            shutil.move(str(java.parent.parent), str(jre_dir))
            installed = jre_dir / "bin" / "java"
            os.chmod(installed, installed.stat().st_mode | 0o111)
        except Exception:
            _remove_path(jre_dir)
            if had_old and (backup.exists() or backup.is_symlink()):
                os.replace(backup, jre_dir)
            raise
        _remove_path(backup)
        return find_java_21(jre_dir)
    finally:
        archive.unlink(missing_ok=True); _remove_path(extract)

def _checksum_for(text: str, asset_name: str) -> str | None:
    matches = []
    for line in text.splitlines():
        m = re.search(r"^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$", line)
        if m:
            matches.append((m.group(1).lower(),
                            m.group(2).strip().replace("\\", "/").rsplit("/", 1)[-1]))
    return next((h for h, n in matches if n == asset_name), None)

def download_suwayomi_jar(bin_dir: Path, proxy_url: str = "", github_mirror: str = "",
                          on_progress: Callable[[int, int], None] | None = None
                          ) -> dict[str, Any]:
    bin_dir.mkdir(parents=True, exist_ok=True)
    release = json.loads(_fetch_bytes(_RELEASE, proxy_url).decode("utf-8"))
    assets = release.get("assets") or []
    jar = next((a for a in assets if fnmatch.fnmatch(
        str(a.get("name") or ""), "Suwayomi-Server-*.jar")), None)
    if not jar:
        raise RuntimeError("No Suwayomi-Server-*.jar asset in latest GitHub release")
    name = str(jar.get("name") or "")
    url = str(jar.get("browser_download_url") or "")
    if not url:
        raise RuntimeError(f"Missing download URL for release asset: {name}")
    tmp = bin_dir / ".tmp_suwayomi.jar"
    try:
        asset_url = _apply_mirror(url, github_mirror)
        sha = _stream_download(asset_url, tmp, proxy_url, on_progress)
        sums = next((a for a in assets if a.get("name") == "Checksums.sha256"), None)
        if sums:
            try:
                surl = _apply_mirror(str(sums.get("browser_download_url") or ""), github_mirror)
                expected = _checksum_for(
                    _fetch_bytes(surl, proxy_url).decode("utf-8", "replace"), name) if surl else None
            except Exception:
                expected = None
            if expected and expected.lower() != sha.lower():
                raise ValueError(f"SHA-256 mismatch for {name}")
        os.replace(tmp, bin_dir / "suwayomi-server.jar")
    finally:
        tmp.unlink(missing_ok=True)
    info: dict[str, Any] = {"tag": str(release.get("tag_name") or ""), "asset": name,
                            "sha256": sha, "installed_at": int(time.time())}
    (bin_dir / "version.json").write_text(json.dumps(info, ensure_ascii=False, indent=2),
                                          encoding="utf-8")
    return info
