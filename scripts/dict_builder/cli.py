"""Build, verify, compress, and publish Schema v4 offline dictionaries."""
from __future__ import annotations

import argparse
import inspect
import json
import re
import sqlite3
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Callable

from scripts.dict_builder.common import (
    DIRECTIONS_BY_LANG,
    FEATURES_BY_LANG,
    LANGS,
    SCHEMA_VERSION,
    compress_and_hash_db,
)
from scripts.dict_builder.build_en import (
    EN_SOURCES_DESC,
    build_en_database,
    download_en_sources,
)
from scripts.dict_builder.build_ja import (
    JA_SOURCES_DESC,
    build_ja_database,
    download_ja_sources,
)
from scripts.dict_builder.build_zh import (
    ZH_SOURCES_DESC,
    build_zh_database,
    download_zh_sources,
)
from scripts.dict_builder.verify import verify_dict_db

DEFAULT_RELEASE_BASE = (
    "https://github.com/hyperaster/reader-core/releases/download/dicts-latest"
)
DEFAULT_RELEASE_TAG = "dicts-latest"
PACK_REQUIRED_FIELDS = (
    "id",
    "name",
    "lang",
    "source_lang",
    "target_langs",
    "directions",
    "features",
    "coverage_desc",
    "filename",
    "url",
    "sha256",
    "db_sha256",
    "gz_size_bytes",
    "db_size_bytes",
    "entry_count",
    "phrase_count",
    "example_entries",
    "updated_at",
    "sources",
    "warnings",
)
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")

_PACK_DISPLAY_NAMES: dict[str, str] = {
    "zh": "现代汉语多向词典（中中/中英/中日）",
    "ja": "日语综合多向词典（日中/日日/日英）",
    "en": "英语综合多向词典（英中/英英/英日）",
}
_PACK_COVERAGE_DESC: dict[str, str] = {
    "zh": "涵盖现代汉语释义、成语、古义考据，以及中英/中日双向释义与双语例句",
    "ja": "涵盖中日/日日/日英三向释义、完整多读音聚合、Kanjium 声调核与双语例句",
    "en": "涵盖英中/英英/英日三向释义、英美双音标（UK/US IPA）、短语与双语例句",
}

_SOURCES_DESC_NAMES = {
    "zh": "ZH_SOURCES_DESC",
    "ja": "JA_SOURCES_DESC",
    "en": "EN_SOURCES_DESC",
}
_DOWNLOADER_NAMES = {
    "zh": "download_zh_sources",
    "ja": "download_ja_sources",
    "en": "download_en_sources",
}
_BUILDER_NAMES = {
    "zh": "build_zh_database",
    "ja": "build_ja_database",
    "en": "build_en_database",
}


def _downloader(lang: str) -> Callable[..., Any]:
    return globals()[_DOWNLOADER_NAMES[lang]]


def _builder(lang: str) -> Callable[..., Any]:
    return globals()[_BUILDER_NAMES[lang]]


def _unpack_download(result: Any) -> tuple[dict[str, Any], list[str]]:
    """Accept the frozen ``(sources, warnings)`` download contract."""
    if (
        isinstance(result, tuple)
        and len(result) == 2
        and isinstance(result[0], Mapping)
    ):
        raw_sources, raw_warnings = result
    elif isinstance(result, Mapping):
        raw_sources, raw_warnings = result, []
    else:
        raise TypeError(
            "download function must return (sources mapping, warnings list)"
        )
    sources = dict(raw_sources)
    if raw_warnings is None:
        warnings: list[str] = []
    elif isinstance(raw_warnings, (str, bytes)):
        warnings = [str(raw_warnings)]
    else:
        warnings = [str(item) for item in raw_warnings]
    return sources, warnings


