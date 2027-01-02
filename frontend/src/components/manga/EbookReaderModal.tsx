import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type AppSettings,
  type BookmarkItem,
  type EbookCategoryPrefs,
  type EbookViewMode,
  type ReaderSession,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import {
  adjustSelectionRange,
  detectTextLang,
  extractWindowExcludingRuby,
  segmentWordAtPoint,
  type DictLang,
  type RectBox,
} from '../../utils/cjkSegmenter';
import { applyRubberBand, TouchVelocityTracker } from '../../utils/touchInertia';
import { Button, CloseRedButton, OptionGroup, SearchBar, Switch, useToast } from '../endfield';
import { EbookDictPopover, type EbookDictSelection } from './EbookDictPopover';
import { EbookImageLightbox, type EbookLightboxImage } from './EbookImageLightbox';

type PaperTheme = 'ivory' | 'warm' | 'gray' | 'dark';
type EbookFont = 'syht' | 'syst' | 'lxgw' | 'zqfs' | 'hcqy';
type EbookCols = 'single' | 'double';
type EbookCategory = 'epub' | 'txt';

interface EbookReaderModalProps {
  session: ReaderSession | null;
  settings: Partial<AppSettings>;
  userId?: number;
  onSettingsUpdated?: (next: Partial<AppSettings>) => void;
  onNavigateSettings?: () => void;
  onClose: () => void;
  onProgressSaved?: () => void;
}

interface PendingJump {
  paragraphIndex?: number;
  anchorId?: string;
  scrollPct?: number;
  flash?: boolean;
}

const THEME_STYLE: Record<
  PaperTheme,
  { bg: string; fg: string; barBg: string; border: string; label: string; isDark: boolean }
> = {
  ivory: { bg: '#f7f5f0', fg: '#1a1c22', barBg: '#eeebe3', border: 'rgba(26,28,34,0.16)', label: '象牙白', isDark: false },
  warm: { bg: '#f5ebd6', fg: '#3b2f1e', barBg: '#ebe0c8', border: 'rgba(59,47,30,0.18)', label: '暖黄纸', isDark: false },
  gray: { bg: '#e5e7eb', fg: '#1f242d', barBg: '#dadde4', border: 'rgba(31,36,45,0.16)', label: '柔和灰', isDark: false },
  dark: { bg: '#14161a', fg: '#d8dce5', barBg: '#1b1e25', border: 'rgba(255,255,255,0.15)', label: '暗夜黑', isDark: true },
};

const FONT_META: Record<EbookFont, { label: string; family: string; cssHref: string }> = {
  syht: { label: '思源黑体', family: "'EF-SYHT', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif", cssHref: '/fonts/syht/font.css' },
  syst: { label: '思源宋体', family: "'EF-SYST', 'Noto Serif SC', 'Songti SC', 'SimSun'", cssHref: '/fonts/syst/font.css' },
  lxgw: { label: '霞鹜文楷', family: "'EF-LXGW', 'Kaiti SC', 'KaiTi', 'STKaiti'", cssHref: '/fonts/lxgw/font.css' },
  zqfs: { label: '朱雀仿宋', family: "'EF-ZQFS', 'FangSong', 'STFangsong'", cssHref: '/fonts/zqfs/font.css' },
  hcqy: { label: '寒蝉全圆', family: "'EF-HCQY', 'PingFang SC', 'Microsoft YaHei', sans-serif", cssHref: '/fonts/hcqy/font.css' },
};

const FONT_OPTIONS: { value: EbookFont; label: string }[] = [
  { value: 'syht', label: FONT_META.syht.label },
  { value: 'syst', label: FONT_META.syst.label },
  { value: 'lxgw', label: FONT_META.lxgw.label },
  { value: 'zqfs', label: FONT_META.zqfs.label },
  { value: 'hcqy', label: FONT_META.hcqy.label },
];

const MARGIN_OPTIONS: { value: number; label: string }[] = [
  { value: 16, label: '窄' },
  { value: 52, label: '中' },
  { value: 100, label: '宽' },
];

const FONT_SIZE_MIN = 15;
const FONT_SIZE_MAX = 30;
const LINE_HEIGHT_MIN = 1.5;
const LINE_HEIGHT_MAX = 2.0;
const PARA_GAP_MIN = 0.5;
const PARA_GAP_MAX = 1.5;

const loadedFonts = new Set<EbookFont>();
function ensureEbookFontLoaded(font: EbookFont) {
  if (typeof document === 'undefined' || loadedFonts.has(font)) return;
  loadedFonts.add(font);
  const linkId = `ef-ebook-font-${font}`;
  if (!document.getElementById(linkId)) {
    const link = document.createElement('link');
    link.id = linkId;
    link.rel = 'stylesheet';
    link.href = FONT_META[font].cssHref;
    link.addEventListener('load', () => {
      link.dataset.loaded = '1';
    });
    document.head.appendChild(link);
  }
}

const EBOOK_DEFAULTS: Required<EbookCategoryPrefs> = {
  viewMode: 'paginated',
  colsMode: 'single',
  verticalMode: false,
  paperTheme: 'dark',
  fontFamily: 'syht',
  fontSize: 18,
  lineHeight: 1.8,
  paraGap: 0.8,
  marginPx: 52,
  justify: true,
  tapLookupEnabled: false,
};

function resolveEbookCategory(session: ReaderSession | null): EbookCategory {
  return session?.format?.toLowerCase() === 'txt' ? 'txt' : 'epub';
}

function ebookCategoryPrefsKey(userId?: number): string {
  return `rdhub_cat_prefs_u${userId || 0}_v2`;
}

function readCategoryPrefsMirror(userId?: number): Record<string, unknown> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(ebookCategoryPrefsKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sanitizeEbookCategoryPrefs(raw: unknown): EbookCategoryPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const parsed = raw as Record<string, unknown>;
  const out: EbookCategoryPrefs = {};
  if (parsed.viewMode === 'paginated' || parsed.viewMode === 'scroll') out.viewMode = parsed.viewMode;
  if (parsed.colsMode === 'single' || parsed.colsMode === 'double') out.colsMode = parsed.colsMode;
  if (typeof parsed.verticalMode === 'boolean') out.verticalMode = parsed.verticalMode;
  if (typeof parsed.fontFamily === 'string' && parsed.fontFamily in FONT_META) {
    out.fontFamily = parsed.fontFamily as EbookFont;
  }
  if (typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize)) {
    out.fontSize = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, parsed.fontSize));
  }
  if (typeof parsed.lineHeight === 'number' && Number.isFinite(parsed.lineHeight)) {
    out.lineHeight = Math.max(LINE_HEIGHT_MIN, Math.min(LINE_HEIGHT_MAX, parsed.lineHeight));
  }
  if (typeof parsed.paraGap === 'number' && Number.isFinite(parsed.paraGap)) {
    out.paraGap = Math.max(PARA_GAP_MIN, Math.min(PARA_GAP_MAX, parsed.paraGap));
  }
  if (typeof parsed.marginPx === 'number' && Number.isFinite(parsed.marginPx)) {
    out.marginPx = Math.max(8, Math.min(160, parsed.marginPx));
  }
  if (typeof parsed.justify === 'boolean') out.justify = parsed.justify;
  if (typeof parsed.paperTheme === 'string' && parsed.paperTheme in THEME_STYLE) {
    out.paperTheme = parsed.paperTheme as PaperTheme;
  }
  if (typeof parsed.tapLookupEnabled === 'boolean') out.tapLookupEnabled = parsed.tapLookupEnabled;
  return out;
}

function loadCategoryLocalMirror(
  userId: number | undefined,
  category: EbookCategory,
): EbookCategoryPrefs {
  return sanitizeEbookCategoryPrefs(readCategoryPrefsMirror(userId)[category]);
}

function saveCategoryLocalMirror(
  userId: number | undefined,
  category: EbookCategory,
  prefs: EbookCategoryPrefs,
): void {
  if (typeof window === 'undefined') return;
  try {
    const root = readCategoryPrefsMirror(userId);
    window.localStorage.setItem(
      ebookCategoryPrefsKey(userId),
      JSON.stringify({ ...root, [category]: prefs }),
    );
  } catch {
    // ignore quota / privacy-mode errors
  }
}

function resolveMergedEbookPrefs(
  userId: number | undefined,
  category: EbookCategory,
  settings: Partial<AppSettings>,
): Required<EbookCategoryPrefs> {
  const themeDefault: PaperTheme =
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light'
      ? 'ivory'
      : 'dark';
  return {
    ...EBOOK_DEFAULTS,
    paperTheme: themeDefault,
    ...loadCategoryLocalMirror(userId, category),
    ...sanitizeEbookCategoryPrefs(settings.reader_category_prefs?.[category] || {}),
  };
}

function summarizeParagraph(raw: string): string {
  const cleaned = (raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const firstSent = cleaned.split(/[。！？!?；;\n]/)[0]?.trim() || cleaned;
  const base = firstSent.length >= 8 ? firstSent : cleaned;
  return base.length > 14 ? `${base.slice(0, 14)}…` : `${base}…`;
}

const LOOKUP_SELECTION_MAX_LEN = 80;
const DICT_POPOVER_SELECTOR = '[role="dialog"][aria-label="词典释义"]';

function setVerticalScrollEdge(el: HTMLElement, edge: 'top' | 'bottom') {
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
  const push = maxScroll + 16;
  if (edge === 'bottom') {
    // vertical-rl advances toward the minimum scrollLeft bound; clamping lands at chapter end.
    el.scrollLeft -= push;
  } else {
    // Increasing scrollLeft clamps at the leading (chapter start) bound.
    el.scrollLeft += push;
  }
}

function setVerticalScrollPct(el: HTMLElement, pct: number) {
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
  if (maxScroll <= 0) {
    el.scrollLeft = 0;
    return;
  }
  el.scrollLeft += maxScroll + 16;
  const leading = el.scrollLeft;
  el.scrollLeft = leading - (Math.max(0, Math.min(100, pct)) / 100) * maxScroll;
}

function isLightboxElementVisible(el: Element): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function resolveSvgImageSource(svg: SVGSVGElement): string {
  const imageEl = svg.querySelector('image');
  if (!imageEl) return '';
  return (
    imageEl.getAttribute('href') ||
    imageEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
    imageEl.getAttribute('xlink:href') ||
    ''
  ).trim();
}

function collectEbookLightboxImages(
  container: HTMLElement,
  clickedEl: Element,
): { images: EbookLightboxImage[]; startIdx: number } | null {
  const candidates = Array.from(container.querySelectorAll<Element>('img, svg'));
  const seen = new Set<Element>();
  const images: EbookLightboxImage[] = [];
  let startIdx = -1;

  for (const el of candidates) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (!isLightboxElementVisible(el)) continue;

    let src = '';
    let alt: string | undefined;
    if (el.tagName.toLowerCase() === 'img') {
      const img = el as HTMLImageElement;
      src = (img.currentSrc || img.getAttribute('src') || '').trim();
      alt = (img.getAttribute('alt') || img.getAttribute('title') || undefined) || undefined;
    } else {
      const svg = el as SVGSVGElement;
      if (!svg.querySelector('image')) continue;
      src = resolveSvgImageSource(svg);
      if (!src) continue;
      const titleEl = svg.querySelector('title');
      alt =
        (svg.getAttribute('aria-label') || titleEl?.textContent || svg.getAttribute('data-alt') || undefined) ||
        undefined;
    }
    if (!src) continue;

    if (el === clickedEl || el.contains(clickedEl)) startIdx = images.length;
    images.push(alt ? { src, alt } : { src });
  }

  if (startIdx < 0 || images.length === 0) return null;
  return { images, startIdx };
}

