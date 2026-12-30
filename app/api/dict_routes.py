"""API routes for offline dictionary lookup and managed pack lifecycle."""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import unquote

from ..reader import dict_engine


def _parse_json(body: bytes) -> dict[str, Any]:
    if not body:
        raise ValueError("请求内容不能为空")
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise ValueError(f"JSON 格式错误: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON 请求体必须是对象")
    return data


def _q1(qs: dict[str, list[str]], key: str, default: str = "") -> str:
    values = qs.get(key)
    return str(values[0]) if values else default


def _handle_lookup(qs: dict[str, list[str]], json_resp, err_resp):
    word = _q1(qs, "word").strip()
    if not word:
        return err_resp("word 不能为空", 400)
    if len(word) > 80:
        return err_resp("word 长度不能超过 80 个字符", 400)
    lang = (_q1(qs, "lang", "auto").strip().lower() or "auto")
    if lang not in ("auto", "zh", "en", "ja"):
        return err_resp("lang 必须是 auto、zh、en 或 ja", 400)
    candidates: list[str] = []
    raw_candidates = _q1(qs, "candidates")
    if raw_candidates:
        for part in raw_candidates.split(","):
            candidate = part.strip()
            if candidate:
                candidates.append(candidate)
            if len(candidates) >= 24:
                break
    phrase_window = _q1(qs, "phrase_window")[:200]
    raw_offset = _q1(qs, "phrase_offset").strip()
    try:
        phrase_offset = int(raw_offset) if raw_offset else -1
    except ValueError:
        phrase_offset = -1
    try:
        result = dict_engine.lookup(
            word,
            lang,
            candidates,
            phrase_window=phrase_window,
            phrase_offset=phrase_offset,
        )
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except Exception as exc:
        return err_resp(f"词典查询失败: {exc}", 500)
    return json_resp(result)


def _handle_admin(
    method: str,
    path: str,
    body: bytes,
    json_resp,
    err_resp,
):
    if method == "GET" and path == "/api/admin/dict/status":
        return json_resp({"ok": True, "dicts": dict_engine.get_status()})
    if method == "POST" and path == "/api/admin/dict/download":
        try:
            data = _parse_json(body)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        lang = str(data.get("lang") or "").strip().lower()
        if lang not in ("zh", "en", "ja", "all"):
            return err_resp("lang 必须是 zh、en、ja 或 all", 400)
        try:
            statuses = dict_engine.trigger_download(lang)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(f"启动词典下载失败: {exc}", 500)
        return json_resp({"ok": True, "dicts": statuses})
    match = re.fullmatch(r"/api/admin/dict/([^/]+)", path)
    if method == "DELETE" and match:
        lang = unquote(match.group(1)).strip().lower()
        if lang not in ("zh", "en", "ja"):
            return err_resp("lang 必须是 zh、en 或 ja", 400)
        try:
            statuses = dict_engine.delete_dict(lang)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(f"删除词典失败: {exc}", 500)
        return json_resp({"ok": True, "dicts": statuses})
    return None


def handle_dict_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    user: dict,
) -> "ApiResponse | None":
    from .router import err_resp, json_resp

    method = str(method or "").upper()
    path = (str(path or "/").rstrip("/") or "/")
    if method == "GET" and path == "/api/reader/dict/lookup":
        return _handle_lookup(qs, json_resp, err_resp)
    if method == "GET" and path == "/api/reader/dict/status":
        return json_resp({"ok": True, "dicts": dict_engine.get_status()})
    if path.startswith("/api/admin/dict"):
        if not isinstance(user, dict) or not user.get("is_admin"):
            return err_resp("仅管理员可执行此操作", 403)
        return _handle_admin(
            method, path, body, json_resp, err_resp
        )
    return None