def _unique_strings(values: list[Any]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = str(value or "").strip()
        if text and text not in seen:
            seen.add(text)
            out.append(text)
    return out


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    tmp.replace(path)


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _default_pack_metadata(lang: str) -> dict[str, Any]:
    directions = list(DIRECTIONS_BY_LANG.get(lang, ()))
    target_langs = _unique_strings([
        direction.split("-", 1)[1]
        for direction in directions
        if "-" in direction
    ])
    return {
        "id": f"dict_{lang}",
        "name": _PACK_DISPLAY_NAMES.get(lang, f"{lang.upper()} Dictionary"),
        "source_lang": lang,
        "target_langs": target_langs,
        "directions": directions,
        "features": list(FEATURES_BY_LANG.get(lang, ())),
        "coverage_desc": _PACK_COVERAGE_DESC.get(lang, _sources_text(lang)),
    }


def _enrich_pack_metadata(raw: Mapping[str, Any]) -> dict[str, Any]:
    pack = dict(raw)
    lang = str(pack.get("lang") or "").strip()
    if lang in LANGS:
        defaults = _default_pack_metadata(lang)
        for key, default_val in defaults.items():
            if key not in pack or pack[key] in (None, "", []):
                pack[key] = default_val
    return pack


def _validate_pack(
    raw: Any,
    *,
    expected_lang: str | None = None,
    origin: str = "pack metadata",
) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise ValueError(f"{origin} must be a JSON object")
    missing = [field for field in PACK_REQUIRED_FIELDS if field not in raw]
    if missing:
        raise ValueError(f"{origin} is missing fields: {missing}")

    lang = raw.get("lang")
    if not isinstance(lang, str) or lang not in LANGS:
        raise ValueError(f"{origin} has invalid lang={lang!r}")
    if expected_lang is not None and lang != expected_lang:
        raise ValueError(
            f"{origin} declares lang={lang!r}, expected {expected_lang!r}"
        )
    if not isinstance(raw.get("id"), str) or not str(raw.get("id")).strip():
        raise ValueError(f"{origin} has invalid id={raw.get('id')!r}")
    if not isinstance(raw.get("name"), str) or not str(raw.get("name")).strip():
        raise ValueError(f"{origin} has invalid name={raw.get('name')!r}")
    if raw.get("source_lang") != lang:
        raise ValueError(
            f"{origin} source_lang={raw.get('source_lang')!r}, expected {lang!r}"
        )
    for list_field in ("target_langs", "directions", "features"):
        val = raw.get(list_field)
        if (
            not isinstance(val, list)
            or not val
            or not all(isinstance(item, str) and item.strip() for item in val)
        ):
            raise ValueError(
                f"{origin} field {list_field} must be a non-empty list of strings"
            )
    coverage_desc = raw.get("coverage_desc")
    if not isinstance(coverage_desc, str) or not coverage_desc.strip():
        raise ValueError(f"{origin} coverage_desc must be a non-empty string")

    expected_filename = f"dict_{lang}.db.gz"
    filename = raw.get("filename")
    if filename != expected_filename:
        raise ValueError(
            f"{origin} filename is {filename!r}, expected {expected_filename!r}"
        )
    url = raw.get("url")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        raise ValueError(f"{origin} has invalid url={url!r}")
    if not url.rstrip("/").endswith("/" + expected_filename):
        raise ValueError(f"{origin} url does not point to {expected_filename}")

    for field in ("sha256", "db_sha256"):
        value = raw.get(field)
        if not isinstance(value, str) or not SHA256_RE.fullmatch(value):
            raise ValueError(f"{origin} field {field} is not a SHA-256 hex digest")
    for field in ("gz_size_bytes", "db_size_bytes"):
        value = raw.get(field)
        if not _is_int(value) or value <= 0:
            raise ValueError(f"{origin} field {field} must be a positive integer")
    for field in ("entry_count", "phrase_count", "example_entries", "updated_at"):
        value = raw.get(field)
        if not _is_int(value) or value < 0:
            raise ValueError(f"{origin} field {field} must be a non-negative integer")
    if raw["entry_count"] <= 0:
        raise ValueError(f"{origin} entry_count must be positive")
    if raw["updated_at"] <= 0:
        raise ValueError(f"{origin} updated_at must be positive")
    if raw["example_entries"] > raw["entry_count"]:
        raise ValueError(f"{origin} example_entries cannot exceed entry_count")

    sources = raw.get("sources")
    if not isinstance(sources, str) or not sources.strip():
        raise ValueError(f"{origin} sources must be a non-empty string")
    warnings = raw.get("warnings")
    if not isinstance(warnings, list) or not all(
        isinstance(item, str) for item in warnings
    ):
        raise ValueError(f"{origin} warnings must be a list of strings")
    return dict(raw)


def merge_manifest(
    pack_dir: Path | str,
    output: Path | str,
    existing: Path | str | None = None,
    release_tag: str = DEFAULT_RELEASE_TAG,
) -> dict[str, Any]:
    """Overlay pack JSON files onto an existing manifest and validate all packs."""
    pack_dir_path = Path(pack_dir)
    output_path = Path(output)
    packs: dict[str, dict[str, Any]] = {}

    if existing:
        existing_path = Path(existing)
        if existing_path.is_file() and existing_path.stat().st_size > 0:
            existing_doc = _read_json(existing_path)
            if not isinstance(existing_doc, Mapping):
                raise ValueError("existing manifest must be a JSON object")
            existing_packs = existing_doc.get("packs") or {}
            if not isinstance(existing_packs, Mapping):
                raise ValueError("existing manifest packs must be an object")
            for lang, pack in existing_packs.items():
                if lang not in LANGS:
                    raise ValueError(f"existing manifest has unknown pack {lang!r}")
                if not isinstance(pack, Mapping):
                    raise ValueError(f"existing manifest pack {lang} must be a JSON object")
                packs[str(lang)] = _validate_pack(
                    _enrich_pack_metadata(pack),
                    expected_lang=str(lang),
                    origin=f"existing manifest pack {lang}",
                )

    if not pack_dir_path.is_dir():
        raise ValueError(f"pack directory does not exist: {pack_dir_path}")
    seen_langs: set[str] = set()
    for pack_file in sorted(pack_dir_path.glob("pack_*.json")):
        raw_pack = _read_json(pack_file)
        if not isinstance(raw_pack, Mapping):
            raise ValueError(f"{pack_file} must be a JSON object")
        pack = _validate_pack(
            _enrich_pack_metadata(raw_pack), origin=str(pack_file)
        )
        lang = str(pack["lang"])
        if lang in seen_langs:
            raise ValueError(
                f"multiple pack files found for language {lang!r}"
            )
        seen_langs.add(lang)
        packs[lang] = pack

    if not packs:
        raise ValueError("no dictionary packs found to merge")
    ordered_packs = {
        lang: _validate_pack(packs[lang], expected_lang=lang)
        for lang in LANGS
        if lang in packs
    }
    built_at = max(
        int(time.time()),
        max(int(pack["updated_at"]) for pack in ordered_packs.values()),
    )
    manifest = {
        "schema_version": int(str(SCHEMA_VERSION)),
        "release_tag": str(release_tag or DEFAULT_RELEASE_TAG),
        "built_at": built_at,
        "packs": ordered_packs,
    }
    _write_json(output_path, manifest)
    return manifest


def _parse_meta_warnings(raw: Any) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(str(raw))
    except (TypeError, ValueError, json.JSONDecodeError):
        return [str(raw)]
    if not isinstance(parsed, list):
        return [str(raw)]
    return [str(item) for item in parsed]


def _basic_db_stats(db_path: Path) -> dict[str, Any]:
    """Lightweight metadata read used only when verification is skipped."""
    uri = db_path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=10)
    try:
        meta = {
            str(key): str(value)
            for key, value in conn.execute("SELECT key, value FROM meta")
        }
        entry_count = int(conn.execute(
            "SELECT COUNT(*) FROM entries"
        ).fetchone()[0])
        phrase_count = int(conn.execute(
            "SELECT COUNT(*) FROM phrases"
        ).fetchone()[0])
        try:
            example_entries = int(meta.get("example_entries", "0"))
        except (TypeError, ValueError):
            example_entries = 0
        try:
            updated_at = int(meta.get("updated_at", "0"))
        except (TypeError, ValueError):
            updated_at = 0
    finally:
        conn.close()
    return {
        "lang": meta.get("lang", ""),
        "schema_version": meta.get("schema_version", ""),
        "entry_count": entry_count,
        "phrase_count": phrase_count,
        "example_entries": example_entries,
        "updated_at": updated_at,
        "sources": meta.get("sources", ""),
        "warnings": _parse_meta_warnings(meta.get("warnings_json")),
    }


