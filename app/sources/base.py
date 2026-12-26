from abc import ABC, abstractmethod
from typing import Any


class SourceAdapter(ABC):
    def __init__(self, row: dict[str, Any]):
        self.row = row
        self.id = str(row["id"])
        self.name = str(row["name"])
        self.base_url = str(row.get("base_url") or "").rstrip("/")
        self.use_proxy = bool(row.get("use_proxy"))
        raw_cfg = row.get("config")
        if isinstance(raw_cfg, dict):
            self.config: dict[str, Any] = dict(raw_cfg)
        else:
            import json

            try:
                self.config = json.loads(row.get("config_json") or "{}")
            except Exception:
                self.config = {}

    def image_headers(self, url: str = "") -> dict[str, str]:
        hdrs: dict[str, str] = {}
        if self.base_url:
            hdrs["Referer"] = self.base_url + "/"
        return hdrs

    def process_image(self, url: str, raw: bytes, content_type: str) -> tuple[bytes, str]:
        """Optional hook for plugins needing in-memory descrambling or transcoding."""
        return raw, content_type

    def filters(self) -> dict[str, Any]:
        """Optional hook for plugins exposing category/sort filters."""
        return {"categories": [], "sorts": []}

    @abstractmethod
    def popular(self, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        ...

    def latest(self, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        return self.popular(page=page, **_kwargs)

    @abstractmethod
    def search(self, query: str, page: int = 1, **_kwargs: Any) -> list[dict[str, Any]]:
        ...

    @abstractmethod
    def detail(self, remote_id: str) -> dict[str, Any]:
        ...

    @abstractmethod
    def chapters(self, remote_id: str) -> list[dict[str, Any]]:
        ...

    @abstractmethod
    def pages(self, remote_chapter_id: str) -> list[str]:
        ...

    def test(self) -> tuple[bool, str, int]:
        import time

        t0 = time.monotonic()
        try:
            items = self.popular(page=1)
            ms = int((time.monotonic() - t0) * 1000)
            return True, f"正常（返回 {len(items)} 条）", ms
        except Exception as exc:
            ms = int((time.monotonic() - t0) * 1000)
            return False, str(exc), ms
