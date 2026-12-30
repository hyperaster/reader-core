from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from typing import Any
from urllib.parse import unquote

from .. import db
from ..suwayomi import client as suwayomi_client, manager as suwayomi_manager


def _parse_json(body: bytes) -> dict[str, Any]:
    if not body:
        return {}
    try:
        data = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise ValueError(f"JSON 格式错误: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON 对象格式错误")
    return data


def _q1(qs: dict[str, list[str]], key: str, default: str = "") -> str:
    vals = qs.get(key)
    return vals[0] if vals else default


def _int(value: Any, default: int = 1) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _decode_apk_base64(value: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"apk_base64 解码失败: {exc}") from exc


def _clear_cloud_shelf_unread(uid: int, source_id: str, remote_id: str = "") -> None:
    """Best-effort clear unread badges when the user opens cloud chapters/pages."""
    rid = str(remote_id or "").strip()
    if not rid:
        return
    try:
        with db.write_tx() as conn:
            conn.execute(
                "UPDATE shelf_items SET unread_count = 0 "
                "WHERE user_id = ? AND item_type = 'cloud' "
                "AND cloud_source_id = ? AND cloud_remote_id = ?",
                (uid, source_id, rid),
            )
    except Exception:
        pass


def _handle_image_proxy(qs: dict[str, list[str]], json_resp, err_resp, bin_resp):
    img_path = _q1(qs, "path").strip()
    if not img_path or not img_path.startswith("/api/"):
        return err_resp("path 必须以 /api/ 开头", 400)
    try:
        raw, ctype = suwayomi_client.proxy_image(img_path)
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except suwayomi_client.SuwayomiError as exc:
        return err_resp(str(exc), exc.status_code)
    except Exception as exc:
        return err_resp(f"代理图片失败: {exc}", 502)
    etag = '"' + hashlib.sha1(img_path.encode()).hexdigest()[:16] + "-" + str(len(raw)) + '"'
    return bin_resp(raw, ctype, cache_max_age=86400, etag=etag)


