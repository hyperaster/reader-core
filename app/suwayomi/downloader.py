"""Suwayomi server and Temurin JRE 21 downloader."""
from __future__ import annotations
import fnmatch, hashlib, json, os, platform, re, shutil, stat, subprocess, tarfile, time, zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Callable
from ..core.stream_download import apply_github_mirror, download_file, fetch_bytes
_UA = "ReaderHub-Suwayomi/1.0"
_RELEASE = "https://api.github.com/repos/Suwayomi/Suwayomi-Server/releases/latest"
_CHUNK = 64 * 1024


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        while chunk := stream.read(_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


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


def _stream_download(url: str, dst: Path, proxy_url: str,
                     on_progress: Callable[[int, int], None] | None = None,
                     timeout: int = 300) -> str:
    download_file(
        url,
        Path(dst),
        proxy_url=proxy_url,
        user_agent=_UA,
        on_progress=on_progress,
        read_timeout=float(timeout),
        connect_timeout=min(20.0, float(timeout)),
    )
    return _sha256_file(Path(dst))


def _fetch_bytes(url: str, proxy_url: str, timeout: int = 30) -> bytes:
    return fetch_bytes(
        url,
        proxy_url=proxy_url,
        user_agent=_UA,
        headers={"Accept": "application/vnd.github+json"},
        timeout=float(timeout),
    )


def _remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.exists():
        shutil.rmtree(path)

def _safe_extract(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as zf:
            members = zf.infolist()
            for m in members:
                if "\\" in m.filename or "\x00" in m.filename:
                    raise RuntimeError(f"Unsafe path in ZIP archive: {m.filename}")
                name = PurePosixPath(m.filename)
                target = (root / m.filename).resolve()
                if name.is_absolute() or ".." in name.parts or not target.is_relative_to(root):
                    raise RuntimeError(f"Unsafe path in ZIP archive: {m.filename}")
                if stat.S_ISLNK((m.external_attr >> 16) & 0xFFFF):
                    raise RuntimeError(f"Unsafe link in ZIP archive: {m.filename}")
            zf.extractall(dest, members=members)
        return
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
        download_file(url, archive, proxy_url=proxy_url, user_agent=_UA,
                      on_progress=on_progress, expected_kind="gzip")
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
        asset_mirror = (
            github_mirror
            if apply_github_mirror(url, github_mirror) != url
            else ""
        )
        download_file(url, tmp, proxy_url=proxy_url, mirror=asset_mirror,
                      user_agent=_UA, on_progress=on_progress,
                      expected_kind="zip")
        sha = _sha256_file(tmp)
        sums = next((a for a in assets if a.get("name") == "Checksums.sha256"), None)
        checksum_url = str((sums or {}).get("browser_download_url") or "")
        if not checksum_url:
            raise RuntimeError(f"Checksums.sha256 asset missing for {name}")
        checksum_mirror = (
            github_mirror
            if apply_github_mirror(checksum_url, github_mirror) != checksum_url
            else ""
        )
        checksum_text = fetch_bytes(
            checksum_url,
            proxy_url=proxy_url,
            mirror=checksum_mirror,
            user_agent=_UA,
            headers={"Accept": "text/plain, application/octet-stream, */*"},
            timeout=30.0,
        ).decode("utf-8", "replace")
        expected = _checksum_for(checksum_text, name)
        if not expected:
            raise RuntimeError(f"SHA-256 checksum missing for {name}")
        if expected.lower() != sha.lower():
            raise ValueError(f"SHA-256 mismatch for {name}")
        os.replace(tmp, bin_dir / "suwayomi-server.jar")
    finally:
        tmp.unlink(missing_ok=True)
    info: dict[str, Any] = {"tag": str(release.get("tag_name") or ""), "asset": name,
                            "sha256": sha, "installed_at": int(time.time())}
    (bin_dir / "version.json").write_text(json.dumps(info, ensure_ascii=False, indent=2),
                                          encoding="utf-8")
    return info
