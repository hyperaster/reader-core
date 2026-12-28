import importlib.util
import inspect
import io
import json
import os
import re
import shutil
import zipfile
from pathlib import Path
from typing import Any

from .. import config
from .base import SourceAdapter

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,48}$")
_MAX_PLUGIN_FILES = 200
_MAX_PLUGIN_UNCOMPRESSED = 32 * 1024 * 1024  # 32 MB anti-zip-bomb guard


def read_plugin_manifest(plugin_id: str) -> dict[str, Any]:
    mf = (config.PLUGINS_DIR / plugin_id / "manifest.json").resolve()
    if not mf.is_file():
        return {}
    try:
        data = json.loads(mf.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def install_plugin_zip(zip_bytes: bytes) -> dict[str, Any]:
    config.ensure_dirs()
    if len(zip_bytes) > 20 * 1024 * 1024:
        raise ValueError("插件压缩包超过 20 MB 限制")

    staging: Path | None = None
    backup: Path | None = None
    try:
        zip_file = zipfile.ZipFile(io.BytesIO(zip_bytes), "r")
    except (zipfile.BadZipFile, OSError) as exc:
        raise ValueError("不是有效的 zip 插件压缩包") from exc
    try:
        with zip_file as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_PLUGIN_FILES:
                raise ValueError(f"插件包内文件数量超过上限 ({_MAX_PLUGIN_FILES})")
            total_uncompressed = sum(max(0, i.file_size) for i in infos)
            if total_uncompressed > _MAX_PLUGIN_UNCOMPRESSED:
                raise ValueError("插件解压后体积超过 32 MB 安全限制")

            names = [i.filename for i in infos]
            manifest_member = next((n for n in names if os.path.basename(n) == "manifest.json"), "")
            if not manifest_member:
                raise ValueError("插件压缩包缺少 manifest.json")
            manifest = json.loads(zf.read(manifest_member).decode("utf-8"))
            if not isinstance(manifest, dict):
                raise ValueError("manifest.json 必须为 JSON 对象")
            pid = str(manifest.get("id") or "").strip().lower()
            name = str(manifest.get("name") or pid).strip()
            if not _ID_RE.match(pid):
                raise ValueError("manifest.json 中的 id 必须为 2~49 位小写字母、数字、下划线或连字符")

            root_prefix = os.path.dirname(manifest_member)
            target = (config.PLUGINS_DIR / pid).resolve()
            plugins_root = config.PLUGINS_DIR.resolve()
            if os.path.commonpath([str(plugins_root), str(target)]) != str(plugins_root):
                raise PermissionError("非法插件目录")

            staging = Path(config.PLUGINS_DIR) / f".staging-{pid}-{os.urandom(4).hex()}"
            staging.mkdir(parents=True, exist_ok=False)
            staging_root = staging.resolve()
            written_bytes = 0
            for member in names:
                if member.endswith("/") or "__MACOSX" in member:
                    continue
                rel = member[len(root_prefix):].lstrip("/") if root_prefix and member.startswith(root_prefix) else member
                if not rel or rel.startswith("/") or ".." in Path(rel).parts:
                    continue
                dst = (staging_root / rel).resolve()
                if os.path.commonpath([str(staging_root), str(dst)]) != str(staging_root):
                    continue
                raw_entry = zf.read(member)
                written_bytes += len(raw_entry)
                if written_bytes > _MAX_PLUGIN_UNCOMPRESSED:
                    raise ValueError("插件解压后体积超过安全上限")
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes(raw_entry)

            if not (staging_root / "source.py").is_file():
                raise ValueError("插件压缩包缺少 source.py 入口文件")

        # Validate everything before touching the existing installed plugin, then swap atomically.
        if target.exists():
            backup = Path(config.PLUGINS_DIR) / f".backup-{pid}-{os.urandom(4).hex()}"
            os.replace(target, backup)
        os.replace(staging, target)
        staging = None
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)
            backup = None

        return {
            "id": pid,
            "name": name,
            "version": str(manifest.get("version") or "0.1.0"),
            "base_url": str(manifest.get("base_url") or ""),
            "lang": str(manifest.get("lang") or "zh"),
            "nsfw": bool(manifest.get("nsfw", False)),
            "description": str(manifest.get("description") or ""),
            "use_proxy": bool(manifest.get("use_proxy", False)),
            "config_schema": manifest.get("config_schema") if isinstance(manifest.get("config_schema"), list) else [],
        }
    except Exception as exc:
        if backup is not None and backup.exists():
            try:
                if target.exists():
                    if target.is_dir():
                        shutil.rmtree(target, ignore_errors=True)
                    else:
                        target.unlink()
                os.replace(backup, target)
            except OSError:
                pass
        if isinstance(exc, zipfile.BadZipFile):
            raise ValueError("不是有效的 zip 插件压缩包") from exc
        raise
    finally:
        if staging is not None and staging.exists():
            shutil.rmtree(staging, ignore_errors=True)


