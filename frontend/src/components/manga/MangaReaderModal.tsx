import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type AppSettings,
  type BookmarkItem,
  type ImageCategoryPrefs,
  type ImageReaderDir,
  type ImageReaderMode,
  type ReaderCategoryPrefsMap,
  type ReaderSession,
  type TranscodeFormat,
  type TranscodeMode,
  type TranscodeQuality,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import {
  applyRubberBand,
  startTouchInertia,
  TouchVelocityTracker,
  type InertiaHandle,
} from '../../utils/touchInertia';
import { Button, CloseRedButton, OptionGroup, SearchBar, Switch, useToast } from '../endfield';

type ScaleMode = 'fit_screen' | 'fit_width' | 'fit_height' | 'original';
type PaperTheme = 'ivory' | 'warm' | 'gray' | 'dark';
type ReaderQualityPreset = '80' | '90' | '100' | 'original';

interface PageEntry {
  index: number;
  url: string;
  name?: string;
}

interface MangaReaderModalProps {
  session: ReaderSession | null;
  settings: Partial<AppSettings>;
  onSettingsUpdated?: (next: Partial<AppSettings>) => void;
  onClose: () => void;
  onProgressSaved?: () => void;
  userId?: number;
}

const THEME_MAP: Record<
  PaperTheme,
  { bg: string; fg: string; barBg: string; border: string; label: string; isDark: boolean }
> = {
  ivory: { bg: '#f7f5f0', fg: '#1a1c22', barBg: 'rgba(240,237,229,0.95)', border: 'rgba(26,28,34,0.16)', label: '象牙白', isDark: false },
  warm: { bg: '#f5ebd6', fg: '#3b2f1e', barBg: 'rgba(235,224,200,0.95)', border: 'rgba(59,47,30,0.18)', label: '暖黄纸', isDark: false },
  gray: { bg: '#e5e7eb', fg: '#1f242d', barBg: 'rgba(218,221,228,0.95)', border: 'rgba(31,36,45,0.16)', label: '柔和灰', isDark: false },
  dark: { bg: '#14161a', fg: '#eef0f4', barBg: 'rgba(20,22,26,0.94)', border: 'rgba(255,255,255,0.15)', label: '暗夜黑', isDark: true },
};

const MODE_LABELS: { value: ImageReaderMode; label: string }[] = [
  { value: 'single', label: '单页翻阅' },
  { value: 'spread', label: '双页对开' },
  { value: 'webtoon', label: '纵向连续' },
  { value: 'webtoon_gap', label: '纵向留白' },
];

const QUALITY_PRESETS: { value: ReaderQualityPreset; label: string }[] = [
  { value: '80', label: '80% 省流' },
  { value: '90', label: '90% 标准' },
  { value: '100', label: '100% 无损' },
  { value: 'original', label: '原图' },
];

type ImageCategory = 'local_manga' | 'cloud_manga' | 'pdf';

const CATEGORY_PREFS_STORAGE_PREFIX = 'rdhub_cat_prefs';
const IMAGE_CATEGORIES: ImageCategory[] = ['local_manga', 'cloud_manga', 'pdf'];

const CATEGORY_DEFAULTS: Record<ImageCategory, Required<ImageCategoryPrefs>> = {
  local_manga: {
    mode: 'single',
    readDir: 'rtl',
    scaleMode: 'fit_screen',
    paperTheme: 'dark',
    offsetFirstPage: false,
    webtoonPadding: 0,
    webtoonGap: 12,
  },
  cloud_manga: {
    mode: 'webtoon',
    readDir: 'rtl',
    scaleMode: 'fit_screen',
    paperTheme: 'dark',
    offsetFirstPage: false,
    webtoonPadding: 0,
    webtoonGap: 12,
  },
  pdf: {
    mode: 'single',
    readDir: 'ltr',
    scaleMode: 'fit_screen',
    paperTheme: 'dark',
    offsetFirstPage: false,
    webtoonPadding: 0,
    webtoonGap: 12,
  },
};

function resolveImageCategory(session: ReaderSession): ImageCategory {
  if (session.format.toLowerCase() === 'pdf') return 'pdf';
  if (session.sourceType === 'cloud') return 'cloud_manga';
  return 'local_manga';
}

function categoryPrefsStorageKey(userId: number): string {
  return `${CATEGORY_PREFS_STORAGE_PREFIX}_u${userId || 0}_v2`;
}

function loadCategoryLocalMirrorMap(userId: number): ReaderCategoryPrefsMap {
  try {
    const raw = localStorage.getItem(categoryPrefsStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const mirror: ReaderCategoryPrefsMap = {};
    IMAGE_CATEGORIES.forEach(cat => {
      const entry = record[cat];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        mirror[cat] = entry as ImageCategoryPrefs;
      }
    });
    return mirror;
  } catch {
    return {};
  }
}

function loadCategoryLocalMirror(userId: number, cat: ImageCategory): ImageCategoryPrefs {
  return loadCategoryLocalMirrorMap(userId)[cat] || {};
}

function saveCategoryLocalMirror(userId: number, cat: ImageCategory, prefs: ImageCategoryPrefs) {
  try {
    const mirror = loadCategoryLocalMirrorMap(userId);
    mirror[cat] = prefs;
    localStorage.setItem(categoryPrefsStorageKey(userId), JSON.stringify(mirror));
  } catch {}
}

function resolveCategoryPrefs(
  settings: Partial<AppSettings>,
  userId: number,
  cat: ImageCategory,
): Required<ImageCategoryPrefs> {
  const defaults = CATEGORY_DEFAULTS[cat];
  const merged: ImageCategoryPrefs = {
    ...defaults,
    ...loadCategoryLocalMirror(userId, cat),
    ...(settings.reader_category_prefs?.[cat] || {}),
  };
  const mode: ImageReaderMode =
    merged.mode === 'single' || merged.mode === 'spread' || merged.mode === 'webtoon' || merged.mode === 'webtoon_gap'
      ? merged.mode
      : defaults.mode;
  const readDir: ImageReaderDir = merged.readDir === 'ltr' || merged.readDir === 'rtl' ? merged.readDir : defaults.readDir;
  const scaleMode: ScaleMode =
    merged.scaleMode === 'fit_screen' ||
    merged.scaleMode === 'fit_width' ||
    merged.scaleMode === 'fit_height' ||
    merged.scaleMode === 'original'
      ? merged.scaleMode
      : defaults.scaleMode;
  const paperTheme: PaperTheme =
    merged.paperTheme && merged.paperTheme in THEME_MAP ? merged.paperTheme : defaults.paperTheme;
  const offsetFirstPage =
    typeof merged.offsetFirstPage === 'boolean' ? merged.offsetFirstPage : defaults.offsetFirstPage;
  const webtoonPadding =
    typeof merged.webtoonPadding === 'number' && Number.isFinite(merged.webtoonPadding)
      ? Math.max(0, Math.min(10, Math.round(merged.webtoonPadding)))
      : defaults.webtoonPadding;
  const webtoonGap =
    typeof merged.webtoonGap === 'number' && Number.isFinite(merged.webtoonGap)
      ? Math.max(0, Math.min(20, Math.round(merged.webtoonGap)))
      : defaults.webtoonGap;
  return {
    mode,
    readDir,
    scaleMode,
    paperTheme,
    offsetFirstPage,
    webtoonPadding,
    webtoonGap,
  };
}

function cloudBmStorageKey(userId: number, sourceId?: string, remoteId?: string): string {
  return `rdhub_cloud_bm_u${userId || 0}_${sourceId || 'src'}_${remoteId || 'id'}`;
}

function loadCloudBookmarks(userId: number, sourceId?: string, remoteId?: string): BookmarkItem[] {
  try {
    const raw = localStorage.getItem(cloudBmStorageKey(userId, sourceId, remoteId));
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as BookmarkItem[]) : [];
  } catch {
    return [];
  }
}

function saveCloudBookmarks(
  userId: number,
  sourceId: string | undefined,
  remoteId: string | undefined,
  items: BookmarkItem[],
) {
  try {
    localStorage.setItem(cloudBmStorageKey(userId, sourceId, remoteId), JSON.stringify(items));
  } catch {}
}

function scrollWebtoonStageToPage(el: HTMLDivElement | null, idx: number, total: number) {
  if (!el || total <= 1) return;
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  const clamped = Math.max(0, Math.min(total - 1, idx));
  const node = el.querySelector<HTMLElement>(`[data-page-idx="${clamped}"]`);
  if (node) {
    const offsetParent = node.offsetParent as HTMLElement | null;
    let targetTop = node.offsetTop;
    if (offsetParent && offsetParent !== el) targetTop += offsetParent.offsetTop;
    el.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
    return;
  }
  el.scrollTop = (clamped / (total - 1)) * maxScroll;
}

function isCellularNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { connection?: { type?: string; effectiveType?: string; saveData?: boolean } };
  const conn = nav.connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  if (conn.type === 'cellular') return true;
  return conn.effectiveType === '2g' || conn.effectiveType === '3g' || conn.effectiveType === 'slow-2g';
}

function shouldTranscodeByDefault(settings: Partial<AppSettings>): boolean {
  const strategy = (settings.transcode_mode || (settings.webp_transcode === false ? 'off' : 'always')) as TranscodeMode;
  if (strategy === 'off') return false;
  if (strategy === 'cellular') return isCellularNetwork();
  return true;
}

function resolveInitialQualityPreset(settings: Partial<AppSettings>): ReaderQualityPreset {
  if (!shouldTranscodeByDefault(settings)) return 'original';
  return settings.transcode_quality === 'high'
    ? '90'
    : settings.transcode_quality === 'lossless'
      ? '100'
      : '80';
}

function clearImagePool(pool: Map<string, HTMLImageElement>) {
  pool.forEach(img => {
    img.onload = null;
    img.onerror = null;
  });
  pool.clear();
}

function chapterPageIdentity(session: ReaderSession, chapterIndex: number): string {
  return [
    session.sourceType,
    session.bookId || '',
    session.cloudSourceId || '',
    session.cloudRemoteId || '',
    chapterIndex,
  ].join(':');
}