def _compression_metadata(db_path: Path, gz_path: Path) -> dict[str, Any]:
    result = compress_and_hash_db(db_path, gz_path)
    if not isinstance(result, Mapping):
        raise TypeError("compress_and_hash_db must return a metadata mapping")
    gz_sha256 = result.get("gz_sha256") or result.get("sha256")
    required_values = {
        "gz_sha256": gz_sha256,
        "db_sha256": result.get("db_sha256"),
        "gz_size_bytes": result.get("gz_size_bytes"),
        "db_size_bytes": result.get("db_size_bytes"),
    }
    missing = [key for key, value in required_values.items() if value is None]
    if missing:
        raise ValueError(
            f"compress_and_hash_db result is missing keys: {missing}"
        )
    return {
        "sha256": str(gz_sha256),
        "db_sha256": str(required_values["db_sha256"]),
        "gz_size_bytes": int(required_values["gz_size_bytes"]),
        "db_size_bytes": int(required_values["db_size_bytes"]),
    }


def _remove_db_artifacts(db_path: Path) -> None:
    for candidate in (
        db_path,
        Path(f"{db_path}-wal"),
        Path(f"{db_path}-shm"),
        Path(f"{db_path}-journal"),
    ):
        candidate.unlink(missing_ok=True)


def _sources_text(lang: str) -> str:
    value = globals()[_SOURCES_DESC_NAMES[lang]]
    if isinstance(value, str) and value.strip():
        return value.strip()
    return json.dumps(value, ensure_ascii=False)


