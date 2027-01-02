export interface User {
  id: number;
  username: string;
  is_admin: boolean;
  prefs: Record<string, unknown>;
  created_at?: number;
}

export interface ProgressInfo {
  chapter_id: number;
  chapter_index: number;
  chapter_title: string;
  page_index: number;
  total_pages: number;
  scroll_pct: number;
  status: 'unread' | 'reading' | 'completed';
  updated_at: number;
}

export interface BookItem {
  id: number;
  kind: 'manga' | 'ebook';
  format: string;
  format_badge: string;
  title: string;
  original_title?: string;
  author: string;
  description: string;
  tags: string[];
  rating_age: 'all' | 'r15' | 'r18';
  region: string;
  status: string;
  root_path: string;
  cover_url: string;
  chapter_count: number;
  page_count: number;
  size_bytes: number;
  library_name?: string;
  category?: string;
  collection?: string;
  lang?: string;
  publish_date?: string;
  publisher?: string;
  isbn?: string;
  community_rating?: number;
  metadata_source?: string;
  scraped_at?: number;
  is_multi_volume?: boolean;
  manual_override?: boolean;
  in_shelf?: boolean;
  shelf_item_id?: number | null;
  progress?: ProgressInfo | null;
  updated_at: number;
}

export interface LibraryRootConfig {
  path: string;
  kind_hint: 'auto' | 'ebook' | 'manga';
  structure: 'auto' | 'categorized' | 'collections' | 'flat';
}

export interface FacetEntry {
  name: string;
  count: number;
}

export interface LibraryFacets {
  categories: FacetEntry[];
  authors: FacetEntry[];
  langs: FacetEntry[];
  formats: FacetEntry[];
  ratings: FacetEntry[];
  statuses?: FacetEntry[];
}

export interface ChapterItem {
  id: number;
  book_id: number;
  title: string;
  chapter_num: number;
  sort_order: number;
  file_path: string;
  format: string;
  page_count: number;
  size_bytes: number;
  is_solid: boolean;
  section?: 'main' | 'bonus';
}

export interface ScanStatus {
  running: boolean;
  started_at: number;
  finished_at: number;
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  errors: string[];
}

export interface ScrapeStatus {
  running: boolean;
  started_at: number;
  finished_at: number;
  total: number;
  processed: number;
  scraped: number;
  failed: number;
  current_item: string;
  last_error: string;
}

export interface LibraryStats {
  total_books: number;
  manga_count: number;
  ebook_count: number;
  scraped_count: number;
  total_chapters: number;
  total_size_bytes: number;
  reading_count: number;
  completed_count: number;
  unread_count?: number;
  shelf_count: number;
  unread_cloud: number;
  scan: ScanStatus;
  scrape?: ScrapeStatus;
}

export interface SourceItem {
  id: string;
  name: string;
  display_name?: string;
  lang: string;
  icon_url?: string;
  supports_latest?: boolean;
  is_configurable?: boolean;
  nsfw: boolean;
  enabled: boolean;
}

export interface SuwayomiKernelStatus {
  cloud_enabled: boolean;
  managed: boolean;
  state: 'disabled' | 'not_installed' | 'downloading' | 'starting' | 'running' | 'stopped' | 'error' | 'external';
  stage: string;
  progress_pct: number;
  downloaded_bytes: number;
  total_bytes: number;
  installed: boolean;
  version: string;
  java_ready: boolean;
  java_version: string;
  pid: number | null;
  endpoint: string;
  uptime_sec: number;
  error: string;
  recent_logs: string[];
}

export interface SuwayomiRepo {
  indexUrl: string;
  name?: string;
  badgeLabel?: string;
  extensionListUrl?: string;
  isLegacy?: boolean;
  contactWebsite?: string;
}

export interface SuwayomiExtension {
  pkg_name: string;
  name: string;
  lang: string;
  version_name: string;
  version_code: number;
  icon_url: string;
  is_nsfw: boolean;
  is_installed: boolean;
  has_update: boolean;
  is_obsolete: boolean;
  apk_name?: string;
  repo?: string;
}

export interface SuwayomiSourcePref {
  position: number;
  type: string;
  key?: string;
  title?: string;
  summary?: string;
  value?: unknown;
  default?: unknown;
  entries?: string[];
  entry_values?: string[];
}

export type SuwayomiFilterType =
  | 'HeaderFilter'
  | 'SeparatorFilter'
  | 'CheckBoxFilter'
  | 'TriStateFilter'
  | 'TextFilter'
  | 'SelectFilter'
  | 'SortFilter'
  | 'GroupFilter';

export type SuwayomiTriState = 'IGNORE' | 'INCLUDE' | 'EXCLUDE';

export interface SuwayomiSortValue {
  index: number;
  ascending: boolean;
}

export interface SuwayomiSourceFilter {
  position: number;
  type: SuwayomiFilterType;
  name: string;
  default?: boolean | number | string | SuwayomiTriState | SuwayomiSortValue | null;
  values?: string[];
  filters?: SuwayomiSourceFilter[];
}

export interface SuwayomiFilterChange {
  position: number;
  checkBoxState?: boolean;
  triState?: SuwayomiTriState;
  textState?: string;
  selectState?: number;
  sortState?: SuwayomiSortValue;
  groupChange?: SuwayomiFilterChange;
}

