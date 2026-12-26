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
  name: string;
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

export interface ScrapeCandidate {
  source: string;
  provider_id: string;
  title: string;
  original_title?: string;
  author?: string;
  description?: string;
  publisher?: string;
  isbn?: string;
  publish_date?: string;
  community_rating?: number;
  tags?: string[];
  rating_age?: string;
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

export interface SourceConfigField {
  key: string;
  label: string;
  type?: 'text' | 'password' | 'select';
  hint?: string;
  options?: { value: string; label: string }[];
}

export interface SourceItem {
  id: string;
  name: string;
  adapter_type: 'yaml' | 'plugin';
  enabled: boolean;
  base_url: string;
  lang: string;
  nsfw: boolean;
  description?: string;
  yaml_content: string;
  config: Record<string, string>;
  config_schema?: SourceConfigField[];
  use_proxy: boolean;
  repo_url: string;
  version: string;
  last_status: string;
  last_error: string;
  last_latency_ms: number;
  last_checked_at: number;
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

export interface CloudChapterItem {
  remote_chapter_id: string;
  title: string;
  page_count?: number;
}

export interface ShelfGroup {
  id: number;
  name: string;
  sort_order: number;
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
  prog_status?: string;
}

export interface BookmarkItem {
  id: number;
  book_id: number;
  chapter_id: number;
  chapter_index: number;
  chapter_title: string;
  page_index: number;
  scroll_pct: number;
  label: string;
  created_at: number;
}

export interface SourceFilterOption {
  value: string;
  label: string;
}

export interface SourceFiltersMeta {
  categories: SourceFilterOption[];
  sorts: SourceFilterOption[];
}

export type ImageReaderMode = 'single' | 'spread' | 'webtoon' | 'webtoon_gap';
export type ImageReaderDir = 'rtl' | 'ltr';
export type EbookViewMode = 'paginated' | 'scroll';
export type CardDensity = 'comfortable' | 'standard' | 'compact';
export type TranscodeMode = 'always' | 'cellular' | 'off';
export type TranscodeFormat = 'webp' | 'avif' | 'jpeg';
export type TranscodeQuality = 'low' | 'standard' | 'high' | 'lossless';

export interface AppSettings {
  library_root: string;
  library_roots: LibraryRootConfig[];
  scan_depth: number;
  auto_scan_hours: number;
  browse_layout: 'pagination' | 'waterfall';
  card_density: CardDensity;
  page_size: number;
  default_reader_mode: ImageReaderMode;
  default_local_manga_mode: ImageReaderMode;
  default_cloud_manga_mode: ImageReaderMode;
  default_reader_dir: ImageReaderDir;
  default_ebook_mode: EbookViewMode;
  default_epub_mode: EbookViewMode;
  default_txt_mode: EbookViewMode;
  default_pdf_mode: ImageReaderMode;
  webtoon_gap_px: number;
  transcode_mode: TranscodeMode;
  transcode_format: TranscodeFormat;
  transcode_quality: TranscodeQuality;
  webp_transcode: boolean;
  thumb_cache_max_mb: number;
  extract_cache_max_mb: number;
  proxy_enabled: boolean;
  proxy_url: string;
  ntfy_enabled: boolean;
  ntfy_host: string;
  ntfy_base: string;
  ntfy_topic: string;
  ntfy_token: string;
  cloud_poll_hours: number;
  show_r18_default: boolean;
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

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  const text = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`服务器返回非 JSON 响应 (HTTP ${resp.status})`);
  }
  if (!resp.ok) {
    const msg = typeof data.error === 'string' ? data.error : `请求失败 (HTTP ${resp.status})`;
    const err = new Error(msg) as Error & { status?: number; payload?: Record<string, unknown> };
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data as T;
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
  bookDetail: (id: number) => req<{ ok: boolean; book: BookItem; chapters: ChapterItem[] }>(`/api/library/books/${id}`),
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

  // Metadata Scraper
  triggerScrapeMissing: (limit = 300) =>
    req<{ ok: boolean; scrape: ScrapeStatus }>('/api/admin/scrape/missing', {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),
  scrapeStatus: () => req<{ ok: boolean } & ScrapeStatus>('/api/admin/scrape/status'),
  scrapeBook: (bookId: number) =>
    req<{ ok: boolean; book: BookItem; source: string }>(`/api/admin/books/${bookId}/scrape`, {
      method: 'POST',
      body: '{}',
    }),
  searchScrapeCandidates: (bookId: number, q: string) =>
    req<{ ok: boolean; items: ScrapeCandidate[] }>(
      `/api/admin/books/${bookId}/scrape/search?q=${encodeURIComponent(q)}`,
    ),
  applyScrapeCandidate: (bookId: number, cand: ScrapeCandidate & { overwrite_title?: boolean }) =>
    req<{ ok: boolean; book: BookItem }>(`/api/admin/books/${bookId}/scrape/apply`, {
      method: 'POST',
      body: JSON.stringify(cand),
    }),

  // Reader & Per-Book Memory & Bookmarks
  getBookPrefs: (bookId: number) => req<{ ok: boolean; prefs: Record<string, unknown> }>(`/api/reader/book-prefs/${bookId}`),
  saveBookPrefs: (bookId: number, patch: Record<string, unknown>) =>
    req<{ ok: boolean; prefs: Record<string, unknown> }>(`/api/reader/book-prefs/${bookId}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  listBookmarks: (bookId: number) => req<{ ok: boolean; items: BookmarkItem[] }>(`/api/reader/bookmarks/${bookId}`),
  addBookmark: (bookId: number, payload: Record<string, unknown>) =>
    req<{ ok: boolean; item: BookmarkItem }>(`/api/reader/bookmarks/${bookId}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteBookmark: (bookId: number, bmId: number) =>
    req<{ ok: boolean }>(`/api/reader/bookmarks/${bookId}/${bmId}`, { method: 'DELETE' }),
  chapterPages: (chapterId: number) =>
    req<{ ok: boolean; chapter_id: number; format: string; is_solid: boolean; pages: { index: number; name: string; url: string }[] }>(
      `/api/reader/chapters/${chapterId}/pages`,
    ),
  ebookToc: (bookId: number, chapterId?: number) =>
    req<{ ok: boolean; book_id: number; chapter_id?: number; format: string; title: string; toc: { index: number; title: string }[] }>(
      `/api/reader/ebook/${bookId}/toc${chapterId ? `?chapter_id=${chapterId}` : ''}`,
    ),
  ebookChapter: (bookId: number, idx: number, chapterId?: number) =>
    req<{ ok: boolean; index: number; total: number; title: string; html: string }>(
      `/api/reader/ebook/${bookId}/chapter/${idx}${chapterId ? `?chapter_id=${chapterId}` : ''}`,
    ),
  ebookSearch: (bookId: number, q: string, chapterId?: number) => {
    const sp = new URLSearchParams({ q });
    if (chapterId) sp.set('chapter_id', String(chapterId));
    return req<{ ok: boolean; hits: { chapter_index: number; chapter_title: string; snippet: string }[] }>(
      `/api/reader/ebook/${bookId}/search?${sp.toString()}`,
    );
  },
  saveProgress: (payload: Record<string, unknown>) =>
    req<{ ok: boolean }>('/api/reader/progress', { method: 'POST', body: JSON.stringify(payload) }),

  // Shelves
  shelves: () =>
    req<{ ok: boolean; default_shelf_id: number; shelves: ShelfGroup[]; items: ShelfItem[] }>('/api/shelves'),
  createShelf: (name: string) =>
    req<{ ok: boolean; shelf: ShelfGroup }>('/api/shelves', { method: 'POST', body: JSON.stringify({ name }) }),
  renameShelf: (id: number, name: string) =>
    req<{ ok: boolean; shelf: ShelfGroup }>(`/api/shelves/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteShelf: (id: number) => req<{ ok: boolean }>(`/api/shelves/${id}`, { method: 'DELETE' }),
  addShelfItem: (payload: Record<string, unknown>) =>
    req<{ ok: boolean; id: number }>('/api/shelves/items', { method: 'POST', body: JSON.stringify(payload) }),
  removeShelfItem: (id: number) => req<{ ok: boolean }>(`/api/shelves/items/${id}`, { method: 'DELETE' }),
  checkShelfUpdates: () =>
    req<{ ok: boolean; checked: number; updated: number; details: string[]; errors: string[] }>(
      '/api/shelves/check-updates',
      { method: 'POST', body: '{}' },
    ),

  // Cloud Sources (Plugin ZIP packages only; no external repo subscriptions)
  listSources: () => req<{ ok: boolean; items: SourceItem[] }>('/api/sources'),
  reloadSources: () =>
    req<{ ok: boolean; loaded: number; errors: string[]; items: SourceItem[] }>('/api/admin/sources/reload', {
      method: 'POST',
      body: '{}',
    }),
  createSource: (payload: Record<string, unknown>) =>
    req<{ ok: boolean; item: SourceItem }>('/api/admin/sources', { method: 'POST', body: JSON.stringify(payload) }),
  updateSource: (id: string, payload: Record<string, unknown>) =>
    req<{ ok: boolean; item: SourceItem }>(`/api/admin/sources/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteSource: (id: string) =>
    req<{ ok: boolean }>(`/api/admin/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testSource: (id: string) =>
    req<{ ok: boolean; id: string; message: string; latency_ms: number }>(
      `/api/admin/sources/${encodeURIComponent(id)}/test`,
      { method: 'POST', body: '{}' },
    ),
  testAllSources: () =>
    req<{ ok: boolean; results: { id: string; ok: boolean; message: string; latency_ms: number }[] }>(
      '/api/admin/sources/test-all',
      { method: 'POST', body: '{}' },
    ),
  uploadPluginZip: (zip_base64: string) =>
    req<{ ok: boolean; item: SourceItem }>('/api/admin/sources/plugin-upload', {
      method: 'POST',
      body: JSON.stringify({ zip_base64 }),
    }),
  sourceFilters: (id: string) =>
    req<{ ok: boolean } & SourceFiltersMeta>(`/api/sources/${encodeURIComponent(id)}/filters`),
  sourceBrowse: (
    id: string,
    tab: 'popular' | 'latest' | 'search',
    page = 1,
    q = '',
    extra: Record<string, string> = {},
  ) => {
    const sp = new URLSearchParams({ page: String(page) });
    if (q) sp.set('q', q);
    Object.entries(extra).forEach(([k, v]) => {
      if (v) sp.set(k, v);
    });
    return req<{ ok: boolean; items: CloudBookItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/${tab}?${sp.toString()}`,
    );
  },
  aggregateSearch: (q: string, sourceIds?: string[]) => {
    const sp = new URLSearchParams({ q });
    if (sourceIds && sourceIds.length) sp.set('source_ids', sourceIds.join(','));
    return req<{ ok: boolean; items: CloudBookItem[]; errors: { source_id: string; source_name: string; error: string }[] }>(
      `/api/sources/search?${sp.toString()}`,
    );
  },
  sourceDetail: (id: string, remoteId: string) =>
    req<{ ok: boolean; detail: CloudBookItem }>(
      `/api/sources/${encodeURIComponent(id)}/detail?remote_id=${encodeURIComponent(remoteId)}`,
    ),
  sourceChapters: (id: string, remoteId: string) =>
    req<{ ok: boolean; chapters: CloudChapterItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/chapters?remote_id=${encodeURIComponent(remoteId)}`,
    ),
  sourcePages: (id: string, chapterId: string) =>
    req<{ ok: boolean; pages: { index: number; raw_url: string; url: string }[] }>(
      `/api/sources/${encodeURIComponent(id)}/pages?chapter_id=${encodeURIComponent(chapterId)}`,
    ),

  // Settings & Admin
  getSettings: () =>
    req<{
      ok: boolean;
      settings: Partial<AppSettings>;
      cache?: { thumb_bytes: number; thumb_files: number; extracted_bytes: number; extracted_files: number };
      scan?: ScanStatus;
      scrape?: ScrapeStatus;
      is_admin: boolean;
    }>('/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    req<{ ok: boolean; settings: AppSettings }>('/api/admin/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  testNtfy: (override: Partial<AppSettings>) =>
    req<{ ok: boolean; message: string }>('/api/admin/ntfy/test', { method: 'POST', body: JSON.stringify(override) }),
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
