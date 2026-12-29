import html
import json
import logging
import re
import threading
import time
from typing import Any
from urllib.parse import quote

from .. import db
from ..core import http_client
from ..library import ebook_engine

logger = logging.getLogger(__name__)

_rate_lock = threading.Lock()
_next_req_by_host: dict[str, float] = {}
_SCRAPE_TRANSIENT_MARKER = "_scrape_transient_error"
_scrape_ctx = threading.local()


class _TransientScrapeError(Exception):
    """Network timeout, proxy failure, rate limit or anti-bot challenge."""


_TRANSIENT_STATUS_CODES = {403, 408, 425, 429, 500, 502, 503, 504}
_TRANSIENT_TEXT_RE = re.compile(
    r"(captcha|验证码|人机验证|sec\.douban|access denied|too many requests|rate limit|"
    r"challenge|风险验证|请完成验证|blocked|timeout|timed out|proxy)",
    re.I,
)


def _transient_strict() -> bool:
    return bool(getattr(_scrape_ctx, "strict", False))


def _is_transient_text(text: str) -> bool:
    return bool(text and _TRANSIENT_TEXT_RE.search(text[:4096]))


def _raise_if_transient_status(status: int, raw: bytes | str = b"") -> None:
    if not _transient_strict():
        return
    snippet = raw.decode("utf-8", errors="ignore") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
    if status in _TRANSIENT_STATUS_CODES or _is_transient_text(snippet):
        raise _TransientScrapeError(f"HTTP {status}: {snippet[:120].strip()}")


def _handle_scrape_failure(exc: Exception, default: Any) -> Any:
    if _transient_strict():
        raise _TransientScrapeError(str(exc) or exc.__class__.__name__) from exc
    return default

_scrape_lock = threading.Lock()
_scrape_state: dict[str, Any] = {
    "running": False,
    "started_at": 0,
    "finished_at": 0,
    "total": 0,
    "processed": 0,
    "scraped": 0,
    "failed": 0,
    "current_item": "",
    "last_error": "",
}

_BGM_NOISE_TAGS = {
    "系列", "连载中", "已完结", "单行本", "日本", "小说", "书籍", "图书", "book",
    "未分类", "书", "轻书架", "wenku8", "轻小说单卷", "轻小说分卷", "实体书",
}
_NORM_RE = re.compile(r"[\s\W_]+", re.U)
_STRIP_BRACKETS_RE = re.compile(r"[\[\(【（][^\]\)】）]{1,40}[\]\)】）]")
_VOL_STRIP_RE = re.compile(
    r"[\s_\-~～]*(?:VOL\.?\s*\d+(?:\.\d+)?|EPI[-.\s]*\d+|EP\.?\s*\d+|第\s*\d+\s*[巻卷话話部集]|"
    r"総集編.*|[上下前中後后][巻卷編编]?|\s+\d+(?:\.\d+)?)$",
    re.I,
)
_DLSITE_CODE_RE = re.compile(r"\b([RBV]J\d{6,8})\b", re.I)
_R18_TAG_RE = re.compile(
    r"(?:^|[\s,;/|])(?:r-?18g?|18\+|18禁|成人向?|成年コミック|成人漫画|成人誌|アダルト|エロ|工口|里番|本子|禁漫|nsfw|hentai|adult|eroge|erotica|porn|x-?rated|限制级\(18\)|禁止18岁以下)(?:$|[\s,;/|])",
    re.I,
)
_R15_TAG_RE = re.compile(
    r"(?:^|[\s,;/|])(?:r-?15\+?|15\+|15禁|pg-?15|ecchi|轻度成人|微h|卖肉|杀必死|性暗示|限制级\(15\)|輔導級)(?:$|[\s,;/|])",
    re.I,
)
_ALL_AGE_RE = re.compile(r"(?:全年龄|全年齢|all[\s_-]*ages|一般向|一般コミック)", re.I)


def infer_rating_age(
    *,
    tags: list[str] | None = None,
    extra_texts: list[str] | None = None,
    explicit_nsfw: bool = False,
    explicit_rating: str = "",
) -> str:
    """Normalize age rating into 'all' | 'r15' | 'r18' (or '' if unknown)."""
    if explicit_nsfw:
        return "r18"
    exp = (explicit_rating or "").strip().lower()
    if exp in ("r18", "r-18", "18+", "adult", "nsfw", "hentai", "3"):
        return "r18"
    if exp in ("r15", "r-15", "15+", "pg15", "pg-15", "2"):
        return "r15"
    if exp in ("all", "all_ages", "all-ages", "general", "1"):
        return "all"

    combined_tags = [str(t or "").strip() for t in (tags or []) if str(t or "").strip()]
    for t in combined_tags:
        if _R18_TAG_RE.search(t):
            return "r18"
    for txt in (extra_texts or []):
        s = str(txt or "").strip()
        if s and _R18_TAG_RE.search(s):
            return "r18"

    for t in combined_tags:
        if _R15_TAG_RE.search(t):
            return "r15"
    for txt in (extra_texts or []):
        s = str(txt or "").strip()
        if s and _R15_TAG_RE.search(s):
            return "r15"

    for t in combined_tags:
        if _ALL_AGE_RE.search(t):
            return "all"
    for txt in (extra_texts or []):
        s = str(txt or "").strip()
        if s and _ALL_AGE_RE.search(s):
            return "all"
    return ""


def get_scrape_status() -> dict[str, Any]:
    with _scrape_lock:
        return dict(_scrape_state)