export function EbookReaderModal({
  session,
  settings,
  userId = 0,
  onSettingsUpdated,
  onNavigateSettings,
  onClose,
  onProgressSaved,
}: EbookReaderModalProps) {
  const { toast } = useToast();
  const active = Boolean(session && session.mode === 'ebook' && session.bookId);
  useScrollLock(active);

  const [toc, setToc] = useState<{ index: number; title: string }[]>([]);
  const [tocSubTab, setTocSubTab] = useState<'chapters' | 'volumes'>('chapters');
  const [volDrawerSection, setVolDrawerSection] = useState<'main' | 'bonus'>('main');
  const [activeVolId, setActiveVolId] = useState<number>(0);
  const [volumeTitle, setVolumeTitle] = useState('');
  const [chapterIdx, setChapterIdx] = useState(0);
  const [chapterTitle, setChapterTitle] = useState('');
  const [htmlContent, setHtmlContent] = useState('');
  const [loadedChapterKey, setLoadedChapterKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [chapterError, setChapterError] = useState<{ key: string; message: string } | null>(null);
  const [chapterReloadNonce, setChapterReloadNonce] = useState(0);

  // Chrome & Mutually Exclusive Drawers / Settings Popover
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'toc' | 'bookmarks' | 'search'>(null);
  const [styleOpen, setStyleOpen] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    images: EbookLightboxImage[];
    startIdx: number;
  } | null>(null);
  const [dictSelection, setDictSelection] = useState<EbookDictSelection | null>(null);
  const [edgeHint, setEdgeHint] = useState<{ dir: 'next' | 'prev'; text: string } | null>(null);
  const [topBarH, setTopBarH] = useState(54);
  const [bottomBarH, setBottomBarH] = useState(92);

  // Typography & Layout Preferences
  const [viewMode, setViewMode] = useState<EbookViewMode>('paginated');
  const [colsMode, setColsMode] = useState<EbookCols>('single');
  const [verticalMode, setVerticalMode] = useState(false);
  const [paperTheme, setPaperTheme] = useState<PaperTheme>('dark');
  const [fontFamily, setFontFamily] = useState<EbookFont>('syht');
  const [fontSize, setFontSize] = useState(18);
  const [lineHeight, setLineHeight] = useState(1.8);
  const [paraGap, setParaGap] = useState(0.8);
  const [marginPx, setMarginPx] = useState(52);
  const [justify, setJustify] = useState(true);
  const [tapLookupEnabled, setTapLookupEnabled] = useState(false);
  const [mobileHighlightRects, setMobileHighlightRects] = useState<RectBox[]>([]);
  const [isCoarsePointer, setIsCoarsePointer] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    try {
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      return false;
    }
  });

  // Viewport & Pagination State
  const [winWidth, setWinWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const [subPage, setSubPage] = useState(0);
  const [subTotalPages, setSubTotalPages] = useState(1);
  const [scrollPct, setScrollPct] = useState(0);
  const [vpSize, setVpSize] = useState({ w: 800, h: 600 });
  const [scrubVal, setScrubVal] = useState<number | null>(null);
  const [currentVisiblePidx, setCurrentVisiblePidx] = useState<number>(-1);

  // Bookmarks & Search
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bookmarkFilterQ, setBookmarkFilterQ] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<
    { chapter_index: number; chapter_title: string; paragraph_index: number; snippet: string }[]
  >([]);
  const [searchedQ, setSearchedQ] = useState('');
  const [searchPulse, setSearchPulse] = useState(0);
  const searchPulseRef = useRef(0);
  searchPulseRef.current = searchPulse;
  const searchSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const paginatedStageRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const pageContentRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const progBarRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const tocListRef = useRef<HTMLDivElement>(null);
  const tocActiveItemRef = useRef<HTMLButtonElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const pendingProgressRef = useRef<Record<string, unknown> | null>(null);
  const onProgressSavedRef = useRef(onProgressSaved);
  onProgressSavedRef.current = onProgressSaved;
  const wheelAccumRef = useRef(0);
  const wheelIdleTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<PendingJump | null>(null);
  const pendingVolLandingRef = useRef<'top' | 'bottom' | null>(null);
  const pendingLandingRef = useRef<'top' | 'bottom' | null>(null);
  const edgeAccumRef = useRef(0);
  const edgeDirRef = useRef<'next' | 'prev' | null>(null);
  const edgeTimerRef = useRef<number | null>(null);
  const edgeCooldownUntilRef = useRef(0);
  const bottomSettleRef = useRef<{ key: string; timer: number } | null>(null);
  const selectionTimerRef = useRef<number | null>(null);
  const dictSelectionRef = useRef<EbookDictSelection | null>(null);
  dictSelectionRef.current = dictSelection;
  const scrollThrottleRafRef = useRef<number | null>(null);
  const scrollThrottleTimerRef = useRef<number | null>(null);
  const measureDebounceRef = useRef<number | null>(null);
  const chapterCacheRef = useRef<Map<string, { title: string; html: string }>>(new Map());
  const searchHighlightRef = useRef<{ pidx: number; query: string; chapterKey: string } | null>(null);
  const lastChapterKeyRef = useRef<string>('');
  const loadedChapterKeyRef = useRef('');
  const chapterKeyRef = useRef('');
  const lastAnchorRef = useRef<{ pidx: number; scrollPct: number }>({ pidx: -1, scrollPct: 0 });
  const dragOffsetRef = useRef(0);
  const touchVelocityTrackerRef = useRef<TouchVelocityTracker | null>(null);
  if (!touchVelocityTrackerRef.current) {
    touchVelocityTrackerRef.current = new TouchVelocityTracker({ windowMs: 100, staleMs: 80 });
  }
  const applyPageDragTransform = useCallback((offsetX: number, withTransition: boolean) => {
    dragOffsetRef.current = offsetX;
    const el = pageContentRef.current;
    if (!el) return;
    el.style.transition = withTransition
      ? 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)'
      : 'none';
    el.style.transform =
      withTransition || offsetX !== 0 ? `translate3d(${offsetX}px, 0, 0)` : '';
  }, []);

  // PC text-selection guard (Decision 2A)
  const pointerDownRef = useRef({ active: false, x: 0, y: 0, hadSelection: false, pointerType: '' });
  const isMouseDraggingRef = useRef(false);
  const suppressNextClickDismissRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const dictWasOpenOnDownRef = useRef(false);
  const popoverPointerDownRef = useRef(false);
  const mobileHighlightRangeRef = useRef<Range | null>(null);
  const coarsePointerRef = useRef(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number; target: EventTarget | null } | null>(null);
  const longPressFiredRef = useRef(false);
  const touchRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startTime: number;
    axis: '' | 'x' | 'y';
    moved: boolean;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    startTime: 0,
    axis: '',
    moved: false,
  });
  const suppressTapRef = useRef(false);
  const suppressTapTimerRef = useRef<number | null>(null);

  // Category-scoped preference hydration & persistence (#12.1)
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onSettingsUpdatedRef = useRef(onSettingsUpdated);
  onSettingsUpdatedRef.current = onSettingsUpdated;
  const prefsHydratedRef = useRef<string | null>(null);
  const lastPersistedPrefsRef = useRef<EbookCategoryPrefs | null>(null);
  const skipNextPrefsPersistRef = useRef(false);
  const pendingPrefsSaveRef = useRef<{
    timer: number | null;
    userId: number;
    category: EbookCategory;
    prefs: EbookCategoryPrefs;
  } | null>(null);

  const isDouble = colsMode === 'double' && winWidth >= 960 && viewMode === 'paginated' && !verticalMode;
  // Direction is strictly governed by layout: horizontal is always LTR,
  // vertical (Japanese vertical-rl) is always RTL. Never inherit manga default_reader_dir.
  const isRtlLayout = verticalMode === true;
  const allVolumes = useMemo(() => session?.volumes || [], [session?.volumes]);
  const hasVolumes = allVolumes.length > 1;
  const currentChapterKey = `${session?.bookId || 0}:${activeVolId || 0}:${chapterIdx}`;
  chapterKeyRef.current = currentChapterKey;
  loadedChapterKeyRef.current = loadedChapterKey;

  useEffect(() => {
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    searchSeqRef.current += 1;
    setSearching(false);
    setSearchHits([]);
    setSearchedQ('');
  }, [active, activeVolId]);

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
      searchSeqRef.current += 1;
    };
  }, []);

  const colGap = isDouble ? 48 : 36;
  const colWidth = isDouble ? Math.max(240, Math.floor((vpSize.w - colGap) / 2)) : Math.max(240, vpSize.w);
  const pageStride = vpSize.w + colGap;
  const effectiveMaxWidth = isDouble
    ? `${Math.min(1380, Math.max(840, winWidth - Math.min(marginPx, 100) * 2))}px`
    : '820px';

  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    const meta = FONT_META[fontFamily];
    ensureEbookFontLoaded(fontFamily);
    const link = document.getElementById(`ef-ebook-font-${fontFamily}`);
    let cancelled = false;
    const remeasure = () => {
      if (cancelled) return;
      setSearchPulse(v => v + 1);
    };
    const onFontLoad = () => {
      void document.fonts?.ready.then(remeasure).catch(() => {});
    };
    const onLoadingDone = () => remeasure();
    if (link && (link as HTMLLinkElement).dataset.loaded === '1') {
      void document.fonts?.ready.then(remeasure).catch(() => {});
    } else if (link) {
      link.addEventListener('load', onFontLoad);
      link.addEventListener('error', onFontLoad);
    } else {
      void document.fonts?.load(`16px "${meta.family.split(',')[0].replace(/'/g, '')}"`).then(onFontLoad).catch(() => {});
    }
    if (document.fonts?.ready) {
      void document.fonts.ready.then(remeasure).catch(() => {});
    }
    document.fonts?.addEventListener?.('loadingdone', onLoadingDone);
    return () => {
      cancelled = true;
      link?.removeEventListener('load', onFontLoad);
      link?.removeEventListener('error', onFontLoad);
      document.fonts?.removeEventListener?.('loadingdone', onLoadingDone);
    };
  }, [active, fontFamily]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia('(pointer: coarse)');
    } catch {
      return;
    }
    const sync = () => {
      coarsePointerRef.current = mq.matches;
      setIsCoarsePointer(mq.matches);
    };
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  const clearMobileHighlight = useCallback(() => {
    mobileHighlightRangeRef.current = null;
    setMobileHighlightRects(prev => (prev.length === 0 ? prev : []));
  }, []);

  const dismissDictLookup = useCallback(() => {
    setDictSelection(null);
    dictSelectionRef.current = null;
    clearMobileHighlight();
    if (typeof window !== 'undefined') {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) selection.removeAllRanges();
    }
  }, [clearMobileHighlight]);

  const handleDictPopoverClose = useCallback(() => {
    dismissDictLookup();
  }, [dismissDictLookup]);

  const flushPendingPrefsSave = useCallback(() => {
    const pending = pendingPrefsSaveRef.current;
    if (!pending) return;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    pendingPrefsSaveRef.current = null;
    void api
      .updatePrefs({ reader_category_prefs: { [pending.category]: pending.prefs } })
      .catch(() => {});
  }, []);

  const handleModalClose = useCallback(() => {
    flushPendingPrefsSave();
    onClose();
  }, [flushPendingPrefsSave, onClose]);

  const queuePrefsApiSave = useCallback(
    (category: EbookCategory, nextPrefs: EbookCategoryPrefs) => {
      const previous = pendingPrefsSaveRef.current;
      if (previous?.timer !== null && previous?.timer !== undefined) {
        window.clearTimeout(previous.timer);
      }
      const timer = window.setTimeout(() => {
        const pending = pendingPrefsSaveRef.current;
        if (!pending) return;
        pendingPrefsSaveRef.current = null;
        void api
          .updatePrefs({ reader_category_prefs: { [pending.category]: pending.prefs } })
          .catch(() => {});
      }, 400);
      pendingPrefsSaveRef.current = { timer, userId, category, prefs: nextPrefs };
    },
    [userId],
  );

  const clearBottomSettling = useCallback(() => {
    const settle = bottomSettleRef.current;
    if (!settle) return;
    window.clearTimeout(settle.timer);
    bottomSettleRef.current = null;
  }, []);

  const beginBottomSettling = useCallback((key: string) => {
    const prev = bottomSettleRef.current;
    if (prev) window.clearTimeout(prev.timer);
    const timer = window.setTimeout(() => {
      if (bottomSettleRef.current?.key === key) bottomSettleRef.current = null;
    }, 1400);
    bottomSettleRef.current = { key, timer };
  }, []);

  const clearEdgeFeedback = useCallback(() => {
    edgeAccumRef.current = 0;
    edgeDirRef.current = null;
    if (edgeTimerRef.current !== null) {
      window.clearTimeout(edgeTimerRef.current);
      edgeTimerRef.current = null;
    }
    setEdgeHint(null);
  }, []);

  useEffect(() => {
    return () => {
      if (edgeTimerRef.current !== null) {
        window.clearTimeout(edgeTimerRef.current);
        edgeTimerRef.current = null;
      }
      if (bottomSettleRef.current) {
        window.clearTimeout(bottomSettleRef.current.timer);
        bottomSettleRef.current = null;
      }
      if (selectionTimerRef.current !== null) {
        window.clearTimeout(selectionTimerRef.current);
        selectionTimerRef.current = null;
      }
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      if (suppressTapTimerRef.current !== null) {
        window.clearTimeout(suppressTapTimerRef.current);
        suppressTapTimerRef.current = null;
      }
      flushPendingPrefsSave();
    };
  }, [flushPendingPrefsSave]);

  const toggleDrawer = useCallback((tab: 'toc' | 'bookmarks' | 'search') => {
    dismissDictLookup();
    clearEdgeFeedback();
    setStyleOpen(false);
    setDrawerTab(cur => (cur === tab ? null : tab));
  }, [dismissDictLookup, clearEdgeFeedback]);

  const toggleStyle = useCallback(() => {
    dismissDictLookup();
    clearEdgeFeedback();
    setDrawerTab(null);
    setStyleOpen(v => !v);
  }, [dismissDictLookup, clearEdgeFeedback]);

  const mainVolumes = useMemo(() => allVolumes.filter(v => v.section !== 'bonus'), [allVolumes]);
  const bonusVolumes = useMemo(() => allVolumes.filter(v => v.section === 'bonus'), [allVolumes]);
  const hasBonusVolumes = session?.format === 'epub' && mainVolumes.length > 0 && bonusVolumes.length > 0;
  const activeVolumeObj = useMemo(
    () => allVolumes.find(v => v.id === activeVolId) || allVolumes[0],
    [allVolumes, activeVolId],
  );
  const activeVolSection: 'main' | 'bonus' = activeVolumeObj?.section === 'bonus' ? 'bonus' : 'main';
  const navVolumes = useMemo(
    () =>
      hasBonusVolumes
        ? activeVolSection === 'bonus'
          ? bonusVolumes
          : mainVolumes
        : allVolumes,
    [hasBonusVolumes, activeVolSection, bonusVolumes, mainVolumes, allVolumes],
  );

  const activeVolIndex = useMemo(() => {
    if (!navVolumes.length || !activeVolId) return -1;
    return navVolumes.findIndex(v => v.id === activeVolId);
  }, [navVolumes, activeVolId]);

  const hasPrevVolume = Boolean(activeVolIndex > 0);
  const hasNextVolume = Boolean(
    activeVolIndex >= 0 && activeVolIndex + 1 < navVolumes.length,
  );

  useEffect(() => {
    if (drawerTab === 'toc' || activeVolId) {
      setVolDrawerSection(activeVolSection);
    }
  }, [drawerTab, activeVolId, activeVolSection]);

  // Latest navigation state for rapid wheel / keyboard / swipe events (avoids stale closures)
  const navStateRef = useRef({
    viewMode,
    verticalMode,
    subPage,
    subTotalPages,
    chapterIdx,
    tocLen: toc.length,
    hasVolumes,
    hasPrevVolume,
    hasNextVolume,
    activeVolIndex,
    navVolumes,
  });
  navStateRef.current = {
    ...navStateRef.current,
    viewMode,
    verticalMode,
    subPage,
    subTotalPages,
    chapterIdx,
    tocLen: toc.length,
    hasVolumes,
    hasPrevVolume,
    hasNextVolume,
    activeVolIndex,
    navVolumes,
  };

  // Track window width
  useEffect(() => {
    if (!active) return;
    const onResize = () => setWinWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [active]);

  // Initialize session & load bookmarks
  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    const category = resolveEbookCategory(session);
    flushPendingPrefsSave();
    const prefs = resolveMergedEbookPrefs(userId, category, settingsRef.current);
    setActiveVolId(session.volumeChapterId || 0);
    setChapterIdx(session.chapterIndex || 0);
    pendingJumpRef.current = session.initialScrollPct ? { scrollPct: session.initialScrollPct } : null;
    pendingVolLandingRef.current = null;
    pendingLandingRef.current = null;
    setDrawerTab(null);
    setTocSubTab('chapters');
    setStyleOpen(false);
    setChromeVisible(true);
    setLightboxState(null);
    setDictSelection(null);
    dictSelectionRef.current = null;
    mobileHighlightRangeRef.current = null;
    setMobileHighlightRects([]);
    isMouseDraggingRef.current = false;
    suppressNextClickDismissRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    dictWasOpenOnDownRef.current = false;
    setEdgeHint(null);
    edgeAccumRef.current = 0;
    edgeDirRef.current = null;
    edgeCooldownUntilRef.current = 0;
    if (bottomSettleRef.current) {
      window.clearTimeout(bottomSettleRef.current.timer);
      bottomSettleRef.current = null;
    }
    setSearchHits([]);
    setSearchedQ('');
    setSearchQ('');
    setBookmarkFilterQ('');
    applyPageDragTransform(0, false);
    setScrubVal(null);
    setCurrentVisiblePidx(-1);
    setScrollPct(session.initialScrollPct || 0);
    setLoadedChapterKey('');
    setChapterError(null);
    lastChapterKeyRef.current = '';
    lastAnchorRef.current = { pidx: -1, scrollPct: session.initialScrollPct || 0 };

    const initialViewMode = prefs.viewMode;
    const initialVertical = prefs.verticalMode === true;
    setViewMode(initialVertical ? 'scroll' : initialViewMode);
    setColsMode(prefs.colsMode);
    setVerticalMode(initialVertical);
    setPaperTheme(prefs.paperTheme);
    setFontFamily(prefs.fontFamily);
    setFontSize(prefs.fontSize);
    setLineHeight(prefs.lineHeight);
    setParaGap(prefs.paraGap);
    setMarginPx(prefs.marginPx);
    setJustify(prefs.justify);
    setTapLookupEnabled(prefs.tapLookupEnabled);

    prefsHydratedRef.current = `${session.bookId}:${category}`;
    lastPersistedPrefsRef.current = {
      ...prefs,
      viewMode: initialVertical ? 'scroll' : initialViewMode,
      verticalMode: initialVertical,
    };
    skipNextPrefsPersistRef.current = true;

    void api
      .listBookmarks(session.bookId)
      .then(bRes => {
        if (!cancelled) setBookmarks(bRes.items || []);
      })
      .catch(() => {
        if (!cancelled) setBookmarks([]);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.bookId, session?.volumeChapterId, session?.format, userId, flushPendingPrefsSave]);

  // Persist layout & typography preferences per ebook category (epub / txt)
  useEffect(() => {
    if (!active || !session?.bookId) return;
    if (skipNextPrefsPersistRef.current) {
      skipNextPrefsPersistRef.current = false;
      return;
    }
    const category = resolveEbookCategory(session);
    if (prefsHydratedRef.current !== `${session.bookId}:${category}`) return;
    const nextPrefs: EbookCategoryPrefs = {
      colsMode,
      verticalMode,
      fontFamily,
      fontSize,
      lineHeight,
      paraGap,
      marginPx,
      justify,
      paperTheme,
      viewMode,
      tapLookupEnabled,
    };
    const previous = lastPersistedPrefsRef.current;
    if (previous && JSON.stringify(previous) === JSON.stringify(nextPrefs)) return;
    lastPersistedPrefsRef.current = nextPrefs;
    saveCategoryLocalMirror(userId, category, nextPrefs);
    onSettingsUpdatedRef.current?.({
      reader_category_prefs: {
        ...(settingsRef.current.reader_category_prefs || {}),
        [category]: nextPrefs,
      },
    });
    queuePrefsApiSave(category, nextPrefs);
  }, [
    active,
    session?.bookId,
    session?.format,
    userId,
    colsMode,
    verticalMode,
    fontFamily,
    fontSize,
    lineHeight,
    paraGap,
    marginPx,
    justify,
    paperTheme,
    viewMode,
    tapLookupEnabled,
    queuePrefsApiSave,
  ]);

  // Load TOC
  useEffect(() => {
    if (!active || !session?.bookId) return;
    const controller = new AbortController();
    api
      .ebookToc(session.bookId, activeVolId || undefined, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return;
        const nextToc = res.toc || [];
        setToc(nextToc);
        setVolumeTitle(res.title || session.title);
        const volLanding = pendingVolLandingRef.current;
        if (volLanding && nextToc.length > 0) {
          pendingVolLandingRef.current = null;
          pendingJumpRef.current = null;
          pendingLandingRef.current = volLanding;
          setChapterIdx(nextToc.length - 1);
        }
      })
      .catch(e => {
        if (controller.signal.aborted) return;
        toast(e instanceof Error ? e.message : String(e));
      });
    return () => {
      controller.abort();
    };
  }, [active, session?.bookId, session?.title, activeVolId, toast, userId]);

  const CACHE_LIMIT = 6;
  const cacheChapter = useCallback(
    (key: string, data: { title: string; html: string }) => {
      const cache = chapterCacheRef.current;
      if (cache.has(key)) cache.delete(key);
      cache.set(key, data);
      while (cache.size > CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (typeof oldest !== 'string') break;
        cache.delete(oldest);
      }
    },
    [],
  );

  const prefetchNextChapter = useCallback(
    (bid: number, idx: number, vol: number) => {
      const key = `${bid}:${vol}:${idx}`;
      if (chapterCacheRef.current.has(key)) return;
      void api
        .ebookChapter(bid, idx, vol || undefined)
        .then(res => {
          cacheChapter(key, { title: res.title || `章节 ${idx + 1}`, html: res.html || '' });
        })
        .catch(() => {});
    },
    [cacheChapter],
  );

  // Load chapter HTML
  useEffect(() => {
    if (!active || !session?.bookId) return;
    const controller = new AbortController();
    const key = `${session.bookId}:${activeVolId || 0}:${chapterIdx}`;
    const cached = chapterCacheRef.current.get(key);
    if (cached) {
      setChapterTitle(cached.title);
      setHtmlContent(cached.html);
      setLoadedChapterKey(key);
      setChapterError(null);
      setLoading(false);
      setSubPage(0);
      setSubTotalPages(1);
      applyPageDragTransform(0, false);
      setCurrentVisiblePidx(-1);
      setScrollPct(0);
      return;
    }
    setLoading(true);
    setChapterTitle('');
    setHtmlContent('');
    setChapterError(null);
    setLoadedChapterKey('');
    setSubPage(0);
    setSubTotalPages(1);
    setScrollPct(0);
    applyPageDragTransform(0, false);
    setCurrentVisiblePidx(-1);
    api
      .ebookChapter(session.bookId, chapterIdx, activeVolId || undefined, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return;
        const title = res.title || `章节 ${chapterIdx + 1}`;
        const html = res.html || '';
        cacheChapter(key, { title, html });
        setChapterTitle(title);
        setHtmlContent(html);
        setChapterError(null);
        setLoadedChapterKey(key);
      })
      .catch(e => {
        if (controller.signal.aborted) return;
        const message = e instanceof Error ? e.message : String(e);
        setChapterError({ key, message });
        toast(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [active, session?.bookId, chapterIdx, activeVolId, chapterReloadNonce, cacheChapter, toast]);

  // Silent prefetch of the next chapter after the current one finishes loading
  useEffect(() => {
    if (!active || !session?.bookId || loading) return;
    if (loadedChapterKey !== currentChapterKey) return;
    if (chapterIdx + 1 >= toc.length) return;
    prefetchNextChapter(session.bookId, chapterIdx + 1, activeVolId || 0);
  }, [
    active,
    session?.bookId,
    loading,
    loadedChapterKey,
    currentChapterKey,
    chapterIdx,
    toc.length,
    activeVolId,
    prefetchNextChapter,
  ]);

  // Detect the first visible [data-pidx] paragraph in current viewport (paginated / scroll / vertical)
  const detectCurrentAnchor = useCallback((): { pidx: number; snippet: string } => {
    const container =
      viewMode === 'paginated' && !verticalMode ? pageContentRef.current : scrollerRef.current;
    const viewportEl =
      viewMode === 'paginated' && !verticalMode ? pageFrameRef.current : scrollerRef.current;
    if (!container || !viewportEl) return { pidx: 0, snippet: '' };

    const blocks = Array.from(container.querySelectorAll<HTMLElement>('[data-pidx]'));
    if (blocks.length === 0) return { pidx: 0, snippet: '' };

    const vpRect = viewportEl.getBoundingClientRect();
    let chosen: HTMLElement | null = null;

    if (viewMode === 'paginated' && !verticalMode) {
      for (const el of blocks) {
        const txt = (el.textContent || '').trim();
        if (!txt) continue;
        const r = el.getBoundingClientRect();
        if (r.right > vpRect.left + 8 && r.left < vpRect.right - 8 && r.bottom > vpRect.top + 4) {
          chosen = el;
          break;
        }
      }
    } else if (verticalMode) {
      for (const el of blocks) {
        const txt = (el.textContent || '').trim();
        if (!txt) continue;
        const r = el.getBoundingClientRect();
        if (r.left < vpRect.right - 6 && r.right > vpRect.left + 6) {
          chosen = el;
          break;
        }
      }
    } else {
      for (const el of blocks) {
        const txt = (el.textContent || '').trim();
        if (!txt) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > vpRect.top + topBarH + 12) {
          chosen = el;
          break;
        }
      }
    }

    const target = chosen || blocks[0];
    const pidx = Number(target.dataset.pidx ?? 0);
    return { pidx: Number.isFinite(pidx) ? pidx : 0, snippet: summarizeParagraph(target.textContent || '') };
  }, [viewMode, verticalMode, topBarH]);

  const flashElement = useCallback((el: HTMLElement) => {
    el.classList.remove('ef-ebook-flash');
    void el.offsetWidth;
    el.classList.add('ef-ebook-flash');
    window.setTimeout(() => el.classList.remove('ef-ebook-flash'), 1900);
  }, []);

  const locateTargetElement = useCallback((jump: PendingJump): HTMLElement | null => {
    const root =
      viewMode === 'paginated' && !verticalMode ? pageContentRef.current : scrollerRef.current;
    if (!root) return null;
    if (jump.anchorId) {
      const safeId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(jump.anchorId)
          : jump.anchorId.replace(/["\\]/g, '\\$&');
      const byId =
        root.querySelector<HTMLElement>(`[id="${safeId}"]`) ||
        root.querySelector<HTMLElement>(`[name="${safeId}"]`);
      if (byId) return byId;
    }
    if (typeof jump.paragraphIndex === 'number' && jump.paragraphIndex >= 0) {
      return root.querySelector<HTMLElement>(`[data-pidx="${jump.paragraphIndex}"]`);
    }
    return null;
  }, [viewMode, verticalMode]);

  const applySearchHighlight = useCallback(
    (pidx: number, query: string, chapterKey: string, root: HTMLElement | null) => {
      if (!root) return;
      const q = query.trim();
      if (!q) return;
      // Clear any previous temporary highlight marks before re-applying
      root.querySelectorAll('mark.ef-ebook-search-hit').forEach(mark => {
        const parent = mark.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
        parent.normalize();
      });
      const target = root.querySelector<HTMLElement>(`[data-pidx="${pidx}"]`);
      if (!target) return;
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      let node: Node | null = walker.nextNode();
      while (node) {
        if (node.nodeValue && node.nodeValue.toLowerCase().includes(q.toLowerCase())) nodes.push(node as Text);
        node = walker.nextNode();
      }
      const lower = q.toLowerCase();
      for (const textNode of nodes) {
        const text = textNode.nodeValue || '';
        const idx = text.toLowerCase().indexOf(lower);
        if (idx < 0) continue;
        const range = document.createRange();
        range.setStart(textNode, idx);
        range.setEnd(textNode, idx + q.length);
        const mark = document.createElement('mark');
        mark.className = 'ef-ebook-search-hit';
        mark.style.background = 'rgba(243,199,4,0.4)';
        mark.style.color = 'inherit';
        mark.style.padding = '0 1px';
        try {
          range.surroundContents(mark);
        } catch {
          // ignore cross-node / partial range errors
        }
      }
      searchHighlightRef.current = { pidx, query: q, chapterKey };
    },
    [],
  );

  useLayoutEffect(() => {
    const highlight = searchHighlightRef.current;
    if (!highlight || highlight.chapterKey !== currentChapterKey) return;
    if (loadedChapterKey !== currentChapterKey) return;
    const root =
      viewMode === 'paginated' && !verticalMode ? pageContentRef.current : scrollContentRef.current;
    applySearchHighlight(highlight.pidx, highlight.query, highlight.chapterKey, root);
  }, [
    currentChapterKey,
    loadedChapterKey,
    htmlContent,
    viewMode,
    verticalMode,
    colsMode,
    fontSize,
    lineHeight,
    paraGap,
    marginPx,
    fontFamily,
    justify,
    applySearchHighlight,
  ]);

  const scrollPaginatedTo = useCallback((pageIndex: number, stride: number, smooth = true) => {
    const frame = pageFrameRef.current;
    if (!frame || stride <= 0) return;
    frame.scrollTo({
      left: Math.max(0, pageIndex * stride),
      behavior: smooth ? 'smooth' : 'instant' as ScrollBehavior,
    });
  }, []);

  const scrollToTargetElement = useCallback(
    (el: HTMLDivElement, targetEl: HTMLElement, smooth = true) => {
      const behavior = (smooth ? 'smooth' : 'instant') as ScrollBehavior;
      const sRect = el.getBoundingClientRect();
      const tRect = targetEl.getBoundingClientRect();
      if (verticalMode) {
        const delta = tRect.right - sRect.right + 24;
        el.scrollTo({ left: el.scrollLeft + delta, behavior });
      } else {
        const targetTop = el.scrollTop + (tRect.top - sRect.top) - (topBarH + 16);
        el.scrollTo({ top: Math.max(0, targetTop), behavior });
      }
    },
    [verticalMode, topBarH],
  );

  // Measure multi-column paginated layout using native scrollLeft (eliminates GPU texture blur!)
  const measurePaginated = useCallback(() => {
    if (viewMode !== 'paginated' || verticalMode) return;
    if (loadedChapterKeyRef.current !== chapterKeyRef.current) return;
    const frame = pageFrameRef.current;
    const content = pageContentRef.current;
    if (!frame || !content) return;
    const w = Math.max(240, Math.floor(frame.clientWidth));
    const h = Math.max(240, Math.floor(frame.clientHeight));
    setVpSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const f = pageFrameRef.current;
        const c = pageContentRef.current;
        if (!f || !c) return;
        if (loadedChapterKeyRef.current !== chapterKeyRef.current) return;
        const curW = Math.max(240, Math.floor(f.clientWidth));
        const curGap = isDouble ? 48 : 36;
        const stride = curW + curGap;
        const total = Math.max(1, Math.ceil((c.scrollWidth + curGap - 4) / stride));
        setSubTotalPages(total);

        const pending = pendingJumpRef.current;
        const landing = pendingLandingRef.current;
        pendingLandingRef.current = null;
        if (pending) {
          pendingJumpRef.current = null;
          const targetEl = locateTargetElement(pending);
          if (targetEl) {
            const fRect = f.getBoundingClientRect();
            const eRect = targetEl.getBoundingClientRect();
            const absLeft = eRect.left - fRect.left + f.scrollLeft;
            const targetSub = Math.max(0, Math.min(total - 1, Math.floor(Math.max(0, absLeft + 4) / stride)));
            setSubPage(targetSub);
            scrollPaginatedTo(targetSub, stride, false);
            if (pending.flash) flashElement(targetEl);
            requestAnimationFrame(() => setCurrentVisiblePidx(detectCurrentAnchor().pidx));
            return;
          }
          if (pending.scrollPct && pending.scrollPct > 0) {
            const targetSub = Math.min(total - 1, Math.max(0, Math.round((pending.scrollPct / 100) * (total - 1))));
            setSubPage(targetSub);
            scrollPaginatedTo(targetSub, stride, false);
            requestAnimationFrame(() => setCurrentVisiblePidx(detectCurrentAnchor().pidx));
            return;
          }
        }
        if (landing === 'bottom') {
          const lastSub = Math.max(0, total - 1);
          setSubPage(lastSub);
          scrollPaginatedTo(lastSub, stride, false);
          requestAnimationFrame(() => setCurrentVisiblePidx(detectCurrentAnchor().pidx));
          return;
        }
        if (landing === 'top') {
          setSubPage(0);
          scrollPaginatedTo(0, stride, false);
          requestAnimationFrame(() => setCurrentVisiblePidx(detectCurrentAnchor().pidx));
          return;
        }

        setSubPage(cur => {
          const clamped = Math.min(cur, total - 1);
          scrollPaginatedTo(clamped, stride, false);
          return clamped;
        });
        requestAnimationFrame(() => setCurrentVisiblePidx(detectCurrentAnchor().pidx));
      });
    });
  }, [viewMode, verticalMode, isDouble, locateTargetElement, scrollPaginatedTo, flashElement, detectCurrentAnchor]);

  // Debounced re-measure for image load bursts (80ms coalescing)
  const scheduleMeasurePaginated = useCallback(() => {
    if (measureDebounceRef.current !== null) {
      window.clearTimeout(measureDebounceRef.current);
    }
    measureDebounceRef.current = window.setTimeout(() => {
      measureDebounceRef.current = null;
      measurePaginated();
    }, 80);
  }, [measurePaginated]);

  useEffect(() => {
    return () => {
      if (measureDebounceRef.current !== null) {
        window.clearTimeout(measureDebounceRef.current);
        measureDebounceRef.current = null;
      }
      if (scrollThrottleRafRef.current !== null) {
        cancelAnimationFrame(scrollThrottleRafRef.current);
        scrollThrottleRafRef.current = null;
      }
      if (scrollThrottleTimerRef.current !== null) {
        window.clearTimeout(scrollThrottleTimerRef.current);
        scrollThrottleTimerRef.current = null;
      }
    };
  }, []);

  const handleContentLoadCapture = useCallback(() => {
    if (viewMode === 'paginated' && !verticalMode) {
      scheduleMeasurePaginated();
      return;
    }
    const settle = bottomSettleRef.current;
    if (!settle || settle.key !== chapterKeyRef.current) return;
    requestAnimationFrame(() => {
      const activeSettle = bottomSettleRef.current;
      if (!activeSettle || activeSettle.key !== chapterKeyRef.current) return;
      const el = scrollerRef.current;
      if (!el) return;
      if (navStateRef.current.verticalMode) {
        setVerticalScrollEdge(el, 'bottom');
      } else {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      }
      setScrollPct(100);
    });
  }, [viewMode, verticalMode, scheduleMeasurePaginated]);

  const captureReadingAnchor = useCallback(() => {
    const a = detectCurrentAnchor();
    if (a.pidx >= 0) {
      lastAnchorRef.current = { pidx: a.pidx, scrollPct };
      pendingJumpRef.current = { paragraphIndex: a.pidx, scrollPct, flash: false };
    } else {
      pendingJumpRef.current = { scrollPct, flash: false };
    }
  }, [detectCurrentAnchor, scrollPct]);

  useLayoutEffect(() => {
    if (!active || loading) return;
    const chapterKey = `${session?.bookId || 0}:${activeVolId || 0}:${chapterIdx}`;
    if (loadedChapterKey !== chapterKey) return;
    const isChapterChanged = lastChapterKeyRef.current !== chapterKey;
    const isScrollMode = !(viewMode === 'paginated' && !verticalMode);
    lastChapterKeyRef.current = chapterKey;

    if (!isChapterChanged && !pendingJumpRef.current && lastAnchorRef.current.pidx >= 0) {
      pendingJumpRef.current = {
        paragraphIndex: lastAnchorRef.current.pidx,
        scrollPct: lastAnchorRef.current.scrollPct,
        flash: false,
      };
    } else if (isScrollMode && !isChapterChanged && !pendingJumpRef.current && !pendingLandingRef.current) {
      pendingJumpRef.current = { scrollPct: lastAnchorRef.current.scrollPct, flash: false };
    }

    if (viewMode === 'paginated' && !verticalMode) {
      measurePaginated();
      return;
    }

    // Scroll / vertical mode: preserve anchor across settings changes; only reset to top on new chapter
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = scrollerRef.current;
        if (!el) return;
        if (loadedChapterKeyRef.current !== chapterKeyRef.current) return;
        const pending = pendingJumpRef.current;
        const landing = pendingLandingRef.current;
        pendingLandingRef.current = null;
        const applyTop = () => {
          if (verticalMode) {
            setVerticalScrollEdge(el, 'top');
          } else {
            el.scrollTop = 0;
            el.scrollLeft = 0;
          }
        };
        const applyBottom = () => {
          if (verticalMode) {
            setVerticalScrollEdge(el, 'bottom');
          } else {
            el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
          }
        };
        if (pending) {
          pendingJumpRef.current = null;
          const targetEl = locateTargetElement(pending);
          if (targetEl) {
            scrollToTargetElement(el, targetEl, false);
            if (pending.flash) flashElement(targetEl);
          } else if (pending.scrollPct && pending.scrollPct > 0) {
            if (verticalMode) {
              setVerticalScrollPct(el, pending.scrollPct);
            } else {
              el.scrollTop = (pending.scrollPct / 100) * Math.max(0, el.scrollHeight - el.clientHeight);
            }
            setScrollPct(pending.scrollPct);
          } else if (landing === 'bottom') {
            applyBottom();
            beginBottomSettling(chapterKey);
            setScrollPct(100);
          } else if (landing === 'top') {
            applyTop();
            setScrollPct(0);
          }
        } else if (landing === 'bottom') {
          applyBottom();
          beginBottomSettling(chapterKey);
          setScrollPct(100);
          requestAnimationFrame(() => {
            if (loadedChapterKeyRef.current !== chapterKeyRef.current) return;
            const activeSettle = bottomSettleRef.current;
            if (!activeSettle || activeSettle.key !== chapterKey) return;
            applyBottom();
            requestAnimationFrame(() => {
              if (loadedChapterKeyRef.current !== chapterKeyRef.current) return;
              const stillSettling = bottomSettleRef.current;
              if (!stillSettling || stillSettling.key !== chapterKey) return;
              applyBottom();
            });
          });
        } else if (landing === 'top') {
          applyTop();
          setScrollPct(0);
        } else if (isChapterChanged) {
          applyTop();
        }
        const overflowY = el.scrollHeight - el.clientHeight;
        const overflowX = el.scrollWidth - el.clientWidth;
        let landingPct: number | null = null;
        if (verticalMode) {
          if (overflowX <= 1) {
            landingPct = 100;
          }
        } else if (overflowY <= 1) {
          landingPct = 100;
        } else if (landing === 'bottom') {
          landingPct = 100;
        } else if (landing === 'top') {
          landingPct = 0;
        } else if (pending) {
          landingPct = verticalMode
            ? parseFloat(((Math.abs(el.scrollLeft) / Math.max(1, overflowX)) * 100).toFixed(6))
            : parseFloat(((el.scrollTop / Math.max(1, overflowY)) * 100).toFixed(6));
        } else if (isChapterChanged) {
          landingPct = 0;
        }
        if (landingPct !== null) {
          setScrollPct(landingPct);
        }
        const a = detectCurrentAnchor();
        setCurrentVisiblePidx(a.pidx);
        lastAnchorRef.current = { pidx: a.pidx, scrollPct: landingPct ?? lastAnchorRef.current.scrollPct };
      });
    });
  }, [
    active,
    loading,
    loadedChapterKey,
    session?.bookId,
    activeVolId,
    chapterIdx,
    htmlContent,
    viewMode,
    colsMode,
    verticalMode,
    fontSize,
    lineHeight,
    paraGap,
    marginPx,
    fontFamily,
    justify,
    winWidth,
    measurePaginated,
    locateTargetElement,
    scrollToTargetElement,
    flashElement,
    detectCurrentAnchor,
    beginBottomSettling,
  ]);

  // Sync native scrollLeft whenever subPage changes in paginated mode
  useEffect(() => {
    if (!active || loading || viewMode !== 'paginated' || verticalMode) return;
    scrollPaginatedTo(subPage, pageStride, true);
    const tid = window.setTimeout(() => {
      const a = detectCurrentAnchor();
      setCurrentVisiblePidx(a.pidx);
      const pct = subTotalPages <= 1 ? 100 : Math.round(((subPage + 1) / subTotalPages) * 100);
      lastAnchorRef.current = { pidx: a.pidx, scrollPct: pct };
    }, 240);
    return () => window.clearTimeout(tid);
  }, [active, loading, viewMode, verticalMode, subPage, subTotalPages, pageStride, scrollPaginatedTo, detectCurrentAnchor]);

  useEffect(() => {
    if (!active || viewMode !== 'paginated' || verticalMode) return;
    const frame = pageFrameRef.current;
    if (!frame || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measurePaginated());
    ro.observe(frame);
    return () => ro.disconnect();
  }, [active, viewMode, verticalMode, measurePaginated]);

  // Sync scrollPct when paginated subPage changes
  useEffect(() => {
    if (viewMode === 'paginated' && !verticalMode) {
      const pct = subTotalPages <= 1 ? 100 : Math.round(((subPage + 1) / subTotalPages) * 100);
      setScrollPct(pct);
    }
  }, [viewMode, verticalMode, subPage, subTotalPages]);

  const flushPendingProgress = useCallback(() => {
    const payload = pendingProgressRef.current;
    if (!payload) return;
    pendingProgressRef.current = null;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    void api
      .saveProgress(payload)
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

  const persistProgress = useCallback(
    (pct: number) => {
      if (!active || !session?.bookId) return;
      if (pendingJumpRef.current) return;
      if (pendingVolLandingRef.current) return;
      const isLastCh = chapterIdx >= Math.max(0, toc.length - 1) && !hasNextVolume;
      const isDone = isLastCh && pct >= 92;
      const multiChapter = toc.length > 1;
      const paginatedMulti = viewMode === 'paginated' && !verticalMode && subTotalPages > 1;
      const payload: Record<string, unknown> = {
        book_id: session.bookId,
        chapter_id: activeVolId || 0,
        chapter_index: chapterIdx,
        chapter_title: hasVolumes && volumeTitle ? `${volumeTitle} · ${chapterTitle}` : chapterTitle,
        // Multi-chapter books report whole-book coordinates (chapter_index / chapter count)
        // so BookCard's (page_index + 1) / total_pages never mistakes chapter 1 for 100%.
        // Chapter-internal 0-100 scroll_pct remains exact for initialScrollPct restoration.
        page_index: multiChapter ? chapterIdx : paginatedMulti ? subPage : 0,
        total_pages: multiChapter ? Math.max(1, toc.length) : Math.max(1, paginatedMulti ? subTotalPages : 1),
        scroll_pct: Math.round(pct),
        status: isDone ? 'completed' : 'reading',
      };
      pendingProgressRef.current = payload;
      saveTimerRef.current = window.setTimeout(() => {
        const next = pendingProgressRef.current;
        pendingProgressRef.current = null;
        saveTimerRef.current = null;
        if (!next) return;
        void api
          .saveProgress(next)
          .then(() => onProgressSavedRef.current?.())
          .catch(() => {});
      }, 650);
    },
    [
      active,
      session?.bookId,
      activeVolId,
      chapterIdx,
      chapterTitle,
      volumeTitle,
      hasVolumes,
      hasNextVolume,
      subPage,
      subTotalPages,
      toc.length,
      viewMode,
      verticalMode,
    ],
  );

  useEffect(() => {
    if (!active || loading || loadedChapterKey !== currentChapterKey || toc.length === 0) return;
    if (pendingJumpRef.current || pendingVolLandingRef.current) return;
    persistProgress(scrollPct);
  }, [active, loading, loadedChapterKey, currentChapterKey, scrollPct, persistProgress, toc.length]);

  const goPrevTo = useCallback((landing: 'top' | 'bottom') => {
    dismissDictLookup();
    clearEdgeFeedback();
    clearBottomSettling();
    const st = navStateRef.current;
    if (st.viewMode === 'paginated' && !st.verticalMode && st.subPage > 0) {
      const nextPage = st.subPage - 1;
      st.subPage = nextPage;
      setSubPage(nextPage);
      return;
    }
    if (st.chapterIdx > 0) {
      pendingJumpRef.current = null;
      pendingLandingRef.current = landing;
      const nextChapter = st.chapterIdx - 1;
      st.chapterIdx = nextChapter;
      st.subPage = 0;
      st.subTotalPages = 1;
      setSubPage(0);
      setSubTotalPages(1);
      setChapterIdx(nextChapter);
      return;
    }
    if (st.hasPrevVolume && st.navVolumes) {
      const prevVol = st.navVolumes[st.activeVolIndex - 1];
      pendingJumpRef.current = null;
      pendingLandingRef.current = null;
      pendingVolLandingRef.current = landing;
      st.activeVolIndex -= 1;
      st.chapterIdx = 0;
      st.subPage = 0;
      st.subTotalPages = 1;
      st.tocLen = 0;
      setSubPage(0);
      setSubTotalPages(1);
      setActiveVolId(prevVol.id);
      setChapterIdx(0);
      toast(`已切换至上一卷：${prevVol.title}`);
    }
  }, [toast, dismissDictLookup, clearEdgeFeedback, clearBottomSettling]);

  const goPrev = useCallback(() => {
    goPrevTo('top');
  }, [goPrevTo]);

  const goNext = useCallback(() => {
    dismissDictLookup();
    clearEdgeFeedback();
    clearBottomSettling();
    const st = navStateRef.current;
    if (st.viewMode === 'paginated' && !st.verticalMode && st.subPage + 1 < st.subTotalPages) {
      const nextPage = st.subPage + 1;
      st.subPage = nextPage;
      setSubPage(nextPage);
      return;
    }
    if (st.chapterIdx + 1 < st.tocLen) {
      pendingJumpRef.current = null;
      pendingLandingRef.current = 'top';
      const nextChapter = st.chapterIdx + 1;
      st.chapterIdx = nextChapter;
      st.subPage = 0;
      st.subTotalPages = 1;
      setSubPage(0);
      setSubTotalPages(1);
      setChapterIdx(nextChapter);
      return;
    }
    if (st.hasNextVolume && st.navVolumes) {
      const nextVol = st.navVolumes[st.activeVolIndex + 1];
      pendingJumpRef.current = null;
      pendingVolLandingRef.current = null;
      pendingLandingRef.current = 'top';
      st.activeVolIndex += 1;
      st.chapterIdx = 0;
      st.subPage = 0;
      st.subTotalPages = 1;
      st.tocLen = 0;
      setSubPage(0);
      setSubTotalPages(1);
      setActiveVolId(nextVol.id);
      setChapterIdx(0);
      toast(`已切换至下一卷：${nextVol.title}`);
      return;
    }
    toast('已读至本书末尾');
  }, [toast, dismissDictLookup, clearEdgeFeedback, clearBottomSettling]);

  const toggleCurrentBookmarkRef = useRef<() => Promise<void>>(async () => {});

  const toggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen().catch(() => {});
    }
  }, []);

  const stepFontSize = useCallback(
    (delta: number) => {
      captureReadingAnchor();
      setFontSize(s => Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, s + delta)));
    },
    [captureReadingAnchor],
  );

  // Keyboard shortcuts: ←/→, Space/PageDown/PageUp, +/-, F fullscreen, B bookmark (+ Escape)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (lightboxState) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
      if (isTextInput) return;

      if (e.key === 'Escape' && dictSelectionRef.current) {
        e.preventDefault();
        e.stopPropagation();
        dismissDictLookup();
        return;
      }
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (drawerTab) setDrawerTab(null);
        else if (styleOpen) setStyleOpen(false);
        else handleModalClose();
        return;
      }
      if (activeEl?.getAttribute('role') === 'slider') return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (isRtlLayout) goPrev();
        else goNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (isRtlLayout) goNext();
        else goPrev();
      } else if (e.key === ' ' || e.code === 'Space' || e.key === 'PageDown') {
        e.preventDefault();
        if (isRtlLayout) goPrev();
        else goNext();
      } else if (e.key === 'PageUp') {
        e.preventDefault();
        if (isRtlLayout) goNext();
        else goPrev();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        stepFontSize(1);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        stepFontSize(-1);
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        void toggleCurrentBookmarkRef.current();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [
    active,
    lightboxState,
    drawerTab,
    styleOpen,
    isRtlLayout,
    handleModalClose,
    goNext,
    goPrev,
    stepFontSize,
    toggleFullscreen,
    dismissDictLookup,
  ]);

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
      if (lightboxState) return;
      const detail = (e as CustomEvent<string>).detail;
      if (detail !== 'down' && detail !== 'up') return;
      if (viewMode === 'paginated' && !verticalMode) {
        if (detail === 'down') {
          goNext();
        } else {
          goPrev();
        }
        return;
      }
      const el = scrollerRef.current;
      if (!el) return;
      if (verticalMode) {
        const step = Math.max(120, Math.round(el.clientWidth * 0.85));
        el.scrollBy({ left: detail === 'down' ? -step : step, behavior: 'smooth' });
      } else {
        const step = Math.max(120, Math.round(el.clientHeight * 0.85));
        el.scrollBy({ top: detail === 'down' ? step : -step, behavior: 'smooth' });
      }
    };
    window.addEventListener('ef-volume-key', onVolumeKey);
    return () => window.removeEventListener('ef-volume-key', onVolumeKey);
  }, [active, lightboxState, viewMode, verticalMode, goNext, goPrev]);

  // Mouse wheel in paginated mode (Scheme 8A: adaptive mouse notch / trackpad accumulator)
  useEffect(() => {
    const el = paginatedStageRef.current;
    if (!active || loading || viewMode !== 'paginated' || verticalMode || lightboxState || !el) return;

    const resetAccum = () => {
      wheelAccumRef.current = 0;
      if (wheelIdleTimerRef.current !== null) {
        window.clearTimeout(wheelIdleTimerRef.current);
        wheelIdleTimerRef.current = null;
      }
    };

    const onWheel = (e: WheelEvent) => {
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(delta) < 1) return;
      e.preventDefault();

      // Discrete mouse wheel notch: immediate page turn, zero cooldown
      if (e.deltaMode !== 0 || Math.abs(delta) >= 50) {
        resetAccum();
        if (delta > 0) goNext();
        else goPrev();
        return;
      }

      // Fine smooth trackpad: accumulate until one full page threshold
      wheelAccumRef.current += delta;
      while (Math.abs(wheelAccumRef.current) >= 100) {
        const dir = Math.sign(wheelAccumRef.current);
        wheelAccumRef.current -= dir * 100;
        if (dir > 0) goNext();
        else goPrev();
      }
      if (wheelIdleTimerRef.current !== null) {
        window.clearTimeout(wheelIdleTimerRef.current);
      }
      wheelIdleTimerRef.current = window.setTimeout(() => {
        wheelIdleTimerRef.current = null;
        wheelAccumRef.current = 0;
      }, 200);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      resetAccum();
    };
  }, [active, loading, viewMode, verticalMode, lightboxState, goNext, goPrev]);

  // Scroll-mode wheel: boundary overscroll switches chapters (Scheme 2A)
  useEffect(() => {
    const el = scrollerRef.current;
    if (
      !active ||
      loading ||
      viewMode !== 'scroll' ||
      verticalMode ||
      lightboxState ||
      drawerTab ||
      styleOpen ||
      !el
    ) {
      return;
    }

    const armResetTimer = () => {
      if (edgeTimerRef.current !== null) window.clearTimeout(edgeTimerRef.current);
      edgeTimerRef.current = window.setTimeout(() => {
        edgeTimerRef.current = null;
        edgeAccumRef.current = 0;
        edgeDirRef.current = null;
        setEdgeHint(null);
      }, 750);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (dictSelectionRef.current) dismissDictLookup();
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      const atTop = el.scrollTop <= 2;
      const isBottomEdge = atBottom && e.deltaY > 0;
      const isTopEdge = atTop && e.deltaY < 0;
      if (!isBottomEdge && !isTopEdge) {
        if (edgeAccumRef.current !== 0 || edgeDirRef.current !== null) clearEdgeFeedback();
        return;
      }

      const dir: 'next' | 'prev' = isBottomEdge ? 'next' : 'prev';
      const st = navStateRef.current;
      const canNavigate =
        dir === 'next'
          ? st.chapterIdx + 1 < st.tocLen || st.hasNextVolume
          : st.chapterIdx > 0 || st.hasPrevVolume;
      if (!canNavigate) {
        if (edgeAccumRef.current !== 0 || edgeDirRef.current !== null) clearEdgeFeedback();
        return;
      }

      if (Date.now() < edgeCooldownUntilRef.current) {
        e.preventDefault();
        return;
      }

      e.preventDefault();
      if (edgeDirRef.current !== dir) {
        edgeDirRef.current = dir;
        edgeAccumRef.current = 0;
      }
      const raw =
        e.deltaMode !== 0 || Math.abs(e.deltaY) >= 50
          ? 65
          : Math.abs(e.deltaY);
      edgeAccumRef.current += raw;
      const nextIsVolume = dir === 'next' && st.chapterIdx + 1 >= st.tocLen && st.hasNextVolume;
      setEdgeHint({
        dir,
        text:
          dir === 'next'
            ? nextIsVolume
              ? '继续向下滚动切换下一卷'
              : '继续向下滚动切换下一章'
            : '继续向上滚动切换上一章',
      });
      armResetTimer();

      if (edgeAccumRef.current >= 120) {
        clearEdgeFeedback();
        edgeCooldownUntilRef.current = Date.now() + 450;
        if (dir === 'next') {
          pendingLandingRef.current = 'top';
          goNext();
        } else {
          pendingLandingRef.current = 'bottom';
          goPrevTo('bottom');
        }
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [
    active,
    loading,
    viewMode,
    verticalMode,
    lightboxState,
    drawerTab,
    styleOpen,
    goNext,
    goPrevTo,
    dismissDictLookup,
    clearEdgeFeedback,
  ]);

  // Mouse vertical wheel -> horizontal scrolling in vertical-rl mode (#12 + Decision 2 edge switch)
  useEffect(() => {
    const el = scrollerRef.current;
    if (
      !active ||
      loading ||
      !verticalMode ||
      lightboxState ||
      drawerTab ||
      styleOpen ||
      !el
    ) {
      return;
    }

    const armResetTimer = () => {
      if (edgeTimerRef.current !== null) window.clearTimeout(edgeTimerRef.current);
      edgeTimerRef.current = window.setTimeout(() => {
        edgeTimerRef.current = null;
        edgeAccumRef.current = 0;
        edgeDirRef.current = null;
        setEdgeHint(null);
      }, 750);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (Math.abs(e.deltaY) < 1 && Math.abs(e.deltaX) < 1) return;
      if (dictSelectionRef.current) dismissDictLookup();
      e.preventDefault();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      const before = el.scrollLeft;
      // In vertical-rl, reading advances from right to left, so wheel-down decrements scrollLeft.
      el.scrollLeft -= delta * 1.15;
      const after = el.scrollLeft;
      // Works for both negative and positive vertical-rl scrollLeft conventions.
      const attempted = Math.abs(delta) * 1.15;
      const moved = Math.abs(after - before);
      const blockedAtEdge = moved < 2 && (attempted >= 2 || moved < attempted * 0.25);
      if (!blockedAtEdge) {
        if (edgeAccumRef.current !== 0 || edgeDirRef.current !== null) clearEdgeFeedback();
        return;
      }

      const dir: 'next' | 'prev' = delta > 0 ? 'next' : 'prev';
      const st = navStateRef.current;
      const canNavigate =
        dir === 'next'
          ? st.chapterIdx + 1 < st.tocLen || st.hasNextVolume
          : st.chapterIdx > 0 || st.hasPrevVolume;
      if (!canNavigate) {
        if (edgeAccumRef.current !== 0 || edgeDirRef.current !== null) clearEdgeFeedback();
        return;
      }
      if (Date.now() < edgeCooldownUntilRef.current) return;

      if (edgeDirRef.current !== dir) {
        edgeDirRef.current = dir;
        edgeAccumRef.current = 0;
      }
      const raw =
        e.deltaMode !== 0 || Math.abs(delta) >= 50
          ? 65
          : Math.abs(delta);
      edgeAccumRef.current += raw;
      const nextIsVolume = dir === 'next' && st.chapterIdx + 1 >= st.tocLen && st.hasNextVolume;
      setEdgeHint({
        dir,
        text:
          dir === 'next'
            ? nextIsVolume
              ? '继续向下滚动切换下一卷'
              : '继续向下滚动切换下一章'
            : '继续向上滚动切换上一章',
      });
      armResetTimer();

      if (edgeAccumRef.current >= 120) {
        clearEdgeFeedback();
        edgeCooldownUntilRef.current = Date.now() + 450;
        if (dir === 'next') {
          pendingLandingRef.current = 'top';
          goNext();
        } else {
          pendingLandingRef.current = 'bottom';
          goPrevTo('bottom');
        }
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [
    active,
    verticalMode,
    loading,
    lightboxState,
    drawerTab,
    styleOpen,
    goNext,
    goPrevTo,
    dismissDictLookup,
    clearEdgeFeedback,
  ]);

  const applyScrollMeasurement = useCallback(() => {
    scrollThrottleRafRef.current = null;
    const el = scrollerRef.current;
    if (!el) return;
    const overflowY = el.scrollHeight - el.clientHeight;
    const overflowX = el.scrollWidth - el.clientWidth;
    let pct = 0;
    if (verticalMode) {
      if (overflowX <= 1) {
        pct = 100;
      } else {
        const maxS = Math.max(1, overflowX);
        pct = Math.min(100, Math.max(0, (Math.abs(el.scrollLeft) / maxS) * 100));
      }
      setScrollPct(pct);
    } else {
      if (overflowY <= 1) {
        pct = 100;
      } else {
        const maxS = Math.max(1, overflowY);
        pct = Math.min(100, Math.max(0, (el.scrollTop / maxS) * 100));
      }
      setScrollPct(pct);
    }
    const a = detectCurrentAnchor();
    setCurrentVisiblePidx(a.pidx);
    lastAnchorRef.current = { pidx: a.pidx, scrollPct: pct };
  }, [verticalMode, detectCurrentAnchor]);

  useEffect(() => {
    if (searchPulse === 0) return;
    applyScrollMeasurement();
  }, [searchPulse, applyScrollMeasurement]);

  // rAF + 150ms trailing throttle for scroll anchor detection
  const onScroll = useCallback(() => {
    if (dictSelectionRef.current || mobileHighlightRangeRef.current) dismissDictLookup();
    if (scrollThrottleRafRef.current === null) {
      scrollThrottleRafRef.current = requestAnimationFrame(applyScrollMeasurement);
    }
    if (scrollThrottleTimerRef.current !== null) {
      window.clearTimeout(scrollThrottleTimerRef.current);
    }
    scrollThrottleTimerRef.current = window.setTimeout(() => {
      scrollThrottleTimerRef.current = null;
      const run = () => {
        if (scrollThrottleRafRef.current !== null) {
          cancelAnimationFrame(scrollThrottleRafRef.current);
          scrollThrottleRafRef.current = null;
        }
        applyScrollMeasurement();
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
      } else {
        run();
      }
    }, 150);
  }, [applyScrollMeasurement, dismissDictLookup]);

  // Check if current visible paragraph / subpage already has a bookmark (#7)
  const activeBookmark = useMemo(() => {
    const curChBms = bookmarks.filter(
      b => b.chapter_index === chapterIdx && (!activeVolId || b.chapter_id === activeVolId || b.chapter_id === 0),
    );
    if (curChBms.length === 0) return null;
    if (currentVisiblePidx >= 0) {
      const exact = curChBms.find(b => typeof b.paragraph_index === 'number' && b.paragraph_index === currentVisiblePidx);
      if (exact) return exact;
    }
    if (viewMode === 'paginated' && !verticalMode) {
      const bySub = curChBms.find(b => b.page_index === subPage && (b.paragraph_index ?? -1) < 0);
      if (bySub) return bySub;
    }
    return null;
  }, [bookmarks, chapterIdx, activeVolId, currentVisiblePidx, viewMode, verticalMode, subPage]);

  const toggleCurrentBookmark = async () => {
    if (!session?.bookId) return;
    if (activeBookmark) {
      try {
        await api.deleteBookmark(session.bookId, activeBookmark.id);
        setBookmarks(prev => prev.filter(x => x.id !== activeBookmark.id));
        toast('已移除当前位置书签');
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    const anchor = detectCurrentAnchor();
    const label = anchor.snippet || `${chapterTitle} · ${Math.round(scrollPct)}%`;
    try {
      const res = await api.addBookmark(session.bookId, {
        chapter_id: activeVolId || 0,
        chapter_index: chapterIdx,
        chapter_title: chapterTitle,
        page_index: subPage,
        paragraph_index: anchor.pidx,
        scroll_pct: Math.round(scrollPct),
        label,
      });
      setBookmarks(prev => [res.item, ...prev]);
      setCurrentVisiblePidx(anchor.pidx);
      toast('已加入书签');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };
  toggleCurrentBookmarkRef.current = toggleCurrentBookmark;

  const deleteBookmark = async (bmId: number) => {
    if (!session?.bookId) return;
    try {
      await api.deleteBookmark(session.bookId, bmId);
      setBookmarks(prev => prev.filter(x => x.id !== bmId));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const jumpToTarget = useCallback(
    (targetChIdx: number, jump: PendingJump, targetVolId?: number, highlightQuery?: string) => {
      dismissDictLookup();
      clearEdgeFeedback();
      const needVolSwitch = Boolean(targetVolId && targetVolId !== activeVolId);
      const sameChapter = !needVolSwitch && targetChIdx === chapterIdx;
      const targetChapterKey = `${session?.bookId || 0}:${targetVolId || activeVolId || 0}:${targetChIdx}`;
      if (highlightQuery && typeof jump.paragraphIndex === 'number') {
        searchHighlightRef.current = {
          pidx: jump.paragraphIndex,
          query: highlightQuery,
          chapterKey: targetChapterKey,
        };
      } else if (!highlightQuery) {
        searchHighlightRef.current = null;
      }
      setDrawerTab(null);
      if (sameChapter) {
        if (viewMode === 'paginated' && !verticalMode) {
          pendingJumpRef.current = jump;
          measurePaginated();
          if (highlightQuery && typeof jump.paragraphIndex === 'number') {
            requestAnimationFrame(() => {
              applySearchHighlight(jump.paragraphIndex as number, highlightQuery, targetChapterKey, pageContentRef.current);
            });
          }
        } else {
          const el = locateTargetElement(jump);
          if (el) {
            if (scrollerRef.current) scrollToTargetElement(scrollerRef.current, el, true);
            if (jump.flash) flashElement(el);
            if (highlightQuery && typeof jump.paragraphIndex === 'number') {
              applySearchHighlight(jump.paragraphIndex, highlightQuery, targetChapterKey, scrollContentRef.current);
            }
          } else if (typeof jump.scrollPct === 'number' && scrollerRef.current) {
            const sc = scrollerRef.current;
            if (verticalMode) {
              setVerticalScrollPct(sc, jump.scrollPct);
            } else {
              sc.scrollTop = (jump.scrollPct / 100) * Math.max(0, sc.scrollHeight - sc.clientHeight);
            }
          }
        }
        return;
      }
      pendingJumpRef.current = jump;
      pendingVolLandingRef.current = null;
      pendingLandingRef.current = null;
      if (needVolSwitch && targetVolId) setActiveVolId(targetVolId);
      setChapterIdx(targetChIdx);
    },
    [
      activeVolId,
      chapterIdx,
      viewMode,
      verticalMode,
      measurePaginated,
      locateTargetElement,
      scrollToTargetElement,
      flashElement,
      applySearchHighlight,
      session?.bookId,
      dismissDictLookup,
      clearEdgeFeedback,
    ],
  );

  const runSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!session?.bookId || !searchQ.trim()) {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      searchSeqRef.current += 1;
      setSearching(false);
      setSearchHits([]);
      setSearchedQ('');
      return;
    }
    const query = searchQ.trim();
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;
    setSearching(true);
    try {
      const res = await api.ebookSearch(session.bookId, query, activeVolId || undefined, controller.signal);
      if (controller.signal.aborted || seq !== searchSeqRef.current) return;
      const hits = res.hits || [];
      setSearchHits(hits);
      setSearchedQ(query);
      if (hits.length === 0) toast('未检索到匹配正文');
    } catch (err) {
      if (controller.signal.aborted || seq !== searchSeqRef.current) return;
      setSearchedQ(query);
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === searchSeqRef.current) {
        setSearching(false);
        if (searchAbortRef.current === controller) searchAbortRef.current = null;
      }
    }
  };

  const filteredBookmarks = useMemo(() => {
    const q = bookmarkFilterQ.trim().toLowerCase();
    if (!q) return bookmarks;
    return bookmarks.filter(
      b =>
        (b.label || '').toLowerCase().includes(q) ||
        (b.chapter_title || '').toLowerCase().includes(q),
    );
  }, [bookmarks, bookmarkFilterQ]);

  // EPUB illustration click-to-zoom (#1) + internal chapter links (#15)
  const handleArticleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (lightboxState) return;
    const targetEl = e.target instanceof Element ? e.target : null;
    const clickedImg = targetEl?.closest('img') ?? null;
    const clickedSvgCandidate = targetEl?.closest('svg') ?? null;
    const clickedSvg =
      clickedSvgCandidate && clickedSvgCandidate.querySelector('image') ? clickedSvgCandidate : null;
    const clickedMedia = clickedImg || clickedSvg;
    if (clickedMedia) {
      const pd = pointerDownRef.current;
      if (pd.active) {
        const movedDist = Math.hypot(e.clientX - pd.x, e.clientY - pd.y);
        if (movedDist > 5) return;
      }
      const activeSel = window.getSelection()?.toString().trim() || '';
      if (activeSel.length > 0) return;
      const contentEl =
        viewMode === 'paginated' && !verticalMode ? pageContentRef.current : scrollContentRef.current;
      if (contentEl) {
        const collection = collectEbookLightboxImages(contentEl, clickedMedia);
        if (collection) {
          e.preventDefault();
          e.stopPropagation();
          if (pd.active) pd.active = false;
          dismissDictLookup();
          setLightboxState(collection);
          return;
        }
      }
    }

    const anchor = targetEl?.closest('a');
    if (!anchor) return;
    const chAttr = anchor.getAttribute('data-epub-chapter');
    if (chAttr !== null) {
      e.preventDefault();
      e.stopPropagation();
      const targetIdx = Number(chAttr);
      const frag = anchor.getAttribute('data-epub-anchor') || undefined;
      if (Number.isFinite(targetIdx) && targetIdx >= 0) {
        jumpToTarget(targetIdx, { anchorId: frag, flash: Boolean(frag) });
      }
    }
  };

  const resolveActiveContentEl = useCallback((): HTMLElement | null => {
    return viewMode === 'paginated' && !verticalMode
      ? pageContentRef.current
      : scrollContentRef.current;
  }, [viewMode, verticalMode]);

  const openDictSelection = useCallback((next: EbookDictSelection) => {
    dictSelectionRef.current = next;
    setDictSelection(next);
  }, []);

  const holdSuppressTap = useCallback((ms: number) => {
    suppressTapRef.current = true;
    if (suppressTapTimerRef.current !== null) {
      window.clearTimeout(suppressTapTimerRef.current);
    }
    suppressTapTimerRef.current = window.setTimeout(() => {
      suppressTapTimerRef.current = null;
      suppressTapRef.current = false;
    }, ms);
  }, []);

  const armSuppressNextClickDismiss = useCallback(() => {
    suppressNextClickDismissRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickTimerRef.current = null;
      suppressNextClickDismissRef.current = false;
    }, 160);
  }, []);

  // Dictionary lookup: desktop double-click on a word (#9, #4.1, #8)
  const handleContentDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (lightboxState) return;
    const target = e.target;
    if (target instanceof Element && target.closest('a, button, img, svg')) return;
    const contentEl = e.currentTarget;
    const hit = segmentWordAtPoint(e.clientX, e.clientY, contentEl, session?.lang, {
      applyNativeSelection: true,
    });
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    clearMobileHighlight();
    openDictSelection({
      word: hit.word,
      lang: hit.lang,
      rect: hit.rect,
      context: hit.context,
      phraseWindow: hit.windowText,
      phraseOffset: hit.windowOffset,
      sentence: hit.sentence,
      sentenceOffset: hit.sentenceOffset,
      rubyReading: hit.rubyReading,
      canAdjustRange: false,
    });
    armSuppressNextClickDismiss();
  };

  // Dictionary lookup: desktop drag-selection (#9, #4.1, #4.3, #8)
  const handleContentMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    isMouseDraggingRef.current = false;
    if (lightboxState || e.button !== 0) return;
    const target = e.target;
    if (target instanceof Element && target.closest('a, button, img, svg')) return;
    const contentEl = e.currentTarget;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!contentEl.contains(range.startContainer) || !contentEl.contains(range.endContainer)) return;
    const extracted = extractWindowExcludingRuby(range, contentEl);
    if (!extracted) return;
    const word = extracted.word.trim();
    if (word.length < 1 || word.length > LOOKUP_SELECTION_MAX_LEN) return;
    const lang: DictLang = detectTextLang(word, session?.lang, extracted.context);
    clearMobileHighlight();
    openDictSelection({
      word,
      lang,
      rect: extracted.rect,
      context: extracted.context,
      phraseWindow: extracted.windowText,
      phraseOffset: extracted.windowOffset,
      sentence: extracted.sentence,
      sentenceOffset: extracted.sentenceOffset,
      rubyReading: extracted.rubyReading,
      canAdjustRange: false,
    });
    armSuppressNextClickDismiss();
  };

  // Desktop selectionchange: never open prematurely while dragging; auto-close only when
  // the user clears selection completely outside mobile custom-highlight mode.
  useEffect(() => {
    if (!active || lightboxState) return;
    const onPopoverPointerDownCapture = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      popoverPointerDownRef.current = Boolean(target?.closest(DICT_POPOVER_SELECTOR));
    };
    const onSelectionChange = () => {
      if (isMouseDraggingRef.current) return;
      if (selectionTimerRef.current !== null) window.clearTimeout(selectionTimerRef.current);
      selectionTimerRef.current = window.setTimeout(() => {
        selectionTimerRef.current = null;
        if (isMouseDraggingRef.current || lightboxState) return;
        if (popoverPointerDownRef.current) return;
        const isMobileHighlight =
          Boolean(mobileHighlightRangeRef.current) ||
          Boolean(dictSelectionRef.current?.canAdjustRange);
        if (isMobileHighlight) return;
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed) {
          if (dictSelectionRef.current) dismissDictLookup();
        }
      }, 140);
    };
    document.addEventListener('pointerdown', onPopoverPointerDownCapture, true);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      document.removeEventListener('pointerdown', onPopoverPointerDownCapture, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      if (selectionTimerRef.current !== null) {
        window.clearTimeout(selectionTimerRef.current);
        selectionTimerRef.current = null;
      }
    };
  }, [active, lightboxState, dismissDictLookup]);

  useEffect(() => {
    if (!active) return;
    const onPointerRelease = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') isMouseDraggingRef.current = false;
    };
    window.addEventListener('pointerup', onPointerRelease);
    window.addEventListener('pointercancel', onPointerRelease);
    return () => {
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
    };
  }, [active]);

  // PC text selection guard + tap-zone handler (Decision 2A, #4.3)
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') coarsePointerRef.current = true;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const existingSel = window.getSelection()?.toString().trim() || '';
    pointerDownRef.current = {
      active: true,
      x: e.clientX,
      y: e.clientY,
      hadSelection: existingSel.length > 0,
      pointerType: e.pointerType || '',
    };
    if (e.pointerType === 'mouse' && e.button === 0) {
      isMouseDraggingRef.current = true;
      const target = e.target instanceof Element ? e.target : null;
      const clickedOutsidePopover =
        !target || !target.closest(DICT_POPOVER_SELECTOR);
      dictWasOpenOnDownRef.current = Boolean(dictSelectionRef.current && clickedOutsidePopover);
    } else {
      isMouseDraggingRef.current = false;
      dictWasOpenOnDownRef.current = false;
    }
  };

  const handleStageTap = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressNextClickDismissRef.current) {
      suppressNextClickDismissRef.current = false;
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      pointerDownRef.current.active = false;
      return;
    }
    if (suppressTapRef.current || lightboxState) return;

    const pd = pointerDownRef.current;
    const hadPointerDown = pd.active;
    pd.active = false;
    const movedDist = hadPointerDown ? Math.hypot(e.clientX - pd.x, e.clientY - pd.y) : 0;

    const target = e.target instanceof Element ? e.target : null;
    const activeSel = window.getSelection()?.toString().trim() || '';
    if (movedDist > 5) return;
    if (activeSel.length > 0) return;

    if (dictSelectionRef.current || dictWasOpenOnDownRef.current) {
      dictWasOpenOnDownRef.current = false;
      if (dictSelectionRef.current) dismissDictLookup();
      return;
    }
    if (target?.closest('a, button, input, textarea, select, img, svg')) return;
    if (hadPointerDown && pd.hadSelection) return;

    if (tapLookupEnabled) {
      const contentEl = resolveActiveContentEl();
      if (contentEl && target && contentEl.contains(target)) {
        const touchLike =
          pd.pointerType === 'touch' || isCoarsePointer || coarsePointerRef.current;
        const hit = segmentWordAtPoint(
          e.clientX,
          e.clientY,
          contentEl,
          session?.lang,
          { applyNativeSelection: !touchLike },
        );
        if (hit) {
          if (touchLike) {
            mobileHighlightRangeRef.current = hit.range;
            setMobileHighlightRects(hit.rects);
          } else {
            clearMobileHighlight();
          }
          openDictSelection({
            word: hit.word,
            lang: hit.lang,
            rect: hit.rect,
            context: hit.context,
            phraseWindow: hit.windowText,
            phraseOffset: hit.windowOffset,
            sentence: hit.sentence,
            sentenceOffset: hit.sentenceOffset,
            rubyReading: hit.rubyReading,
            canAdjustRange: touchLike,
          });
          return;
        }
      }
    }

    const clientX = e.clientX;
    const w = window.innerWidth;
    if (clientX < 28 || clientX > w - 28) return;
    if (styleOpen) {
      setStyleOpen(false);
      return;
    }
    if (drawerTab) {
      setDrawerTab(null);
      return;
    }
    if (viewMode === 'paginated' && !verticalMode) {
      const rel = clientX / w;
      if (rel < 0.28) {
        if (isRtlLayout) goNext();
        else goPrev();
      } else if (rel > 0.72) {
        if (isRtlLayout) goPrev();
        else goNext();
      } else {
        setChromeVisible(v => !v);
      }
    } else {
      setChromeVisible(v => !v);
    }
  };

  // Mobile Touch Swipe for paginated EPUB
  const onPaginatedTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (viewMode !== 'paginated' || verticalMode || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX < 28 || t.clientX > window.innerWidth - 28) return;
    touchRef.current = {
      active: true,
      startX: t.clientX,
      startY: t.clientY,
      startTime: Date.now(),
      axis: '',
      moved: false,
    };
    touchVelocityTrackerRef.current?.reset(t.clientX, t.clientY);
    applyPageDragTransform(0, false);
  };

  const onPaginatedTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active || e.touches.length !== 1) return;
    const t = e.touches[0];
    touchVelocityTrackerRef.current?.push(t.clientX, t.clientY);
    const dx = t.clientX - touchRef.current.startX;
    const dy = t.clientY - touchRef.current.startY;
    if (!touchRef.current.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      touchRef.current.axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
    }
    if (touchRef.current.axis === 'x') {
      touchRef.current.moved = true;
      const frameWidth = pageFrameRef.current?.clientWidth || window.innerWidth || 360;
      const atStartEdge = dx > 0 && subPage <= 0;
      const atEndEdge = dx < 0 && subPage >= subTotalPages - 1;
      const visualDx =
        atStartEdge || atEndEdge
          ? applyRubberBand(dx, Math.min(180, frameWidth * 0.45))
          : Math.max(-frameWidth, Math.min(frameWidth, dx));
      applyPageDragTransform(visualDx, false);
    }
  };

  const onPaginatedTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active) return;
    const { startX, axis, moved } = touchRef.current;
    touchRef.current.active = false;
    if (axis !== 'x' || !moved) {
      applyPageDragTransform(0, false);
      return;
    }
    const endX = e.changedTouches[0]?.clientX ?? startX;
    const dx = endX - startX;
    const { vx } = touchVelocityTrackerRef.current?.getVelocity() ?? { vx: 0 };
    const frameWidth = pageFrameRef.current?.clientWidth || window.innerWidth || 360;
    const distThreshold = Math.min(72, frameWidth * 0.18);
    const velThreshold = 0.35;
    const shouldTurn =
      Math.abs(dx) > distThreshold ||
      (Math.abs(vx) > velThreshold && Math.sign(vx) === Math.sign(dx) && Math.abs(dx) > 14);
    applyPageDragTransform(0, true);
    if (shouldTurn) {
      holdSuppressTap(280);
      if (isRtlLayout) {
        if (dx < 0) goPrev();
        else goNext();
      } else {
        if (dx < 0) goNext();
        else goPrev();
      }
    }
  };

  // Mobile custom long-press recognizer (Scheme 4-MOB-A): zero native selection / callout.
  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  };

  const beginLongPress = (e: React.TouchEvent<HTMLDivElement>) => {
    cancelLongPress();
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (!touch) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest('a, button, img, svg')) return;
    longPressOriginRef.current = { x: touch.clientX, y: touch.clientY, target: e.target };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      const origin = longPressOriginRef.current;
      longPressOriginRef.current = null;
      if (!origin || lightboxState) return;
      const contentEl = resolveActiveContentEl();
      if (!contentEl) return;
      const originEl = origin.target instanceof Element ? origin.target : null;
      if (!originEl || !contentEl.contains(originEl)) return;
      if (originEl.closest('a, button, img, svg')) return;
      const hit = segmentWordAtPoint(
        origin.x,
        origin.y,
        contentEl,
        session?.lang,
        { applyNativeSelection: false },
      );
      if (!hit) return;
      mobileHighlightRangeRef.current = hit.range;
      setMobileHighlightRects(hit.rects);
      openDictSelection({
        word: hit.word,
        lang: hit.lang,
        rect: hit.rect,
        context: hit.context,
        phraseWindow: hit.windowText,
        phraseOffset: hit.windowOffset,
        sentence: hit.sentence,
        sentenceOffset: hit.sentenceOffset,
        rubyReading: hit.rubyReading,
        canAdjustRange: true,
      });
      longPressFiredRef.current = true;
      holdSuppressTap(350);
    }, 380);
  };

  const handleStageTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    coarsePointerRef.current = true;
    longPressFiredRef.current = false;
    onPaginatedTouchStart(e);
    beginLongPress(e);
  };

  const handleStageTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    onPaginatedTouchMove(e);
    const origin = longPressOriginRef.current;
    const touch = e.touches[0];
    if (!origin || !touch || e.touches.length !== 1) {
      cancelLongPress();
      return;
    }
    const dist = Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y);
    if (dist > 10) cancelLongPress();
  };

  const handleStageTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    onPaginatedTouchEnd(e);
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      holdSuppressTap(350);
    }
    cancelLongPress();
  };

  const handleStageTouchCancel = () => {
    longPressFiredRef.current = false;
    cancelLongPress();
    touchRef.current.active = false;
    applyPageDragTransform(0, true);
  };

  const handleStageContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isCoarsePointer || coarsePointerRef.current) e.preventDefault();
  };

  const handleAdjustRange = useCallback(
    (side: 'left' | 'right', delta: -1 | 1) => {
      const currentRange = mobileHighlightRangeRef.current;
      if (!currentRange) return;
      const contentEl =
        viewMode === 'paginated' && !verticalMode
          ? pageContentRef.current
          : scrollContentRef.current;
      if (!contentEl) return;
      const adjusted = adjustSelectionRange(
        currentRange,
        contentEl,
        side,
        delta,
        session?.lang,
      );
      if (!adjusted) return;
      mobileHighlightRangeRef.current = adjusted.range;
      setMobileHighlightRects(adjusted.rects);
      openDictSelection({
        word: adjusted.word,
        lang: adjusted.lang,
        rect: adjusted.rect,
        context: adjusted.context,
        phraseWindow: adjusted.windowText,
        phraseOffset: adjusted.windowOffset,
        sentence: adjusted.sentence,
        sentenceOffset: adjusted.sentenceOffset,
        rubyReading: adjusted.rubyReading,
        canAdjustRange: true,
      });
    },
    [viewMode, verticalMode, session?.lang, openDictSelection],
  );

  // Bottom progress bar click / scrub
  const calcProgIndex = (clientX: number) => {
    const rect = progBarRef.current?.getBoundingClientRect();
    if (!rect || !rect.width) return 0;
    let ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    if (isRtlLayout) ratio = 1 - ratio;
    if (viewMode === 'paginated' && !verticalMode && subTotalPages > 1) {
      return Math.round(ratio * (subTotalPages - 1));
    }
    return Math.round(ratio * Math.max(0, toc.length - 1));
  };

  const applyProgIndex = (idx: number) => {
    dismissDictLookup();
    clearEdgeFeedback();
    if (viewMode === 'paginated' && !verticalMode && subTotalPages > 1) {
      setSubPage(Math.max(0, Math.min(subTotalPages - 1, idx)));
    } else if (toc.length > 0) {
      pendingJumpRef.current = null;
      pendingVolLandingRef.current = null;
      pendingLandingRef.current = null;
      setChapterIdx(Math.max(0, Math.min(toc.length - 1, idx)));
    }
  };

  // Measure top / bottom chrome once and on resize; keep last heights so toggling chrome never reflows text
  useLayoutEffect(() => {
    if (!active || !chromeVisible) return;
    const topEl = topBarRef.current;
    const bottomEl = bottomBarRef.current;
    if (!topEl && !bottomEl) return;
    const measure = () => {
      if (topEl) {
        const h = Math.round(topEl.getBoundingClientRect().height);
        if (h > 0) setTopBarH(prev => (prev === h ? prev : h));
      }
      if (bottomEl) {
        const h = Math.round(bottomEl.getBoundingClientRect().height);
        if (h > 0) setBottomBarH(prev => (prev === h ? prev : h));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(measure);
    if (topEl) ro.observe(topEl);
    if (bottomEl) ro.observe(bottomEl);
    return () => ro.disconnect();
  }, [active, chromeVisible]);

  // Auto-center active chapter strictly inside TOC scroll container (no ancestor scrolling / flicker)
  useLayoutEffect(() => {
    if (drawerTab !== 'toc' || tocSubTab !== 'chapters') return;
    const list = tocListRef.current;
    const btn = tocActiveItemRef.current;
    if (list && btn) {
      list.scrollTop = Math.max(0, btn.offsetTop - (list.clientHeight - btn.offsetHeight) / 2);
    }
  }, [drawerTab, tocSubTab, chapterIdx, toc.length]);

  if (!active || !session) return null;

  const pal = THEME_STYLE[paperTheme];
  const chapterErrorForCurrent =
    chapterError?.key === currentChapterKey ? chapterError.message : '';
  const isPaginatedMulti = viewMode === 'paginated' && !verticalMode && subTotalPages > 1;
  const canGoPrev =
    (isPaginatedMulti && subPage > 0) ||
    chapterIdx > 0 ||
    hasPrevVolume;
  const canGoNext =
    (isPaginatedMulti && subPage + 1 < subTotalPages) ||
    chapterIdx + 1 < toc.length ||
    hasNextVolume;
  const prevLabel =
    isPaginatedMulti && subPage > 0
      ? '← 上一页'
      : chapterIdx > 0
        ? '← 上一章'
        : hasPrevVolume
          ? '← 上一卷'
          : isPaginatedMulti
            ? '← 上一页'
            : hasVolumes
              ? '← 上一卷'
              : '← 上一章';
  const nextLabel =
    isPaginatedMulti && subPage + 1 < subTotalPages
      ? '下一页 →'
      : chapterIdx + 1 < toc.length
        ? '下一章 →'
        : hasNextVolume
          ? '下一卷 →'
          : isPaginatedMulti
            ? '下一页 →'
            : hasVolumes
              ? '下一卷 →'
              : '下一章 →';
  const displayVal = scrubVal !== null ? scrubVal : isPaginatedMulti ? subPage : chapterIdx;
  const progTotal = isPaginatedMulti ? Math.max(1, subTotalPages) : Math.max(1, toc.length);
  const progPct =
    progTotal <= 1 ? 100 : Math.min(100, Math.max(0, (displayVal / (progTotal - 1)) * 100));
  const rtlBar = isRtlLayout;
  const sidePadPx =
    winWidth < 640
      ? Math.min(marginPx, Math.floor(winWidth * 0.12))
      : Math.min(marginPx, Math.floor(winWidth * 0.22));

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className={`ef-anim-fade fixed inset-0 z-[300] w-screen h-[100dvh] flex flex-col overflow-hidden transition-colors duration-200 ${
        pal.isDark ? 'ef-ebook-dark' : ''
      }`}
      style={{
        background: pal.bg,
        color: pal.fg,
        ['--ef-ebook-para-gap' as string]: `${paraGap}em`,
        ['--ef-ebook-img-max-h' as string]:
          viewMode === 'paginated' && !verticalMode ? `${Math.max(160, vpSize.h - 28)}px` : '74vh',
      }}
    >
      {/* Top Bar */}
      {chromeVisible && (
        <div
          ref={topBarRef}
          onClick={e => e.stopPropagation()}
          className="ef-anim-bar-top absolute top-0 left-0 right-0 z-20 backdrop-blur-md transition-colors duration-200"
          style={{ paddingTop: 'env(safe-area-inset-top)', background: `${pal.barBg}eb` }}
        >
          <div
            className="flex items-center justify-between gap-1 sm:gap-1.5 px-2 sm:px-4 h-[54px] border-b border-t-[3px] border-t-[#f3c704]"
            style={{ borderBottomColor: pal.border }}
          >
            <div className="flex items-center gap-1 sm:gap-1.5 min-w-0 flex-1">
              <span className="ef-mono text-[10px] sm:text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
                {session.format.toUpperCase()}
              </span>
              <span className="text-[12.5px] sm:text-[13.5px] font-extrabold truncate min-w-[36px]">
                {session.title}
              </span>
              <span className="hidden md:inline text-[12px] opacity-70 truncate">· {chapterTitle}</span>
            </div>
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              <button
                type="button"
                title={activeBookmark ? '取消当前位置书签' : '添加当前位置书签'}
                aria-label={activeBookmark ? '取消当前位置书签' : '添加当前位置书签'}
                onClick={() => void toggleCurrentBookmark()}
                className={`ef-pressable w-[30px] h-[30px] sm:w-[32px] sm:h-[32px] p-0 inline-flex items-center justify-center border cursor-pointer ${
                  activeBookmark
                    ? 'ef-active-accent bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                    : 'bg-transparent border-[var(--border-strong)] hover:border-[#f3c704]'
                }`}
                style={activeBookmark ? undefined : { color: pal.fg, borderColor: pal.border }}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill={activeBookmark ? 'currentColor' : 'none'}
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" />
                </svg>
              </button>
              <Button
                size="sm"
                variant={drawerTab === 'search' ? 'accent' : 'outline'}
                onClick={() => toggleDrawer('search')}
                className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
              >
                检索
              </Button>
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
                variant={styleOpen ? 'accent' : 'outline'}
                onClick={toggleStyle}
                className="!px-2 !text-[11.5px] sm:!px-2.5 sm:!text-[12px]"
              >
                ⚙ 设置
              </Button>
              <CloseRedButton onClick={handleModalClose} />
            </div>
          </div>
        </div>
      )}

      {/* Main Content Stage */}
      {loading || (!chapterErrorForCurrent && loadedChapterKey !== currentChapterKey) ? (
        <div className="flex-1 grid place-items-center ef-mono text-[12px] opacity-70">正在加载章节...</div>
      ) : chapterErrorForCurrent ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="ef-mono text-[12px] opacity-80">章节加载失败</div>
          <div className="max-w-[520px] text-[12px] opacity-65 break-words">{chapterErrorForCurrent}</div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setChapterError(null);
              setLoading(true);
              setChapterReloadNonce(n => n + 1);
            }}
          >
            ↻ 重试
          </Button>
        </div>
      ) : viewMode === 'paginated' && !verticalMode ? (
        <div
          ref={paginatedStageRef}
          data-ebook-reader-stage="true"
          onPointerDown={handleStagePointerDown}
          onClick={handleStageTap}
          onTouchStart={handleStageTouchStart}
          onTouchMove={handleStageTouchMove}
          onTouchEnd={handleStageTouchEnd}
          onTouchCancel={handleStageTouchCancel}
          onContextMenu={handleStageContextMenu}
          className="flex-1 w-full h-full min-h-0 flex flex-col justify-center overflow-hidden relative"
          style={{
            paddingTop: `${topBarH + 10}px`,
            paddingBottom: `${bottomBarH + 8}px`,
            paddingLeft: `${sidePadPx}px`,
            paddingRight: `${sidePadPx}px`,
          }}
        >
          <div
            ref={pageFrameRef}
            className="flex-1 min-h-0 w-full overflow-hidden relative mx-auto"
            style={{ maxWidth: effectiveMaxWidth }}
          >
            <div
              ref={pageContentRef}
              className="ef-ebook-article"
              onClick={handleArticleClick}
              onDoubleClick={handleContentDoubleClick}
              onMouseUp={handleContentMouseUp}
              onLoadCapture={handleContentLoadCapture}
              style={{
                height: `${vpSize.h}px`,
                columnWidth: `${colWidth}px`,
                columnGap: `${colGap}px`,
                columnFill: 'auto',
                fontSize: `${fontSize}px`,
                fontFamily: FONT_META[fontFamily].family,
                lineHeight,
                textAlign: justify ? 'justify' : 'left',
              }}
            >
              <div dangerouslySetInnerHTML={{ __html: htmlContent }} />
            </div>
          </div>
          {/* Subtle page footer */}
          <div
            className="shrink-0 pt-2 flex items-center justify-between ef-mono text-[10.5px] opacity-55 w-full mx-auto"
            style={{ maxWidth: effectiveMaxWidth }}
          >
            <span className="truncate">{chapterTitle}</span>
            <span>
              PAGE {subPage + 1} / {subTotalPages} · 剩余 {Math.max(0, subTotalPages - subPage - 1)} 页
            </span>
          </div>
        </div>
      ) : (
        <div
          ref={scrollerRef}
          data-ebook-reader-stage="true"
          onScroll={onScroll}
          onPointerDown={handleStagePointerDown}
          onClick={handleStageTap}
          onTouchStart={handleStageTouchStart}
          onTouchMove={handleStageTouchMove}
          onTouchEnd={handleStageTouchEnd}
          onTouchCancel={handleStageTouchCancel}
          onContextMenu={handleStageContextMenu}
          className={`flex-1 w-full h-full min-h-0 overscroll-contain ${
            verticalMode ? 'overflow-x-auto overflow-y-hidden ef-ebook-vertical' : 'overflow-y-auto overflow-x-hidden'
          }`}
          style={{
            paddingTop: verticalMode ? `${topBarH + 12}px` : `${topBarH + 18}px`,
            paddingBottom: verticalMode ? `${bottomBarH + 12}px` : `${bottomBarH + 24}px`,
            paddingLeft: verticalMode ? '24px' : `${sidePadPx}px`,
            paddingRight: verticalMode ? '24px' : `${sidePadPx}px`,
            WebkitOverflowScrolling: 'touch',
          }}
        >
          <div
            ref={scrollContentRef}
            onClick={handleArticleClick}
            onDoubleClick={handleContentDoubleClick}
            onMouseUp={handleContentMouseUp}
            onLoadCapture={handleContentLoadCapture}
            className="mx-auto ef-ebook-article"
            style={{
              maxWidth: verticalMode ? 'none' : effectiveMaxWidth,
              height: verticalMode ? '100%' : 'auto',
              fontSize: `${fontSize}px`,
              fontFamily: FONT_META[fontFamily].family,
              lineHeight,
              textAlign: justify ? 'justify' : 'left',
            }}
          >
            <div dangerouslySetInnerHTML={{ __html: htmlContent }} />
          </div>
        </div>
      )}

      {/* Unified Bottom Progress Bar */}
      {chromeVisible && (
        <div
          ref={bottomBarRef}
          onClick={e => e.stopPropagation()}
          className="ef-anim-bar-bottom absolute bottom-0 left-0 right-0 z-20 backdrop-blur-md px-3 sm:px-5 pt-2.5 border-t flex flex-col gap-2 transition-colors duration-200"
          style={{
            background: `${pal.barBg}eb`,
            borderTopColor: pal.border,
            paddingBottom: 'calc(10px + env(safe-area-inset-bottom))',
          }}
        >
          <div className="flex items-center gap-3">
            <span className="ef-mono text-[11px] font-bold opacity-80 shrink-0 min-w-[78px] tabular-nums">
              {isPaginatedMulti
                ? `P ${displayVal + 1} / ${subTotalPages}`
                : `CH ${displayVal + 1} / ${Math.max(1, toc.length)}`}
            </span>
            <div
              ref={progBarRef}
              role="slider"
              tabIndex={0}
              aria-label="阅读进度"
              aria-valuemin={1}
              aria-valuemax={progTotal}
              aria-valuenow={Math.min(progTotal, displayVal + 1)}
              onPointerDown={e => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setScrubVal(calcProgIndex(e.clientX));
              }}
              onPointerMove={e => {
                if (scrubVal === null) return;
                setScrubVal(calcProgIndex(e.clientX));
              }}
              onPointerUp={e => {
                if (scrubVal === null) return;
                const target = calcProgIndex(e.clientX);
                setScrubVal(null);
                applyProgIndex(target);
              }}
              onPointerCancel={() => setScrubVal(null)}
              onLostPointerCapture={() => setScrubVal(null)}
              onKeyDown={e => {
                const totalIdx = Math.max(0, progTotal - 1);
                let next: number | null = null;
                if (e.key === 'ArrowRight') next = displayVal + (rtlBar ? -1 : 1);
                else if (e.key === 'ArrowLeft') next = displayVal + (rtlBar ? 1 : -1);
                else if (e.key === 'Home') next = 0;
                else if (e.key === 'End') next = totalIdx;
                if (next === null) return;
                e.preventDefault();
                e.stopPropagation();
                const clamped = Math.max(0, Math.min(totalIdx, next));
                if (clamped !== displayVal) applyProgIndex(clamped);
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
            <span className="ef-mono text-[11px] font-bold opacity-80 shrink-0 min-w-[44px] text-right tabular-nums">
              {Math.round(scrollPct)}%
            </span>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="ef-mono text-[10.5px] opacity-70 truncate min-w-0">
              {verticalMode
                ? '竖排模式'
                : viewMode === 'paginated'
                  ? isDouble
                    ? '双栏对开'
                    : '单栏分页'
                  : '连续滚动'}{' '}
              · {FONT_META[fontFamily].label} · {fontSize}PX
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button size="sm" variant="outline" disabled={!canGoPrev} onClick={goPrev}>
                {prevLabel}
              </Button>
              <Button size="sm" variant="outline" disabled={!canGoNext} onClick={goNext}>
                {nextLabel}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Non-invasive boundary overscroll hint pill (Scheme 2A / Decision 2) */}
      {edgeHint && (
        <div
          role="status"
          aria-live="polite"
          className="ef-anim-fade pointer-events-none fixed left-1/2 -translate-x-1/2 z-[24] ef-mono text-[11px] font-bold px-3 py-1.5 border shadow-xl whitespace-nowrap"
          style={{
            ...(edgeHint.dir === 'next'
              ? { bottom: `${Math.max(10, bottomBarH + 10)}px` }
              : { top: `${Math.max(10, topBarH + 10)}px` }),
            background: `${pal.barBg}f5`,
            color: pal.fg,
            borderColor: pal.border,
            boxShadow: '0 6px 22px rgba(0,0,0,0.35)',
          }}
        >
          {edgeHint.text}
        </div>
      )}

      {/* Mobile / desktop click-to-dismiss backdrop for drawers & settings popover (keeps top bar directly clickable) */}
      {(drawerTab || styleOpen) && (
        <div
          aria-hidden="true"
          onClick={e => {
            e.stopPropagation();
            setDrawerTab(null);
            setStyleOpen(false);
          }}
          style={{ top: `${topBarH}px` }}
          className="fixed inset-x-0 bottom-0 z-[25] bg-black/25 sm:bg-transparent"
        />
      )}

      {/* Reading Parameters Popover (Decision 3A: stacked layout, Structure -> Theme -> Typography) */}
      {styleOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="ef-anim-pop absolute right-3 sm:right-4 z-30 w-[370px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-130px)] overflow-y-auto border p-4 flex flex-col gap-3.5 shadow-2xl transition-colors duration-200"
          style={{ top: `${topBarH + 8}px`, background: pal.barBg, borderColor: pal.border, color: pal.fg }}
        >
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">SETTINGS // 阅读参数</span>
            <button
              type="button"
              onClick={() => setStyleOpen(false)}
              className="ef-pressable border-0 bg-transparent opacity-70 hover:opacity-100 cursor-pointer text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          {/* 1. 排版模式 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">排版模式</span>
            <OptionGroup<EbookViewMode>
              value={viewMode}
              onChange={v => {
                captureReadingAnchor();
                setViewMode(v);
                if (v === 'paginated') setVerticalMode(false);
              }}
              options={[
                { value: 'paginated', label: '分页模式' },
                { value: 'scroll', label: '连续滚动' },
              ]}
            />
          </div>

          {/* 2. 分栏排版 */}
          {viewMode === 'paginated' && !verticalMode && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold opacity-80">分栏排版</span>
              <OptionGroup<EbookCols>
                value={colsMode}
                onChange={v => {
                  captureReadingAnchor();
                  setColsMode(v);
                }}
                options={[
                  { value: 'single', label: '单栏阅读' },
                  { value: 'double', label: '双栏对开' },
                ]}
              />
            </div>
          )}

          {/* 3. 纸张背景主题 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">纸张背景主题</span>
            <div className="grid grid-cols-4 gap-1.5">
              {(Object.keys(THEME_STYLE) as PaperTheme[]).map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setPaperTheme(t)}
                  className="ef-pressable py-1.5 text-[11.5px] font-bold border cursor-pointer transition-colors duration-150"
                  style={{
                    background: THEME_STYLE[t].bg,
                    color: THEME_STYLE[t].fg,
                    borderColor: paperTheme === t ? '#f3c704' : THEME_STYLE[t].border,
                    boxShadow: paperTheme === t ? 'inset 0 0 0 1px #f3c704' : undefined,
                  }}
                >
                  {THEME_STYLE[t].label}
                </button>
              ))}
            </div>
          </div>

          {/* 4. 阅读字体 (5 Open-Source Self-Hosted 4-Char Chinese Fonts) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">阅读字体</span>
            <div className="grid grid-cols-3 gap-1.5">
              {FONT_OPTIONS.map(f => {
                const activeF = fontFamily === f.value;
                return (
                  <button
                    key={f.value}
                    type="button"
                    onClick={() => {
                      captureReadingAnchor();
                      ensureEbookFontLoaded(f.value);
                      setFontFamily(f.value);
                    }}
                    className={`ef-pressable px-2 py-1.5 text-[12px] font-bold border cursor-pointer ${
                      activeF
                        ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                        : 'bg-transparent hover:border-[#f3c704]'
                    }`}
                    style={activeF ? undefined : { borderColor: pal.border, color: pal.fg }}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 5. 字体大小 / 行间距 / 段间距 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">字体大小 ({fontSize}PX)</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={fontSize <= FONT_SIZE_MIN}
                onClick={() => {
                  captureReadingAnchor();
                  setFontSize(s => Math.max(FONT_SIZE_MIN, s - 1));
                }}
              >
                A-
              </Button>
              <input
                type="range"
                min={FONT_SIZE_MIN}
                max={FONT_SIZE_MAX}
                step={1}
                value={fontSize}
                onChange={e => {
                  captureReadingAnchor();
                  setFontSize(Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Number(e.target.value))));
                }}
                className="ef-range flex-1"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={fontSize >= FONT_SIZE_MAX}
                onClick={() => {
                  captureReadingAnchor();
                  setFontSize(s => Math.min(FONT_SIZE_MAX, s + 1));
                }}
              >
                A+
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">行间距 ({lineHeight.toFixed(1)})</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={lineHeight <= LINE_HEIGHT_MIN + 0.01}
                onClick={() => {
                  captureReadingAnchor();
                  setLineHeight(v => Math.max(LINE_HEIGHT_MIN, Number((v - 0.1).toFixed(1))));
                }}
              >
                −
              </Button>
              <input
                type="range"
                min={LINE_HEIGHT_MIN}
                max={LINE_HEIGHT_MAX}
                step={0.1}
                value={lineHeight}
                onChange={e => {
                  captureReadingAnchor();
                  setLineHeight(Number(e.target.value));
                }}
                className="ef-range flex-1"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={lineHeight >= LINE_HEIGHT_MAX - 0.01}
                onClick={() => {
                  captureReadingAnchor();
                  setLineHeight(v => Math.min(LINE_HEIGHT_MAX, Number((v + 0.1).toFixed(1))));
                }}
              >
                +
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">段间距 ({paraGap.toFixed(1)}EM)</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={paraGap <= PARA_GAP_MIN + 0.01}
                onClick={() => {
                  captureReadingAnchor();
                  setParaGap(v => Math.max(PARA_GAP_MIN, Number((v - 0.1).toFixed(1))));
                }}
              >
                −
              </Button>
              <input
                type="range"
                min={PARA_GAP_MIN}
                max={PARA_GAP_MAX}
                step={0.1}
                value={paraGap}
                onChange={e => {
                  captureReadingAnchor();
                  setParaGap(Number(e.target.value));
                }}
                className="ef-range flex-1"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={paraGap >= PARA_GAP_MAX - 0.01}
                onClick={() => {
                  captureReadingAnchor();
                  setParaGap(v => Math.min(PARA_GAP_MAX, Number((v + 0.1).toFixed(1))));
                }}
              >
                +
              </Button>
            </div>
          </div>

          {/* 6. 页面边距 (窄 / 中 / 宽) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">页面边距</span>
            <OptionGroup<number>
              value={marginPx}
              onChange={v => {
                captureReadingAnchor();
                setMarginPx(v);
              }}
              options={MARGIN_OPTIONS}
            />
          </div>

          {/* 7. 竖排与两端对齐 */}
          <div className="flex items-center justify-between gap-2 pt-1 border-t" style={{ borderColor: pal.border }}>
            <span className="text-[12px] font-bold">竖排模式</span>
            <Switch
              checked={verticalMode}
              onCheckedChange={v => {
                captureReadingAnchor();
                setVerticalMode(v);
                if (v) setViewMode('scroll');
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold">两端对齐</span>
            <Switch
              checked={justify}
              onCheckedChange={v => {
                captureReadingAnchor();
                setJustify(v);
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold">点按查词</span>
            <Switch checked={tapLookupEnabled} onCheckedChange={setTapLookupEnabled} />
          </div>
        </div>
      )}

      {/* Mutually Exclusive Side Drawer: TOC / Bookmarks / Search */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="ef-anim-drawer will-change-transform absolute bottom-0 right-0 z-30 w-[330px] max-w-[88vw] border-l flex flex-col shadow-2xl transition-colors duration-200"
          style={{ top: `${topBarH}px`, background: pal.barBg, borderColor: pal.border, color: pal.fg }}
        >
          <div className="px-4 py-2.5 border-b flex items-center justify-between gap-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">
              {drawerTab === 'toc'
                ? `TOC // 目录 (${toc.length})`
                : drawerTab === 'bookmarks'
                  ? `BOOKMARKS // 书签 (${bookmarks.length})`
                  : `SEARCH // 全文检索`}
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

          {/* TOC Drawer (with MangaReader-style two-tab toggle when multi-volume #19) */}
          {drawerTab === 'toc' && (
            <>
              {hasVolumes && session.volumes && (
                <div className="px-3 py-2 border-b flex gap-1.5" style={{ borderColor: pal.border }}>
                  <Button
                    size="sm"
                    variant={tocSubTab === 'chapters' ? 'accent' : 'outline'}
                    onClick={() => setTocSubTab('chapters')}
                  >
                    章节 ({toc.length})
                  </Button>
                  <Button
                    size="sm"
                    variant={tocSubTab === 'volumes' ? 'accent' : 'outline'}
                    onClick={() => setTocSubTab('volumes')}
                  >
                    分卷 ({session.volumes.length})
                  </Button>
                </div>
              )}
              <div
                key={`toc-${tocSubTab}`}
                ref={tocListRef}
                className="relative flex-1 overflow-y-auto p-2 flex flex-col gap-1"
              >
                {tocSubTab === 'volumes' && hasVolumes ? (
                  <>
                    {hasBonusVolumes && (
                      <div
                        className="flex gap-1.5 pb-1.5 border-b shrink-0"
                        style={{ borderColor: pal.border }}
                      >
                        <button
                          type="button"
                          onClick={() => setVolDrawerSection('main')}
                          className={`ef-pressable h-[30px] px-2.5 text-[11.5px] font-bold border cursor-pointer whitespace-nowrap ${
                            volDrawerSection === 'main'
                              ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                              : 'bg-transparent hover:border-[#f3c704]'
                          }`}
                          style={
                            volDrawerSection === 'main'
                              ? undefined
                              : { borderColor: pal.border, color: pal.fg }
                          }
                        >
                          正篇 ({mainVolumes.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setVolDrawerSection('bonus')}
                          className={`ef-pressable h-[30px] px-2.5 text-[11.5px] font-bold border cursor-pointer whitespace-nowrap ${
                            volDrawerSection === 'bonus'
                              ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                              : 'bg-transparent hover:border-[#f3c704]'
                          }`}
                          style={
                            volDrawerSection === 'bonus'
                              ? undefined
                              : { borderColor: pal.border, color: pal.fg }
                          }
                        >
                          特典 ({bonusVolumes.length})
                        </button>
                      </div>
                    )}
                    {(hasBonusVolumes
                      ? volDrawerSection === 'bonus'
                        ? bonusVolumes
                        : mainVolumes
                      : allVolumes
                    ).map((v, vIdx) => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => {
                          dismissDictLookup();
                          clearEdgeFeedback();
                          setActiveVolId(v.id);
                          setChapterIdx(0);
                          pendingJumpRef.current = null;
                          pendingLandingRef.current = null;
                          pendingVolLandingRef.current = null;
                          setTocSubTab('chapters');
                          setDrawerTab(null);
                        }}
                        className={`ef-pressable shrink-0 min-h-[36px] w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
                          v.id === activeVolId
                            ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                            : 'bg-transparent border-transparent hover:border-[#f3c704]'
                        }`}
                        style={v.id === activeVolId ? undefined : { color: pal.fg }}
                      >
                        {String(vIdx + 1).padStart(2, '0')} · {v.title}
                      </button>
                    ))}
                  </>
                ) : (
                  toc.map(item => (
                    <button
                      key={item.index}
                      ref={item.index === chapterIdx ? tocActiveItemRef : undefined}
                      type="button"
                      onClick={() => {
                        dismissDictLookup();
                        clearEdgeFeedback();
                        pendingJumpRef.current = null;
                        pendingLandingRef.current = null;
                        setChapterIdx(item.index);
                        setDrawerTab(null);
                      }}
                      className={`ef-pressable shrink-0 min-h-[36px] w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
                        item.index === chapterIdx
                          ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                          : 'bg-transparent border-transparent hover:border-[#f3c704]'
                      }`}
                      style={item.index === chapterIdx ? undefined : { color: pal.fg }}
                    >
                      {String(item.index + 1).padStart(2, '0')} · {item.title}
                    </button>
                  ))
                )}
              </div>
            </>
          )}

          {/* Bookmarks Drawer (SearchBar wrapped in flex-row so height stays locked at 36px) */}
          {drawerTab === 'bookmarks' && (
            <div key="bookmarks" className="flex-1 overflow-y-auto p-2.5 flex flex-col gap-2">
              <div className="flex shrink-0 w-full">
                <SearchBar
                  value={bookmarkFilterQ}
                  onChange={setBookmarkFilterQ}
                  placeholder="筛选书签段落或章节..."
                />
              </div>
              {filteredBookmarks.length === 0 ? (
                <div className="py-8 text-center text-[12px] opacity-65">
                  {bookmarks.length === 0
                    ? '暂无书签，点击右上角书签图标即可记录当前段落。'
                    : '未找到匹配的书签记录。'}
                </div>
              ) : (
                filteredBookmarks.map(bm => (
                  <div
                    key={bm.id}
                    className="shrink-0 p-2.5 border flex items-start justify-between gap-2"
                    style={{ borderColor: pal.border }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        jumpToTarget(
                          bm.chapter_index,
                          {
                            paragraphIndex:
                              typeof bm.paragraph_index === 'number' && bm.paragraph_index >= 0
                                ? bm.paragraph_index
                                : undefined,
                            scrollPct: bm.scroll_pct || 0,
                            flash: true,
                          },
                          bm.chapter_id || undefined,
                        )
                      }
                      className="ef-pressable flex-1 min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer flex flex-col gap-0.5"
                      style={{ color: pal.fg }}
                    >
                      <div className="text-[12.5px] font-bold truncate">{bm.label || bm.chapter_title}</div>
                      <div className="ef-mono text-[10px] opacity-65 truncate">
                        CH {bm.chapter_index + 1} · {bm.chapter_title} · {Math.round(bm.scroll_pct || 0)}%
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void deleteBookmark(bm.id)}
                      className="ef-pressable bg-transparent border-0 text-[var(--danger)] text-[11px] font-bold cursor-pointer shrink-0"
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {/* In-book Full Text Search (exact paragraph jump #11) */}
          {drawerTab === 'search' && (
            <div key="search" className="flex-1 overflow-y-auto p-2.5 flex flex-col gap-2">
              <div className="flex shrink-0 w-full">
                <SearchBar
                  value={searchQ}
                  onChange={setSearchQ}
                  onEnter={() => void runSearch()}
                  placeholder="输入关键词检索正文..."
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={searching}
                  onClick={() => void runSearch()}
                  className="ml-1.5 shrink-0"
                >
                  搜索
                </Button>
                {searching && <span className="ef-mono text-[10.5px] opacity-65 shrink-0">检索中</span>}
              </div>
              {!searching && searchedQ && searchHits.length === 0 && (
                <div className="py-8 text-center text-[12px] opacity-65">未找到匹配内容</div>
              )}
              {searchHits.map((h, i) => (
                <button
                  key={`${h.chapter_index}-${h.paragraph_index}-${i}`}
                  type="button"
                  onClick={() =>
                    jumpToTarget(h.chapter_index, {
                      paragraphIndex: h.paragraph_index,
                      flash: true,
                    }, undefined, searchedQ || searchQ)
                  }
                  className="ef-pressable shrink-0 text-left p-2.5 border cursor-pointer hover:border-[#f3c704]"
                  style={{ borderColor: pal.border, background: 'transparent', color: pal.fg }}
                >
                  <div className="ef-mono text-[10.5px] font-bold text-[#f3c704] mb-1 truncate">
                    CH {h.chapter_index + 1} · {h.chapter_title}
                  </div>
                  <div className="text-[12px] opacity-85 line-clamp-2 leading-relaxed">{h.snippet}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {mobileHighlightRects.length > 0 && (
        <div className="fixed inset-0 pointer-events-none z-[310]" aria-hidden="true">
          {mobileHighlightRects.map((rect, index) => (
            <div
              key={`${rect.left}-${rect.top}-${index}`}
              className="fixed pointer-events-none"
              style={{
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                backgroundColor: 'rgba(243, 199, 4, 0.34)',
                borderBottom: '1px solid rgba(243, 199, 4, 0.8)',
                borderRadius: 0,
              }}
            />
          ))}
        </div>
      )}

      <EbookDictPopover
        selection={dictSelection}
        theme={pal}
        onClose={handleDictPopoverClose}
        onNavigateSettings={onNavigateSettings}
        onAdjustRange={handleAdjustRange}
      />

      {lightboxState && (
        <EbookImageLightbox
          images={lightboxState.images}
          startIdx={lightboxState.startIdx}
          onClose={() => setLightboxState(null)}
        />
      )}
    </div>,
    document.body,
  );
}
