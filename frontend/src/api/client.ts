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
  adapter_type: 'plugin';
  enabled: boolean;
  base_url: string;
  lang: string;
  nsfw: boolean;
  description?: string;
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

export type CloudBook = CloudBookItem;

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
}

export interface AggregateSourceResult {
  source_id: string;
  source_name: string;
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
  paragraph_index?: number;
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
export type TranscodeQuality = 'standard' | 'high' | 'lossless';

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
  thumb_cache_max_mb?: number;
  extract_cache_max_mb: number;
  proxy_enabled: boolean;
  proxy_url: string;
  ntfy_enabled: boolean;
  ntfy_host: string;
  ntfy_base: string;
  ntfy_topic: string;
  ntfy_token: string;
  cloud_poll_hours: number;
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
  if (init?.body !== undefined) {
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
  bookDetail: (id: number, signal?: AbortSignal) =>
    req<{ ok: boolean; book: BookItem; chapters: ChapterItem[] }>(`/api/library/books/${id}`, { signal }),
  getBook: (id: number, signal?: AbortSignal) =>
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
  searchEbook: (bookId: number, q: string, chapterId?: number, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q });
    if (chapterId) sp.set('chapter_id', String(chapterId));
    return req<{
      ok: boolean;
      hits: { chapter_index: number; chapter_title: string; paragraph_index: number; snippet: string }[];
    }>(`/api/reader/ebook/${bookId}/search?${sp.toString()}`, { signal });
  },
  saveProgress: (payload: Record<string, unknown>) =>
    req<{ ok: boolean }>('/api/reader/progress', { method: 'POST', body: JSON.stringify(payload) }),

  // Shelves
  shelves: (signal?: AbortSignal) =>
    req<{ ok: boolean; default_shelf_id: number; shelves: ShelfGroup[]; items: ShelfItem[] }>('/api/shelves', { signal }),
  listShelves: (signal?: AbortSignal) =>
    req<{ ok: boolean; default_shelf_id: number; shelves: ShelfGroup[]; items: ShelfItem[] }>('/api/shelves', { signal }),
  createShelf: (name: string) =>
    req<{ ok: boolean; shelf: ShelfGroup }>('/api/shelves', { method: 'POST', body: JSON.stringify({ name }) }),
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
  saveCloudProgress: (
    payload: Partial<CloudProgressItem> & { source_id: string; remote_id: string },
  ) =>
    req<{ ok: boolean; item?: CloudProgressItem }>('/api/cloud/progress', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  // Cloud Sources (Plugin ZIP packages only; no external repo subscriptions)
  listSources: () => req<{ ok: boolean; items: SourceItem[] }>('/api/sources'),
  reloadSources: () =>
    req<{ ok: boolean; loaded: number; errors: string[]; items: SourceItem[] }>('/api/admin/sources/reload', {
      method: 'POST',
      body: '{}',
    }),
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
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams({ page: String(page) });
    if (q) sp.set('q', q);
    Object.entries(extra).forEach(([k, v]) => {
      if (v) sp.set(k, v);
    });
    return req<{ ok: boolean; items: CloudBookItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/${tab}?${sp.toString()}`,
      { signal },
    );
  },
  sourceSearch: (
    id: string,
    q: string,
    pageOrSignal: number | AbortSignal = 1,
    extraOrSignal: Record<string, string> | AbortSignal = {},
    signal?: AbortSignal,
  ) => {
    let page = 1;
    let extra: Record<string, string> = {};
    let resolvedSignal = signal;
    if (typeof pageOrSignal === 'number') {
      page = pageOrSignal;
    } else {
      resolvedSignal = pageOrSignal;
    }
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
    return req<{ ok: boolean; items: CloudBookItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/search?${sp.toString()}`,
      { signal: resolvedSignal },
    );
  },
  sourceDetail: (id: string, remoteId: string, signal?: AbortSignal) =>
    req<{ ok: boolean; detail: CloudBookItem }>(
      `/api/sources/${encodeURIComponent(id)}/detail?remote_id=${encodeURIComponent(remoteId)}`,
      { signal },
    ),
  sourceChapters: (id: string, remoteId: string, signal?: AbortSignal) =>
    req<{ ok: boolean; chapters: CloudChapterItem[] }>(
      `/api/sources/${encodeURIComponent(id)}/chapters?remote_id=${encodeURIComponent(remoteId)}`,
      { signal },
    ),
  sourcePages: (id: string, chapterId: string, signal?: AbortSignal) =>
    req<{ ok: boolean; pages: { index: number; raw_url: string; url: string }[] }>(
      `/api/sources/${encodeURIComponent(id)}/pages?chapter_id=${encodeURIComponent(chapterId)}`,
      { signal },
    ),
  searchAllSources: (q: string, signal?: AbortSignal) => {
    const sp = new URLSearchParams({ q });
    return req<{ query: string; results: AggregateSourceResult[] }>(
      `/api/sources/search-all?${sp.toString()}`,
      { signal },
    );
  },

  // Downloads & Admin Tools
  bookDownloadUrl: (bookId: number, chapterId?: number): string =>
    `/api/library/books/${bookId}/download${chapterId ? `?chapter_id=${chapterId}` : ''}`,
  getDiagnostics: () => req<DiagnosticsInfo>('/api/admin/diagnostics'),
  backupUrl: (): string => '/api/admin/backup',
  exportUserData: () => req<Record<string, unknown>>('/api/auth/export'),
  importUserData: (payload: Record<string, unknown>) =>
    req<{ ok: boolean; imported?: Record<string, number> }>('/api/auth/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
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