def _polite_wait(host_key: str, min_interval_sec: float = 0.7) -> None:
    """Reserve this host's next allowed request time, then sleep outside the lock.

    Each host gets its own timestamp slot, so a throttled source (e.g. Douban)
    never blocks requests to unrelated sources.
    """
    with _rate_lock:
        now = time.monotonic()
        scheduled = _next_req_by_host.get(host_key, 0.0)
        wait = max(0.0, scheduled - now)
        _next_req_by_host[host_key] = max(now, scheduled) + max(0.0, min_interval_sec)
    if wait > 0:
        time.sleep(wait)


def _norm(s: str) -> str:
    return _NORM_RE.sub("", (s or "").lower())


def _clean_html(raw: str) -> str:
    if not raw:
        return ""
    txt = re.sub(r"<br\s*/?>", "\n", raw, flags=re.I)
    txt = re.sub(r"</p>", "\n", txt, flags=re.I)
    txt = re.sub(r"<[^>]+>", "", txt)
    txt = html.unescape(txt)
    txt = re.sub(r"\n{3,}", "\n\n", txt)
    return txt.strip()[:1600]


def _build_queries(title: str, original_title: str = "") -> list[str]:
    out: list[str] = []
    for raw in (title, original_title):
        t = (raw or "").strip()
        if not t:
            continue
        t_clean = _STRIP_BRACKETS_RE.sub(" ", t).strip()
        t_clean = _VOL_STRIP_RE.sub("", t_clean).strip()
        # Trim subtitle after ~ or :
        short = re.split(r"[\s]*[~～:：\-－—]{1,2}\s*", t_clean)[0].strip()
        for cand in (t_clean, short):
            if cand and len(cand) >= 2 and cand not in out:
                out.append(cand)
    return out[:3]


def _score_candidate(
    local_title: str,
    local_author: str,
    cand_title: str,
    cand_orig: str = "",
    cand_authors: list[str] | None = None,
) -> float:
    lt = _norm(_VOL_STRIP_RE.sub("", _STRIP_BRACKETS_RE.sub("", local_title)))
    if not lt:
        return 0.0
    best_t = 0.0
    for ct_raw in (cand_title, cand_orig):
        ct = _norm(_VOL_STRIP_RE.sub("", _STRIP_BRACKETS_RE.sub("", ct_raw or "")))
        if not ct:
            continue
        if lt == ct:
            best_t = max(best_t, 1.0)
        elif lt in ct or ct in lt:
            ratio = min(len(lt), len(ct)) / max(1, max(len(lt), len(ct)))
            best_t = max(best_t, 0.55 + 0.4 * ratio)
        else:
            # Character bigram overlap (works great for CJK + Latin)
            if len(lt) >= 2 and len(ct) >= 2:
                b1 = {lt[i:i + 2] for i in range(len(lt) - 1)}
                b2 = {ct[i:i + 2] for i in range(len(ct) - 1)}
                jac = len(b1 & b2) / max(1, len(b1 | b2))
                best_t = max(best_t, jac * 0.92)
    if best_t < 0.45:
        return best_t
    bonus = 0.0
    la = _norm(local_author)
    if la and cand_authors:
        for ca in cand_authors:
            can = _norm(ca)
            if can and (la in can or can in la):
                bonus = 0.18
                break
    return min(1.15, best_t + bonus)


# ======================== 1. Bangumi v0 (Book) ========================
def _parse_bgm_subject(item: dict[str, Any]) -> dict[str, Any] | None:
    name = str(item.get("name") or "").strip()
    name_cn = str(item.get("name_cn") or "").strip()
    if not name and not name_cn:
        return None
    meta: dict[str, Any] = {
        "source": "Bangumi",
        "provider_id": str(item.get("id") or ""),
        "title": name_cn or name,
        "original_title": name,
        "author": "",
        "description": str(item.get("summary") or "").strip()[:1600],
        "publisher": "",
        "isbn": "",
        "publish_date": ebook_engine._parse_date_str(str(item.get("date") or "")),
        "community_rating": 0.0,
        "tags": [],
    }
    rating_obj = item.get("rating")
    if isinstance(rating_obj, dict) and isinstance(rating_obj.get("score"), (int, float)):
        meta["community_rating"] = round(float(rating_obj["score"]), 1)
    elif isinstance(item.get("score"), (int, float)):
        meta["community_rating"] = round(float(item["score"]), 1)

    tags: list[str] = []
    for t in item.get("tags") or []:
        if isinstance(t, dict):
            tn = str(t.get("name") or "").strip()
            if tn and tn.lower() not in _BGM_NOISE_TAGS and not (len(tn) == 4 and tn.isdigit()):
                tags.append(tn)
    meta["tags"] = list(dict.fromkeys(tags))[:10]

    authors: list[str] = []
    age_hints: list[str] = []
    for entry in item.get("infobox") or []:
        if not isinstance(entry, dict):
            continue
        k = str(entry.get("key") or "").strip()
        v = entry.get("value")
        v_str = ""
        if isinstance(v, str):
            v_str = v.strip()
        elif isinstance(v, list):
            v_str = ", ".join(str(x.get("v") or "").strip() for x in v if isinstance(x, dict) and x.get("v"))
        if not v_str:
            continue
        if k in ("作者", "原作", "作画"):
            authors.append(v_str)
        elif k in ("出版社", "文库") and not meta["publisher"]:
            meta["publisher"] = v_str[:120]
        elif k == "ISBN" and not meta["isbn"]:
            meta["isbn"] = ebook_engine._extract_isbn(v_str)
        elif k in ("限制级", "年龄限制", "分级", "対象年齢", "レーティング"):
            age_hints.append(v_str)
    if authors:
        meta["author"] = authors[0][:80]
    raw_meta_tags = [str(mt).strip() for mt in (item.get("meta_tags") or []) if str(mt).strip()]
    rating_age = infer_rating_age(
        tags=[*meta["tags"], *raw_meta_tags],
        extra_texts=age_hints,
        explicit_nsfw=bool(item.get("nsfw")),
    )
    if rating_age:
        meta["rating_age"] = rating_age
    return meta