export function MangaReaderModal({
  session,
  settings,
  onSettingsUpdated,
  onClose,
  onProgressSaved,
  userId = 0,
}: MangaReaderModalProps) {
  const { toast } = useToast();
  const active = Boolean(session && session.mode === 'image');
  useScrollLock(active);

  const [chapterIdx, setChapterIdx] = useState(0);
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [pageIdx, setPageIdx] = useState(0);
  const [loading, setLoading] = useState(false);
  const initialCategoryPrefsRef = useRef<Required<ImageCategoryPrefs> | null>(null);
  if (initialCategoryPrefsRef.current === null) {
    initialCategoryPrefsRef.current = resolveCategoryPrefs(
      settings,
      userId,
      session ? resolveImageCategory(session) : 'local_manga',
    );
  }
  const initialCategoryPrefs = initialCategoryPrefsRef.current;

  // Active reader state
  const [mode, setMode] = useState<ImageReaderMode>(initialCategoryPrefs.mode);
  const [readDir, setReadDir] = useState<ImageReaderDir>(initialCategoryPrefs.readDir);
  const [scaleMode, setScaleMode] = useState<ScaleMode>(initialCategoryPrefs.scaleMode);
  const [offsetFirstPage, setOffsetFirstPage] = useState(initialCategoryPrefs.offsetFirstPage);
  const [webtoonPadding, setWebtoonPadding] = useState(initialCategoryPrefs.webtoonPadding);
  const [webtoonGapPx, setWebtoonGapPx] = useState<number>(initialCategoryPrefs.webtoonGap);
  const [paperTheme, setPaperTheme] = useState<PaperTheme>(initialCategoryPrefs.paperTheme);
  const [qualityPreset, setQualityPreset] = useState<ReaderQualityPreset>(() =>
    resolveInitialQualityPreset(settings),
  );
  const [zoom, setZoom] = useState(100);
  const [rotate, setRotate] = useState(0);
  const [flipX, setFlipX] = useState(false);
  const [mouseDragging, setMouseDragging] = useState(false);
  const [stagePanAvailable, setStagePanAvailable] = useState(false);
  const [pageLoading, setPageLoading] = useState(false);
  const [isSolidChapter, setIsSolidChapter] = useState(false);
  const [firstPageLoaded, setFirstPageLoaded] = useState(false);

  // Page turn slide animation
  const [turnAnim, setTurnAnim] = useState<'' | 'next' | 'prev'>('');

  // UI Chrome & Mutually Exclusive Drawers / Popover
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'toc' | 'bookmarks'>(null);
  const [tocSubTab, setTocSubTab] = useState<'chapters' | 'pages'>('chapters');
  const [optsOpen, setOptsOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bookmarkFilterQ, setBookmarkFilterQ] = useState('');
  const [widePages, setWidePages] = useState<Record<number, boolean>>({});
  const [failedPages, setFailedPages] = useState<Record<number, number>>({});
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  const [nextChapterPrefetchToken, setNextChapterPrefetchToken] = useState(0);
  const [topBarH, setTopBarH] = useState(56);

  const rootRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageTrackRef = useRef<HTMLDivElement>(null);
  const progBarRef = useRef<HTMLDivElement>(null);
  const tocListRef = useRef<HTMLDivElement>(null);
  const currentChapterBtnRef = useRef<HTMLButtonElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const pendingProgressRef = useRef<{
    scope: 'local' | 'cloud';
    identity: string;
    payload: Record<string, unknown>;
  } | null>(null);
  const pagesOwnerRef = useRef('');
  const onProgressSavedRef = useRef(onProgressSaved);
  onProgressSavedRef.current = onProgressSaved;
  const preloadPoolRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const nextChapterPreloadRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const toggleBookmarkRef = useRef<() => Promise<void>>(async () => {});
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activeCategoryRef = useRef<ImageCategory | null>(
    session && session.mode === 'image' ? resolveImageCategory(session) : null,
  );
  activeCategoryRef.current = session && session.mode === 'image' ? resolveImageCategory(session) : null;
  const prefSaveTimerRef = useRef<number | null>(null);
  const pendingPrefSavesRef = useRef<ReaderCategoryPrefsMap>({});
  const velocityTrackerRef = useRef<TouchVelocityTracker | null>(null);
  if (velocityTrackerRef.current === null) {
    velocityTrackerRef.current = new TouchVelocityTracker();
  }
  const inertiaHandleRef = useRef<InertiaHandle | null>(null);
  const trackResetTimerRef = useRef<number | null>(null);
  const pinchMoveCleanupRef = useRef<(() => void) | null>(null);
  const panScrollRef = useRef({ left: 0, top: 0 });
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const pageIdxRef = useRef(pageIdx);
  pageIdxRef.current = pageIdx;
  const chapterIdxRef = useRef(chapterIdx);
  chapterIdxRef.current = chapterIdx;
  const wheelAccumRef = useRef(0);
  const wheelAccumTimerRef = useRef<number | null>(null);
  const mousePanRef = useRef({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    scrollLeft: 0,
    scrollTop: 0,
  });
  const touchRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startTime: number;
    lockedAxis: '' | 'x' | 'y';
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, startTime: 0, lockedAxis: '', moved: false });
  const touchRefExtraRef = useRef({ lastX: 0, lastY: 0, pinchActive: false, pinchStartDist: 0, pinchStartZoom: 100 });
  const suppressNextClickRef = useRef(false);
  const pendingLandingRef = useRef<'last' | number | null>(null);

  const isWebtoon = mode === 'webtoon' || mode === 'webtoon_gap';
  const isSpread = mode === 'spread';
  const isRtl = readDir === 'rtl';
  const isWebtoonRef = useRef(isWebtoon);
  isWebtoonRef.current = isWebtoon;

  const tcFormat = (settings.transcode_format || 'webp') as TranscodeFormat;
  const rawTcQ = String(settings.transcode_quality || 'standard');
  const tcQuality: TranscodeQuality = rawTcQ === 'high' || rawTcQ === 'lossless' ? rawTcQ : 'standard';
  const isPdf = Boolean(session && session.format.toLowerCase() === 'pdf');
  const transcodeOn = session?.sourceType === 'local' && qualityPreset !== 'original';
  const effectiveQuality: TranscodeQuality =
    qualityPreset === '80'
      ? 'standard'
      : qualityPreset === '90'
        ? 'high'
        : qualityPreset === '100'
          ? 'lossless'
          : tcQuality;
  const pdfDpi = isPdf ? (zoom > 125 ? 240 : window.devicePixelRatio >= 1.5 ? 200 : 150) : 0;
  const pageUrlRef = useRef<(entry: PageEntry) => string>(() => '');

  const updatePageIndex = useCallback((next: number | ((prev: number) => number)) => {
    const resolved = typeof next === 'function' ? next(pageIdxRef.current) : next;
    pageIdxRef.current = resolved;
    setPageIdx(resolved);
  }, []);

  const updateChapterIndex = useCallback((next: number | ((prev: number) => number)) => {
    const resolved = typeof next === 'function' ? next(chapterIdxRef.current) : next;
    chapterIdxRef.current = resolved;
    setChapterIdx(resolved);
  }, []);

  const stepZoom = useCallback((dir: 1 | -1) => {
    setZoom(z => {
      const snapped = dir > 0 ? Math.floor(z / 25) * 25 + 25 : Math.ceil(z / 25) * 25 - 25;
      return Math.max(50, Math.min(300, snapped));
    });
  }, []);

  const cancelInertia = useCallback(() => {
    inertiaHandleRef.current?.cancel();
    inertiaHandleRef.current = null;
  }, []);

  const resetPageTrackImmediate = useCallback(() => {
    if (trackResetTimerRef.current !== null) {
      window.clearTimeout(trackResetTimerRef.current);
      trackResetTimerRef.current = null;
    }
    const track = pageTrackRef.current;
    if (track) {
      track.style.transition = 'none';
      track.style.transform = '';
    }
  }, []);

  const snapBackPageTrack = useCallback(() => {
    const track = pageTrackRef.current;
    if (!track) return;
    if (trackResetTimerRef.current !== null) {
      window.clearTimeout(trackResetTimerRef.current);
    }
    track.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
    track.style.transform = 'translate3d(0px, 0, 0)';
    trackResetTimerRef.current = window.setTimeout(() => {
      trackResetTimerRef.current = null;
      const currentTrack = pageTrackRef.current;
      if (currentTrack) {
        currentTrack.style.transition = '';
        currentTrack.style.transform = '';
      }
    }, 230);
  }, []);

  const resetPerPageViewState = useCallback(() => {
    cancelInertia();
    resetPageTrackImmediate();
    zoomRef.current = 100;
    setZoom(100);
    setRotate(0);
    setFlipX(false);
    if (stageRef.current) {
      stageRef.current.scrollTop = 0;
      stageRef.current.scrollLeft = 0;
    }
  }, [cancelInertia, resetPageTrackImmediate]);

  const flushPendingCategoryPrefs = useCallback(() => {
    if (prefSaveTimerRef.current !== null) {
      window.clearTimeout(prefSaveTimerRef.current);
      prefSaveTimerRef.current = null;
    }
    const pending = pendingPrefSavesRef.current;
    pendingPrefSavesRef.current = {};
    if (Object.keys(pending).length === 0) return;
    void api.updatePrefs({ reader_category_prefs: pending }).catch(() => {});
  }, []);

  const currentCategoryPrefs = useCallback(
    (overrides: Partial<ImageCategoryPrefs>): ImageCategoryPrefs => ({
      mode,
      readDir,
      scaleMode,
      paperTheme,
      offsetFirstPage,
      webtoonPadding,
      webtoonGap: webtoonGapPx,
      ...overrides,
    }),
    [mode, readDir, scaleMode, paperTheme, offsetFirstPage, webtoonPadding, webtoonGapPx],
  );

  const persistCategoryPrefs = useCallback(
    (nextCatPrefs: ImageCategoryPrefs) => {
      const cat = activeCategoryRef.current;
      if (!cat) return;
      saveCategoryLocalMirror(userId, cat, nextCatPrefs);
      const nextMap: ReaderCategoryPrefsMap = { ...(settingsRef.current.reader_category_prefs || {}) };
      nextMap[cat] = nextCatPrefs;
      onSettingsUpdated?.({ reader_category_prefs: nextMap });
      const pending: ReaderCategoryPrefsMap = { ...pendingPrefSavesRef.current };
      pending[cat] = nextCatPrefs;
      pendingPrefSavesRef.current = pending;
      if (prefSaveTimerRef.current !== null) {
        window.clearTimeout(prefSaveTimerRef.current);
      }
      prefSaveTimerRef.current = window.setTimeout(() => {
        flushPendingCategoryPrefs();
      }, 400);
    },
    [flushPendingCategoryPrefs, onSettingsUpdated, userId],
  );

  const handleClose = useCallback(() => {
    flushPendingCategoryPrefs();
    onClose();
  }, [flushPendingCategoryPrefs, onClose]);

  // Flush any debounced per-category pref save when leaving the reader / unmounting.
  useEffect(() => {
    if (!active) {
      flushPendingCategoryPrefs();
    }
  }, [active, flushPendingCategoryPrefs]);

  useEffect(() => {
    return () => {
      flushPendingCategoryPrefs();
    };
  }, [flushPendingCategoryPrefs]);

  const chapterCount = useMemo(() => {
    if (!session) return 0;
    return session.sourceType === 'local'
      ? session.chapters?.length || 0
      : session.cloudChapters?.length || 0;
  }, [session]);

  const currentChapterTitle = useMemo(() => {
    if (!session) return '';
    if (session.sourceType === 'local') {
      return session.chapters?.[chapterIdx]?.title || `第 ${chapterIdx + 1} 话`;
    }
    return session.cloudChapters?.[chapterIdx]?.title || `第 ${chapterIdx + 1} 话`;
  }, [session, chapterIdx]);

  // Mutually exclusive panel/drawer toggles
  const toggleDrawer = useCallback((tab: 'toc' | 'bookmarks') => {
    setOptsOpen(false);
    setDrawerTab(cur => (cur === tab ? null : tab));
  }, []);

  const toggleOpts = useCallback(() => {
    setDrawerTab(null);
    setOptsOpen(v => !v);
  }, []);

  // Measure the floating top bar so overlays stay aligned on desktop/mobile and across chrome toggles
  useLayoutEffect(() => {
    const el = topBarRef.current;
    if (!el) return;
    const syncTopBarHeight = () => {
      const next = Math.ceil(el.getBoundingClientRect().height);
      setTopBarH(prev => (prev === next ? prev : next));
    };
    syncTopBarHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncTopBarHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, chromeVisible]);

  // Initialize session & load bookmarks
  useEffect(() => {
    if (!active || !session) return;
    let cancelled = false;
    const cat = resolveImageCategory(session);
    const prefs = resolveCategoryPrefs(settingsRef.current, userId, cat);
    updateChapterIndex(session.chapterIndex || 0);
    updatePageIndex(session.initialPage || 0);
    setMode(prefs.mode);
    setReadDir(prefs.readDir);
    setScaleMode(prefs.scaleMode);
    setOffsetFirstPage(prefs.offsetFirstPage);
    setWebtoonPadding(prefs.webtoonPadding);
    setWebtoonGapPx(prefs.webtoonGap);
    setPaperTheme(prefs.paperTheme);
    setQualityPreset(resolveInitialQualityPreset(settingsRef.current));
    setZoom(100);
    setRotate(0);
    setFlipX(false);
    setBookmarkFilterQ('');
    cancelInertia();
    resetPageTrackImmediate();
    setTurnAnim('');
    setChromeVisible(true);
    setDrawerTab(null);
    setTocSubTab(chapterCount > 1 ? 'chapters' : 'pages');
    setOptsOpen(false);
    setWidePages({});
    setFailedPages({});
    setScrubPage(null);
    setPageLoading(false);
    setIsSolidChapter(false);
    setFirstPageLoaded(false);
    clearImagePool(nextChapterPreloadRef.current);
    clearImagePool(preloadPoolRef.current);
    setNextChapterPrefetchToken(n => n + 1);
    pendingLandingRef.current =
      typeof session.initialPage === 'number' && session.initialPage > 0 ? session.initialPage : null;

    if (session.sourceType === 'local' && session.bookId) {
      void api
        .listBookmarks(session.bookId)
        .then(r => {
          if (!cancelled) setBookmarks(r.items || []);
        })
        .catch(() => {
          if (!cancelled) setBookmarks([]);
        });
    } else {
      setBookmarks(loadCloudBookmarks(userId, session.cloudSourceId, session.cloudRemoteId));
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session, userId]);

  // Load chapter pages
  useEffect(() => {
    if (!active || !session) return;
    const controller = new AbortController();
    const pendingLanding = pendingLandingRef.current;
    pendingLandingRef.current = null;
    pagesOwnerRef.current = '';
    clearImagePool(preloadPoolRef.current);
    clearImagePool(nextChapterPreloadRef.current);
    setLoading(true);
    setIsSolidChapter(false);
    setFirstPageLoaded(false);
    setPages([]);
    setWidePages({});
    setFailedPages({});

    const applyLanding = (len: number) => {
      const maxIdx = Math.max(0, len - 1);
      let targetIdx: number | null = null;
      if (pendingLanding === 'last') {
        targetIdx = maxIdx;
        updatePageIndex(maxIdx);
      } else if (typeof pendingLanding === 'number') {
        targetIdx = Math.max(0, Math.min(pendingLanding, maxIdx));
        updatePageIndex(targetIdx);
      } else {
        updatePageIndex(prev => Math.max(0, Math.min(prev, maxIdx)));
      }
      if (isWebtoonRef.current && targetIdx !== null) {
        const scrollTarget = targetIdx;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            scrollWebtoonStageToPage(stageRef.current, scrollTarget, len);
          });
        });
      }
    };

    const run = async () => {
      try {
        if (session.sourceType === 'local') {
          const ch = session.chapters?.[chapterIdx];
          if (!ch) return;
          const res = await api.chapterPages(ch.id, controller.signal);
          if (!controller.signal.aborted) {
            setIsSolidChapter(Boolean(res.is_solid));
            setPages(res.pages);
            pagesOwnerRef.current = chapterPageIdentity(session, chapterIdx);
            applyLanding(res.pages.length);
          }
        } else if (session.cloudSourceId) {
          const ch = session.cloudChapters?.[chapterIdx];
          if (!ch) return;
          const res = await api.sourcePages(session.cloudSourceId, ch.remote_chapter_id, controller.signal);
          if (!controller.signal.aborted) {
            setPages(res.pages.map(p => ({ index: p.index, url: p.url })));
            pagesOwnerRef.current = chapterPageIdentity(session, chapterIdx);
            if (pendingLanding !== null) {
              applyLanding(res.pages.length);
            } else {
              updatePageIndex(prev =>
                chapterIdx === (session.chapterIndex || 0)
                  ? Math.min(prev, Math.max(0, res.pages.length - 1))
                  : 0,
              );
            }
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void run();
    return () => {
      controller.abort();
      pagesOwnerRef.current = '';
      clearImagePool(preloadPoolRef.current);
      clearImagePool(nextChapterPreloadRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session, chapterIdx]);

  const pageUrl = useCallback(
    (entry: PageEntry) => {
      const retry = failedPages[entry.index] || 0;
      let base = entry.url;
      if (session?.sourceType === 'local' && transcodeOn) {
        const sep = base.includes('?') ? '&' : '?';
        base = `${base}${sep}fmt=${tcFormat}&quality=${effectiveQuality}`;
      }
      if (session?.format.toLowerCase() === 'pdf') {
        const sep = base.includes('?') ? '&' : '?';
        base = `${base}${sep}dpi=${pdfDpi}`;
      }
      if (retry > 0) {
        return `${base}${base.includes('?') ? '&' : '?'}r=${retry}`;
      }
      return base;
    },
    [session, transcodeOn, tcFormat, effectiveQuality, pdfDpi, failedPages],
  );
  pageUrlRef.current = pageUrl;

  // Silent preload pool [-2, +5] (or [-2, +6] in spread) + wide-page detection
  const preloadUrl = useCallback((url: string) => {
    const buffer = nextChapterPreloadRef.current;
    if (buffer.has(url)) return;
    const img = new Image();
    img.src = url;
    buffer.set(url, img);
    if (buffer.size > 6) {
      const firstKey = buffer.keys().next().value;
      if (typeof firstKey === 'string') buffer.delete(firstKey);
    }
  }, []);

  useEffect(() => {
    if (!active || pages.length === 0) return;
    const pool = preloadPoolRef.current;
    const startRange = -2;
    const endRange = isSpread ? 6 : 5;
    const wanted = new Set<string>();
    const preloadImage = (url: string, capturedIdx?: number) => {
      wanted.add(url);
      let img = pool.get(url);
      if (!img) {
        img = new Image();
        img.onload = () => {
          if (capturedIdx === undefined) return;
          const isWide = img!.naturalWidth > img!.naturalHeight * 1.15;
          setWidePages(prev => (prev[capturedIdx] === isWide ? prev : { ...prev, [capturedIdx]: isWide }));
        };
        img.onerror = () => {
          pool.delete(url);
        };
        img.src = url;
        pool.set(url, img);
      }
    };
    for (let offset = startRange; offset <= endRange; offset++) {
      const targetIdx = pageIdx + offset;
      const target = pages[targetIdx];
      if (!target) continue;
      preloadImage(pageUrlRef.current(target), target.index);
    }
    pool.forEach((_, key) => {
      if (!wanted.has(key)) pool.delete(key);
    });
  }, [active, pages, pageIdx, isSpread, pageUrl]);

  // Silent prefetch next chapter pages when near chapter end
  const nearChapterEnd = pages.length > 0 && pageIdx >= pages.length - 3;
  useEffect(() => {
    if (!active || !session || !nearChapterEnd) return;
    if (chapterIdx + 1 >= chapterCount) return;
    const controller = new AbortController();
    if (session.sourceType === 'local') {
      const nextCh = session.chapters?.[chapterIdx + 1];
      if (!nextCh) return;
      void api
        .chapterPages(nextCh.id, controller.signal)
        .then(res => {
          if (controller.signal.aborted) return;
          res.pages.slice(0, 2).forEach(p => {
            void preloadUrl(p.url);
          });
        })
        .catch(() => {});
    } else if (session.sourceType === 'cloud' && session.cloudSourceId) {
      const nextCh = session.cloudChapters?.[chapterIdx + 1];
      if (!nextCh) return;
      void api
        .sourcePages(session.cloudSourceId, nextCh.remote_chapter_id, controller.signal)
        .then(res => {
          if (controller.signal.aborted) return;
          res.pages.slice(0, 2).forEach(p => {
            void preloadUrl(p.url);
          });
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [active, session, nearChapterEnd, chapterIdx, chapterCount, nextChapterPrefetchToken, preloadUrl]);

  // Keep active page loading indicator accurate and prefetch images in the background
  useEffect(() => {
    if (!active || pages.length === 0 || loading) return;
    if (!pages[pageIdx]) {
      setPageLoading(false);
      return;
    }
    setPageLoading(true);
    const url = pageUrlRef.current(pages[pageIdx]);
    const img = new Image();
    img.onload = () => setPageLoading(false);
    img.onerror = () => setPageLoading(false);
    img.src = url;
    return () => {
      img.onload = null;
      img.onerror = null;
    };
  }, [active, pages, pageIdx, loading, pageUrl, isSpread, zoom]);

  // Clear/reprime preload pool when closing
  useEffect(() => {
    if (active) return;
    clearImagePool(preloadPoolRef.current);
    clearImagePool(nextChapterPreloadRef.current);
  }, [active]);

  const flushPendingProgress = useCallback(() => {
    const pending = pendingProgressRef.current;
    if (!pending) return;
    pendingProgressRef.current = null;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const request =
      pending.scope === 'cloud'
        ? api.saveCloudProgress(
            pending.payload as Parameters<typeof api.saveCloudProgress>[0],
          )
        : api.saveProgress(pending.payload);
    void request
      .then(() => onProgressSavedRef.current?.())
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (active) return;
    flushPendingProgress();
  }, [active, flushPendingProgress]);

  useEffect(() => {
    return () => {
      flushPendingProgress();
    };
  }, [flushPendingProgress]);

  const hasSpreadPartner = useCallback(
    (idx: number) => {
      if (!isSpread) return false;
      if (offsetFirstPage && idx === 0) return false;
      if (idx + 1 >= pages.length) return false;
      if (widePages[idx] || widePages[idx + 1]) return false;
      return true;
    },
    [isSpread, offsetFirstPage, pages.length, widePages],
  );

  // Debounced reading progress sync for local books and cloud history
  useEffect(() => {
    if (!active || !session || pages.length === 0) return;
    const identity = chapterPageIdentity(session, chapterIdx);
    const existing = pendingProgressRef.current;
    if (existing && existing.identity !== identity) {
      flushPendingProgress();
    }
    if (pagesOwnerRef.current !== identity) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    if (session.sourceType === 'local') {
      if (!session.bookId) return;
      const isLastCh = chapterIdx >= chapterCount - 1;
      const lastVisibleIdx = hasSpreadPartner(pageIdx) ? pageIdx + 1 : pageIdx;
      const isDone = isLastCh && lastVisibleIdx >= pages.length - 1;
      const ch = session.chapters?.[chapterIdx];
      const pct = Math.round(((pageIdx + 1) / pages.length) * 100);
      pendingProgressRef.current = {
        scope: 'local',
        identity,
        payload: {
          book_id: session.bookId,
          chapter_id: ch?.id || 0,
          chapter_index: chapterIdx,
          chapter_title: currentChapterTitle,
          page_index: pageIdx,
          total_pages: pages.length,
          scroll_pct: pct,
          status: isDone ? 'completed' : 'reading',
        },
      };
    } else {
      if (!session.cloudSourceId || !session.cloudRemoteId) return;
      const isLastCh = chapterIdx >= chapterCount - 1;
      const lastVisibleIdx = hasSpreadPartner(pageIdx) ? pageIdx + 1 : pageIdx;
      const isDone = isLastCh && lastVisibleIdx >= pages.length - 1;
      const ch = session.cloudChapters?.[chapterIdx];
      pendingProgressRef.current = {
        scope: 'cloud',
        identity,
        payload: {
          source_id: session.cloudSourceId,
          remote_id: session.cloudRemoteId,
          title: session.title,
          cover_url: session.coverUrl || '',
          chapter_id: ch?.remote_chapter_id || '',
          chapter_index: chapterIdx,
          chapter_title: currentChapterTitle,
          page_index: pageIdx,
          total_pages: pages.length,
          status: isDone ? 'completed' : 'reading',
        },
      };
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      flushPendingProgress();
    }, 600);
    return () => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [
    active,
    session,
    chapterIdx,
    pageIdx,
    pages.length,
    chapterCount,
    currentChapterTitle,
    hasSpreadPartner,
    flushPendingProgress,
  ]);

  const stepForward = useCallback(
    (visualDir?: 'next' | 'prev') => {
      if (pages.length === 0) return;
      const curPageIdx = pageIdxRef.current;
      const curChapterIdx = chapterIdxRef.current;
      const step = hasSpreadPartner(curPageIdx) ? 2 : 1;
      const nextPageIdx = curPageIdx + step;
      if (nextPageIdx < pages.length) {
        setTurnAnim(visualDir || (isRtl ? 'prev' : 'next'));
        updatePageIndex(nextPageIdx);
        if (!isWebtoon) resetPerPageViewState();
      } else if (curChapterIdx + 1 < chapterCount) {
        const nextChapterIdx = curChapterIdx + 1;
        setTurnAnim(visualDir || (isRtl ? 'prev' : 'next'));
        pendingLandingRef.current = 0;
        updateChapterIndex(nextChapterIdx);
        updatePageIndex(0);
        resetPerPageViewState();
      } else {
        toast('已读至最后一页');
      }
    },
    [
      pages.length,
      hasSpreadPartner,
      chapterCount,
      isRtl,
      isWebtoon,
      toast,
      updatePageIndex,
      updateChapterIndex,
      resetPerPageViewState,
    ],
  );

  const stepBackward = useCallback(
    (visualDir?: 'next' | 'prev') => {
      if (pages.length === 0) return;
      const curPageIdx = pageIdxRef.current;
      const curChapterIdx = chapterIdxRef.current;
      let step = 1;
      if (isSpread && curPageIdx >= 2) {
        const prevPairStart = curPageIdx - 2;
        if (!(offsetFirstPage && prevPairStart === 0) && !widePages[prevPairStart] && !widePages[prevPairStart + 1]) {
          step = 2;
        }
      }
      const nextPageIdx = curPageIdx - step;
      if (nextPageIdx >= 0) {
        setTurnAnim(visualDir || (isRtl ? 'next' : 'prev'));
        updatePageIndex(nextPageIdx);
        if (!isWebtoon) resetPerPageViewState();
      } else if (curChapterIdx > 0) {
        setTurnAnim(visualDir || (isRtl ? 'next' : 'prev'));
        pendingLandingRef.current = 'last';
        updateChapterIndex(curChapterIdx - 1);
        updatePageIndex(0);
        resetPerPageViewState();
      }
    },
    [
      pages.length,
      isSpread,
      offsetFirstPage,
      widePages,
      isRtl,
      isWebtoon,
      updatePageIndex,
      updateChapterIndex,
      resetPerPageViewState,
    ],
  );

  // Non-passive wheel listener: Ctrl+Wheel zoom (25% linear steps) + adaptive mouse/trackpad paging
  useEffect(() => {
    const clearWheelAccum = () => {
      wheelAccumRef.current = 0;
      if (wheelAccumTimerRef.current !== null) {
        window.clearTimeout(wheelAccumTimerRef.current);
        wheelAccumTimerRef.current = null;
      }
    };
    const el = stageRef.current;
    if (!active || !el) {
      clearWheelAccum();
      return;
    }
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        clearWheelAccum();
        stepZoom(e.deltaY < 0 ? 1 : -1);
        return;
      }
      if (isWebtoon) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      if (e.deltaMode !== 0 || Math.abs(e.deltaY) >= 50) {
        clearWheelAccum();
        if (e.deltaY > 0) stepForward();
        else stepBackward();
        return;
      }
      wheelAccumRef.current += e.deltaY;
      if (wheelAccumTimerRef.current !== null) {
        window.clearTimeout(wheelAccumTimerRef.current);
      }
      wheelAccumTimerRef.current = window.setTimeout(() => {
        wheelAccumRef.current = 0;
        wheelAccumTimerRef.current = null;
      }, 200);
      while (Math.abs(wheelAccumRef.current) >= 100) {
        const direction = Math.sign(wheelAccumRef.current);
        wheelAccumRef.current -= direction * 100;
        if (direction > 0) stepForward();
        else stepBackward();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [active, isWebtoon, stepForward, stepBackward, stepZoom]);

  useEffect(() => {
    return () => {
      if (wheelAccumTimerRef.current !== null) {
        window.clearTimeout(wheelAccumTimerRef.current);
        wheelAccumTimerRef.current = null;
      }
    };
  }, []);

  // Mouse drag-to-pan when zoomed or content overflows viewport (#23)
  useEffect(() => {
    if (!active) return;
    const onMove = (e: MouseEvent) => {
      if (!mousePanRef.current.active) return;
      const el = stageRef.current;
      if (!el) return;
      const dx = e.clientX - mousePanRef.current.startX;
      const dy = e.clientY - mousePanRef.current.startY;
      if (Math.hypot(dx, dy) > 5) {
        mousePanRef.current.moved = true;
      }
      el.scrollLeft = mousePanRef.current.scrollLeft - dx;
      el.scrollTop = mousePanRef.current.scrollTop - dy;
    };
    const onUp = () => {
      if (!mousePanRef.current.active) return;
      const wasMoved = mousePanRef.current.moved;
      mousePanRef.current.active = false;
      mousePanRef.current.moved = false;
      setMouseDragging(false);
      if (wasMoved) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 200);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [active]);

  // Keyboard shortcuts: paging, zoom, fullscreen, bookmark, Escape
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const isSlider = activeEl?.getAttribute('role') === 'slider' || Boolean(activeEl?.closest('[role="slider"]'));
      const isTextInput =
        activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
      if (isTextInput || isSlider) return;

      if (e.key === 'Escape') {
        e.stopPropagation();
        if (drawerTab) setDrawerTab(null);
        else if (optsOpen) setOptsOpen(false);
        else handleClose();
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        if (isWebtoon) {
          const el = stageRef.current;
          if (el) el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + Math.max(120, el.clientHeight * 0.85));
        } else {
          stepForward();
        }
        return;
      }
      if (e.key === 'PageDown') {
        e.preventDefault();
        if (isWebtoon) {
          const el = stageRef.current;
          if (el) el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + Math.max(120, el.clientHeight * 0.85));
        } else {
          stepForward();
        }
        return;
      }
      if (e.key === 'PageUp') {
        e.preventDefault();
        if (isWebtoon) {
          const el = stageRef.current;
          if (el) el.scrollTop = Math.max(0, el.scrollTop - Math.max(120, el.clientHeight * 0.85));
        } else {
          stepBackward();
        }
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        stepZoom(1);
        return;
      }
      if (e.key === '-') {
        e.preventDefault();
        stepZoom(-1);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        setZoom(100);
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        if (document.fullscreenElement) {
          void document.exitFullscreen?.().catch(() => {});
        } else {
          void rootRef.current?.requestFullscreen?.().catch(() => {});
        }
        return;
      }
      if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        void toggleBookmarkRef.current();
        return;
      }
      if (isWebtoon) {
        if (e.key === 'ArrowRight' && chapterIdxRef.current + 1 < chapterCount) {
          e.preventDefault();
          pendingLandingRef.current = 0;
          updateChapterIndex(c => c + 1);
          updatePageIndex(0);
          resetPerPageViewState();
        } else if (e.key === 'ArrowLeft' && chapterIdxRef.current > 0) {
          e.preventDefault();
          pendingLandingRef.current = 'last';
          updateChapterIndex(c => c - 1);
          updatePageIndex(0);
          resetPerPageViewState();
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (isRtl) stepBackward('next');
        else stepForward('next');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (isRtl) stepForward('prev');
        else stepBackward('prev');
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [
    active,
    isWebtoon,
    isRtl,
    chapterCount,
    drawerTab,
    optsOpen,
    handleClose,
    stepForward,
    stepBackward,
    stepZoom,
    updateChapterIndex,
    updatePageIndex,
    resetPerPageViewState,
  ]);

  const handleScaleModeChange = (nextScale: ScaleMode) => {
    setScaleMode(nextScale);
    persistCategoryPrefs(currentCategoryPrefs({ scaleMode: nextScale }));
    zoomRef.current = 100;
    setZoom(100);
    if (stageRef.current) {
      stageRef.current.scrollTop = 0;
      stageRef.current.scrollLeft = 0;
    }
  };

  const handleGapChange = (rawVal: string | number) => {
    const parsed = Math.max(0, Math.min(20, Math.round(Number(rawVal) || 0)));
    setWebtoonGapPx(parsed);
    persistCategoryPrefs(currentCategoryPrefs({ webtoonGap: parsed }));
  };

  const handleModeChange = (nextMode: ImageReaderMode) => {
    setTurnAnim('');
    setMode(nextMode);
    persistCategoryPrefs(currentCategoryPrefs({ mode: nextMode }));
    if (nextMode === 'webtoon' || nextMode === 'webtoon_gap') {
      const target = pageIdx;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          scrollWebtoonStageToPage(stageRef.current, target, pages.length);
        });
      });
    } else if (stageRef.current) {
      stageRef.current.scrollTop = 0;
    }
  };

  const handleReadDirChange = (nextDir: ImageReaderDir) => {
    setReadDir(nextDir);
    persistCategoryPrefs(currentCategoryPrefs({ readDir: nextDir }));
  };

  const handlePaperThemeChange = (nextTheme: PaperTheme) => {
    setPaperTheme(nextTheme);
    persistCategoryPrefs(currentCategoryPrefs({ paperTheme: nextTheme }));
  };

  const handleOffsetFirstPageChange = (nextOffset: boolean) => {
    setOffsetFirstPage(nextOffset);
    persistCategoryPrefs(currentCategoryPrefs({ offsetFirstPage: nextOffset }));
  };

  const handlePaddingChange = (rawVal: string | number) => {
    const parsed = Math.max(0, Math.min(10, Math.round(Number(rawVal) || 0)));
    setWebtoonPadding(parsed);
    persistCategoryPrefs(currentCategoryPrefs({ webtoonPadding: parsed }));
  };

  const currentPageBookmark = useMemo(
    () => bookmarks.find(bm => bm.chapter_index === chapterIdx && (bm.page_index || 0) === pageIdx) || null,
    [bookmarks, chapterIdx, pageIdx],
  );

  const filteredBookmarks = useMemo(() => {
    const q = bookmarkFilterQ.trim().toLowerCase();
    if (!q) return bookmarks;
    return bookmarks.filter(
      bm =>
        (bm.label || '').toLowerCase().includes(q) ||
        (bm.chapter_title || '').toLowerCase().includes(q),
    );
  }, [bookmarks, bookmarkFilterQ]);

  const toggleCurrentBookmark = async () => {
    if (!session) return;
    if (currentPageBookmark) {
      await removeBookmark(currentPageBookmark.id);
      toast('已移除当前页书签');
      return;
    }
    const ch = session.sourceType === 'local' ? session.chapters?.[chapterIdx] : undefined;
    const label = `${currentChapterTitle} · P${pageIdx + 1}`;
    const pct = pages.length > 0 ? Math.round(((pageIdx + 1) / pages.length) * 100) : 0;
    if (session.sourceType === 'local' && session.bookId) {
      try {
        const res = await api.addBookmark(session.bookId, {
          chapter_id: ch?.id || 0,
          chapter_index: chapterIdx,
          chapter_title: currentChapterTitle,
          page_index: pageIdx,
          scroll_pct: pct,
          label,
        });
        setBookmarks(prev => [res.item, ...prev]);
        toast('已添加书签');
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
    } else {
      const item: BookmarkItem = {
        id: Date.now(),
        book_id: 0,
        chapter_id: 0,
        chapter_index: chapterIdx,
        chapter_title: currentChapterTitle,
        page_index: pageIdx,
        scroll_pct: pct,
        label,
        created_at: Math.floor(Date.now() / 1000),
      };
      setBookmarks(prev => {
        const next = [item, ...prev].slice(0, 100);
        saveCloudBookmarks(userId, session.cloudSourceId, session.cloudRemoteId, next);
        return next;
      });
      toast('已添加书签');
    }
  };

  const removeBookmark = async (bmId: number) => {
    if (!session) return;
    if (session.sourceType === 'local' && session.bookId) {
      try {
        await api.deleteBookmark(session.bookId, bmId);
        setBookmarks(prev => prev.filter(x => x.id !== bmId));
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
    } else {
      setBookmarks(prev => {
        const next = prev.filter(x => x.id !== bmId);
        saveCloudBookmarks(userId, session.cloudSourceId, session.cloudRemoteId, next);
        return next;
      });
    }
  };
  toggleBookmarkRef.current = toggleCurrentBookmark;

  const jumpToPage = useCallback(
    (targetIdx: number) => {
      const clamped = Math.max(0, Math.min(Math.max(0, pages.length - 1), targetIdx));
      cancelInertia();
      resetPageTrackImmediate();
      setTurnAnim('');
      updatePageIndex(clamped);
      if (isWebtoon) {
        zoomRef.current = 100;
        setZoom(100);
        scrollWebtoonStageToPage(stageRef.current, clamped, pages.length);
      } else {
        resetPerPageViewState();
      }
    },
    [pages.length, isWebtoon, updatePageIndex, resetPerPageViewState, cancelInertia, resetPageTrackImmediate],
  );

  // Clamp page index when spread wide-page detection changes partner layout / after load
  useEffect(() => {
    if (pages.length === 0) return;
    updatePageIndex(prev => (prev > pages.length - 1 ? pages.length - 1 : Math.max(0, prev)));
  }, [pages.length, updatePageIndex]);

  const attachPinchTouchBlock = useCallback(() => {
    const el = stageRef.current;
    if (!el || pinchMoveCleanupRef.current) return;
    const onPinchTouchMove = (ev: TouchEvent) => {
      if (ev.touches.length >= 2 && ev.cancelable) {
        ev.preventDefault();
      }
    };
    const onPinchTouchEnd = (ev: TouchEvent) => {
      if (ev.touches.length < 2) {
        pinchMoveCleanupRef.current?.();
      }
    };
    el.addEventListener('touchmove', onPinchTouchMove, { passive: false });
    el.addEventListener('touchend', onPinchTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onPinchTouchEnd, { passive: true });
    pinchMoveCleanupRef.current = () => {
      el.removeEventListener('touchmove', onPinchTouchMove);
      el.removeEventListener('touchend', onPinchTouchEnd);
      el.removeEventListener('touchcancel', onPinchTouchEnd);
      pinchMoveCleanupRef.current = null;
    };
  }, []);

  // Mobile Touch Handlers: pinch zoom, double-tap, 60fps zoomed inertia, zero-rerender swipe paging
  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    cancelInertia();
    if (e.touches.length >= 2) {
      if (zoomRef.current <= 100) {
        attachPinchTouchBlock();
      }
      touchRef.current.active = false;
      snapBackPageTrack();
      const a = e.touches[0];
      const b = e.touches[1];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      touchRefExtraRef.current = {
        lastX: 0,
        lastY: 0,
        pinchActive: true,
        pinchStartDist: Math.max(1, dist),
        pinchStartZoom: zoomRef.current,
      };
      return;
    }
    if (e.touches.length !== 1) {
      touchRef.current.active = false;
      return;
    }
    touchRefExtraRef.current.pinchActive = false;
    const t = e.touches[0];
    const now = Date.now();
    const prevTap = lastTapRef.current;
    if (prevTap && now - prevTap.time < 300 && Math.hypot(t.clientX - prevTap.x, t.clientY - prevTap.y) < 36) {
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 320);
      lastTapRef.current = null;
      resetPageTrackImmediate();
      setZoom(prev => (prev > 100 ? 100 : 180));
      return;
    }
    lastTapRef.current = { time: now, x: t.clientX, y: t.clientY };
    const w = window.innerWidth;
    if (t.clientX < 28 || t.clientX > w - 28) {
      touchRef.current.active = false;
      return;
    }
    if (zoomRef.current > 100) {
      // Drag-to-pan in zoomed state; paging is disabled while zoomed
      const el = stageRef.current;
      velocityTrackerRef.current?.reset(t.clientX, t.clientY);
      touchRef.current.active = true;
      touchRef.current.startX = t.clientX;
      touchRef.current.startY = t.clientY;
      touchRef.current.startTime = now;
      touchRef.current.lockedAxis = 'y';
      touchRef.current.moved = false;
      touchRefExtraRef.current.lastX = t.clientX;
      touchRefExtraRef.current.lastY = t.clientY;
      if (el) {
        panScrollRef.current = { left: el.scrollLeft, top: el.scrollTop };
        mousePanRef.current = {
          active: false,
          moved: false,
          startX: t.clientX,
          startY: t.clientY,
          scrollLeft: el.scrollLeft,
          scrollTop: el.scrollTop,
        };
      }
      return;
    }
    if (isWebtoon) {
      touchRef.current.active = false;
      return;
    }
    const el = stageRef.current;
    if (el && el.scrollWidth > el.clientWidth + 2) {
      touchRef.current.active = false;
      return;
    }
    resetPageTrackImmediate();
    velocityTrackerRef.current?.reset(t.clientX, t.clientY);
    touchRef.current = {
      active: true,
      startX: t.clientX,
      startY: t.clientY,
      startTime: now,
      lockedAxis: '',
      moved: false,
    };
    touchRefExtraRef.current.lastX = t.clientX;
    touchRefExtraRef.current.lastY = t.clientY;
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const pinch = touchRefExtraRef.current;
      if (!pinch.pinchActive) {
        if (zoomRef.current <= 100) {
          attachPinchTouchBlock();
        }
        touchRef.current.active = false;
        snapBackPageTrack();
        const a = e.touches[0];
        const b = e.touches[1];
        pinch.pinchActive = true;
        pinch.pinchStartDist = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
        pinch.pinchStartZoom = zoomRef.current;
        return;
      }
      const a = e.touches[0];
      const b = e.touches[1];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const ratio = dist / Math.max(1, pinch.pinchStartDist);
      const nextZoom = Math.max(50, Math.min(300, Math.round(pinch.pinchStartZoom * ratio)));
      setZoom(nextZoom);
      return;
    }
    if (touchRefExtraRef.current.pinchActive) {
      if (e.touches.length < 2) {
        touchRefExtraRef.current.pinchActive = false;
      }
      touchRef.current.active = false;
      return;
    }
    if (!touchRef.current.active || e.touches.length !== 1) {
      touchRef.current.active = false;
      return;
    }
    const t = e.touches[0];
    if (zoomRef.current > 100) {
      const el = stageRef.current;
      if (el) {
        const dx = t.clientX - touchRefExtraRef.current.lastX;
        const dy = t.clientY - touchRefExtraRef.current.lastY;
        touchRefExtraRef.current.lastX = t.clientX;
        touchRefExtraRef.current.lastY = t.clientY;
        velocityTrackerRef.current?.push(t.clientX, t.clientY);
        if (Math.hypot(t.clientX - touchRef.current.startX, t.clientY - touchRef.current.startY) > 3) {
          touchRef.current.moved = true;
          suppressNextClickRef.current = true;
        }
        const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        panScrollRef.current.left = Math.max(0, Math.min(maxLeft, panScrollRef.current.left - dx));
        panScrollRef.current.top = Math.max(0, Math.min(maxTop, panScrollRef.current.top - dy));
        el.scrollLeft = panScrollRef.current.left;
        el.scrollTop = panScrollRef.current.top;
      }
      return;
    }
    velocityTrackerRef.current?.push(t.clientX, t.clientY);
    touchRefExtraRef.current.lastX = t.clientX;
    touchRefExtraRef.current.lastY = t.clientY;
    const dx = t.clientX - touchRef.current.startX;
    const dy = t.clientY - touchRef.current.startY;
    if (!touchRef.current.lockedAxis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      touchRef.current.lockedAxis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
    }
    if (touchRef.current.lockedAxis === 'x') {
      touchRef.current.moved = true;
      const curPageIdx = pageIdxRef.current;
      const curChapterIdx = chapterIdxRef.current;
      const stepForwardSize = hasSpreadPartner(curPageIdx) ? 2 : 1;
      const canGoForward = curPageIdx + stepForwardSize < pages.length || curChapterIdx + 1 < chapterCount;
      const canGoBackward = curPageIdx > 0 || curChapterIdx > 0;
      const canMoveInDir = dx < 0 ? (isRtl ? canGoBackward : canGoForward) : (isRtl ? canGoForward : canGoBackward);
      const renderDx = canMoveInDir ? dx : applyRubberBand(dx, 160, 0.55);
      const track = pageTrackRef.current;
      if (track) {
        track.style.transition = 'none';
        track.style.transform = `translate3d(${renderDx}px, 0, 0)`;
      }
    }
  };

  const finishTouch = (e: React.TouchEvent<HTMLDivElement>, cancelled: boolean) => {
    if (touchRefExtraRef.current.pinchActive) {
      if (e.touches.length < 2) {
        touchRefExtraRef.current.pinchActive = false;
      }
      touchRef.current.active = false;
      return;
    }
    if (!touchRef.current.active) return;
    const { startX, lockedAxis, moved } = touchRef.current;
    touchRef.current.active = false;
    if (zoomRef.current > 100) {
      if (moved) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 260);
        if (!cancelled && stageRef.current && velocityTrackerRef.current) {
          const { vx, vy } = velocityTrackerRef.current.getVelocity();
          if (Math.hypot(vx, vy) > 0.04) {
            const el = stageRef.current;
            let accLeft = el.scrollLeft;
            let accTop = el.scrollTop;
            inertiaHandleRef.current = startTouchInertia({
              vx: -vx,
              vy: -vy,
              onStep(dx, dy) {
                const target = stageRef.current;
                if (!target || zoomRef.current <= 100) return false;
                const maxLeft = Math.max(0, target.scrollWidth - target.clientWidth);
                const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
                const nextLeft = Math.max(0, Math.min(maxLeft, accLeft + dx));
                const nextTop = Math.max(0, Math.min(maxTop, accTop + dy));
                const movedX = Math.abs(nextLeft - accLeft) > 0.001;
                const movedY = Math.abs(nextTop - accTop) > 0.001;
                accLeft = nextLeft;
                accTop = nextTop;
                target.scrollLeft = nextLeft;
                target.scrollTop = nextTop;
                return movedX || movedY;
              },
            });
          }
        }
      }
      return;
    }
    if (lockedAxis !== 'x' || !moved) {
      if (pageTrackRef.current?.style.transform) {
        snapBackPageTrack();
      }
      return;
    }
    suppressNextClickRef.current = true;
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 280);
    if (cancelled) {
      snapBackPageTrack();
      return;
    }
    const endX = e.changedTouches[0]?.clientX ?? touchRefExtraRef.current.lastX ?? startX;
    const dx = endX - startX;
    const { vx } = velocityTrackerRef.current?.getVelocity() ?? { vx: 0 };
    const curPageIdx = pageIdxRef.current;
    const curChapterIdx = chapterIdxRef.current;
    const stepForwardSize = hasSpreadPartner(curPageIdx) ? 2 : 1;
    const canGoForward = curPageIdx + stepForwardSize < pages.length || curChapterIdx + 1 < chapterCount;
    const canGoBackward = curPageIdx > 0 || curChapterIdx > 0;
    const canMoveInDir = dx < 0 ? (isRtl ? canGoBackward : canGoForward) : (isRtl ? canGoForward : canGoBackward);
    const sameDirFlick = Math.abs(vx) > 0.35 && Math.sign(vx) === Math.sign(dx) && Math.abs(dx) > 16;
    const distanceThreshold = Math.min(96, Math.max(48, window.innerWidth * 0.18));
    const draggedFarEnough =
      Math.abs(dx) > distanceThreshold && (Math.abs(vx) < 0.2 || Math.sign(vx) === Math.sign(dx));
    if (canMoveInDir && (sameDirFlick || draggedFarEnough)) {
      resetPageTrackImmediate();
      if (dx < 0) {
        if (isRtl) stepBackward('next');
        else stepForward('next');
      } else {
        if (isRtl) stepForward('prev');
        else stepBackward('prev');
      }
    } else {
      snapBackPageTrack();
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => finishTouch(e, false);
  const onTouchCancel = (e: React.TouchEvent<HTMLDivElement>) => finishTouch(e, true);

  // Track primary webtoon page with IntersectionObserver + throttled rAF & binary-search fallback
  useEffect(() => {
    if (!active || !isWebtoon || loading || pages.length === 0) return;
    const el = stageRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-page-idx]'));
    if (nodes.length === 0) return;

    const visibleEntries = new Map<number, IntersectionObserverEntry>();
    let throttleRaf: number | null = null;
    let settleTimer: number | null = null;

    const pickPageFromVisible = () => {
      if (el.scrollTop <= 4) {
        if (pageIdxRef.current !== 0) updatePageIndex(0);
        return true;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll > 8 && el.scrollTop >= maxScroll - 4) {
        const lastIdx = pages.length - 1;
        if (pageIdxRef.current !== lastIdx) updatePageIndex(lastIdx);
        return true;
      }
      if (visibleEntries.size === 0) return false;
      let bestIdx = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      visibleEntries.forEach((entry, idx) => {
        const rootBounds = entry.rootBounds;
        const rect = entry.boundingClientRect;
        const rootTop = rootBounds ? rootBounds.top : 0;
        const rootHeight = rootBounds ? rootBounds.height : el.clientHeight;
        const probeY = rootTop + Math.min(rootHeight * 0.42, 360);
        if (probeY >= rect.top && probeY <= rect.bottom) {
          bestIdx = idx;
          bestDist = 0;
          return;
        }
        const dist = Math.abs((rect.top + rect.bottom) / 2 - probeY);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) {
        const clamped = Math.min(pages.length - 1, Math.max(0, bestIdx));
        if (clamped !== pageIdxRef.current) updatePageIndex(clamped);
        return true;
      }
      return false;
    };

    const binarySearchFallback = () => {
      const stageRect = el.getBoundingClientRect();
      const probeY = stageRect.top + Math.min(stageRect.height * 0.42, 360);
      let lo = 0;
      let hi = nodes.length - 1;
      let bestIdx = 0;
      let bestDist = Number.POSITIVE_INFINITY;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const node = nodes[mid];
        const rect = node.getBoundingClientRect();
        const idx = Number(node.dataset.pageIdx);
        if (!Number.isNaN(idx)) {
          if (probeY >= rect.top && probeY <= rect.bottom) {
            bestIdx = idx;
            break;
          }
          const dist = Math.abs((rect.top + rect.bottom) / 2 - probeY);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        }
        if (rect.bottom < probeY) {
          lo = mid + 1;
        } else if (rect.top > probeY) {
          hi = mid - 1;
        } else {
          break;
        }
      }
      const clamped = Math.min(pages.length - 1, Math.max(0, bestIdx));
      if (clamped !== pageIdxRef.current) updatePageIndex(clamped);
    };

    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.pageIdx);
          if (Number.isNaN(idx)) continue;
          if (entry.isIntersecting) {
            visibleEntries.set(idx, entry);
          } else {
            visibleEntries.delete(idx);
          }
        }
        if (throttleRaf === null) {
          throttleRaf = window.requestAnimationFrame(() => {
            throttleRaf = null;
            if (!pickPageFromVisible()) {
              binarySearchFallback();
            }
          });
        }
      },
      {
        root: el,
        threshold: [0, 0.15, 0.5, 0.85],
      },
    );

    nodes.forEach(node => observer.observe(node));

    const onScrollSettle = () => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        if (!pickPageFromVisible()) {
          binarySearchFallback();
        }
      }, 120);
    };
    el.addEventListener('scroll', onScrollSettle, { passive: true });

    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', onScrollSettle);
      if (throttleRaf !== null) window.cancelAnimationFrame(throttleRaf);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [active, isWebtoon, loading, pages, updatePageIndex]);

  // Track whether the non-webtoon stage is actually pannable so grab cursors match real overflow
  useLayoutEffect(() => {
    if (!active) return;
    const el = stageRef.current;
    if (!el) return;
    const syncPanAvailable = () => {
      const next =
        !isWebtoon &&
        (zoom > 100 || el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2);
      setStagePanAvailable(prev => (prev === next ? prev : next));
    };
    syncPanAvailable();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncPanAvailable);
    if (observer) {
      observer.observe(el);
      Array.from(el.children).forEach(child => observer.observe(child));
    }
    window.addEventListener('resize', syncPanAvailable);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncPanAvailable);
    };
  }, [active, isWebtoon, zoom, scaleMode, rotate, flipX, pageIdx, pages.length, widePages, loading]);

  const isZoomed = zoom > 100;

  // Only attach non-passive touchmove while zoomed (>100%); unzoomed single-finger scroll stays 100% native
  useEffect(() => {
    if (!active || !isZoomed) {
      cancelInertia();
      return;
    }
    pinchMoveCleanupRef.current?.();
    const el = stageRef.current;
    if (!el) return;
    const onNativeTouchMove = (e: TouchEvent) => {
      if ((e.touches.length >= 2 || e.touches.length === 1) && e.cancelable) {
        e.preventDefault();
      }
    };
    el.addEventListener('touchmove', onNativeTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onNativeTouchMove);
  }, [active, isZoomed, cancelInertia]);

  // Android native reader bridge: keep-screen-on & volume-key paging
  useEffect(() => {
    if (!active) return;
    type EfAndroidBridge = {
      setKeepScreenOn?: (enabled: boolean) => void;
      setVolumePageTurn?: (enabled: boolean) => void;
    };
    const getBridge = () =>
      (window as unknown as { __EF_ANDROID_BRIDGE__?: EfAndroidBridge }).__EF_ANDROID_BRIDGE__;
    const bridge = getBridge();
    try {
      bridge?.setKeepScreenOn?.(true);
      bridge?.setVolumePageTurn?.(true);
    } catch {}
    return () => {
      try {
        const currentBridge = getBridge() ?? bridge;
        currentBridge?.setKeepScreenOn?.(false);
        currentBridge?.setVolumePageTurn?.(false);
      } catch {}
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const onVolumeKey = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail !== 'down' && detail !== 'up') return;
      if (isWebtoonRef.current) {
        const el = stageRef.current;
        if (!el) return;
        const step = Math.max(120, Math.round(el.clientHeight * 0.85));
        el.scrollBy({ top: detail === 'down' ? step : -step, behavior: 'smooth' });
        return;
      }
      if (detail === 'down') {
        stepForward();
      } else {
        stepBackward();
      }
    };
    window.addEventListener('ef-volume-key', onVolumeKey);
    return () => window.removeEventListener('ef-volume-key', onVolumeKey);
  }, [active, stepForward, stepBackward]);

  useEffect(() => {
    if (active) return;
    pinchMoveCleanupRef.current?.();
    cancelInertia();
    resetPageTrackImmediate();
  }, [active, cancelInertia, resetPageTrackImmediate]);

  // Auto-center current chapter button in the TOC before paint when the drawer opens
  useLayoutEffect(() => {
    if (drawerTab !== 'toc' || tocSubTab !== 'chapters') return;
    const btn = currentChapterBtnRef.current;
    const list = tocListRef.current;
    if (!btn || !list) return;
    list.scrollTop = Math.max(0, btn.offsetTop - (list.clientHeight - btn.offsetHeight) / 2);
  }, [drawerTab, tocSubTab, chapterIdx]);

  useEffect(() => {
    return () => {
      cancelInertia();
      pinchMoveCleanupRef.current?.();
      if (trackResetTimerRef.current !== null) {
        window.clearTimeout(trackResetTimerRef.current);
        trackResetTimerRef.current = null;
      }
      clearImagePool(preloadPoolRef.current);
      clearImagePool(nextChapterPreloadRef.current);
    };
  }, [cancelInertia]);

  if (!active || !session) return null;

  const pal = THEME_MAP[paperTheme];
  const spreadSecond = hasSpreadPartner(pageIdx) ? pages[pageIdx + 1] : null;
  const zFactor = zoom / 100;

  // Deterministic inline image sizing + rotate/flip transform
  const extraTransform = (() => {
    const parts: string[] = [];
    if (scaleMode === 'original' && zoom !== 100) parts.push(`scale(${zFactor})`);
    if (flipX) parts.push('scaleX(-1)');
    if (rotate % 360 !== 0) parts.push(`rotate(${rotate}deg)`);
    return parts.length > 0 ? parts.join(' ') : undefined;
  })();

  const imgStyle: React.CSSProperties = (() => {
    const base: React.CSSProperties = {
      display: 'block',
      transform: extraTransform,
      transformOrigin: scaleMode === 'original' && zoom !== 100 ? 'top left' : 'center center',
      transition: mouseDragging ? 'none' : 'transform 0.16s ease-out',
    };
    if (scaleMode === 'fit_width') {
      const vw = spreadSecond ? 48 * zFactor : 96 * zFactor;
      return { ...base, width: `${vw}vw`, height: 'auto', maxWidth: 'none', maxHeight: 'none' };
    }
    if (scaleMode === 'fit_height') {
      const vh = 92 * zFactor;
      return { ...base, height: `${vh}vh`, width: 'auto', maxWidth: 'none', maxHeight: 'none' };
    }
    if (scaleMode === 'original') {
      return {
        ...base,
        width: 'auto',
        height: 'auto',
        maxWidth: 'none',
        maxHeight: 'none',
      };
    }
    // fit_screen
    if (zoom !== 100) {
      const vh = 90 * zFactor;
      return {
        ...base,
        width: 'auto',
        height: `${vh}vh`,
        maxWidth: 'none',
        maxHeight: 'none',
        objectFit: 'contain',
      };
    }
    return {
      ...base,
      maxHeight: '100dvh',
      maxWidth: spreadSecond ? '49.5vw' : '100vw',
      width: 'auto',
      height: 'auto',
      objectFit: 'contain',
    };
  })();

  const handleTapZone = (clientX: number) => {
    if (suppressNextClickRef.current) return;
    const w = window.innerWidth;
    if (clientX < 28 || clientX > w - 28) return;
    if (optsOpen) {
      setOptsOpen(false);
      return;
    }
    if (drawerTab) {
      setDrawerTab(null);
      return;
    }
    if (isWebtoon) {
      setChromeVisible(v => !v);
      return;
    }
    const rel = clientX / w;
    if (rel < 0.3) {
      if (isRtl) stepForward('prev');
      else stepBackward('prev');
    } else if (rel > 0.7) {
      if (isRtl) stepBackward('next');
      else stepForward('next');
    } else {
      setChromeVisible(v => !v);
    }
  };

  const calcProgPage = (clientX: number) => {
    const rect = progBarRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || pages.length <= 1) return 0;
    let ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    if (isRtl && !isWebtoon) ratio = 1 - ratio;
    return Math.round(ratio * (pages.length - 1));
  };

  const displayPage = scrubPage !== null ? scrubPage : pageIdx;
  const progPct = pages.length > 1 ? Math.min(100, Math.max(0, (displayPage / (pages.length - 1)) * 100)) : 100;
  const rtlBar = isRtl && !isWebtoon;

  const pageAnimCls =
    turnAnim === 'next'
      ? 'mg-page-enter-next'
      : turnAnim === 'prev'
        ? 'mg-page-enter-prev'
        : '';

  const toolBtnCls = (activeBtn = false) =>
    `ef-pressable px-1.5 sm:px-2 py-1 ef-mono text-[11px] font-bold border whitespace-nowrap cursor-pointer ${
      activeBtn
        ? 'ef-active-accent bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
        : 'bg-transparent hover:border-[#f3c704]'
    }`;

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      className="ef-anim-fade fixed inset-0 z-[300] flex flex-col select-none transition-colors duration-200"
      style={{ background: pal.bg, color: pal.fg }}
    >
      {/* Top Floating Tactical Bar */}
      {chromeVisible && (
        <div
          ref={topBarRef}
          className="ef-anim-bar-top absolute top-0 left-0 right-0 z-20 backdrop-blur-md border-b border-t-[3px] border-t-[#f3c704] px-2.5 sm:px-5 pb-2 sm:py-2.5 flex items-center justify-between gap-2 sm:gap-3 transition-colors duration-200"
          style={{
            background: pal.barBg,
            borderBottomColor: pal.border,
            paddingTop: 'calc(8px + env(safe-area-inset-top))',
          }}
        >
          <div className="min-w-0 flex-1 flex items-center gap-2">
            <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
              {session.format === 'dir' ? 'IMG' : session.format.toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] sm:text-[13.5px] font-extrabold truncate">{session.title}</div>
              <div className="ef-mono text-[10px] sm:text-[10.5px] opacity-70 truncate">
                {currentChapterTitle} · {pages.length > 0 ? `P${pageIdx + 1} / ${pages.length}` : '正在加载'}
              </div>
            </div>
          </div>
          {/* Unified top-right controls: Bookmark Icon -> 书签 -> 目录 -> ⚙ 设置 -> × */}
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            <button
              type="button"
              title={currentPageBookmark ? '取消当前页书签' : '添加当前页书签'}
              aria-label={currentPageBookmark ? '取消当前页书签' : '添加当前页书签'}
              onClick={() => void toggleCurrentBookmark()}
              className={`ef-pressable w-[32px] h-[32px] p-0 inline-flex items-center justify-center border cursor-pointer ${
                currentPageBookmark
                  ? 'ef-active-accent bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                  : 'bg-transparent hover:border-[#f3c704]'
              }`}
              style={currentPageBookmark ? undefined : { color: pal.fg, borderColor: pal.border }}
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill={currentPageBookmark ? 'currentColor' : 'none'}
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
              </svg>
            </button>
            <Button
              size="sm"
              variant={drawerTab === 'bookmarks' ? 'accent' : 'outline'}
              onClick={() => toggleDrawer('bookmarks')}
              className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
            >
              书签
            </Button>
            <Button
              size="sm"
              variant={drawerTab === 'toc' ? 'accent' : 'outline'}
              onClick={() => toggleDrawer('toc')}
              className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
            >
              目录
            </Button>
            <Button
              size="sm"
              variant={optsOpen ? 'accent' : 'outline'}
              onClick={toggleOpts}
              className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
            >
              ⚙ 设置
            </Button>
            <CloseRedButton
              onClick={handleClose}
              className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
            />
          </div>
        </div>
      )}

      {/* Main Viewport Stage (with mouse drag-to-pan when zoomed/overflowing #23) */}
      <div
        ref={stageRef}
        onMouseDown={e => {
          if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, input')) return;
          if (isWebtoon) return;
          const el = stageRef.current;
          if (!el) return;
          const canPan =
            zoom > 100 ||
            el.scrollWidth > el.clientWidth + 2 ||
            el.scrollHeight > el.clientHeight + 2;
          if (!canPan) return;
          mousePanRef.current = {
            active: true,
            moved: false,
            startX: e.clientX,
            startY: e.clientY,
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
          };
          setMouseDragging(true);
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        onClick={e => handleTapZone(e.clientX)}
        style={{
          WebkitOverflowScrolling: 'touch',
          touchAction: zoom > 100 ? 'none' : isWebtoon ? 'pan-y pinch-zoom' : 'pan-x pan-y pinch-zoom',
        }}
        className={`flex-1 w-full h-full overflow-y-auto overflow-x-auto overscroll-contain ${
          !isWebtoon ? 'ef-hide-sb' : ''
        } ${mouseDragging ? 'cursor-grabbing' : stagePanAvailable && !isWebtoon ? 'cursor-grab' : ''}`}
      >
        {loading ? (
          <div className="h-full grid place-items-center ef-mono text-[12px] opacity-70">
            {isSolidChapter ? '正在解压固实归档...' : '正在加载页面...'}
          </div>
        ) : pages.length === 0 ? (
          <div className="h-full grid place-items-center text-[13px] opacity-65">当前章节暂无图像页</div>
        ) : isWebtoon ? (
          <div
            className="mx-auto flex flex-col items-center py-14"
            style={{
              gap: mode === 'webtoon_gap' ? `${webtoonGapPx}px` : '0px',
              width: `min(100%, ${Math.round(((100 - webtoonPadding * 2) * zoom) / 100)}%)`,
              maxWidth: `${Math.round((960 * zoom) / 100)}px`,
            }}
          >
            {pages.map(p => (
              <div key={p.index} data-page-idx={p.index} className="w-full relative min-h-[240px]">
                {failedPages[p.index] === -1 ? (
                  <div
                    className="py-12 border flex flex-col items-center gap-2"
                    style={{ background: pal.barBg, borderColor: pal.border }}
                  >
                    <span className="ef-mono text-[11px] opacity-70">P{p.index + 1} 加载失败</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={e => {
                        e.stopPropagation();
                        setFailedPages(prev => ({ ...prev, [p.index]: Date.now() }));
                      }}
                    >
                      ↻ 重试
                    </Button>
                  </div>
                ) : (
                  <img
                    src={pageUrl(p)}
                    alt={`P${p.index + 1}`}
                    loading="lazy"
                    onLoad={() => {
                      if (p.index === 0) setFirstPageLoaded(true);
                    }}
                    onError={() => setFailedPages(prev => ({ ...prev, [p.index]: -1 }))}
                    className="w-full h-auto block"
                  />
                )}
              </div>
            ))}
          </div>
        ) : (
          <div
            className={`relative min-h-full min-w-full flex ${
              scaleMode === 'fit_screen' && zoom === 100 ? 'p-0' : 'p-0 sm:p-2'
            }`}
          >
            {pageLoading && (
              <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
                <div
                  className="ef-mono text-[11.5px] font-bold px-3 py-1.5 border backdrop-blur-sm"
                  style={{ background: pal.barBg, borderColor: pal.border, color: pal.fg }}
                >
                  {isSolidChapter && !firstPageLoaded ? '正在解压固实归档...' : '正在加载页面...'}
                </div>
              </div>
            )}
            <div
              ref={pageTrackRef}
              className={`m-auto flex items-center justify-center gap-1 ${isRtl ? 'flex-row-reverse' : 'flex-row'} ${pageAnimCls}`}
            >
              {pages[pageIdx] &&
                (failedPages[pageIdx] === -1 ? (
                  <div
                    className="p-10 border flex flex-col items-center gap-2"
                    style={{ background: pal.barBg, borderColor: pal.border }}
                  >
                    <span className="ef-mono text-[11px] opacity-70">P{pageIdx + 1} 加载失败</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={e => {
                        e.stopPropagation();
                        setFailedPages(prev => ({ ...prev, [pageIdx]: Date.now() }));
                      }}
                    >
                      ↻ 重试
                    </Button>
                  </div>
                ) : (
                  <img
                    src={pageUrl(pages[pageIdx])}
                    alt={`P${pageIdx + 1}`}
                    draggable={false}
                    style={imgStyle}
                    onError={() => setFailedPages(prev => ({ ...prev, [pageIdx]: -1 }))}
                    onLoad={e => {
                      const im = e.currentTarget;
                      const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                      setFirstPageLoaded(true);
                      setWidePages(prev => (prev[pageIdx] === isWide ? prev : { ...prev, [pageIdx]: isWide }));
                    }}
                  />
                ))}
              {spreadSecond &&
                (failedPages[spreadSecond.index] === -1 ? (
                  <div
                    className="p-10 border flex flex-col items-center gap-2"
                    style={{ background: pal.barBg, borderColor: pal.border }}
                  >
                    <span className="ef-mono text-[11px] opacity-70">P{spreadSecond.index + 1} 加载失败</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={e => {
                        e.stopPropagation();
                        setFailedPages(prev => ({ ...prev, [spreadSecond.index]: Date.now() }));
                      }}
                    >
                      ↻ 重试
                    </Button>
                  </div>
                ) : (
                  <img
                    src={pageUrl(spreadSecond)}
                    alt={`P${spreadSecond.index + 1}`}
                    draggable={false}
                    style={imgStyle}
                    onError={() => setFailedPages(prev => ({ ...prev, [spreadSecond.index]: -1 }))}
                    onLoad={e => {
                      const im = e.currentTarget;
                      const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                      setWidePages(prev =>
                        prev[spreadSecond.index] === isWide ? prev : { ...prev, [spreadSecond.index]: isWide },
                      );
                    }}
                  />
                ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Floating Control Bar (VoiceHub Lightbox Rotate + View + 25% Linear Zoom parity #24) */}
      {chromeVisible && (
        <div
          onClick={e => e.stopPropagation()}
          className="ef-anim-bar-bottom absolute bottom-0 left-0 right-0 z-20 backdrop-blur-md border-t px-3 sm:px-5 py-2.5 flex flex-col gap-2 transition-colors duration-200"
          style={{
            background: pal.barBg,
            borderTopColor: pal.border,
            paddingBottom: 'calc(10px + env(safe-area-inset-bottom))',
          }}
        >
          {pages.length > 1 && (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-extrabold text-[#f3c704] min-w-[66px] tabular-nums">
                {spreadSecond ? `${displayPage + 1}-${spreadSecond.index + 1}` : displayPage + 1} / {pages.length}
              </span>
              {/* Flat Square Endfield Progress Track + Fill (Zero Round Dot!) */}
              <div
                ref={progBarRef}
                role="slider"
                tabIndex={0}
                aria-label="阅读进度"
                aria-valuemin={1}
                aria-valuemax={pages.length}
                aria-valuenow={displayPage + 1}
                onPointerDown={e => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setScrubPage(calcProgPage(e.clientX));
                }}
                onPointerMove={e => {
                  if (scrubPage === null) return;
                  setScrubPage(calcProgPage(e.clientX));
                }}
                onPointerUp={e => {
                  if (scrubPage === null) return;
                  const target = calcProgPage(e.clientX);
                  setScrubPage(null);
                  jumpToPage(target);
                }}
                onPointerCancel={() => setScrubPage(null)}
                onLostPointerCapture={() => setScrubPage(null)}
                onKeyDown={e => {
                  if (pages.length <= 1) return;
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                    e.preventDefault();
                    e.stopPropagation();
                    const dir = e.key === 'ArrowRight' ? 1 : -1;
                    const nextVisible = dir > 0 && isRtl && !isWebtoon;
                    const target = Math.max(
                      0,
                      Math.min(pages.length - 1, pageIdx + (nextVisible ? -dir : dir)),
                    );
                    jumpToPage(target);
                  } else if (e.key === 'Home') {
                    e.preventDefault();
                    e.stopPropagation();
                    jumpToPage(0);
                  } else if (e.key === 'End') {
                    e.preventDefault();
                    e.stopPropagation();
                    jumpToPage(pages.length - 1);
                  } else if (e.key === 'PageDown') {
                    e.preventDefault();
                    e.stopPropagation();
                    jumpToPage(pageIdx + 1);
                  } else if (e.key === 'PageUp') {
                    e.preventDefault();
                    e.stopPropagation();
                    jumpToPage(pageIdx - 1);
                  }
                }}
                className="flex-1 h-[10px] border cursor-pointer touch-none overflow-hidden relative"
                style={{
                  background: pal.isDark ? '#0e1014' : 'rgba(20,22,26,0.12)',
                  borderColor: pal.border,
                }}
              >
                <div
                  className="h-full bg-[#f3c704] pointer-events-none"
                  style={{
                    width: `${progPct}%`,
                    marginLeft: rtlBar ? 'auto' : 0,
                  }}
                />
              </div>
              <span className="ef-mono text-[10.5px] opacity-65 shrink-0">
                {isWebtoon ? 'SCROLL' : isRtl ? 'RTL ◀' : '▶ LTR'}
              </span>
            </div>
          )}

          <div className="flex items-center justify-start sm:justify-between gap-1.5 sm:gap-2 flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible ef-hide-sb">
            {/* VoiceHub Lightbox parity: Rotate & View groups */}
            <div className="flex shrink-0 flex-nowrap items-center gap-1.5 sm:gap-2">
              {!isWebtoon && (
                <>
                  <div
                    className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border"
                    style={{ borderColor: pal.border }}
                  >
                    <span className="hidden sm:inline ef-mono text-[10px] font-bold opacity-60 pr-1.5 border-r mr-0.5" style={{ borderColor: pal.border }}>
                      旋转
                    </span>
                    <button
                      type="button"
                      onClick={() => setRotate(r => r - 90)}
                      className={toolBtnCls()}
                      style={{ borderColor: pal.border, color: pal.fg }}
                    >
                      ↺90°
                    </button>
                    <button
                      type="button"
                      onClick={() => setRotate(r => r + 90)}
                      className={toolBtnCls()}
                      style={{ borderColor: pal.border, color: pal.fg }}
                    >
                      ↻90°
                    </button>
                    <button
                      type="button"
                      onClick={() => setFlipX(f => !f)}
                      className={toolBtnCls(flipX)}
                      style={flipX ? undefined : { borderColor: pal.border, color: pal.fg }}
                    >
                      ⇄翻转
                    </button>
                  </div>

                  <div
                    className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border"
                    style={{ borderColor: pal.border }}
                  >
                    <span className="hidden sm:inline ef-mono text-[10px] font-bold opacity-60 pr-1.5 border-r mr-0.5" style={{ borderColor: pal.border }}>
                      视图
                    </span>
                    <button
                      type="button"
                      onClick={() => handleScaleModeChange('fit_screen')}
                      className={toolBtnCls(scaleMode === 'fit_screen')}
                      style={scaleMode === 'fit_screen' ? undefined : { borderColor: pal.border, color: pal.fg }}
                    >
                      适应
                    </button>
                    <button
                      type="button"
                      onClick={() => handleScaleModeChange('fit_width')}
                      className={toolBtnCls(scaleMode === 'fit_width')}
                      style={scaleMode === 'fit_width' ? undefined : { borderColor: pal.border, color: pal.fg }}
                    >
                      铺满宽
                    </button>
                    <button
                      type="button"
                      onClick={() => handleScaleModeChange('original')}
                      className={toolBtnCls(scaleMode === 'original')}
                      style={scaleMode === 'original' ? undefined : { borderColor: pal.border, color: pal.fg }}
                    >
                      1:1
                    </button>
                  </div>
                </>
              )}
            </div>

            <div className="flex shrink-0 flex-nowrap items-center justify-end gap-1.5">
              <div
                className="inline-flex shrink-0 items-center gap-1 px-1.5 py-0.5 border"
                style={{ borderColor: pal.border }}
              >
                <span className="hidden sm:inline ef-mono text-[10px] font-bold opacity-60 pr-1.5 border-r mr-0.5" style={{ borderColor: pal.border }}>
                  缩放
                </span>
                <button
                  type="button"
                  onClick={() => stepZoom(-1)}
                  className={toolBtnCls()}
                  style={{ borderColor: pal.border, color: pal.fg }}
                >
                  −
                </button>
                <span className="ef-mono text-[11px] font-bold min-w-[40px] text-center tabular-nums">{zoom}%</span>
                <button
                  type="button"
                  onClick={() => stepZoom(1)}
                  className={toolBtnCls()}
                  style={{ borderColor: pal.border, color: pal.fg }}
                >
                  +
                </button>
              </div>
              {chapterCount > 1 && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={chapterIdx <= 0}
                    className="shrink-0"
                    onClick={() => {
                      pendingLandingRef.current = 'last';
                      updateChapterIndex(c => Math.max(0, c - 1));
                      updatePageIndex(0);
                      resetPerPageViewState();
                    }}
                  >
                    ← 上话
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={chapterIdx >= chapterCount - 1}
                    className="shrink-0"
                    onClick={() => {
                      pendingLandingRef.current = 0;
                      updateChapterIndex(c => Math.min(chapterCount - 1, c + 1));
                      updatePageIndex(0);
                      resetPerPageViewState();
                    }}
                  >
                    下话 →
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Backdrop for drawer / settings popover: dismiss on tap without paging or blocking top bar */}
      {(drawerTab || optsOpen) && (
        <div
          aria-hidden="true"
          style={{ top: topBarH }}
          className="fixed inset-x-0 bottom-0 z-[25] bg-black/25 sm:bg-transparent"
          onClick={e => {
            e.stopPropagation();
            setDrawerTab(null);
            setOptsOpen(false);
          }}
        />
      )}

      {/* Top-Right Settings Popover (Decision 3A: All controls stacked under sub-headings) */}
      {optsOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="ef-anim-pop absolute right-3 sm:right-5 z-30 w-[340px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-130px)] overflow-y-auto border border-[#f3c704] shadow-2xl p-4 flex flex-col gap-3.5 transition-colors duration-200"
          style={{ top: topBarH + 6, background: pal.barBg, color: pal.fg }}
        >
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">SETTINGS // 阅读参数</span>
            <button
              type="button"
              onClick={() => setOptsOpen(false)}
              className="ef-pressable border-0 bg-transparent opacity-70 hover:opacity-100 cursor-pointer text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">阅读模式</span>
            <OptionGroup<ImageReaderMode>
              value={mode}
              onChange={handleModeChange}
              options={MODE_LABELS}
            />
          </div>

          {session.sourceType === 'local' && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">画质快捷切换</span>
              <OptionGroup<ReaderQualityPreset>
                value={qualityPreset}
                onChange={v => {
                  if (v === qualityPreset) return;
                  setQualityPreset(v);
                  clearImagePool(preloadPoolRef.current);
                  clearImagePool(nextChapterPreloadRef.current);
                  setFailedPages({});
                  setNextChapterPrefetchToken(n => n + 1);
                }}
                options={QUALITY_PRESETS}
              />
            </div>
          )}

          {!isWebtoon && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">翻页方向</span>
              <OptionGroup<ImageReaderDir>
                value={readDir}
                onChange={handleReadDirChange}
                options={[
                  { value: 'rtl', label: '从右至左' },
                  { value: 'ltr', label: '从左至右' },
                ]}
              />
            </div>
          )}

          {!isWebtoon && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">画面缩放模式</span>
              <OptionGroup<ScaleMode>
                value={scaleMode}
                onChange={handleScaleModeChange}
                options={[
                  { value: 'fit_screen', label: '适应屏幕' },
                  { value: 'fit_width', label: '适应宽度' },
                  { value: 'fit_height', label: '适应高度' },
                  { value: 'original', label: '原始尺寸' },
                ]}
              />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">纸张背景主题</span>
            <div className="grid grid-cols-4 gap-1.5">
              {(Object.keys(THEME_MAP) as PaperTheme[]).map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => handlePaperThemeChange(t)}
                  className="ef-pressable py-1.5 text-[11.5px] font-bold border cursor-pointer transition-colors duration-150"
                  style={{
                    background: THEME_MAP[t].bg,
                    color: THEME_MAP[t].fg,
                    borderColor: paperTheme === t ? '#f3c704' : THEME_MAP[t].border,
                    boxShadow: paperTheme === t ? 'inset 0 0 0 1px #f3c704' : undefined,
                  }}
                >
                  {THEME_MAP[t].label}
                </button>
              ))}
            </div>
          </div>

          {isSpread && (
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-bold">双页封面偏移</div>
                <div className="text-[11px] opacity-65">首页单独展示，避免跨页错位。</div>
              </div>
              <Switch checked={offsetFirstPage} onCheckedChange={handleOffsetFirstPageChange} />
            </div>
          )}

          {mode === 'webtoon_gap' && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">纵向留白间距 ({webtoonGapPx}PX)</span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={webtoonGapPx <= 0}
                  onClick={() => handleGapChange(Math.max(0, webtoonGapPx - 1))}
                >
                  −
                </Button>
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={1}
                  value={webtoonGapPx}
                  onChange={e => handleGapChange(e.target.value)}
                  className="ef-range flex-1"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={webtoonGapPx >= 20}
                  onClick={() => handleGapChange(Math.min(20, webtoonGapPx + 1))}
                >
                  +
                </Button>
              </div>
            </div>
          )}

          {isWebtoon && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">两侧留白 ({webtoonPadding}%)</span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={webtoonPadding <= 0}
                  onClick={() => handlePaddingChange(Math.max(0, webtoonPadding - 1))}
                >
                  −
                </Button>
                <input
                  type="range"
                  min={0}
                  max={10}
                  step={1}
                  value={webtoonPadding}
                  onChange={e => handlePaddingChange(e.target.value)}
                  className="ef-range flex-1"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={webtoonPadding >= 10}
                  onClick={() => handlePaddingChange(Math.min(10, webtoonPadding + 1))}
                >
                  +
                </Button>
              </div>
            </div>
          )}

          <div className="pt-2 border-t ef-mono text-[10.5px] opacity-65 leading-relaxed" style={{ borderColor: pal.border }}>
            快捷键：← / → / Space 翻页 · PageUp / PageDown · + / - / 0 缩放 · F 全屏 · B 书签
          </div>
        </div>
      )}

      {/* Mutually Exclusive Side Drawer: TOC (Chapters + Pages) / Bookmarks */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="ef-anim-drawer absolute bottom-0 right-0 z-30 w-[310px] max-w-[86vw] border-l flex flex-col shadow-2xl transition-colors duration-200 will-change-transform"
          style={{ top: topBarH, background: pal.barBg, borderColor: pal.border, color: pal.fg }}
        >
          <div className="px-4 py-2.5 border-b flex items-center justify-between gap-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">
              {drawerTab === 'toc' ? `TOC // 目录与页码` : `BOOKMARKS // 书签 (${bookmarks.length})`}
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              className="ef-pressable border-0 bg-transparent opacity-70 hover:opacity-100 cursor-pointer text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          {drawerTab === 'toc' && (
            <>
              <div className="px-3 py-2 border-b flex gap-1.5" style={{ borderColor: pal.border }}>
                <Button
                  size="sm"
                  variant={tocSubTab === 'chapters' ? 'accent' : 'outline'}
                  onClick={() => setTocSubTab('chapters')}
                >
                  章节 ({chapterCount})
                </Button>
                <Button
                  size="sm"
                  variant={tocSubTab === 'pages' ? 'accent' : 'outline'}
                  onClick={() => setTocSubTab('pages')}
                >
                  页码 ({pages.length})
                </Button>
              </div>
              <div
                key={`toc-${tocSubTab}`}
                ref={tocListRef}
                className="relative flex-1 overflow-y-auto p-2 flex flex-col gap-1"
              >
                {tocSubTab === 'chapters' ? (
                  (session.sourceType === 'local' ? session.chapters || [] : session.cloudChapters || []).map((ch, idx) => (
                    <button
                      key={idx}
                      ref={idx === chapterIdx ? currentChapterBtnRef : undefined}
                      type="button"
                      onClick={() => {
                        pendingLandingRef.current = idx !== chapterIdx ? 0 : null;
                        updateChapterIndex(idx);
                        updatePageIndex(0);
                        setDrawerTab(null);
                        resetPerPageViewState();
                      }}
                      className={`ef-pressable shrink-0 min-h-[36px] w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
                        idx === chapterIdx
                          ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                          : 'bg-transparent border-transparent hover:border-[#f3c704]'
                      }`}
                      style={idx === chapterIdx ? undefined : { color: pal.fg }}
                    >
                      {String(idx + 1).padStart(2, '0')} · {ch.title}
                    </button>
                  ))
                ) : (
                  <div className="grid grid-cols-4 gap-1.5 p-1">
                    {pages.map(p => (
                      <button
                        key={p.index}
                        type="button"
                        onClick={() => {
                          jumpToPage(p.index);
                          setDrawerTab(null);
                        }}
                        className={`ef-pressable py-2 ef-mono text-[11.5px] font-bold border cursor-pointer ${
                          p.index === pageIdx
                            ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                            : 'bg-transparent hover:border-[#f3c704]'
                        }`}
                        style={p.index === pageIdx ? undefined : { borderColor: pal.border, color: pal.fg }}
                      >
                        {p.index + 1}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {drawerTab === 'bookmarks' && (
            <div key="bookmarks" className="flex-1 overflow-y-auto p-2.5 flex flex-col gap-2">
              <div className="flex shrink-0 w-full">
                <SearchBar
                  value={bookmarkFilterQ}
                  onChange={setBookmarkFilterQ}
                  placeholder="筛选书签页码或章节..."
                />
              </div>
              {filteredBookmarks.length === 0 ? (
                <div className="py-8 text-center text-[12px] opacity-65">
                  {bookmarks.length === 0
                    ? '暂无书签，点击右上角书签图标即可收藏当前页码。'
                    : '未找到匹配的书签记录。'}
                </div>
              ) : (
                filteredBookmarks.map(bm => (
                  <div
                    key={bm.id}
                    className="shrink-0 p-2.5 border flex items-center justify-between gap-2"
                    style={{ borderColor: pal.border }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const targetPage = bm.page_index || 0;
                        if (bm.chapter_index === chapterIdx) {
                          setDrawerTab(null);
                          jumpToPage(targetPage);
                          return;
                        }
                        pendingLandingRef.current = targetPage;
                        updateChapterIndex(bm.chapter_index);
                        updatePageIndex(targetPage);
                        setDrawerTab(null);
                        resetPerPageViewState();
                      }}
                      className="ef-pressable flex-1 min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer"
                      style={{ color: pal.fg }}
                    >
                      <div className="text-[12.5px] font-bold truncate">{bm.label || bm.chapter_title}</div>
                      <div className="ef-mono text-[10px] opacity-65">
                        CH {bm.chapter_index + 1} · P{(bm.page_index || 0) + 1}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeBookmark(bm.id)}
                      className="ef-pressable bg-transparent border-0 text-[var(--danger)] text-[11px] font-bold cursor-pointer shrink-0"
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