def build_language(
    lang: str,
    *,
    out_dir: Path,
    work_dir: Path,
    release_base: str = DEFAULT_RELEASE_BASE,
    skip_verify: bool = False,
) -> dict[str, Any]:
    """Download, build, verify, compress, and describe one language pack."""
    if lang not in LANGS:
        raise ValueError(f"unsupported language: {lang!r}")
    out_dir = Path(out_dir)
    work_dir = Path(work_dir)
    lang_work = work_dir / lang
    lang_work.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"[dict_builder] {lang}: downloading sources", flush=True)
    downloaded = _downloader(lang)(lang_work)
    sources, download_warnings = _unpack_download(downloaded)
    warnings = _unique_strings(download_warnings)

    tmp_db = work_dir / f".tmp_{lang}.db"
    gz_path = out_dir / f"dict_{lang}.db.gz"
    pack_path = out_dir / f"pack_{lang}.json"
    _remove_db_artifacts(tmp_db)
    try:
        print(f"[dict_builder] {lang}: building database", flush=True)
        kwargs = _builder_kwargs(lang, sources)
        build_result = _builder(lang)(
            tmp_db, **kwargs, warnings=warnings
        )

        if skip_verify:
            print(f"[dict_builder] {lang}: verification skipped", flush=True)
            stats = _basic_db_stats(tmp_db)
            if isinstance(build_result, Mapping):
                for key in ("entry_count", "phrase_count", "example_entries"):
                    value = build_result.get(key)
                    if _is_int(value) and value >= 0:
                        stats[key] = value
        else:
            print(f"[dict_builder] {lang}: verifying database", flush=True)
            stats = verify_dict_db(tmp_db, lang)

        pack_warnings = _unique_strings([
            *warnings,
            *(stats.get("warnings") or []),
        ])
        print(f"[dict_builder] {lang}: compressing database", flush=True)
        compressed = _compression_metadata(tmp_db, gz_path)
        updated_at = int(stats.get("updated_at") or 0)
        if updated_at <= 0:
            updated_at = int(time.time())

        pack = {
            **_default_pack_metadata(lang),
            "lang": lang,
            "filename": gz_path.name,
            "url": f"{release_base.rstrip('/')}/{gz_path.name}",
            "sha256": compressed["sha256"],
            "db_sha256": compressed["db_sha256"],
            "gz_size_bytes": compressed["gz_size_bytes"],
            "db_size_bytes": compressed["db_size_bytes"],
            "entry_count": int(stats["entry_count"]),
            "phrase_count": int(stats["phrase_count"]),
            "example_entries": int(stats["example_entries"]),
            "updated_at": updated_at,
            "sources": _sources_text(lang),
            "warnings": pack_warnings,
        }
        _validate_pack(pack, expected_lang=lang, origin=str(pack_path))
        _write_json(pack_path, pack)
        print(
            f"[dict_builder] {lang}: wrote {gz_path.name} "
            f"({pack['entry_count']} entries, {pack['phrase_count']} phrases, "
            f"{pack['gz_size_bytes']} bytes gzip)",
            flush=True,
        )
        return pack
    finally:
        _remove_db_artifacts(tmp_db)