def search_bangumi(query: str, limit: int = 6, use_proxy: bool = False) -> list[dict[str, Any]]:
    _polite_wait("bgm", 0.35)
    url = f"https://api.bgm.tv/v0/search/subjects?limit={max(1, min(10, limit))}"
    payload = json.dumps({"keyword": query.strip(), "filter": {"type": [1]}}, ensure_ascii=False).encode("utf-8")
    try:
        st, data, _ = http_client.fetch_json(
            url,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "User-Agent": "ReaderHub/0.1.3 (https://github.com/hyperaster/reader-core)",
            },
            body=payload,
            timeout=7.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return []
        out: list[dict[str, Any]] = []
        for item in data.get("data") or []:
            if isinstance(item, dict):
                m = _parse_bgm_subject(item)
                if m:
                    out.append(m)
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, [])


def fetch_bangumi_detail(subject_id: str, use_proxy: bool = False) -> dict[str, Any] | None:
    _polite_wait("bgm", 0.35)
    url = f"https://api.bgm.tv/v0/subjects/{quote(subject_id.strip())}"
    try:
        st, data, _ = http_client.fetch_json(
            url,
            headers={"User-Agent": "ReaderHub/0.1.3 (https://github.com/hyperaster/reader-core)"},
            timeout=7.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return None
        return _parse_bgm_subject(data)
    except Exception as exc:
        return _handle_scrape_failure(exc, None)


# ======================== 2. Douban Books ========================
def _douban_suggest(query: str, use_proxy: bool = False) -> list[dict[str, Any]]:
    _polite_wait("douban", 0.85)
    url = f"https://book.douban.com/j/subject_suggest?q={quote(query.strip())}"
    try:
        st, data, _ = http_client.fetch_json(
            url,
            headers={"Accept": "application/json", "Referer": "https://book.douban.com/"},
            timeout=7.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, list):
            _raise_if_transient_status(st)
            return []
        hits: list[dict[str, Any]] = []
        for it in data:
            if not isinstance(it, dict):
                continue
            if it.get("type") and str(it.get("type")).lower() != "b":
                continue
            sid = str(it.get("id") or "").strip()
            title = html.unescape(str(it.get("title") or "").strip())
            if not sid or not title:
                continue
            hits.append(
                {
                    "source": "Douban",
                    "provider_id": sid,
                    "title": title,
                    "original_title": "",
                    "author": str(it.get("author_name") or "").strip(),
                    "publish_date": str(it.get("year") or "").strip(),
                    "description": "",
                    "publisher": "",
                    "isbn": "",
                    "community_rating": 0.0,
                    "tags": [],
                }
            )
        return hits[:6]
    except Exception as exc:
        return _handle_scrape_failure(exc, [])


def fetch_douban_detail(douban_id: str, use_proxy: bool = False) -> dict[str, Any] | None:
    _polite_wait("douban", 0.9)
    url = f"https://book.douban.com/subject/{quote(douban_id.strip())}/"
    try:
        st, _, raw, _ = http_client.fetch(
            url,
            headers={"Referer": "https://book.douban.com/"},
            timeout=8.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not raw:
            _raise_if_transient_status(st, raw)
            return None
        page = raw.decode("utf-8", errors="replace")
        if "sec.douban.com" in page.lower():
            if _transient_strict():
                raise _TransientScrapeError("Douban security verification")
            return None
        if _transient_strict() and _is_transient_text(page):
            raise _TransientScrapeError("Douban anti-bot page")
    except Exception as exc:
        return _handle_scrape_failure(exc, None)

    meta: dict[str, Any] = {
        "source": "Douban",
        "provider_id": douban_id.strip(),
        "title": "",
        "original_title": "",
        "author": "",
        "description": "",
        "publisher": "",
        "isbn": "",
        "publish_date": "",
        "community_rating": 0.0,
        "tags": [],
    }
    m_ld = re.search(r'<script\s+type="application/ld\+json"[^>]*>(.*?)</script>', page, re.I | re.S)
    if m_ld:
        try:
            ld = json.loads(m_ld.group(1))
            if isinstance(ld, dict):
                if ld.get("name"):
                    meta["title"] = str(ld["name"]).strip()
                if ld.get("isbn"):
                    meta["isbn"] = ebook_engine._extract_isbn(str(ld["isbn"]))
                au = ld.get("author")
                if isinstance(au, list) and au and isinstance(au[0], dict):
                    meta["author"] = str(au[0].get("name") or "").strip()
                elif isinstance(au, dict):
                    meta["author"] = str(au.get("name") or "").strip()
        except Exception:
            pass

    m_info = re.search(r'<div\s+id="info"[^>]*>(.*?)</div>', page, re.I | re.S)
    if m_info:
        info_txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m_info.group(1))).strip()
        m_pub = re.search(r"出版社\s*[:：]\s*([^\r\n]+?)(?=\s+(?:出品方|副标题|原作名|译者|出版|页数|定价|装帧|丛书|ISBN)|$)", info_txt)
        if m_pub:
            meta["publisher"] = m_pub.group(1).strip()[:120]
        m_dt = re.search(r"出版(?:年|时间)\s*[:：]\s*([^\r\n]+?)(?=\s+(?:页数|定价|装帧|丛书|ISBN|出品方|副标题|原作名|译者)|$)", info_txt)
        if m_dt:
            meta["publish_date"] = ebook_engine._parse_date_str(m_dt.group(1))
        if not meta["isbn"]:
            m_is = re.search(r"ISBN\s*[:：]\s*([0-9Xx\-]+)", info_txt, re.I)
            if m_is:
                meta["isbn"] = ebook_engine._extract_isbn(m_is.group(1))

    raw_intro = ""
    for pat in (
        r'<span\s+class="all\s+hidden"[^>]*>.*?<div\s+class="intro"[^>]*>(.*?)</div>',
        r'<div\s+id="link-report"[^>]*>.*?<div\s+class="intro"[^>]*>(.*?)</div>',
        r'<div\s+class="intro"[^>]*>(.*?)</div>',
    ):
        mi = re.search(pat, page, re.I | re.S)
        if mi:
            raw_intro = mi.group(1)
            break
    if raw_intro:
        meta["description"] = _clean_html(raw_intro).replace("(展开全部)", "").strip()

    m_crit = re.search(r"criteria\s*=\s*['\"]([^'\"]+)['\"]", page, re.I)
    if m_crit:
        tags: list[str] = []
        for tok in m_crit.group(1).split("|"):
            if tok.startswith("7:"):
                t = tok[2:].strip()
                if t and len(t) <= 20 and not (len(t) == 4 and t.isdigit()):
                    tags.append(t)
        meta["tags"] = list(dict.fromkeys(tags))[:10]

    m_rate = re.search(r'property="v:average"[^>]*>\s*([0-9]+(?:\.[0-9]+)?)', page, re.I)
    if m_rate:
        try:
            r = float(m_rate.group(1))
            if 0 < r <= 10:
                meta["community_rating"] = round(r, 1)
        except ValueError:
            pass

    age = infer_rating_age(tags=meta["tags"], extra_texts=[meta["title"], meta["description"][:300]])
    if age:
        meta["rating_age"] = age

    return meta if (meta["title"] or meta["description"]) else None