export interface CloudBookItem {
  source_id: string;
  source_name?: string;
  remote_id: string;
  title: string;
  author?: string;
  description?: string;
  cover_url: string;
  proxied_cover_url?: string;
  tags?: string[];
}

export type CloudBook = CloudBookItem;

export interface SourceMangaItem extends CloudBookItem {
  status?: string;
  genres?: string[];
}

export type ShelfScope = 'local' | 'cloud';

export type CloudProgressStatus = 'unread' | 'reading' | 'completed';

export interface CloudDetailTarget {
  sourceId: string;
  remoteId: string;
  sourceName?: string;
  title?: string;
  coverUrl?: string;
  author?: string;
  backLabel?: string;
  shelfItemId?: number;
  unreadCount?: number;
}

export type DictLang = string;

export interface DictLanguageMeta {
  code: string;
  label: string;
  short_label: string;
  dict_count?: number;
  installed_count?: number;
  enabled_count?: number;
  target_langs?: string[];
}

export interface DictReadingItem {
  reading: string;
  kana?: string;
  pitch?: string[];
  common?: boolean;
  freq_rank?: number;
  tags?: string[];
  senses_hint?: string[];
}

export interface DictContextReading {
  reading: string;
  source: 'ruby' | 'sudachi' | 'heuristic' | 'none' | string;
  confidence: 'high' | 'medium' | 'low' | string;
  matched_surface?: string;
  pos?: string;
  matched_in_candidates?: boolean;
}

export interface DictExampleItem {
  text: string;
  translation?: string;
  reading?: string;
}

export interface DictSenseItem {
  gloss: string;
  domain?: string;
  reading?: string;
  examples?: DictExampleItem[];
}

export interface DictEntrySection {
  label: string;
  pos?: string;
  target_lang?: string;
  items: Array<string | DictSenseItem>;
}

export interface DictLookupEntry {
  dict_id?: string;
  dict_name?: string;
  origin?: 'builtin' | 'imported';
  source_lang?: string;
  headword: string;
  reading?: string;
  readings?: DictReadingItem[];
  pitch?: string;
  ipa_uk?: string;
  ipa_us?: string;
  ipa_same?: boolean;
  ipa_generic?: string;
  pos?: string;
  source_name?: string;
  is_phrase?: boolean;
  sections: DictEntrySection[];
  html_content?: string;
  context_reading?: DictContextReading | null;
}

export interface DictLookupResponse {
  ok: boolean;
  query: string;
  lang: DictLang;
  source_lang?: string;
  target_langs?: string[];
  installed: boolean;
  enabled_dict_count?: number;
  matched_word: string;
  matched_phrase?: string;
  lemma: string;
  context_reading?: DictContextReading | null;
  entries: DictLookupEntry[];
  fallback_entries?: DictLookupEntry[];
}

export interface DictPackRecord {
  id: string;
  name: string;
  source_lang: string;
  source_lang_label: string;
  target_langs: string[];
  directions: string[];
  origin: 'builtin' | 'imported';
  format: string;
  enabled: boolean;
  priority: number;
  installed: boolean;
  state: 'idle' | 'uninstalled' | 'downloading' | 'building' | 'ready' | 'error';
  progress_pct: number;
  stage: string;
  downloaded_bytes: number;
  total_bytes: number;
  error: string;
  entry_count: number;
  phrase_count: number;
  size_bytes: number;
  schema_version: string;
  coverage_desc: string;
  sources: string;
  features: string[];
  warnings: string[];
  updated_at: number;
  has_mdd?: boolean;
  mdd_count?: number;
}

export interface DictRegistryResponse {
  ok: boolean;
  catalog_updated_at?: number;
  languages: DictLanguageMeta[];
  dicts: DictPackRecord[];
}

export interface DictCatalogResponse {
  ok: boolean;
  languages: DictLanguageMeta[];
  target_languages: DictLanguageMeta[];
  directions: string[];
  dicts: DictPackRecord[];
}

export interface DictPackStatus {
  lang: DictLang;
  label: string;
  state: 'idle' | 'downloading' | 'building' | 'ready' | 'error';
  installed: boolean;
  progress_pct: number;
  stage: string;
  downloaded_bytes?: number;
  total_bytes?: number;
  schema_version?: number | string;
  entry_count: number;
  size_bytes: number;
  updated_at: number;
  error: string;
  sources: string;
  warnings?: string[];
}

export interface CloudProgressItem {
  id?: number;
  source_id: string;
  remote_id: string;
  title: string;
  cover_url: string;
  chapter_id: string;
  chapter_index: number;
  chapter_title: string;
  page_index: number;
  total_pages: number;
  updated_at: number;
  status?: CloudProgressStatus;
}

export interface AggregateSourceResult {
  source_id: string;
  source_name: string;
  lang?: string;
  ok: boolean;
  items: CloudBook[];
  error?: string;
}

export interface DiagnosticsInfo {
  tools: Record<string, boolean | string>;
  disk: { total_mb: number; free_mb: number; used_pct: number };
  roots: Array<{ path: string; exists: boolean; readable: boolean }>;
  counts?: Record<string, number>;
  cache?: Record<string, number>;
}

