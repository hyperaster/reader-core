from abc import ABC, abstractmethod
from typing import Any


class SourceAdapter(ABC):
    def __init__(self, row: dict[str, Any]):
        self.row = row
        self.id = str(row["id"])
        self.name = str(row["name"])
        self.base_url = str(row.get("base_url") or "").rstrip("/")
        self.use_proxy = bool(row.get("use_proxy"))

    def image_headers(self) -> dict[str, str]:
        hdrs: dict[str, str] = {}
        if self.base_url:
            hdrs["Referer"] = self.base_url + "/"
        return hdrs

    @abstractmethod
    def popular(self, page: int = 1) -> list[dict[str, Any]]:
        ...

    def latest(self, page: int = 1) -> list[dict[str, Any]]:
        return self.popular(page=page)

    @abstractmethod
    def search(self, query: str, page: int = 1) -> list[dict[str, Any]]:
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