# ======================== 3. OpenBD (JP ISBN) ========================
def fetch_openbd_isbn(isbn: str, use_proxy: bool = False) -> dict[str, Any] | None:
    clean = re.sub(r"[^0-9]", "", isbn or "")
    if not clean.startswith("9784"):
        return None
    _polite_wait("openbd", 0.3)
    try:
        st, data, _ = http_client.fetch_json(f"https://api.openbd.jp/v1/get?isbn={clean}", timeout=10.0, use_proxy=use_proxy)
        if st >= 400 or not isinstance(data, list) or not data or not isinstance(data[0], dict):
            _raise_if_transient_status(st)
            return None
        row = data[0]
        summary = row.get("summary") or {}
        onix = row.get("onix") or {}
        desc = ""
        coll = (onix.get("CollateralDetail") or {}).get("TextContent") or []
        if isinstance(coll, list):
            for tc in coll:
                if isinstance(tc, dict) and tc.get("Text"):
                    t = _clean_html(str(tc["Text"]))
                    if len(t) > len(desc):
                        desc = t
        # Extract ONIX Audience & Subject for age rating / tags
        dd = onix.get("DescriptiveDetail") or {}
        onix_tags: list[str] = []
        for subj in dd.get("Subject") or []:
            if isinstance(subj, dict):
                stxt = str(subj.get("SubjectHeadingText") or "").strip()
                if stxt:
                    onix_tags.extend([x.strip() for x in re.split(r"[,，;/]", stxt) if x.strip()])
        age_hints: list[str] = []
        explicit_nsfw = False
        for aud in dd.get("Audience") or []:
            if isinstance(aud, dict):
                acv = str(aud.get("AudienceCodeValue") or "").strip()
                # ONIX List 28 / C-Code: 05 = Adult / 成年向け in JP ONIX
                if acv in ("05", "07", "18"):
                    explicit_nsfw = True
                elif acv:
                    age_hints.append(acv)
        for ar in dd.get("AudienceRange") or []:
            if isinstance(ar, dict):
                vals = ar.get("AudienceRangeValue") or []
                for v in (vals if isinstance(vals, list) else [vals]):
                    try:
                        iv = int(str(v).strip())
                        if iv >= 18:
                            explicit_nsfw = True
                        elif iv >= 15:
                            age_hints.append("R15")
                    except ValueError:
                        pass
        title_str = str(summary.get("title") or "").strip()
        age = infer_rating_age(
            tags=onix_tags,
            extra_texts=[*age_hints, title_str, desc[:300]],
            explicit_nsfw=explicit_nsfw,
        )
        out: dict[str, Any] = {
            "source": "OpenBD",
            "provider_id": clean,
            "title": title_str,
            "original_title": title_str,
            "author": str(summary.get("author") or "").strip()[:80],
            "publisher": str(summary.get("publisher") or "").strip()[:120],
            "publish_date": ebook_engine._parse_date_str(str(summary.get("pubdate") or "")),
            "isbn": clean,
            "description": desc,
            "community_rating": 0.0,
            "tags": list(dict.fromkeys(onix_tags))[:10],
        }
        if age:
            out["rating_age"] = age
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, None)


# ======================== 4. DLsite (Doujin / Manga / Books) ========================
def _dlsite_age_to_rating(raw_age: Any, category_str: str = "") -> str:
    s = str(raw_age or "").strip().lower()
    if s in ("3", "adult", "r18", "18", "18禁"):
        return "r18"
    if s in ("2", "r15", "15", "15禁"):
        return "r15"
    if s in ("1", "general", "all", "all_ages", "全年齢"):
        return "all"
    c = (category_str or "").lower()
    if any(k in c for k in ("maniax", "books", "girls", "bl", "pro")):
        return "r18"
    return ""


