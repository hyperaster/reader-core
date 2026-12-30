"""Manage the optional Suwayomi kernel process and its persisted state."""
from __future__ import annotations
import atexit, base64, json, re, shutil, subprocess, threading, time, urllib.error, urllib.request
from collections import deque; from pathlib import Path; from typing import Any
from urllib.parse import unquote, urlparse
from .. import config, db
from . import downloader
from . import normalize_http_url
_lock = threading.RLock()
_logs: deque[str] = deque(maxlen=80); _proc: subprocess.Popen[str] | None = None
_downloading, _download_thread = False, None
_info: dict[str, Any] = {"state": "stopped", "stage": "", "error": "", "started": 0.0, "pct": 0.0, "down": 0, "total": 0, "runtime": None}
_MANAGED = {"server.ip", "server.port", "server.webUIEnabled", "server.initialOpenInBrowserEnabled",
    "server.systemTrayEnabled", "server.autoDownloadNewChapters", "server.authMode", "server.socksProxyEnabled",
    "server.socksProxyVersion", "server.socksProxyHost", "server.socksProxyPort", "server.socksProxyUsername", "server.socksProxyPassword"}
def _suwayomi_dir() -> Path: return Path(config.DATA_DIR) / "suwayomi"
def _bin_dir() -> Path: return _suwayomi_dir() / "bin"
def _jre_dir() -> Path: return _suwayomi_dir() / "jre"
def _data_dir() -> Path: return _suwayomi_dir() / "data"
def find_java_21() -> tuple[str | None, str]: return downloader.find_java_21(_jre_dir())
def _port(s: dict[str, Any]) -> int:
    try: return max(1, min(65535, int(s.get("suwayomi_port", 14567))))
    except (TypeError, ValueError): return 14567
def _runtime_key(s: dict[str, Any]) -> tuple[Any, ...]: return (_port(s), bool(s.get("proxy_enabled")), str(s.get("proxy_url") or "").strip())
def _q(v: Any) -> str: return json.dumps(str(v), ensure_ascii=False)
def _write_server_conf(settings: dict[str, Any]) -> list[str]:
    m = {"server.ip": _q("127.0.0.1"), "server.port": str(_port(settings)), "server.webUIEnabled": "false",
        "server.initialOpenInBrowserEnabled": "false", "server.systemTrayEnabled": "false", "server.autoDownloadNewChapters": "false",
        "server.authMode": _q("NONE"), "server.socksProxyEnabled": "false"}
    flags: list[str] = []; proxy_url = str(settings.get("proxy_url") or "").strip()
    if settings.get("proxy_enabled") and proxy_url:
        p = urlparse(proxy_url); scheme, host = p.scheme.lower(), p.hostname or ""
        if scheme.startswith("socks") and host:
            version = "4" if scheme in ("socks4", "socks4a") else "5"
            m.update({"server.socksProxyEnabled": "true", "server.socksProxyVersion": version,
                "server.socksProxyHost": _q(host), "server.socksProxyPort": _q(p.port or 1080)})
            if p.username is not None: m["server.socksProxyUsername"] = _q(unquote(p.username))
            if p.password is not None: m["server.socksProxyPassword"] = _q(unquote(p.password))
        elif scheme in ("http", "https") and host:
            port = p.port or (443 if scheme == "https" else 80)
            flags = [f"-Dhttp.proxyHost={host}", f"-Dhttp.proxyPort={port}",
                f"-Dhttps.proxyHost={host}", f"-Dhttps.proxyPort={port}",
                "-Dhttp.nonProxyHosts=localhost|127.0.0.1"]
    path = _data_dir() / "server.conf"; path.parent.mkdir(parents=True, exist_ok=True)
    kept: list[str] = []
    if path.is_file():
        for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
            match = re.match(r"^\s*([A-Za-z0-9_.-]+)\s*[=:]", raw)
            if not (match and match.group(1) in _MANAGED): kept.append(raw)
    while kept and not kept[-1].strip(): kept.pop()
    body = kept + [f"{k} = {v}" for k, v in m.items()]
    path.write_text("\n".join(body) + "\n", encoding="utf-8")
    return flags
def _read_version() -> str:
    try:
        info = json.loads((_bin_dir() / "version.json").read_text(encoding="utf-8"))
        return str(info.get("tag") or info.get("version") or "") if isinstance(info, dict) else ""
    except Exception: return ""