def _handle_admin_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    json_resp,
    err_resp,
):
    try:
        if method == "GET" and path == "/api/admin/suwayomi/status":
            return json_resp({"ok": True, "status": suwayomi_manager.get_status()})

        if method == "POST" and path == "/api/admin/suwayomi/download":
            return json_resp(
                {"ok": True, "status": suwayomi_manager.trigger_download(auto_start=True)}
            )

        if method == "POST" and path == "/api/admin/suwayomi/start":
            return json_resp({"ok": True, "status": suwayomi_manager.start_managed()})

        if method == "POST" and path == "/api/admin/suwayomi/stop":
            return json_resp({"ok": True, "status": suwayomi_manager.stop_managed()})

        if method == "POST" and path == "/api/admin/suwayomi/restart":
            return json_resp({"ok": True, "status": suwayomi_manager.restart_managed()})

        if method == "POST" and path == "/api/admin/suwayomi/uninstall":
            data = _parse_json(body)
            purge_data = bool(data.get("purge_data"))
            return json_resp(
                {"ok": True, "status": suwayomi_manager.uninstall_kernel(purge_data=purge_data)}
            )

        if method == "POST" and path == "/api/admin/suwayomi/test":
            data = _parse_json(body)
            res = suwayomi_client.test_connection(
                override_url=str(data.get("url") or ""),
                override_user=str(data.get("auth_user") or ""),
                override_pass=str(data.get("auth_pass") or ""),
            )
            return json_resp(res)

        if method == "GET" and path == "/api/admin/suwayomi/repos":
            return json_resp({"ok": True, "repos": suwayomi_client.list_repos()})

        if method == "POST" and path == "/api/admin/suwayomi/repos":
            data = _parse_json(body)
            url = str(data.get("url") or "").strip()
            if not url:
                return err_resp("url 不能为空", 400)
            return json_resp({"ok": True, "repos": suwayomi_client.add_repo(url)})

        if method == "DELETE" and path == "/api/admin/suwayomi/repos":
            url = _q1(qs, "url").strip()
            if not url and body:
                url = str(_parse_json(body).get("url") or "").strip()
            if not url:
                return err_resp("url 不能为空", 400)
            return json_resp({"ok": True, "repos": suwayomi_client.remove_repo(url)})

        if method == "GET" and path == "/api/admin/suwayomi/extensions":
            refresh = _q1(qs, "refresh").strip().lower() in ("1", "true", "yes")
            items = suwayomi_client.list_extensions(refresh=refresh)
            return json_resp({"ok": True, "items": items})

        if method == "POST" and path == "/api/admin/suwayomi/extensions/action":
            data = _parse_json(body)
            pkg_name = str(data.get("pkg_name") or "").strip()
            action = str(data.get("action") or "").strip()
            if not pkg_name or not action:
                return err_resp("pkg_name 和 action 不能为空", 400)
            extension = suwayomi_client.update_extension(pkg_name, action)
            return json_resp({"ok": True, "extension": extension})

        if method == "POST" and path == "/api/admin/suwayomi/extensions/upload":
            ctype = ""
            for key, value in req_headers.items():
                if key.lower() == "content-type":
                    ctype = str(value or "").lower()
                    break
            filename = ""
            for key, value in req_headers.items():
                if key.lower() == "x-filename":
                    filename = unquote(str(value or "")).strip()
                    break
            if body and "json" in ctype:
                data = _parse_json(body)
                filename = filename or str(data.get("filename") or "").strip()
                apk_base64 = str(data.get("apk_base64") or "").strip()
                if not apk_base64:
                    return err_resp("apk_base64 不能为空", 400)
                try:
                    raw_bytes = _decode_apk_base64(apk_base64)
                except ValueError as exc:
                    return err_resp(str(exc), 400)
            else:
                raw_bytes = body
                if not raw_bytes and "json" in ctype:
                    data = _parse_json(body)
                    filename = filename or str(data.get("filename") or "").strip()
                    apk_base64 = str(data.get("apk_base64") or "").strip()
                    if not apk_base64:
                        return err_resp("上传内容不能为空", 400)
                    try:
                        raw_bytes = _decode_apk_base64(apk_base64)
                    except ValueError as exc:
                        return err_resp(str(exc), 400)
                if not raw_bytes:
                    return err_resp("上传内容不能为空", 400)
            filename = filename or "extension.apk"
            extension = suwayomi_client.install_external_apk(filename, raw_bytes)
            return json_resp({"ok": True, "extension": extension})

        m = re.fullmatch(r"/api/admin/suwayomi/sources/([^/]+)/preferences", path)
        if m:
            sid = unquote(m.group(1))
            if method == "GET":
                return json_resp(
                    {"ok": True, "items": suwayomi_client.get_source_preferences(sid)}
                )
            if method == "PUT":
                data = _parse_json(body)
                if "position" not in data or isinstance(data.get("position"), bool):
                    return err_resp("position 必须是非负整数", 400)
                raw_position = data.get("position")
                if isinstance(raw_position, float) and not raw_position.is_integer():
                    return err_resp("position 必须是非负整数", 400)
                position = _int(data.get("position"), -1)
                if position < 0:
                    return err_resp("position 必须是非负整数", 400)
                change = data.get("change")
                if not isinstance(change, dict):
                    return err_resp("change 必须是对象", 400)
                if "position" in change:
                    return err_resp("change 不能包含 position", 400)
                return json_resp(
                    {
                        "ok": True,
                        "items": suwayomi_client.update_source_preference(
                            sid, position, change
                        ),
                    }
                )
    except suwayomi_client.SuwayomiError as exc:
        return err_resp(str(exc), exc.status_code)
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except Exception as exc:
        return err_resp(f"Suwayomi 操作失败: {exc}", 502)
    return None