def fetch_dlsite_product(product_id: str, use_proxy: bool = False) -> dict[str, Any] | None:
    pid = (product_id or "").strip().upper()
    if not _DLSITE_CODE_RE.fullmatch(pid):
        return None
    _polite_wait("dlsite", 0.65)
    site = "books" if pid.startswith("BJ") else ("pro" if pid.startswith("VJ") else "maniax")
    url = f"https://www.dlsite.com/{site}/api/=/product.json?workno={quote(pid)}"
    try:
        st, data, _ = http_client.fetch_json(
            url,
            headers={"Accept-Language": "zh-CN,ja;q=0.9", "Referer": f"https://www.dlsite.com/{site}/"},
            timeout=8.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, list) or not data or not isinstance(data[0], dict):
            _raise_if_transient_status(st)
            return None
        row = data[0]
        title = str(row.get("work_name") or "").strip()
        if not title:
            return None
        genres = [
            str(g.get("name") or "").strip()
            for g in (row.get("genres") or [])
            if isinstance(g, dict) and g.get("name")
        ]
        maker = str(row.get("maker_name") or "").strip()
        cre = row.get("creaters") or {}
        authors: list[str] = []
        if isinstance(cre, dict):
            for k in ("illust", "scenario", "created_by", "voice_by"):
                for item in cre.get(k) or []:
                    if isinstance(item, dict) and item.get("name"):
                        authors.append(str(item["name"]).strip())
        rating_age = _dlsite_age_to_rating(row.get("age_category"), str(row.get("age_category_string") or site))
        if not rating_age:
            rating_age = infer_rating_age(tags=genres, extra_texts=[str(row.get("age_category_string") or "")])
        rate_avg = 0.0
        if isinstance(row.get("rate_average_2dp"), (int, float)) and float(row["rate_average_2dp"]) > 0:
            rate_avg = round(float(row["rate_average_2dp"]) * 2.0, 1)
        out: dict[str, Any] = {
            "source": "DLsite",
            "provider_id": pid,
            "title": title,
            "original_title": title,
            "author": (authors[0] if authors else maker)[:80],
            "publisher": maker[:120],
            "publish_date": ebook_engine._parse_date_str(str(row.get("regist_date") or "")),
            "isbn": "",
            "description": _clean_html(str(row.get("intro_s") or "")),
            "community_rating": rate_avg,
            "tags": list(dict.fromkeys(genres))[:10],
        }
        if rating_age:
            out["rating_age"] = rating_age
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, None)


def search_dlsite(query: str, limit: int = 4, use_proxy: bool = False) -> list[dict[str, Any]]:
    m_code = _DLSITE_CODE_RE.search(query or "")
    if m_code:
        prod = fetch_dlsite_product(m_code.group(1), use_proxy=use_proxy)
        return [prod] if prod else []
    _polite_wait("dlsite", 0.7)
    url = f"https://www.dlsite.com/suggest/?term={quote(query.strip())}&site=adult-jp&time={int(time.time())}"
    try:
        st, data, _ = http_client.fetch_json(
            url,
            headers={"Referer": "https://www.dlsite.com/"},
            timeout=7.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return []
        works = data.get("work") or []
        out: list[dict[str, Any]] = []
        for w in works[:limit]:
            if not isinstance(w, dict):
                continue
            wid = str(w.get("workno") or "").strip().upper()
            wname = str(w.get("work_name") or "").strip()
            if not wid or not wname:
                continue
            age = _dlsite_age_to_rating(w.get("age_category"), str(w.get("is_ana") or ""))
            entry: dict[str, Any] = {
                "source": "DLsite",
                "provider_id": wid,
                "title": wname,
                "original_title": wname,
                "author": str(w.get("maker_name") or "").strip()[:80],
                "publisher": str(w.get("maker_name") or "").strip()[:120],
                "publish_date": "",
                "isbn": "",
                "description": "",
                "community_rating": 0.0,
                "tags": [],
            }
            if age:
                entry["rating_age"] = age
            out.append(entry)
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, [])