def get_status() -> dict[str, Any]:
    global _proc
    try: s = db.get_settings()
    except Exception: s = {}
    cloud, managed = bool(s.get("cloud_enabled")), bool(s.get("suwayomi_auto_download", True))
    port, installed = _port(s), (_bin_dir() / "suwayomi-server.jar").is_file()
    try: java_bin, java_version = find_java_21()
    except Exception: java_bin, java_version = None, ""
    with _lock:
        proc, alive = _proc, _proc is not None and _proc.poll() is None
        if proc is not None and not alive:
            code, _proc = proc.returncode, None; _info["started"] = 0.0
            if _info["state"] in ("starting", "running"):
                _info.update(state="error", error=_info["error"] or f"进程已退出 (code {code})")
        state = ("disabled" if not cloud else "external" if not managed else "downloading" if _downloading else
            "running" if alive and _info["state"] == "running" else
            "starting" if _info["state"] == "starting" else
            "error" if _info["error"] or _info["state"] == "error" else
            "stopped" if installed else "not_installed")
        endpoint = "" if not cloud else (f"http://127.0.0.1:{port}" if managed else str(s.get("suwayomi_external_url") or "").strip().rstrip("/"))
        return {"cloud_enabled": cloud, "managed": managed, "state": state, "stage": _info["stage"] if _downloading and _info["stage"] else state,
            "progress_pct": round(float(_info["pct"]), 2), "downloaded_bytes": int(_info["down"]), "total_bytes": int(_info["total"]),
            "installed": installed, "version": _read_version() if installed else "", "java_ready": bool(java_bin), "java_version": str(java_version or ""),
            "pid": proc.pid if alive and proc is not None else None, "endpoint": endpoint,
            "uptime_sec": int(max(0, time.time() - _info["started"])) if alive and _info["started"] else 0,
            "error": str(_info["error"] or ""), "recent_logs": list(_logs)}
def get_active_endpoint() -> tuple[str, dict[str, str]]:
    s = db.get_settings()
    if not s.get("cloud_enabled"): raise RuntimeError("云端书库功能未开启")
    if s.get("suwayomi_auto_download", True): return f"http://127.0.0.1:{_port(s)}", {}
    url = str(s.get("suwayomi_external_url") or "").strip().rstrip("/")
    if not url: raise RuntimeError("未配置外部 Suwayomi 服务地址")
    try:
        url = normalize_http_url(url, label="外部 Suwayomi 地址", allow_query=False).rstrip("/")
    except ValueError as exc:
        raise RuntimeError(str(exc)) from exc
    user, password = str(s.get("suwayomi_auth_user") or ""), str(s.get("suwayomi_auth_pass") or "")
    auth = base64.b64encode(f"{user}:{password}".encode()).decode()
    return url, {"Authorization": f"Basic {auth}"} if user or password else {}
def is_managed_running() -> bool:
    with _lock:
        try: return _proc is not None and _proc.poll() is None
        except Exception: return False
def _read_logs(proc: subprocess.Popen[str]) -> None:
    try:
        for line in proc.stdout or ():
            if str(line).strip():
                with _lock: _logs.append(str(line).rstrip())
    except Exception: pass
def _probe_ready(proc: subprocess.Popen[str], port: int) -> None:
    global _proc
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/graphql", headers={"Accept": "application/json"})
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            with _lock:
                if _proc is proc:
                    _proc, _info["started"] = None, 0.0; _info.update(state="error", stage="error", error=f"Suwayomi 进程已退出 (code {proc.returncode})")
            return
        try:
            with opener.open(req, timeout=2): ready = True
        except urllib.error.HTTPError: ready = True
        except Exception: ready = False
        if ready:
            with _lock:
                if _proc is proc: _info.update(state="running", stage="running", error="")
            return
        time.sleep(0.5)
    with _lock:
        if _proc is proc: _info.update(state="error", stage="error", error="Suwayomi 启动超时")