def _handle_browsing_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    body: bytes,
    uid: int,
    json_resp,
    err_resp,
):
    if method == "GET" and path == "/api/sources":
        settings = db.get_settings()
        if not settings.get("cloud_enabled"):
            return json_resp(
                {
                    "ok": True,
                    "enabled": False,
                    "kernel": suwayomi_manager.get_status(),
                    "items": [],
                }
            )
        try:
            items = suwayomi_client.list_sources()
        except Exception as exc:
            kernel = {}
            try:
                kernel = suwayomi_manager.get_status()
            except Exception:
                kernel = {}
            return json_resp(
                {
                    "ok": True,
                    "enabled": True,
                    "kernel": kernel,
                    "items": [],
                    "warning": str(exc),
                }
            )
        return json_resp(
            {
                "ok": True,
                "enabled": True,
                "kernel": suwayomi_manager.get_status(),
                "items": items,
            }
        )

    m = re.fullmatch(r"/api/sources/([^/]+)/filters", path)
    if method == "GET" and m:
        sid = unquote(m.group(1))
        if not db.get_settings().get("cloud_enabled"):
            return err_resp("云端书库功能未开启", 503)
        try:
            return json_resp(
                {"ok": True, "filters": suwayomi_client.get_source_filters(sid)}
            )
        except suwayomi_client.SuwayomiError as exc:
            return err_resp(str(exc), exc.status_code)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(str(exc), 502)

    m = re.fullmatch(r"/api/sources/([^/]+)/search", path)
    if method == "POST" and m:
        sid = unquote(m.group(1))
        if not db.get_settings().get("cloud_enabled"):
            return err_resp("云端书库功能未开启", 503)
        try:
            data = _parse_json(body)
            raw_page = data.get("page", 1)
            if isinstance(raw_page, bool):
                return err_resp("page 必须为 >= 1 的整数", 400)
            if isinstance(raw_page, float) and not raw_page.is_integer():
                return err_resp("page 必须为 >= 1 的整数", 400)
            page = _int(raw_page, -1)
            if page < 1:
                return err_resp("page 必须为 >= 1 的整数", 400)
            raw_query = data.get("query", "")
            if not isinstance(raw_query, str):
                return err_resp("query 必须是字符串", 400)
            raw_filters = data.get("filters")
            if raw_filters is None:
                filters = None
            elif isinstance(raw_filters, list):
                filters = raw_filters
            else:
                return err_resp("filters 必须是列表", 400)
            res = suwayomi_client.fetch_source_manga(
                sid, "SEARCH", page=page, query=raw_query, filters=filters
            )
            return json_resp({"ok": True, **res})
        except suwayomi_client.SuwayomiError as exc:
            return err_resp(str(exc), exc.status_code)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        except Exception as exc:
            return err_resp(str(exc), 502)

    if method != "GET":
        return None

    m = re.fullmatch(
        r"/api/sources/([^/]+)/(popular|latest|search|detail|chapters|pages)", path
    )
    if not m:
        return None
    sid, action = unquote(m.group(1)), m.group(2)
    if not db.get_settings().get("cloud_enabled"):
        return err_resp("云端书库功能未开启", 503)
    try:
        if action == "popular":
            page = max(1, _int(_q1(qs, "page", "1"), 1))
            res = suwayomi_client.fetch_source_manga(sid, "POPULAR", page=page)
            return json_resp({"ok": True, **res})
        if action == "latest":
            page = max(1, _int(_q1(qs, "page", "1"), 1))
            res = suwayomi_client.fetch_source_manga(sid, "LATEST", page=page)
            return json_resp({"ok": True, **res})
        if action == "search":
            page = max(1, _int(_q1(qs, "page", "1"), 1))
            q = _q1(qs, "q")
            res = suwayomi_client.fetch_source_manga(
                sid, "SEARCH", page=page, query=q
            )
            return json_resp({"ok": True, **res})
        if action == "detail":
            rid = _q1(qs, "remote_id")
            return json_resp(
                {"ok": True, "detail": suwayomi_client.get_manga_detail(rid)}
            )
        if action == "chapters":
            rid = _q1(qs, "remote_id")
            chapters = suwayomi_client.get_manga_chapters(rid)
            _clear_cloud_shelf_unread(uid, sid, remote_id=rid)
            return json_resp({"ok": True, "chapters": chapters})
        if action == "pages":
            cid = _q1(qs, "chapter_id")
            rid = _q1(qs, "remote_id")
            pages = suwayomi_client.get_chapter_pages(cid)
            if rid:
                _clear_cloud_shelf_unread(uid, sid, remote_id=rid)
            return json_resp({"ok": True, "pages": pages})
    except suwayomi_client.SuwayomiError as exc:
        return err_resp(str(exc), exc.status_code)
    except ValueError as exc:
        return err_resp(str(exc), 400)
    except Exception as exc:
        return err_resp(str(exc), 502)
    return None


def handle_suwayomi_routes(
    method: str,
    path: str,
    qs: dict[str, list[str]],
    req_headers: dict[str, str],
    body: bytes,
    user: dict,
) -> "ApiResponse | None":
    from .router import ApiResponse, bin_resp, err_resp, json_resp

    uid = int(user["id"])

    if method == "GET" and path == "/api/suwayomi/image":
        return _handle_image_proxy(qs, json_resp, err_resp, bin_resp)

    if path.startswith("/api/admin/suwayomi"):
        if not user.get("is_admin"):
            return err_resp("仅管理员可执行此操作", 403)
        return _handle_admin_routes(
            method, path, qs, req_headers, body, json_resp, err_resp
        )

    if path == "/api/sources" or path.startswith("/api/sources/"):
        return _handle_browsing_routes(
            method, path, qs, body, uid, json_resp, err_resp
        )

    return None