# ======================== 5. AniList GraphQL (Manga & Light Novels) ========================
def search_anilist(query: str, limit: int = 5, use_proxy: bool = False) -> list[dict[str, Any]]:
    _polite_wait("anilist", 0.5)
    gql = """
    query ($search: String, $perPage: Int) {
      Page(page: 1, perPage: $perPage) {
        media(search: $search, type: MANGA) {
          id
          isAdult
          title { native romaji english }
          description(asHtml: false)
          genres
          tags { name isAdult }
          averageScore
          startDate { year month day }
          staff(perPage: 3) { nodes { name { full native } } }
        }
      }
    }
    """
    payload = json.dumps(
        {"query": gql, "variables": {"search": query.strip(), "perPage": max(1, min(8, limit))}},
        ensure_ascii=False,
    ).encode("utf-8")
    try:
        st, data, _ = http_client.fetch_json(
            "https://graphql.anilist.co",
            method="POST",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            body=payload,
            timeout=7.0,
            use_proxy=use_proxy,
        )
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return []
        media_list = ((data.get("data") or {}).get("Page") or {}).get("media") or []
        out: list[dict[str, Any]] = []
        for m in media_list:
            if not isinstance(m, dict):
                continue
            t_obj = m.get("title") or {}
            title = str(t_obj.get("native") or t_obj.get("english") or t_obj.get("romaji") or "").strip()
            if not title:
                continue
            genres = [str(g).strip() for g in (m.get("genres") or []) if str(g).strip()]
            raw_tags = m.get("tags") or []
            tag_names = [str(t.get("name") or "").strip() for t in raw_tags if isinstance(t, dict) and t.get("name")]
            has_adult_tag = any(isinstance(t, dict) and t.get("isAdult") for t in raw_tags)
            all_tags = list(dict.fromkeys([*genres, *tag_names]))[:10]
            rating_age = infer_rating_age(
                tags=all_tags,
                explicit_nsfw=bool(m.get("isAdult")) or has_adult_tag,
            )
            if not rating_age:
                rating_age = "all"
            sd = m.get("startDate") or {}
            pub_date = ""
            if sd.get("year"):
                pub_date = f"{int(sd['year']):04d}"
                if sd.get("month"):
                    pub_date += f"-{int(sd['month']):02d}"
                    if sd.get("day"):
                        pub_date += f"-{int(sd['day']):02d}"
            staff_nodes = (m.get("staff") or {}).get("nodes") or []
            author = ""
            if staff_nodes and isinstance(staff_nodes[0], dict):
                nm = staff_nodes[0].get("name") or {}
                author = str(nm.get("native") or nm.get("full") or "").strip()[:80]
            score = m.get("averageScore")
            out.append(
                {
                    "source": "AniList",
                    "provider_id": str(m.get("id") or ""),
                    "title": title,
                    "original_title": str(t_obj.get("native") or t_obj.get("romaji") or title),
                    "author": author,
                    "publisher": "",
                    "isbn": "",
                    "publish_date": pub_date,
                    "description": _clean_html(str(m.get("description") or "")),
                    "community_rating": round(float(score) / 10.0, 1) if isinstance(score, (int, float)) and score > 0 else 0.0,
                    "tags": all_tags,
                    "rating_age": rating_age,
                }
            )
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, [])


# ======================== 6. Open Library ========================
def search_openlibrary(query: str, limit: int = 5, use_proxy: bool = False) -> list[dict[str, Any]]:
    _polite_wait("openlibrary", 0.5)
    url = f"https://openlibrary.org/search.json?q={quote(query.strip())}&limit={max(1, min(8, limit))}"
    try:
        st, data, _ = http_client.fetch_json(url, timeout=7.0, use_proxy=use_proxy)
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return []
        out: list[dict[str, Any]] = []
        for doc in data.get("docs") or []:
            if not isinstance(doc, dict):
                continue
            title = str(doc.get("title") or "").strip()
            key = str(doc.get("key") or "").strip()
            if not title or not key:
                continue
            authors = doc.get("author_name") or []
            pubs = doc.get("publisher") or []
            isbns = doc.get("isbn") or []
            subjs = doc.get("subject") or []
            yr = doc.get("first_publish_year")
            tag_list = [str(s).strip() for s in subjs[:8] if str(s).strip()]
            ol_item: dict[str, Any] = {
                "source": "OpenLibrary",
                "provider_id": key,
                "title": title,
                "original_title": title,
                "author": str(authors[0]).strip()[:80] if authors else "",
                "publisher": str(pubs[0]).strip()[:120] if pubs else "",
                "isbn": ebook_engine._extract_isbn(str(isbns[0])) if isbns else "",
                "publish_date": str(yr) if yr else "",
                "description": "",
                "community_rating": 0.0,
                "tags": tag_list,
            }
            age = infer_rating_age(tags=tag_list, extra_texts=[title])
            if age:
                ol_item["rating_age"] = age
            out.append(ol_item)
        return out
    except Exception as exc:
        return _handle_scrape_failure(exc, [])


def fetch_openlibrary_detail(work_key: str, use_proxy: bool = False) -> str:
    if not work_key.startswith("/works/"):
        return ""
    _polite_wait("openlibrary", 0.4)
    try:
        st, data, _ = http_client.fetch_json(f"https://openlibrary.org{work_key}.json", timeout=10.0, use_proxy=use_proxy)
        if st >= 400 or not isinstance(data, dict):
            _raise_if_transient_status(st)
            return ""
        desc = data.get("description")
        if isinstance(desc, dict):
            desc = desc.get("value")
        return _clean_html(str(desc or ""))
    except Exception as exc:
        return _handle_scrape_failure(exc, "")


# ======================== Aggregator ========================
def _source_order(lang: str, cfg: dict[str, Any], kind: str = "") -> list[str]:
    if lang == "JA":
        raw = ["DLsite", "Bangumi", "AniList", "Douban", "OpenLibrary"] if kind == "manga" else ["Bangumi", "DLsite", "AniList", "Douban", "OpenLibrary"]
    elif lang == "EN":
        raw = ["OpenLibrary", "AniList", "Bangumi", "Douban", "DLsite"]
    else:
        raw = ["Douban", "Bangumi", "AniList", "DLsite", "OpenLibrary"]
    enabled: list[str] = []
    for s in raw:
        if s == "Douban" and cfg.get("scrape_douban", True):
            enabled.append(s)
        elif s == "Bangumi" and cfg.get("scrape_bangumi", True):
            enabled.append(s)
        elif s == "DLsite" and cfg.get("scrape_dlsite", True):
            enabled.append(s)
        elif s == "OpenLibrary" and cfg.get("scrape_openlibrary", True):
            enabled.append(s)
        elif s == "AniList" and (cfg.get("scrape_openlibrary", True) or cfg.get("scrape_bangumi", True)):
            enabled.append(s)
    return enabled