export interface CloudChapterItem {
  remote_chapter_id: string;
  title: string;
  page_count?: number;
}

export interface ShelfGroup {
  id: number;
  name: string;
  sort_order: number;
  scope?: ShelfScope;
}

export interface ShelfItem {
  id: number;
  shelf_id: number;
  item_type: 'local' | 'cloud';
  book_id: number | null;
  cloud_source_id: string;
  cloud_remote_id: string;
  title: string;
  author: string;
  cover_url: string;
  format_badge?: string;
  track_updates: boolean;
  latest_chapter: string;
  known_chapter_count: number;
  unread_count: number;
  local_kind?: 'manga' | 'ebook';
  local_format?: string;
  local_chapters?: number;
  local_pages?: number;
  local_rating?: 'all' | 'r15' | 'r18';
  local_lang?: string;
  prog_chapter_title?: string;
  prog_page_index?: number;
  prog_total_pages?: number;
  prog_status?: CloudProgressStatus;
}

export interface BookmarkItem {
  id: number;
  book_id: number;
  chapter_id: number;
  chapter_index: number;
  chapter_title: string;
  page_index: number;
  paragraph_index?: number;
  scroll_pct: number;
  label: string;
  created_at: number;
}

export type ImageReaderMode = 'single' | 'spread' | 'webtoon' | 'webtoon_gap';
export type ImageReaderDir = 'rtl' | 'ltr';
export type EbookViewMode = 'paginated' | 'scroll';
export type ReaderCategory = 'local_manga' | 'cloud_manga' | 'pdf' | 'epub' | 'txt';
export type ImageScaleMode = 'fit_screen' | 'fit_width' | 'fit_height' | 'original';
export type ReaderPaperTheme = 'ivory' | 'warm' | 'gray' | 'dark';
export type EbookFont = 'syht' | 'syst' | 'lxgw' | 'zqfs' | 'hcqy';
export type EbookCols = 'single' | 'double';

export interface ImageCategoryPrefs {
  mode?: ImageReaderMode;
  readDir?: ImageReaderDir;
  scaleMode?: ImageScaleMode;
  paperTheme?: ReaderPaperTheme;
  offsetFirstPage?: boolean;
  webtoonPadding?: number;
  webtoonGap?: number;
}

export interface EbookCategoryPrefs {
  viewMode?: EbookViewMode;
  colsMode?: EbookCols;
  verticalMode?: boolean;
  paperTheme?: ReaderPaperTheme;
  fontFamily?: EbookFont;
  fontSize?: number;
  lineHeight?: number;
  paraGap?: number;
  marginPx?: number;
  justify?: boolean;
  tapLookupEnabled?: boolean;
}

export interface ReaderCategoryPrefsMap {
  local_manga?: ImageCategoryPrefs;
  cloud_manga?: ImageCategoryPrefs;
  pdf?: ImageCategoryPrefs;
  epub?: EbookCategoryPrefs;
  txt?: EbookCategoryPrefs;
}

export type CardDensity = 'comfortable' | 'standard' | 'compact';
export type TranscodeMode = 'always' | 'cellular' | 'off';
export type TranscodeFormat = 'webp' | 'avif' | 'jpeg';
export type TranscodeQuality = 'standard' | 'high' | 'lossless';

export interface AppSettings {
  library_root: string;
  library_roots: LibraryRootConfig[];
  scan_depth: number;
  auto_scan_hours: number;
  browse_layout: 'pagination' | 'waterfall';
  card_density: CardDensity;
  page_size: number;
  reader_category_prefs?: ReaderCategoryPrefsMap;
  transcode_mode: TranscodeMode;
  transcode_format: TranscodeFormat;
  transcode_quality: TranscodeQuality;
  webp_transcode: boolean;
  thumb_cache_max_mb?: number;
  extract_cache_max_mb: number;
  proxy_enabled: boolean;
  proxy_url: string;
  ntfy_enabled: boolean;
  ntfy_host: string;
  ntfy_base: string;
  ntfy_topic: string;
  ntfy_token: string;
  notify_channel?: 'ntfy' | 'email';
  mail_to?: string;
  mail_relay_host?: string;
  mail_from?: string;
  mail_security?: 'none' | 'starttls' | 'ssl';
  mail_username?: string;
  mail_password?: string;
  mail_subject_prefix?: string;
  mail_relay_env_configured?: boolean;
  mail_from_env_configured?: boolean;
  mail_has_password?: boolean;
  cloud_poll_hours: number;
  cloud_enabled: boolean;
  suwayomi_auto_download: boolean;
  suwayomi_port: number;
  suwayomi_external_url: string;
  suwayomi_auth_user: string;
  suwayomi_auth_pass: string;
  suwayomi_has_auth_pass?: boolean;
  suwayomi_github_mirror: string;
  auto_scrape: boolean;
  scrape_douban: boolean;
  scrape_bangumi: boolean;
  scrape_dlsite: boolean;
  scrape_openbd: boolean;
  scrape_openlibrary: boolean;
  skip_exam_scrape: boolean;
  stream_mode?: 'NTFY' | 'NONE';
}