class PluginSourceAdapter(SourceAdapter):
    def __init__(self, row: dict[str, Any]):
        super().__init__(row)
        plugin_file = (config.PLUGINS_DIR / self.id / "source.py").resolve()
        if not plugin_file.is_file():
            raise FileNotFoundError(f"插件文件不存在: {plugin_file}")
        # Always include fresh module name tag so hot-reloading an updated plugin zip takes effect immediately
        st = plugin_file.stat()
        mod_name = f"rdhub_plugin_{self.id}_{int(st.st_mtime_ns)}"
        spec = importlib.util.spec_from_file_location(mod_name, str(plugin_file))
        if not spec or not spec.loader:
            raise RuntimeError("无法加载 Python 插件模块")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        cls = getattr(mod, "Source", None)
        if cls is None:
            raise RuntimeError("插件 source.py 必须导出 Source 类")
        self._impl = cls({**row, "config": self.config})

    def image_headers(self, url: str = "") -> dict[str, str]:
        if hasattr(self._impl, "image_headers"):
            try:
                return dict(self._impl.image_headers(url))
            except TypeError:
                return dict(self._impl.image_headers())
        return super().image_headers(url)

    def process_image(self, url: str, raw: bytes, content_type: str) -> tuple[bytes, str]:
        if hasattr(self._impl, "process_image"):
            return self._impl.process_image(url, raw, content_type)
        return raw, content_type

    def _call_with_supported_kwargs(self, fn: Any, **kwargs: Any) -> Any:
        try:
            sig = inspect.signature(fn)
        except (TypeError, ValueError):
            return fn(**kwargs)
        params = sig.parameters
        if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
            return fn(**kwargs)
        filtered = {k: v for k, v in kwargs.items() if k in params}
        # Let exceptions raised by the plugin propagate unchanged instead of retrying with wrong parameters.
        return fn(**filtered)

    def filters(self) -> dict[str, Any]:
        if hasattr(self._impl, "filters"):
            try:
                res = self._impl.filters()
                if isinstance(res, dict):
                    return res
            except Exception:
                pass
        if hasattr(self._impl, "categories"):
            try:
                cats = self._impl.categories()
                if isinstance(cats, list):
                    return {"categories": cats, "sorts": []}
            except Exception:
                pass
        return super().filters()

    def popular(self, page: int = 1, **kwargs: Any) -> list[dict[str, Any]]:
        return list(self._call_with_supported_kwargs(self._impl.popular, page=page, **kwargs))

    def latest(self, page: int = 1, **kwargs: Any) -> list[dict[str, Any]]:
        fn = self._impl.latest if hasattr(self._impl, "latest") else self._impl.popular
        return list(self._call_with_supported_kwargs(fn, page=page, **kwargs))

    def search(self, query: str, page: int = 1, **kwargs: Any) -> list[dict[str, Any]]:
        return list(self._call_with_supported_kwargs(self._impl.search, query=query, page=page, **kwargs))

    def detail(self, remote_id: str) -> dict[str, Any]:
        return dict(self._impl.detail(remote_id))

    def chapters(self, remote_id: str) -> list[dict[str, Any]]:
        return list(self._impl.chapters(remote_id))

    def pages(self, remote_chapter_id: str) -> list[str]:
        return list(self._impl.pages(remote_chapter_id))

    def test(self) -> tuple[bool, str, int]:
        if hasattr(self._impl, "test"):
            return self._impl.test()
        return super().test()