def search_manual_candidates(query: str, lang_hint: str = "") -> list[dict[str, Any]]:
    cfg = db.get_settings()
    use_proxy = bool(cfg.get("proxy_enabled"))
    lang = lang_hint or ebook_engine.detect_script_language(query) or "ZH"
    order = _source_order(lang, cfg)
    results: list[dict[str, Any]] = []
    # Instant DLsite code lookup if query contains RJ/BJ/VJ code
    if _DLSITE_CODE_RE.search(query) and cfg.get("scrape_dlsite", True):
        results.extend(search_dlsite(query, limit=3, use_proxy=use_proxy))
    for src in order:
        if src == "Bangumi":
            results.extend(search_bangumi(query, limit=5, use_proxy=use_proxy))
        elif src == "Douban":
            results.extend(_douban_suggest(query, use_proxy=use_proxy))
        elif src == "DLsite":
            if not _DLSITE_CODE_RE.search(query):
                results.extend(search_dlsite(query, limit=3, use_proxy=use_proxy))
        elif src == "AniList":
            results.extend(search_anilist(query, limit=4, use_proxy=use_proxy))
        elif src == "OpenLibrary":
            results.extend(search_openlibrary(query, limit=4, use_proxy=use_proxy))
        if len(results) >= 12:
            break
    return results[:14]


def enrich_candidate_detail(cand: dict[str, Any]) -> dict[str, Any]:
    cfg = db.get_settings()
    use_proxy = bool(cfg.get("proxy_enabled"))
    src = str(cand.get("source") or "")
    pid = str(cand.get("provider_id") or "")
    out = dict(cand)
    if src == "Douban" and pid and not out.get("description"):
        det = fetch_douban_detail(pid, use_proxy=use_proxy)
        if det:
            for k, v in det.items():
                if v:
                    out[k] = v
    elif src == "Bangumi" and pid and (not out.get("description") or not out.get("author") or not out.get("rating_age")):
        det = fetch_bangumi_detail(pid, use_proxy=use_proxy)
        if det:
            for k, v in det.items():
                if v:
                    out[k] = v
    elif src == "DLsite" and pid and (not out.get("description") or not out.get("rating_age")):
        det = fetch_dlsite_product(pid, use_proxy=use_proxy)
        if det:
            for k, v in det.items():
                if v:
                    out[k] = v
    elif src == "OpenLibrary" and pid and not out.get("description"):
        desc = fetch_openlibrary_detail(pid, use_proxy=use_proxy)
        if desc:
            out["description"] = desc
    if not out.get("rating_age"):
        inferred = infer_rating_age(
            tags=list(out.get("tags") or []),
            extra_texts=[str(out.get("title") or ""), str(out.get("description") or "")[:300]],
        )
        if inferred:
            out["rating_age"] = inferred
    return out


def scrape_single_book_meta(book_row: dict[str, Any]) -> dict[str, Any] | None:
    cfg = db.get_settings()
    if cfg.get("skip_exam_scrape", True) and str(book_row.get("category") or "") in ("教材", "学习教材"):
        return None
    use_proxy = bool(cfg.get("proxy_enabled"))
    title = str(book_row.get("title") or "")
    orig = str(book_row.get("original_title") or "")
    author = str(book_row.get("author") or "")
    isbn = str(book_row.get("isbn") or "")
    kind = str(book_row.get("kind") or "")
    lang = str(book_row.get("lang") or "") or ebook_engine.detect_script_language(title) or "ZH"

    # 1. Instant DLsite product code lookup (RJ/BJ/VJ)
    if cfg.get("scrape_dlsite", True):
        m_dl = _DLSITE_CODE_RE.search(f"{title} {orig}")
        if m_dl:
            dl_det = fetch_dlsite_product(m_dl.group(1), use_proxy=use_proxy)
            if dl_det:
                return dl_det

    # 2. OpenBD instant lookup for JP ISBN
    if isbn and isbn.startswith("9784") and cfg.get("scrape_openbd", True):
        obd = fetch_openbd_isbn(isbn, use_proxy=use_proxy)
        if obd and (obd.get("description") or obd.get("rating_age")):
            return obd

    queries = _build_queries(title, orig)
    if isbn and isbn not in queries:
        queries.insert(0, isbn)
    if not queries:
        return None

    best_meta: dict[str, Any] | None = None
    best_score = 0.0
    search_errors: list[str] = []
    for src in _source_order(lang, cfg, kind=kind):
        for q in queries[:2]:
            cands: list[dict[str, Any]] = []
            try:
                if src == "Bangumi":
                    cands = search_bangumi(q, limit=5, use_proxy=use_proxy)
                elif src == "Douban":
                    cands = _douban_suggest(q, use_proxy=use_proxy)
                elif src == "DLsite":
                    cands = search_dlsite(q, limit=3, use_proxy=use_proxy)
                elif src == "AniList":
                    cands = search_anilist(q, limit=4, use_proxy=use_proxy)
                elif src == "OpenLibrary":
                    cands = search_openlibrary(q, limit=4, use_proxy=use_proxy)
            except _TransientScrapeError as exc:
                search_errors.append(str(exc))
                logger.warning("元数据源 %s 暂时不可用（%s），稍后重试: %s", src, q, exc)
                continue
            for c in cands:
                sc = 1.15 if (isbn and q == isbn) else _score_candidate(
                    title,
                    author,
                    str(c.get("title") or ""),
                    str(c.get("original_title") or ""),
                    [str(c.get("author") or "")],
                )
                if sc > best_score:
                    best_score = sc
                    best_meta = c
            if best_score >= 0.88:
                break
        if best_meta and best_score >= 0.72:
            enriched = enrich_candidate_detail(best_meta)
            if enriched.get("description") or enriched.get("publisher") or enriched.get("tags") or enriched.get("rating_age"):
                return enriched

    if best_meta and best_score >= 0.65:
        return enrich_candidate_detail(best_meta)
    if search_errors:
        raise _TransientScrapeError("；".join(search_errors))
    return None