export interface ReaderSession {
  mode: 'image' | 'ebook';
  sourceType: 'local' | 'cloud';
  bookId?: number;
  title: string;
  coverUrl?: string;
  format: string;
  kind?: 'manga' | 'ebook';
  category?: string;
  lang?: string;
  // For local image chapters
  chapters?: ChapterItem[];
  chapterIndex?: number;
  initialPage?: number;
  // For cloud manga chapters
  cloudSourceId?: string;
  cloudRemoteId?: string;
  cloudChapters?: CloudChapterItem[];
  // For ebook
  initialScrollPct?: number;
  volumeChapterId?: number;
  volumes?: ChapterItem[];
}

let onAuthRequired: (() => void) | null = null;

export function setOnAuthRequired(cb: (() => void) | null) {
  onAuthRequired = cb;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined && !(init.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  const pathname = url.split(/[?#]/)[0];
  if (
    resp.status === 401 &&
    pathname !== '/api/auth/login' &&
    pathname !== '/api/auth/setup'
  ) {
    onAuthRequired?.();
  }
  const text = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`服务器返回非 JSON 响应 (HTTP ${resp.status})`);
  }
  if (!resp.ok) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : `请求失败 (HTTP ${resp.status})`;
    const err = new Error(msg) as Error & { status?: number; payload?: Record<string, unknown> };
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data as T;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && typeof (value as AbortSignal).aborted === 'boolean';
}

export interface ShelvesResponse {
  ok: boolean;
  default_shelf_id: number;
  default_local_shelf_id?: number;
  default_cloud_shelf_id?: number;
  shelves: ShelfGroup[];
  items: ShelfItem[];
}

function resolveShelvesArgs(
  signalOrOpts?: AbortSignal | { scope?: ShelfScope; signal?: AbortSignal },
): { signal?: AbortSignal; query: string } {
  let scope: ShelfScope | undefined;
  let signal: AbortSignal | undefined;
  if (isAbortSignal(signalOrOpts)) {
    signal = signalOrOpts;
  } else if (signalOrOpts) {
    scope = signalOrOpts.scope;
    signal = signalOrOpts.signal;
  }
  return { signal, query: scope ? `?scope=${encodeURIComponent(scope)}` : '' };
}

function toLegacyDictStatusMap(records: DictPackRecord[] = []): Record<string, DictPackStatus> {
  const out: Record<string, DictPackStatus> = {};
  for (const item of records) {
    const key = item.source_lang;
    if (!key) continue;
    if (!out[key] || item.origin === 'builtin') {
      out[key] = {
        lang: key,
        label: item.source_lang_label || item.name,
        state: item.state === 'uninstalled' ? 'idle' : item.state,
        installed: item.installed,
        progress_pct: item.progress_pct,
        stage: item.stage,
        downloaded_bytes: item.downloaded_bytes,
        total_bytes: item.total_bytes,
        schema_version: item.schema_version,
        entry_count: item.entry_count,
        size_bytes: item.size_bytes,
        updated_at: item.updated_at,
        error: item.error,
        sources: item.sources,
        warnings: item.warnings,
      };
    }
  }
  return out;
}

export const api = {
  // Auth
  me: () => req<{ authenticated: boolean; setup_required: boolean; version: string; user?: User }>('/api/auth/me'),
  setup: (username: string, password: string) =>
    req<{ ok: boolean; user: User }>('/api/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }) }),
  login: (username: string, password: string) =>
    req<{ ok: boolean; user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => req<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  updateUsername: (username: string) =>
    req<{ ok: boolean; user: User }>('/api/auth/username', { method: 'PUT', body: JSON.stringify({ username }) }),
  updatePassword: (current_password: string, new_password: string) =>
    req<{ ok: boolean; user: User }>('/api/auth/password', {
      method: 'PUT',
      body: JSON.stringify({ current_password, new_password }),
    }),
  updatePrefs: (prefs: Record<string, unknown>) =>
    req<{ ok: boolean; prefs: Record<string, unknown>; settings: Partial<AppSettings> }>('/api/auth/prefs', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    }),

  // Library
  libraryStats: () => req<{ ok: boolean; stats: LibraryStats }>('/api/library/stats'),
  libraryFacets: (params: Record<string, string> = {}, signal?: AbortSignal) => {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v) sp.set(k, v);
    });
    const qs = sp.toString();
    return req<{ ok: boolean } & LibraryFacets>(`/api/library/facets${qs ? `?${qs}` : ''}`, { signal });
  },
  listBooks: (params: Record<string, string | number>, signal?: AbortSignal) => {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== '' && v !== undefined && v !== null) sp.set(k, String(v));
    });
    return req<{ ok: boolean; items: BookItem[]; total: number; page: number; page_size: number; total_pages: number }>(
      `/api/library/books?${sp.toString()}`,
      { signal },
    );
  },
  bookDetail: (id: number, signal?: AbortSignal) =>
    req<{ ok: boolean; book: BookItem; chapters: ChapterItem[] }>(`/api/library/books/${id}`, { signal }),
  updateBookStatus: (id: number, status: 'unread' | 'reading' | 'completed') =>
    req<{ ok: boolean; progress: ProgressInfo | null }>(`/api/library/books/${id}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),
  updateBookMeta: (id: number, patch: Record<string, unknown>) =>
    req<{ ok: boolean; book: BookItem }>(`/api/admin/books/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  triggerScan: (force = false, scrape = false) =>
    req<{ ok: boolean; scan: ScanStatus }>('/api/admin/scan', {
      method: 'POST',
      body: JSON.stringify({ force, scrape }),
    }),
  scanStatus: () => req<{ ok: boolean } & ScanStatus>('/api/admin/scan/status'),

  // Metadata Scraper (Batch only)
  triggerScrapeMissing: (limit = 300) =>
    req<{ ok: boolean; scrape: ScrapeStatus }>('/api/admin/scrape/missing', {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),
  scrapeStatus: () => req<{ ok: boolean } & ScrapeStatus>('/api/admin/scrape/status'),

  // Reader Bookmarks
  listBookmarks: (bookId: number) => req<{ ok: boolean; items: BookmarkItem[] }>(`/api/reader/bookmarks/${bookId}`),
  addBookmark: (bookId: number, payload: Record<string, unknown>) =>
    req<{ ok: boolean; item: BookmarkItem }>(`/api/reader/bookmarks/${bookId}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteBookmark: (bookId: number, bmId: number) =>
    req<{ ok: boolean }>(`/api/reader/bookmarks/${bookId}/${bmId}`, { method: 'DELETE' }),
  chapterPages: (chapterId: number, signal?: AbortSignal) =>
    req<{ ok: boolean; chapter_id: number; format: string; is_solid: boolean; pages: { index: number; name: string; url: string }[] }>(
      `/api/reader/chapters/${chapterId}/pages`,
      { signal },
    ),
  ebookToc: (bookId: number, chapterId?: number, signal?: AbortSignal) =>
    req<{ ok: boolean; book_id: number; chapter_id?: number; format: string; title: string; toc: { index: number; title: string }[] }>(
      `/api/reader/ebook/${bookId}/toc${chapterId ? `?chapter_id=${chapterId}` : ''}`,
      { signal },
    ),
  ebookChapter: (bookId: number, idx: number, chapterId?: number, signal?: AbortSignal) =>
    req<{ ok: boolean; index: number; total: number; title: string; html: string }>(
      `/api/reader/ebook/${bookId}/chapter/${idx}${chapterId ? `?chapter_id=${chapterId}` : ''}`,
      { signal },
    ),
  ebookSearch: (bookId: number, q: string, chapterId?: number, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q });
    if (chapterId) sp.set('chapter_id', String(chapterId));
    return req<{
      ok: boolean;
      hits: { chapter_index: number; chapter_title: string; paragraph_index: number; snippet: string }[];
    }>(`/api/reader/ebook/${bookId}/search?${sp.toString()}`, { signal });
  },
  saveProgress: (payload: Record<string, unknown>) =>
    req<{ ok: boolean }>('/api/reader/progress', { method: 'POST', body: JSON.stringify(payload) }),

  // EPUB Offline Dictionary
  getDictCatalog: (signal?: AbortSignal) =>
    req<DictCatalogResponse>('/api/reader/dict/catalog', { signal }),
  lookupDict: (
    params: {
      word: string;
      lang?: 'auto' | DictLang;
      candidates?: string[];
      phrase_window?: string;
      phrase_offset?: number;
      sentence?: string;
      sentenceOffset?: number;
      ruby?: string;
      targetLangs?: string[];
    },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams({ word: params.word });
    if (params.lang) sp.set('lang', params.lang);
    if (params.candidates && params.candidates.length > 0) sp.set('candidates', params.candidates.join(','));
    if (params.phrase_window !== undefined) sp.set('phrase_window', params.phrase_window);
    if (params.phrase_offset !== undefined) sp.set('phrase_offset', String(params.phrase_offset));
    if (params.sentence) sp.set('sentence', params.sentence);
    if (params.sentenceOffset !== undefined && params.sentenceOffset >= 0) {
      sp.set('sentence_offset', String(params.sentenceOffset));
    }
    if (params.ruby) sp.set('ruby', params.ruby);
    if (params.targetLangs && params.targetLangs.length > 0) {
      sp.set('target_langs', params.targetLangs.join(','));
    }
    return req<DictLookupResponse>(`/api/reader/dict/lookup?${sp.toString()}`, { signal });
  },

  // Shelves
  shelves: (signalOrOpts?: AbortSignal | { scope?: ShelfScope; signal?: AbortSignal }) => {
    const { signal, query } = resolveShelvesArgs(signalOrOpts);
    return req<ShelvesResponse>(`/api/shelves${query}`, { signal });
  },
  getShelves: (signalOrOpts?: AbortSignal | { scope?: ShelfScope; signal?: AbortSignal }) => {
    const { signal, query } = resolveShelvesArgs(signalOrOpts);
    return req<ShelvesResponse>(`/api/shelves${query}`, { signal });
  },
  listShelves: (signalOrOpts?: AbortSignal | { scope?: ShelfScope; signal?: AbortSignal }) => {
    const { signal, query } = resolveShelvesArgs(signalOrOpts);
    return req<ShelvesResponse>(`/api/shelves${query}`, { signal });
  },
  createShelf: (name: string, scope: ShelfScope = 'local') =>
    req<{ ok: boolean; shelf: ShelfGroup }>('/api/shelves', {
      method: 'POST',
      body: JSON.stringify({ name, scope }),
    }),
  renameShelf: (id: number, name: string) =>
    req<{ ok: boolean; shelf: ShelfGroup }>(`/api/shelves/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteShelf: (id: number) => req<{ ok: boolean }>(`/api/shelves/${id}`, { method: 'DELETE' }),
  addShelfItem: (payload: Record<string, unknown>) =>
    req<{ ok: boolean; id: number }>('/api/shelves/items', { method: 'POST', body: JSON.stringify(payload) }),
  updateShelfItem: (
    itemId: number,
    payload: { shelf_id?: number; track_updates?: boolean; mark_read?: boolean; unread_count?: number },
  ) =>
    req<{ ok: boolean; item?: ShelfItem }>(`/api/shelves/items/${itemId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  removeShelfItem: (id: number) => req<{ ok: boolean }>(`/api/shelves/items/${id}`, { method: 'DELETE' }),
  checkShelfUpdates: () =>
    req<{ ok: boolean; checked: number; updated: number; details: string[]; errors: string[] }>(
      '/api/shelves/check-updates',
      { method: 'POST', body: '{}' },
    ),
  getCloudProgress: (
    params: { source_id?: string; remote_id?: string } = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.source_id) sp.set('source_id', params.source_id);
    if (params.remote_id) sp.set('remote_id', params.remote_id);
    const qs = sp.toString();
    return req<{ items: CloudProgressItem[] }>(
      `/api/cloud/progress${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },
  listCloudProgress: (
    params: {
      source_id?: string;
      remote_id?: string;
      status?: CloudProgressStatus;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params.source_id) sp.set('source_id', params.source_id);
    if (params.remote_id) sp.set('remote_id', params.remote_id);
    if (params.status) sp.set('status', params.status);
    if (params.limit !== undefined && params.limit !== null) sp.set('limit', String(params.limit));
    if (params.offset !== undefined && params.offset !== null) sp.set('offset', String(params.offset));
    const qs = sp.toString();
    return req<{
      ok?: boolean;
      items: CloudProgressItem[];
      total?: number;
      counts?: { reading: number; completed: number };
    }>(`/api/cloud/progress${qs ? `?${qs}` : ''}`, { signal });
  },
  saveCloudProgress: (
    payload: Partial<CloudProgressItem> & {
      source_id: string;
      remote_id: string;
      status?: CloudProgressStatus;
    },
  ) =>
    req<{ ok: boolean; item?: CloudProgressItem }>('/api/cloud/progress', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  updateCloudProgressStatus: (payload: {
    source_id: string;
    remote_id: string;
    status: CloudProgressStatus;
    title?: string;
    cover_url?: string;
  }) =>
    req<{ ok: boolean; item?: CloudProgressItem | null }>('/api/cloud/progress/status', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Cloud Sources (Suwayomi kernel)
  listSources: (signal?: AbortSignal) =>
    req<{ ok: boolean; enabled: boolean; kernel?: SuwayomiKernelStatus; items: SourceItem[]; warning?: string }>(
      '/api/sources',
      { signal },
    ),
  sourceBrowse: (
    id: string,
    kind: 'popular' | 'latest' | 'search',
    page = 1,
    q = '',
    extraOrSignal: Record<string, string> | AbortSignal = {},
    signal?: AbortSignal,
  ) => {
    let extra: Record<string, string> = {};
    let resolvedSignal = signal;
    if (
      typeof extraOrSignal === 'object' &&
      extraOrSignal !== null &&
      typeof (extraOrSignal as AbortSignal).aborted === 'boolean'
    ) {
      resolvedSignal = extraOrSignal as AbortSignal;
    } else {
      extra = extraOrSignal as Record<string, string>;
    }
    const sp = new URLSearchParams({ page: String(page) });
    if (q) sp.set('q', q);
    Object.entries(extra).forEach(([k, v]) => {
      if (v) sp.set(k, v);
    });
    return req<{ ok: boolean; items: CloudBookItem[]; has_more?: boolean }>(
      `/api/sources/${encodeURIComponent(id)}/${kind}?${sp.toString()}`,
      { signal: resolvedSignal },
    );
  },
  sourceDetail: (id: string, remoteId: string, signal?: AbortSignal) =>
    req<{ ok: boolean; detail: CloudBookItem }>(
      `/api/sources/${encodeURIComponent(id)}/detail?remote_id=${encodeURIComponent(remoteId)}`,
      { signal },
    ),
  sourceFilters: (id: string, signal?: AbortSignal) =>
    req<{ ok: boolean; filters: SuwayomiSourceFilter[] }>(
      `/api/sources/${encodeURIComponent(id)}/filters`,
      { signal },
    ),
  sourceFilterSearch: (
    id: string,
    payload: { page?: number; query?: string; filters?: SuwayomiFilterChange[] },
    signal?: AbortSignal,
  ) =>
    req<{ ok: boolean; items: SourceMangaItem[]; has_more: boolean }>(
      `/api/sources/${encodeURIComponent(id)}/search`,
      { method: 'POST', body: JSON.stringify(payload), signal },
    ),
  sourceChapters: (id: string, remoteId: string, signal?: AbortSignal) =>
    req<{ ok: boolean; chapters: CloudChapterItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/chapters?remote_id=${encodeURIComponent(remoteId)}`,
      { signal },
    ),
  sourcePages: (id: string, chapterId: string, signal?: AbortSignal, remoteId?: string) =>
    req<{ ok: boolean; pages: { index: number; raw_url: string; url: string }[] }>(
      `/api/sources/${encodeURIComponent(id)}/pages?chapter_id=${encodeURIComponent(chapterId)}${remoteId ? `&remote_id=${encodeURIComponent(remoteId)}` : ''}`,
      { signal },
    ),
  searchAllSources: (q: string, langOrSignal?: string | AbortSignal, signal?: AbortSignal) => {
    let lang = '';
    let resolvedSignal = signal;
    if (
      typeof langOrSignal === 'object' &&
      langOrSignal !== null &&
      typeof (langOrSignal as AbortSignal).aborted === 'boolean'
    ) {
      resolvedSignal = langOrSignal as AbortSignal;
    } else if (typeof langOrSignal === 'string') {
      lang = langOrSignal;
    }
    const sp = new URLSearchParams({ q });
    if (lang) sp.set('lang', lang);
    return req<{ query: string; results: AggregateSourceResult[] }>(
      `/api/sources/search-all?${sp.toString()}`,
      { signal: resolvedSignal },
    );
  },

  // Suwayomi Admin API
  suwayomiStatus: (signal?: AbortSignal) =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/status', { signal }),
  suwayomiDownload: () =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/download', { method: 'POST', body: '{}' }),
  suwayomiStart: () =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/start', { method: 'POST', body: '{}' }),
  suwayomiStop: () =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/stop', { method: 'POST', body: '{}' }),
  suwayomiRestart: () =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/restart', { method: 'POST', body: '{}' }),
  suwayomiUninstall: (purgeData = false) =>
    req<{ ok: boolean; status: SuwayomiKernelStatus }>('/api/admin/suwayomi/uninstall', {
      method: 'POST',
      body: JSON.stringify({ purge_data: purgeData }),
    }),
  suwayomiTest: (payload?: { url?: string; auth_user?: string; auth_pass?: string }) =>
    req<{ ok: boolean; version?: string; revision?: string; name?: string; latency_ms?: number; message: string }>(
      '/api/admin/suwayomi/test',
      { method: 'POST', body: JSON.stringify(payload || {}) },
    ),
  suwayomiRepos: (signal?: AbortSignal) =>
    req<{ ok: boolean; repos: SuwayomiRepo[] }>('/api/admin/suwayomi/repos', { signal }),
  suwayomiAddRepo: (url: string) =>
    req<{ ok: boolean; repos: SuwayomiRepo[] }>('/api/admin/suwayomi/repos', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  suwayomiRemoveRepo: (url: string) =>
    req<{ ok: boolean; repos: SuwayomiRepo[] }>(
      `/api/admin/suwayomi/repos?url=${encodeURIComponent(url)}`,
      { method: 'DELETE' },
    ),
  suwayomiExtensions: (refresh = false, signal?: AbortSignal) =>
    req<{ ok: boolean; items: SuwayomiExtension[] }>(
      `/api/admin/suwayomi/extensions${refresh ? '?refresh=1' : ''}`,
      { signal },
    ),
  suwayomiExtensionAction: (pkgName: string, action: 'install' | 'update' | 'uninstall') =>
    req<{ ok: boolean; extension?: SuwayomiExtension }>('/api/admin/suwayomi/extensions/action', {
      method: 'POST',
      body: JSON.stringify({ pkg_name: pkgName, action }),
    }),
  suwayomiUploadApk: (file: File) =>
    req<{ ok: boolean; extension?: SuwayomiExtension }>('/api/admin/suwayomi/extensions/upload', {
      method: 'POST',
      body: file,
      headers: {
        'Content-Type': 'application/vnd.android.package-archive',
        'X-Filename': encodeURIComponent(file.name),
      },
    }),
  suwayomiSourcePrefs: (sourceId: string) =>
    req<{ ok: boolean; items: SuwayomiSourcePref[] }>(
      `/api/admin/suwayomi/sources/${encodeURIComponent(sourceId)}/preferences`,
    ),
  suwayomiUpdateSourcePref: (sourceId: string, position: number, change: Record<string, unknown>) =>
    req<{ ok: boolean; items: SuwayomiSourcePref[] }>(
      `/api/admin/suwayomi/sources/${encodeURIComponent(sourceId)}/preferences`,
      { method: 'PUT', body: JSON.stringify({ position, change }) },
    ),

  // EPUB Offline Dictionary Admin (Dynamic Registry + Legacy Compat Wrappers)
  adminDictRegistry: (signal?: AbortSignal) =>
    req<DictRegistryResponse>('/api/admin/dict/registry', { signal }),
  adminDictRefreshCatalog: () =>
    req<DictRegistryResponse>('/api/admin/dict/refresh-catalog', { method: 'POST', body: '{}' }),
  adminDictInstall: (payload: { dict_id?: string; ids?: string[]; all?: boolean }) =>
    req<DictRegistryResponse>('/api/admin/dict/install', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  adminDictPatch: (
    dictId: string,
    patch: { enabled?: boolean; priority?: number; name?: string; source_lang?: string; target_langs?: string[] },
  ) =>
    req<DictRegistryResponse & { dict?: DictPackRecord | null }>(
      `/api/admin/dict/${encodeURIComponent(dictId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),
  adminDictDeleteById: (dictId: string) =>
    req<DictRegistryResponse>(`/api/admin/dict/${encodeURIComponent(dictId)}`, {
      method: 'DELETE',
    }),
  adminDictImport: (
    file: File,
    opts?: { source_lang?: string; target_langs?: string[]; custom_name?: string },
  ) => {
    const fd = new FormData();
    fd.append('file', file, file.name);
    if (opts?.source_lang) fd.append('source_lang', opts.source_lang);
    if (opts?.target_langs && opts.target_langs.length > 0) {
      fd.append('target_langs', opts.target_langs.join(','));
    }
    if (opts?.custom_name) fd.append('custom_name', opts.custom_name);
    return req<DictRegistryResponse & { dict?: DictPackRecord }>('/api/admin/dict/import', {
      method: 'POST',
      body: fd,
    });
  },
  adminDictScanImports: () =>
    req<DictRegistryResponse & { imported?: DictPackRecord[]; skipped?: string[]; errors?: string[] }>(
      '/api/admin/dict/scan-imports',
      { method: 'POST', body: '{}' },
    ),
  adminDictStatus: async (signal?: AbortSignal): Promise<{ ok: boolean; dicts: Record<DictLang, DictPackStatus> }> => {
    const res = await api.adminDictRegistry(signal);
    return { ok: res.ok, dicts: toLegacyDictStatusMap(res.dicts) };
  },
  adminDictDownload: async (lang: DictLang | 'all'): Promise<{ ok: boolean; dicts: Record<DictLang, DictPackStatus> }> => {
    const payload = lang === 'all' ? { all: true } : { dict_id: lang };
    const res = await api.adminDictInstall(payload);
    return { ok: res.ok, dicts: toLegacyDictStatusMap(res.dicts) };
  },
  adminDictDelete: async (lang: DictLang): Promise<{ ok: boolean; dicts: Record<DictLang, DictPackStatus> }> => {
    const res = await api.adminDictDeleteById(lang);
    return { ok: res.ok, dicts: toLegacyDictStatusMap(res.dicts) };
  },

  // Downloads & Admin Tools
  bookDownloadUrl: (bookId: number, chapterId?: number): string =>
    `/api/library/books/${bookId}/download${chapterId ? `?chapter_id=${chapterId}` : ''}`,
  getDiagnostics: () => req<DiagnosticsInfo>('/api/admin/diagnostics'),
  resetScrape: (bookId?: number) =>
    req<{ ok: boolean; reset: number }>('/api/admin/scrape/reset', {
      method: 'POST',
      body: JSON.stringify(bookId !== undefined ? { book_id: bookId } : {}),
    }),
  uploadBookCover: (bookId: number, file: File) =>
    req<{ ok: boolean }>(`/api/admin/books/${bookId}/cover`, {
      method: 'POST',
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    }),
  resetBookCover: (bookId: number) =>
    req<{ ok: boolean }>(`/api/admin/books/${bookId}/cover`, { method: 'DELETE' }),

  // Settings & Admin
  getSettings: () =>
    req<{
      ok: boolean;
      settings: Partial<AppSettings>;
      suwayomi?: SuwayomiKernelStatus;
      cache?: { thumb_bytes: number; thumb_files: number; extracted_bytes: number; extracted_files: number };
      scan?: ScanStatus;
      scrape?: ScrapeStatus;
      is_admin: boolean;
    }>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    req<{ ok: boolean; settings: AppSettings; suwayomi?: SuwayomiKernelStatus }>(
      '/api/admin/settings',
      { method: 'PUT', body: JSON.stringify(patch) },
    ),
  testNtfy: (payload: Partial<AppSettings> = {}) =>
    req<{ ok: boolean; message: string }>('/api/admin/ntfy/test', { method: 'POST', body: JSON.stringify(payload) }),
  clearCache: (thumbs = true, extracted = true) =>
    req<{ ok: boolean; thumbs_cleared: number; extracted_cleared: number; cache: Record<string, number> }>(
      '/api/admin/cache/clear',
      { method: 'POST', body: JSON.stringify({ thumbs, extracted }) },
    ),
  listUsers: () => req<{ ok: boolean; items: User[] }>('/api/admin/users'),
  createUser: (username: string, password: string, is_admin: boolean) =>
    req<{ ok: boolean; user: User }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, is_admin }),
    }),
  updateUser: (id: number, patch: { username?: string; password?: string; is_admin?: boolean }) =>
    req<{ ok: boolean; user: User }>(`/api/admin/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteUser: (id: number) => req<{ ok: boolean }>(`/api/admin/users/${id}`, { method: 'DELETE' }),
};

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function formatRelTime(ts?: number): string {
  if (!ts) return '--';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(ts * 1000).toLocaleDateString('zh-CN');
}

export function formatRelTimeEn(ts?: number): string {
  if (!ts) return 'NONE';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 60) return 'JUST NOW';
  if (diff < 3600) return `${Math.floor(diff / 60)}M AGO`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}H AGO`;
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)}D AGO`;
  const d = new Date(ts * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}