def start_managed() -> dict[str, Any]:
    global _proc
    with _lock:
        if is_managed_running(): return get_status()
        jar = _bin_dir() / "suwayomi-server.jar"
        if not jar.is_file():
            _info.update(state="error", stage="error", error="未安装 Suwayomi 内核"); return get_status()
        java_bin, _ = find_java_21()
        if not java_bin:
            _info.update(state="error", stage="error", error="未找到 Java 21 运行环境"); return get_status()
        try:
            s, data_dir = db.get_settings(), _data_dir(); data_dir.mkdir(parents=True, exist_ok=True)
            flags = _write_server_conf(s)
            proc = subprocess.Popen([java_bin, "-Xms128m", "-Xmx768m",
                f"-Dsuwayomi.tachidesk.config.server.rootDir={data_dir}",
                "-Djava.awt.headless=true", *flags, "-jar", str(jar)],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        except Exception as exc:
            _info.update(state="error", stage="error", error=f"启动 Suwayomi 失败: {exc}"); return get_status()
        _proc = proc
        _info.update(state="starting", stage="starting", error="", started=time.time(), runtime=_runtime_key(s))
        threading.Thread(target=_read_logs, args=(proc,), daemon=True, name="suwayomi-logs").start()
        threading.Thread(target=_probe_ready, args=(proc, _port(s)), daemon=True, name="suwayomi-ready").start()
        return get_status()
def stop_managed() -> dict[str, Any]:
    global _proc
    with _lock:
        proc = _proc
        if proc is not None:
            try:
                if proc.poll() is None:
                    proc.terminate()
                    try: proc.wait(timeout=5)
                    except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=5)
            except Exception:
                try: proc.kill()
                except Exception: pass
        _proc = None; _info.update(state="stopped", stage="", error="", started=0.0, runtime=None)
    return get_status()
def restart_managed() -> dict[str, Any]:
    stop_managed(); return start_managed()
def _on_progress(downloaded: int, total: int) -> None:
    with _lock:
        _info["down"], _info["total"] = max(0, int(downloaded)), max(0, int(total))
        _info["pct"] = min(100.0, _info["down"] * 100.0 / _info["total"]) if _info["total"] else 0.0
def _download_worker(auto_start: bool) -> None:
    global _downloading, _download_thread
    try:
        s = db.get_settings()
        proxy_url = str(s.get("proxy_url") or "").strip() if s.get("proxy_enabled") else ""
        if not find_java_21()[0]:
            with _lock: _info.update(stage="downloading_jre", pct=0.0, down=0, total=0)
            downloader.download_jre_21(_jre_dir(), proxy_url=proxy_url, on_progress=_on_progress)
            if not find_java_21()[0]: raise RuntimeError("JRE 21 安装后仍不可用")
        with _lock: _info.update(stage="downloading_jar", pct=0.0, down=0, total=0)
        downloader.download_suwayomi_jar(_bin_dir(), proxy_url=proxy_url, github_mirror=str(s.get("suwayomi_github_mirror") or "").strip(),
            on_progress=_on_progress)
    except Exception as exc:
        with _lock:
            _downloading, _download_thread = False, None
            _info.update(state="error", stage="error", error=f"下载 Suwayomi 内核失败: {exc}")
        return
    with _lock: _downloading, _download_thread = False, None; _info.update(stage="")
    try:
        latest = db.get_settings()
        if auto_start and latest.get("cloud_enabled") and latest.get("suwayomi_auto_download", True):
            start_managed()
    except Exception: pass
def trigger_download(auto_start: bool = True) -> dict[str, Any]:
    global _downloading, _download_thread
    with _lock:
        if _download_thread is not None and _download_thread.is_alive(): return get_status()
        _downloading = True; _info.update(state="downloading", stage="downloading_jre", error="", pct=0.0, down=0, total=0)
        _download_thread = threading.Thread(target=_download_worker, args=(auto_start,), daemon=True,
            name="suwayomi-download"); _download_thread.start()
    return get_status()
def uninstall_kernel(purge_data: bool = False) -> dict[str, Any]:
    with _lock:
        if _downloading:
            raise RuntimeError("Suwayomi 内核正在下载，无法卸载")
        stop_managed()
        for path in (_bin_dir(), _jre_dir()): shutil.rmtree(path, ignore_errors=True)
        if purge_data: shutil.rmtree(_data_dir(), ignore_errors=True)
        _info.update(state="stopped", stage="", error="", runtime=None)
    return get_status()
def reconcile_with_settings(settings: dict[str, Any] | None = None) -> dict[str, Any]:
    s = db.get_settings() if settings is None else settings
    if not s.get("cloud_enabled") or not s.get("suwayomi_auto_download", True):
        return stop_managed()
    try: java_ready = bool(find_java_21()[0])
    except Exception: java_ready = False
    with _lock:
        if _downloading: return get_status()
        if (_bin_dir() / "suwayomi-server.jar").is_file() and java_ready:
            if is_managed_running():
                if _info["runtime"] is not None and _info["runtime"] != _runtime_key(s):
                    return restart_managed()
                return get_status()
            return start_managed()
    return trigger_download(auto_start=True)
atexit.register(stop_managed)