def apply_scraped_to_book(book_id: int, meta: dict[str, Any], *, overwrite_title: bool = False) -> dict[str, Any]:
    conn = db.get_conn()
    brow = conn.execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
    if not brow:
        raise KeyError("图书不存在")
    b = dict(brow)
    cur_tags = json.loads(b.get("tags_json") or "[]")
    new_tags = list(dict.fromkeys([*cur_tags, *(meta.get("tags") or [])]))[:16]
    try:
        pids = json.loads(b.get("provider_ids_json") or "{}")
    except Exception:
        pids = {}
    if meta.get("source") and meta.get("provider_id"):
        pids[str(meta["source"])] = str(meta["provider_id"])

    next_title = str(meta.get("title") or "").strip() if overwrite_title else b["title"]
    if not next_title:
        next_title = b["title"]
    next_author = b["author"] or str(meta.get("author") or "").strip()
    next_desc = str(meta.get("description") or "").strip() or b["description"]
    next_pub = str(meta.get("publisher") or "").strip() or b.get("publisher", "")
    next_isbn = str(meta.get("isbn") or "").strip() or b.get("isbn", "")
    next_date = b.get("publish_date") or str(meta.get("publish_date") or "").strip()
    next_rating = float(meta.get("community_rating") or b.get("community_rating") or 0.0)
    next_age = str(b.get("rating_age") or "all")
    scraped_age = infer_rating_age(
        tags=new_tags,
        extra_texts=[next_title, next_desc[:300]],
        explicit_rating=str(meta.get("rating_age") or ""),
    )
    age_rank = {"all": 0, "r15": 1, "r18": 2}
    if scraped_age in age_rank:
        if age_rank[scraped_age] > age_rank.get(next_age, 0):
            next_age = scraped_age
        elif next_age not in age_rank:
            next_age = scraped_age
    now = int(time.time())

    with db.write_tx() as wconn:
        wconn.execute(
            """
            UPDATE books
            SET title = ?, author = ?, description = ?, tags_json = ?, rating_age = ?,
                publisher = ?, isbn = ?, publish_date = ?, community_rating = ?,
                metadata_source = ?, scraped_at = ?, provider_ids_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                next_title,
                next_author,
                next_desc,
                json.dumps(new_tags, ensure_ascii=False),
                next_age,
                next_pub,
                next_isbn,
                next_date,
                next_rating,
                str(meta.get("source") or b.get("metadata_source") or ""),
                now,
                json.dumps(pids, ensure_ascii=False),
                now,
                book_id,
            ),
        )
    updated = db.get_conn().execute("SELECT * FROM books WHERE id = ?", (book_id,)).fetchone()
    assert updated is not None
    return dict(updated)


def _run_scrape_missing(limit: int = 300) -> None:
    try:
        rows = db.get_conn().execute(
            """
            SELECT * FROM books
            WHERE source_type = 'local'
              AND manual_override = 0
              AND scraped_at = 0
            ORDER BY CASE WHEN kind = 'ebook' THEN 0 ELSE 1 END, id ASC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        with _scrape_lock:
            _scrape_state["total"] = len(rows)

        for r in rows:
            b = dict(r)
            with _scrape_lock:
                _scrape_state["current_item"] = str(b.get("title") or "")[:60]
            try:
                _scrape_ctx.strict = True
                meta = scrape_single_book_meta(b)
                if meta:
                    apply_scraped_to_book(int(b["id"]), meta, overwrite_title=False)
                    with _scrape_lock:
                        _scrape_state["scraped"] += 1
                else:
                    # Mark attempted so repeated runs skip non-indexable items unless manually triggered
                    with db.write_tx() as wconn:
                        wconn.execute("UPDATE books SET scraped_at = ? WHERE id = ?", (int(time.time()), int(b["id"])))
                    with _scrape_lock:
                        _scrape_state["failed"] += 1
            except Exception as exc:
                if not isinstance(exc, _TransientScrapeError):
                    # Unexpected non-transient failures are not permanently
                    # blacklisted either; only definitive no-result scans set
                    # scraped_at above.
                    logger.error("刮削图书 %s 失败，将保留重试机会: %s", b.get("id"), exc, exc_info=True)
                else:
                    logger.warning("刮削图书 %s 遇到瞬时错误，稍后自动重试: %s", b.get("id"), exc)
                with _scrape_lock:
                    _scrape_state["failed"] += 1
                    _scrape_state["last_error"] = str(exc)[:200]
            finally:
                _scrape_ctx.strict = False
                with _scrape_lock:
                    _scrape_state["processed"] += 1
    except Exception as exc:
        with _scrape_lock:
            _scrape_state["last_error"] = str(exc)[:200]
    finally:
        with _scrape_lock:
            _scrape_state["running"] = False
            _scrape_state["finished_at"] = int(time.time())
            _scrape_state["current_item"] = ""
        db.close_thread_conn()


def start_scrape_missing_async(limit: int = 300) -> dict[str, Any]:
    with _scrape_lock:
        if _scrape_state["running"]:
            return dict(_scrape_state)
        _scrape_state.update(
            {
                "running": True,
                "started_at": int(time.time()),
                "finished_at": 0,
                "total": 0,
                "processed": 0,
                "scraped": 0,
                "failed": 0,
                "current_item": "",
                "last_error": "",
            }
        )
    t = threading.Thread(target=_run_scrape_missing, args=(limit,), daemon=True, name="metadata-scraper")
    t.start()
    return get_scrape_status()