_PREFERRED_BUILDER_PARAMS: dict[str, tuple[tuple[str, str], ...]] = {
    "zh": (
        ("word", "word_path"),
        ("ci", "ci_path"),
        ("idiom", "idiom_path"),
        ("wiki", "wiki_path"),
        ("zhwiki", "zhwiki_path"),
    ),
    "ja": (
        ("jp", "jp_path"),
        ("jpwiki", "jp_path"),
        ("zh", "zh_paths"),
        ("zhwiki", "zh_paths"),
        ("dict", "dict_path"),
        ("en_dict", "en_path"),
        ("accents", "accents_path"),
    ),
    "en": (
        ("ecdict_csv", "csv_path"),
        ("zhwiki", "zhwiki_path"),
        ("en_dict", "en_path"),
        ("tatoeba_eng", "tatoeba_eng_path"),
        ("tatoeba_cmn", "tatoeba_cmn_path"),
        ("tatoeba_links", "tatoeba_links_path"),
    ),
}
_SOURCE_PARAM_ALIASES: dict[str, dict[str, tuple[str, ...]]] = {
    "zh": {
        "word": ("word_path", "word_rows", "words_path"),
        "ci": ("ci_path", "ci_rows", "ci_words_path"),
        "idiom": ("idiom_path", "idiom_rows", "idioms_path"),
        "en_zh_wiki": (
            "en_zh_path",
            "en_path",
            "en_wiki_path",
            "enwiki_path",
            "zhwiki_en_path",
        ),
        "zh_wiki": (
            "zh_path",
            "zh_paths",
            "zhwiki_path",
            "zhwiki_paths",
            "zh_wiki_path",
        ),
        "wiki": (
            "wiki_path",
            "zh_path",
            "zhwiki_path",
            "kaikki_path",
        ),
        "zhwiki": (
            "zhwiki_path",
            "zh_path",
            "zhwiki_paths",
            "zh_paths",
            "wiki_path",
            "kaikki_path",
        ),
        "kaikki": ("wiki_path", "zhwiki_path", "zh_path", "zh_paths"),
        "cedict": ("cedict_path", "cedict_lines"),
        "tatoeba_cmn": ("tatoeba_cmn_path", "tatoeba_cmn_lines"),
        "tatoeba_eng": ("tatoeba_eng_path", "tatoeba_eng_lines"),
        "tatoeba_links": (
            "tatoeba_links_path",
            "tatoeba_cmn_eng_links_path",
            "tatoeba_pairs_path",
        ),
    },
    "ja": {
        "jp": ("jp_path", "ja_path", "jpwiki_path"),
        "jpwiki": ("jp_path", "ja_path", "jpwiki_path"),
        "jawiki": ("jp_path", "ja_path", "jpwiki_path"),
        "zh": ("zh_paths", "zh_path", "zhwiki_paths"),
        "zhwiki": ("zh_paths", "zh_path", "zhwiki_paths"),
        "dict": ("dict_path", "en_path", "enwiki_path"),
        "en": ("en_path", "dict_path", "enwiki_path"),
        "en_dict": ("en_path", "dict_path", "enwiki_path"),
        "accents": ("accents_path", "kanjium_path"),
    },
    "en": {},
}


def _builder_kwargs(lang: str, sources: Mapping[str, Any]) -> dict[str, Any]:
    """Translate downloaded source paths to the builder's keyword contract."""
    build_fn = _builder(lang)
    parameters = inspect.signature(build_fn).parameters
    accepts_any = any(
        param.kind is inspect.Parameter.VAR_KEYWORD
        for param in parameters.values()
    )

    def accepts(name: str) -> bool:
        return name in parameters or accepts_any

    kwargs: dict[str, Any] = {}
    consumed: set[str] = set()
    for source_key, param_name in _PREFERRED_BUILDER_PARAMS[lang]:
        if source_key not in sources or not accepts(param_name):
            continue
        value = sources[source_key]
        consumed.add(source_key)
        if value is None:
            continue
        if param_name.endswith("_paths") and not isinstance(value, (list, tuple)):
            value = (value,)
        kwargs[param_name] = value

    for source_key, value in sources.items():
        if source_key in consumed or value is None:
            continue
        candidates = (
            *_SOURCE_PARAM_ALIASES[lang].get(source_key, ()),
            source_key,
            f"{source_key}_path",
            f"{source_key}_paths",
        )
        for candidate in candidates:
            if not accepts(candidate) or candidate in kwargs:
                continue
            if candidate.endswith("_paths") and not isinstance(value, (list, tuple)):
                value = (value,)
            kwargs[candidate] = value
            consumed.add(source_key)
            break
    return kwargs


def _lang_option(value: str) -> list[str]:
    tokens = [part.strip().lower() for part in str(value).split(",")]
    if not tokens or any(not token for token in tokens):
        raise argparse.ArgumentTypeError(
            "language must be zh, ja, en, or all"
        )
    selected: list[str] = []
    for token in tokens:
        if token == "all":
            expanded = list(LANGS)
        elif token in LANGS:
            expanded = [token]
        else:
            raise argparse.ArgumentTypeError(
                f"unsupported language {token!r}; expected zh, ja, en, or all"
            )
        for lang in expanded:
            if lang not in selected:
                selected.append(lang)
    return selected


def _selected_langs(values: list[list[str]] | None) -> list[str]:
    selected: list[str] = []
    for group in values or []:
        for lang in group:
            if lang not in selected:
                selected.append(lang)
    if not selected:
        raise ValueError("no dictionary languages selected")
    return selected


def _cmd_build(args: argparse.Namespace) -> int:
    langs = _selected_langs(args.lang)
    out_dir = Path(args.out_dir)
    work_dir = Path(args.work_dir)
    for lang in langs:
        build_language(
            lang,
            out_dir=out_dir,
            work_dir=work_dir,
            release_base=args.release_base,
            skip_verify=args.skip_verify,
        )
    if len(langs) > 1:
        manifest_path = out_dir / "manifest.json"
        existing = manifest_path if manifest_path.is_file() else None
        manifest = merge_manifest(
            out_dir,
            manifest_path,
            existing=existing,
            release_tag=DEFAULT_RELEASE_TAG,
        )
        print(
            f"[dict_builder] wrote {manifest_path} with packs: "
            f"{', '.join(manifest['packs'])}",
            flush=True,
        )
    return 0


def _cmd_merge_manifest(args: argparse.Namespace) -> int:
    manifest = merge_manifest(
        args.pack_dir,
        args.output,
        existing=args.existing,
        release_tag=args.release_tag,
    )
    print(
        f"[dict_builder] wrote {args.output} with packs: "
        f"{', '.join(manifest['packs'])}",
        flush=True,
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Build and publish Schema v4 offline dictionaries"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    build_cmd = subparsers.add_parser(
        "build", help="build one or more dictionary packs"
    )
    build_cmd.add_argument(
        "--lang",
        required=True,
        action="append",
        type=_lang_option,
        metavar="zh|ja|en|all",
        help="language to build (repeat or comma-separate for multiple)",
    )
    build_cmd.add_argument(
        "--out-dir", type=Path, default=Path("dist"), help="output pack directory"
    )
    build_cmd.add_argument(
        "--work-dir", type=Path, default=Path("work"), help="download/build work directory"
    )
    build_cmd.add_argument(
        "--release-base",
        default=DEFAULT_RELEASE_BASE,
        help="base URL embedded in per-pack metadata",
    )
    build_cmd.add_argument(
        "--skip-verify",
        action="store_true",
        help="skip the dictionary quality gate",
    )
    build_cmd.set_defaults(handler=_cmd_build)

    merge_cmd = subparsers.add_parser(
        "merge-manifest", help="overlay pack metadata into manifest.json"
    )
    merge_cmd.add_argument(
        "--pack-dir", required=True, type=Path, help="directory containing pack_*.json"
    )
    merge_cmd.add_argument(
        "--output", required=True, type=Path, help="output manifest.json path"
    )
    merge_cmd.add_argument(
        "--existing", type=Path, default=None, help="existing manifest.json to preserve"
    )
    merge_cmd.add_argument(
        "--release-tag",
        default=DEFAULT_RELEASE_TAG,
        help="GitHub release tag stored in the manifest",
    )
    merge_cmd.set_defaults(handler=_cmd_merge_manifest)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.handler(args))


if __name__ == "__main__":
    raise SystemExit(main())
