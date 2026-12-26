import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type AppSettings,
  type BookmarkItem,
  type EbookViewMode,
  type ReaderSession,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, CloseRedButton, OptionGroup, Switch, useToast } from '../endfield';

type PaperTheme = 'ivory' | 'warm' | 'gray' | 'dark';
type EbookFont = 'sans' | 'serif' | 'kai' | 'round' | 'mono' | 'system';
type EbookCols = 'single' | 'double';

interface EbookReaderModalProps {
  session: ReaderSession | null;
  settings: Partial<AppSettings>;
  onSettingsUpdated?: (next: Partial<AppSettings>) => void;
  onClose: () => void;
  onProgressSaved?: () => void;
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

const FONT_STACK: Record<EbookFont, string> = {
  sans: '"PingFang SC", "Noto Sans SC", "HarmonyOS Sans SC", "Hiragino Sans GB", sans-serif',
  serif: '"Songti SC", "Noto Serif CJK SC", "STSong", "SimSun", Georgia, serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "FangSong", serif',
  round: '"Microsoft YaHei UI", "Microsoft YaHei", "Hiragino Maru Gothic ProN", "Yuanti SC", sans-serif',
  mono: '"Cascadia Code", "JetBrains Mono", Consolas, "Noto Sans Mono CJK SC", monospace',
  system: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
};

const FONT_OPTIONS: { value: EbookFont; label: string }[] = [
  { value: 'sans', label: '无衬线黑体' },
  { value: 'serif', label: '宋体明朝' },
  { value: 'kai', label: '楷体' },
  { value: 'round', label: '圆体/雅黑' },
  { value: 'mono', label: '等宽终端体' },
  { value: 'system', label: '系统默认' },
];

const MARGIN_OPTIONS: { value: number; label: string }[] = [
  { value: 16, label: '窄' },
  { value: 52, label: '适中' },
  { value: 100, label: '宽' },
  { value: 152, label: '超宽' },
];

function resolveInitialEbookMode(settings: Partial<AppSettings>, session: ReaderSession): EbookViewMode {
  if (session.format.toLowerCase() === 'txt') {
    return settings.default_txt_mode === 'scroll' || (!settings.default_txt_mode && settings.default_ebook_mode === 'scroll')
      ? 'scroll'
      : 'paginated';
  }
  return settings.default_epub_mode === 'scroll' || (!settings.default_epub_mode && settings.default_ebook_mode === 'scroll')
    ? 'scroll'
    : 'paginated';
}

export function EbookReaderModal({
  session,
  settings,
  onClose,
  onProgressSaved,
}: EbookReaderModalProps) {
  const { toast } = useToast();
  const active = Boolean(session && session.mode === 'ebook' && session.bookId);
  useScrollLock(active);

  const [toc, setToc] = useState<{ index: number; title: string }[]>([]);
  const [activeVolId, setActiveVolId] = useState<number>(0);
  const [volumeTitle, setVolumeTitle] = useState('');
  const [chapterIdx, setChapterIdx] = useState(0);
  const [chapterTitle, setChapterTitle] = useState('');
  const [htmlContent, setHtmlContent] = useState('');
  const [loading, setLoading] = useState(false);

  // Chrome & Mutually Exclusive Drawers / Settings Popover
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'toc' | 'bookmarks' | 'search'>(null);
  const [styleOpen, setStyleOpen] = useState(false);

  // Typography & Layout Preferences
  const [viewMode, setViewMode] = useState<EbookViewMode>('paginated');
  const [colsMode, setColsMode] = useState<EbookCols>('single');
  const [verticalMode, setVerticalMode] = useState(false);
  const [paperTheme, setPaperTheme] = useState<PaperTheme>('dark');
  const [fontFamily, setFontFamily] = useState<EbookFont>('sans');
  const [fontSize, setFontSize] = useState(18);
  const [lineHeight, setLineHeight] = useState(1.85);
  const [paraGap, setParaGap] = useState(0.85);
  const [marginPx, setMarginPx] = useState(52);
  const [justify, setJustify] = useState(true);

  // Viewport & Pagination State
  const [winWidth, setWinWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const [subPage, setSubPage] = useState(0);
  const [subTotalPages, setSubTotalPages] = useState(1);
  const [scrollPct, setScrollPct] = useState(0);
  const [vpSize, setVpSize] = useState({ w: 800, h: 600 });
  const [scrubVal, setScrubVal] = useState<number | null>(null);

  // Bookmarks & Search
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<{ chapter_index: number; chapter_title: string; snippet: string }[]>([]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const paginatedStageRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const pageContentRef = useRef<HTMLDivElement>(null);
  const progBarRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const wheelLockUntilRef = useRef<number>(0);
  const pendingInitialPctRef = useRef(0);
  const [dragX, setDragX] = useState(0);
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

  const isDouble = colsMode === 'double' && winWidth >= 960 && viewMode === 'paginated' && !verticalMode;
  const isRtlDefault = settings.default_reader_dir === 'rtl';

  // Mutually exclusive drawer/settings toggles
  const toggleDrawer = useCallback((tab: 'toc' | 'bookmarks' | 'search') => {
    setStyleOpen(false);
    setDrawerTab(cur => (cur === tab ? null : tab));
  }, []);

  const toggleStyle = useCallback(() => {
    setDrawerTab(null);
    setStyleOpen(v => !v);
  }, []);

  const activeVolIndex = useMemo(() => {
    if (!session?.volumes || !activeVolId) return -1;
    return session.volumes.findIndex(v => v.id === activeVolId);
  }, [session?.volumes, activeVolId]);

  const hasNextVolume = Boolean(
    session?.volumes && activeVolIndex >= 0 && activeVolIndex + 1 < session.volumes.length,
  );

  // Track window width so single/double column toggles take effect immediately
  useEffect(() => {
    if (!active) return;
    const onResize = () => setWinWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [active]);

  // Initialize session from split settings + load bookmarks
  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    setActiveVolId(session.volumeChapterId || 0);
    setChapterIdx(session.chapterIndex || 0);
    pendingInitialPctRef.current = session.initialScrollPct || 0;
    setDrawerTab(null);
    setStyleOpen(false);
    setChromeVisible(true);
    setSearchHits([]);
    setSearchQ('');
    setDragX(0);
    setScrubVal(null);

    setViewMode(resolveInitialEbookMode(settings, session));
    setColsMode('single');
    setVerticalMode(false);
    setPaperTheme(document.documentElement.dataset.theme === 'light' ? 'ivory' : 'dark');
    setFontFamily('sans');
    setFontSize(18);
    setLineHeight(1.85);
    setParaGap(0.85);
    setMarginPx(52);
    setJustify(true);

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
  }, [active, session?.bookId, session?.volumeChapterId]);

  // Load TOC
  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    void api
      .ebookToc(session.bookId, activeVolId || undefined)
      .then(res => {
        if (!cancelled) {
          setToc(res.toc);
          setVolumeTitle(res.title || session.title);
          if (res.chapter_id && !activeVolId) setActiveVolId(res.chapter_id);
        }
      })
      .catch(e => {
        if (!cancelled) toast(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.bookId, activeVolId]);

  // Load Chapter HTML
  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    setLoading(true);
    setSubPage(0);
    void api
      .ebookChapter(session.bookId, chapterIdx, activeVolId || undefined)
      .then(res => {
        if (cancelled) return;
        setChapterTitle(res.title);
        setHtmlContent(res.html);
        requestAnimationFrame(() => {
          const el = scrollerRef.current;
          if (el && viewMode === 'scroll') {
            if (pendingInitialPctRef.current > 2) {
              el.scrollTop = (pendingInitialPctRef.current / 100) * Math.max(1, el.scrollHeight - el.clientHeight);
              pendingInitialPctRef.current = 0;
            } else {
              el.scrollTop = 0;
            }
          }
        });
      })
      .catch(e => {
        if (!cancelled) toast(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.bookId, activeVolId, chapterIdx]);

  // Measure paginated viewport & compute total pages whenever layout/columns/margin/typography changes
  const measurePaginated = useCallback(() => {
    const frame = pageFrameRef.current;
    const content = pageContentRef.current;
    if (!frame || !content || viewMode !== 'paginated' || verticalMode) return;
    const fw = Math.max(260, frame.clientWidth);
    const fh = Math.max(240, frame.clientHeight);
    setVpSize(prev => (prev.w === fw && prev.h === fh ? prev : { w: fw, h: fh }));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!pageFrameRef.current || !pageContentRef.current) return;
        const stride = pageFrameRef.current.clientWidth;
        const colGapNow = isDouble ? 56 : 40;
        const totalW = pageContentRef.current.scrollWidth;
        const pages = Math.max(1, Math.round((totalW + colGapNow) / Math.max(1, stride + colGapNow)));
        setSubTotalPages(pages);
        if (pendingInitialPctRef.current > 2) {
          const target = Math.min(pages - 1, Math.round((pendingInitialPctRef.current / 100) * (pages - 1)));
          setSubPage(target);
          pendingInitialPctRef.current = 0;
        } else {
          setSubPage(p => Math.min(p, pages - 1));
        }
      });
    });
  }, [viewMode, verticalMode, isDouble]);

  useLayoutEffect(() => {
    if (!active || viewMode !== 'paginated' || verticalMode) return;
    measurePaginated();
  }, [
    active,
    viewMode,
    verticalMode,
    isDouble,
    winWidth,
    htmlContent,
    fontSize,
    lineHeight,
    paraGap,
    marginPx,
    colsMode,
    fontFamily,
    justify,
    measurePaginated,
  ]);

  useEffect(() => {
    if (!active || viewMode !== 'paginated' || verticalMode) return;
    const frame = pageFrameRef.current;
    if (!frame || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measurePaginated());
    ro.observe(frame);
    return () => ro.disconnect();
  }, [active, viewMode, verticalMode, measurePaginated]);

  // Sync scrollPct in paginated mode
  useEffect(() => {
    if (viewMode === 'paginated' && !verticalMode) {
      const pct = subTotalPages <= 1 ? 100 : Math.round((subPage / Math.max(1, subTotalPages - 1)) * 100);
      setScrollPct(pct);
    }
  }, [viewMode, verticalMode, subPage, subTotalPages]);

  // Save reading progress
  useEffect(() => {
    if (!active || !session?.bookId || toc.length === 0) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const isLastCh = chapterIdx >= toc.length - 1;
      const isLastVol = !session.volumes || activeVolIndex >= session.volumes.length - 1;
      void api
        .saveProgress({
          book_id: session.bookId,
          chapter_id: activeVolId || 0,
          chapter_index: chapterIdx,
          chapter_title: chapterTitle || toc[chapterIdx]?.title || `第 ${chapterIdx + 1} 章`,
          page_index: chapterIdx,
          total_pages: toc.length,
          scroll_pct: scrollPct,
          status: isLastCh && isLastVol && scrollPct >= 90 ? 'completed' : 'reading',
        })
        .then(() => onProgressSaved?.())
        .catch(() => {});
    }, 650);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [active, session, activeVolId, activeVolIndex, chapterIdx, chapterTitle, toc, scrollPct, onProgressSaved]);

  const goNext = useCallback(() => {
    if (viewMode === 'paginated' && !verticalMode) {
      if (subPage + 1 < subTotalPages) {
        setSubPage(p => p + 1);
        return;
      }
    }
    if (chapterIdx + 1 < toc.length) {
      setChapterIdx(c => c + 1);
      setSubPage(0);
    } else if (hasNextVolume && session?.volumes) {
      const nextVol = session.volumes[activeVolIndex + 1];
      setActiveVolId(nextVol.id);
      setChapterIdx(0);
      setSubPage(0);
      toast(`已切换至下一卷：${nextVol.title}`);
    } else {
      toast('已读至全书末尾');
    }
  }, [
    viewMode,
    verticalMode,
    subPage,
    subTotalPages,
    chapterIdx,
    toc.length,
    hasNextVolume,
    session?.volumes,
    activeVolIndex,
    toast,
  ]);

  const goPrev = useCallback(() => {
    if (viewMode === 'paginated' && !verticalMode) {
      if (subPage > 0) {
        setSubPage(p => p - 1);
        return;
      }
    }
    if (chapterIdx > 0) {
      setChapterIdx(c => c - 1);
      setSubPage(0);
    } else if (session?.volumes && activeVolIndex > 0) {
      const prevVol = session.volumes[activeVolIndex - 1];
      setActiveVolId(prevVol.id);
      setChapterIdx(0);
      setSubPage(0);
    }
  }, [viewMode, verticalMode, subPage, chapterIdx, session?.volumes, activeVolIndex]);

  // Non-passive wheel listener for smooth mouse-wheel paging in paginated mode
  useEffect(() => {
    const el = paginatedStageRef.current;
    if (!active || !el || viewMode !== 'paginated' || verticalMode) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (Math.abs(e.deltaY) < 4 && Math.abs(e.deltaX) < 4) return;
      e.preventDefault();
      const now = Date.now();
      if (now < wheelLockUntilRef.current) return;
      wheelLockUntilRef.current = now + 210;
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta > 0) goNext();
      else goPrev();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [active, viewMode, verticalMode, goNext, goPrev]);

  // Keyboard shortcuts (← / → paging + Escape)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
      if (isTextInput) return;

      if (e.key === 'Escape') {
        if (drawerTab) setDrawerTab(null);
        else if (styleOpen) setStyleOpen(false);
        else onClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (verticalMode || isRtlDefault) goPrev();
        else goNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (verticalMode || isRtlDefault) goNext();
        else goPrev();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [active, drawerTab, styleOpen, verticalMode, isRtlDefault, onClose, goNext, goPrev]);

  const addCurrentBookmark = async () => {
    if (!session?.bookId) return;
    try {
      const res = await api.addBookmark(session.bookId, {
        chapter_id: activeVolId || 0,
        chapter_index: chapterIdx,
        chapter_title: chapterTitle || toc[chapterIdx]?.title || `第 ${chapterIdx + 1} 章`,
        page_index: subPage,
        scroll_pct: scrollPct,
        label: `${chapterTitle || `第 ${chapterIdx + 1} 章`} · ${scrollPct}%`,
      });
      setBookmarks(prev => [res.item, ...prev]);
      toast('已添加书签');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const runInBookSearch = async () => {
    if (!session?.bookId || !searchQ.trim()) return;
    setSearching(true);
    try {
      const res = await api.ebookSearch(session.bookId, searchQ.trim(), activeVolId || undefined);
      setSearchHits(res.hits);
      if (res.hits.length === 0) toast('未在当前卷检索到匹配内容');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  };

  if (!active || !session) return null;
  const pal = THEME_STYLE[paperTheme];
  const colGap = isDouble ? 56 : 40;
  const colWidth = isDouble ? Math.max(240, Math.floor((vpSize.w - colGap) / 2)) : vpSize.w;

  // Responsive effective reading width directly driven by marginPx so margin changes are immediately visible!
  const effectiveMaxWidth = isDouble
    ? `${Math.max(720, 1400 - marginPx * 2)}px`
    : `${Math.max(440, 980 - marginPx * 2)}px`;

  const handleStageTap = (clientX: number) => {
    if (suppressTapRef.current) return;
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
        if (isRtlDefault) goNext();
        else goPrev();
        return;
      }
      if (rel > 0.72) {
        if (isRtlDefault) goPrev();
        else goNext();
        return;
      }
    }
    setChromeVisible(v => !v);
  };

  const onPaginatedTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      touchRef.current.active = false;
      return;
    }
    const t = e.touches[0];
    if (t.clientX < 28 || t.clientX > window.innerWidth - 28) {
      touchRef.current.active = false;
      return;
    }
    touchRef.current = {
      active: true,
      startX: t.clientX,
      startY: t.clientY,
      startTime: Date.now(),
      axis: '',
      moved: false,
    };
    setDragX(0);
  };

  const onPaginatedTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - touchRef.current.startX;
    const dy = t.clientY - touchRef.current.startY;
    if (!touchRef.current.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      touchRef.current.axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
    }
    if (touchRef.current.axis === 'x') {
      touchRef.current.moved = true;
      setDragX(Math.max(-160, Math.min(160, dx * 0.72)));
    }
  };

  const onPaginatedTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active) return;
    const { startX, startTime, axis, moved } = touchRef.current;
    touchRef.current.active = false;
    setDragX(0);
    if (axis !== 'x' || !moved) return;
    const endX = e.changedTouches[0]?.clientX ?? startX;
    const dx = endX - startX;
    const dt = Math.max(1, Date.now() - startTime);
    if (Math.abs(dx) > 46 || Math.abs(dx) / dt > 0.35) {
      suppressTapRef.current = true;
      window.setTimeout(() => {
        suppressTapRef.current = false;
      }, 260);
      if (dx < 0) goNext();
      else goPrev();
    }
  };

  const onScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    if (verticalMode) {
      const denom = Math.max(1, el.scrollWidth - el.clientWidth);
      setScrollPct(Math.min(100, Math.max(0, Math.round((Math.abs(el.scrollLeft) / denom) * 100))));
    } else {
      const denom = Math.max(1, el.scrollHeight - el.clientHeight);
      setScrollPct(Math.round((el.scrollTop / denom) * 100));
    }
  };

  const overallPct =
    toc.length > 0 ? Math.min(100, Math.round(((chapterIdx + scrollPct / 100) / toc.length) * 100)) : 0;

  // Square industrial progress bar helpers
  const isPaginatedBar = viewMode === 'paginated' && !verticalMode && subTotalPages > 1;
  const barMax = isPaginatedBar ? Math.max(1, subTotalPages - 1) : Math.max(1, toc.length - 1);
  const barCurrent = scrubVal !== null ? scrubVal : isPaginatedBar ? subPage : chapterIdx;
  const barPct = barMax > 0 ? Math.min(100, Math.max(0, (barCurrent / barMax) * 100)) : 100;

  const calcBarIdx = (clientX: number) => {
    const rect = progBarRef.current?.getBoundingClientRect();
    if (!rect || !rect.width) return 0;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(ratio * barMax);
  };

  const commitBarIdx = (idx: number) => {
    if (isPaginatedBar) {
      setSubPage(Math.max(0, Math.min(subTotalPages - 1, idx)));
    } else {
      setChapterIdx(Math.max(0, Math.min(toc.length - 1, idx)));
      setSubPage(0);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[300] flex flex-col select-text"
      style={
        {
          background: pal.bg,
          color: pal.fg,
          fontFamily: FONT_STACK[fontFamily],
          '--ef-ebook-para-gap': `${paraGap}em`,
        } as React.CSSProperties
      }
    >
      {/* Top Bar */}
      {chromeVisible && (
        <div
          className="shrink-0 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-3 border-b z-20"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          <div className="min-w-0 flex items-center gap-2.5">
            <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
              {session.format.toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-extrabold truncate">{volumeTitle || session.title}</div>
              <div className="ef-mono text-[10.5px] opacity-70 truncate">
                {chapterTitle || 'LOADING'} · CH {chapterIdx + 1}/{Math.max(1, toc.length)} · {overallPct}%
              </div>
            </div>
          </div>
          {/* Exact top-right button order: + 书签 -> 书签 -> 检索 -> 目录 -> ⚙ 设置 -> × */}
          <div className="flex items-center gap-1.5 shrink-0">
            <Button size="sm" variant="outline" title="添加当前页书签" onClick={() => void addCurrentBookmark()}>
              + 书签
            </Button>
            <Button
              size="sm"
              variant={drawerTab === 'bookmarks' ? 'accent' : 'outline'}
              onClick={() => toggleDrawer('bookmarks')}
            >
              书签{bookmarks.length > 0 ? ` (${bookmarks.length})` : ''}
            </Button>
            <Button
              size="sm"
              variant={drawerTab === 'search' ? 'accent' : 'outline'}
              onClick={() => toggleDrawer('search')}
            >
              检索
            </Button>
            <Button
              size="sm"
              variant={drawerTab === 'toc' ? 'accent' : 'outline'}
              onClick={() => toggleDrawer('toc')}
            >
              目录
            </Button>
            <Button size="sm" variant={styleOpen ? 'accent' : 'outline'} onClick={toggleStyle}>
              ⚙ 设置
            </Button>
            <CloseRedButton onClick={onClose} />
          </div>
        </div>
      )}

      {/* Main Content Stage */}
      {loading ? (
        <div className="flex-1 grid place-items-center ef-mono text-[12px] opacity-70">LOADING CHAPTER...</div>
      ) : viewMode === 'paginated' && !verticalMode ? (
        <div
          ref={paginatedStageRef}
          onClick={e => handleStageTap(e.clientX)}
          onTouchStart={onPaginatedTouchStart}
          onTouchMove={onPaginatedTouchMove}
          onTouchEnd={onPaginatedTouchEnd}
          className="flex-1 min-h-0 w-full flex flex-col justify-center overflow-hidden relative"
          style={{ padding: `18px ${Math.min(marginPx, Math.floor(winWidth * 0.22))}px 14px` }}
        >
          <div
            ref={pageFrameRef}
            className="flex-1 min-h-0 w-full overflow-hidden relative mx-auto transition-[max-width] duration-150"
            style={{ maxWidth: effectiveMaxWidth }}
          >
            <div
              ref={pageContentRef}
              onLoadCapture={measurePaginated}
              style={{
                height: `${vpSize.h}px`,
                columnWidth: `${colWidth}px`,
                columnGap: `${colGap}px`,
                columnFill: 'auto',
                fontSize: `${fontSize}px`,
                lineHeight,
                textAlign: justify ? 'justify' : 'left',
                transform: `translateX(${dragX - subPage * (vpSize.w + colGap)}px)`,
                transition: dragX !== 0 ? 'none' : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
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
          onScroll={onScroll}
          onClick={e => handleStageTap(e.clientX)}
          className={`flex-1 min-h-0 py-6 sm:py-10 ${
            verticalMode ? 'overflow-x-auto overflow-y-hidden ef-ebook-vertical' : 'overflow-y-auto overflow-x-hidden'
          }`}
          style={{
            paddingLeft: verticalMode ? '24px' : `${Math.min(marginPx, Math.floor(winWidth * 0.22))}px`,
            paddingRight: verticalMode ? '24px' : `${Math.min(marginPx, Math.floor(winWidth * 0.22))}px`,
          }}
        >
          <div
            className="mx-auto transition-[max-width] duration-150"
            style={{
              maxWidth: verticalMode ? 'none' : effectiveMaxWidth,
              height: verticalMode ? '100%' : 'auto',
              fontSize: `${fontSize}px`,
              lineHeight,
              textAlign: justify ? 'justify' : 'left',
            }}
          >
            <div dangerouslySetInnerHTML={{ __html: htmlContent }} />
            {!verticalMode && (
              <div
                onClick={e => e.stopPropagation()}
                className="mt-12 pt-6 border-t flex items-center justify-between gap-3 flex-wrap"
                style={{ borderColor: pal.border }}
              >
                <Button variant="outline" disabled={chapterIdx <= 0 && activeVolIndex <= 0} onClick={goPrev}>
                  ← 上一章
                </Button>
                <span className="ef-mono text-[11px] opacity-65">
                  CH {chapterIdx + 1} / {Math.max(1, toc.length)}
                </span>
                <Button variant="accent" disabled={chapterIdx + 1 >= toc.length && !hasNextVolume} onClick={goNext}>
                  {chapterIdx + 1 >= toc.length && hasNextVolume ? '下一卷 →' : '下一章 →'}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bottom Progress & Navigation Bar (Clean bottom-left, square industrial progress bar) */}
      {chromeVisible && (
        <div
          onClick={e => e.stopPropagation()}
          className="shrink-0 px-3 sm:px-5 py-2 border-t flex flex-col gap-2 z-20"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          {(isPaginatedBar || toc.length > 1) && (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-extrabold text-[#f3c704] min-w-[74px] tabular-nums">
                {isPaginatedBar ? `P${barCurrent + 1} / ${subTotalPages}` : `CH ${barCurrent + 1} / ${toc.length}`}
              </span>
              {/* Flat Square Endfield Progress Bar (Zero Round Dot!) */}
              <div
                ref={progBarRef}
                role="slider"
                tabIndex={0}
                aria-label="阅读进度"
                aria-valuemin={1}
                aria-valuemax={barMax + 1}
                aria-valuenow={barCurrent + 1}
                onPointerDown={e => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setScrubVal(calcBarIdx(e.clientX));
                }}
                onPointerMove={e => {
                  if (scrubVal === null) return;
                  setScrubVal(calcBarIdx(e.clientX));
                }}
                onPointerUp={e => {
                  if (scrubVal === null) return;
                  const target = calcBarIdx(e.clientX);
                  setScrubVal(null);
                  commitBarIdx(target);
                }}
                onPointerCancel={() => setScrubVal(null)}
                onLostPointerCapture={() => setScrubVal(null)}
                className="flex-1 h-[10px] border cursor-pointer touch-none overflow-hidden"
                style={{
                  background: pal.isDark ? '#0e1014' : 'rgba(20,22,26,0.12)',
                  borderColor: pal.border,
                }}
              >
                <div className="h-full bg-[#f3c704] pointer-events-none" style={{ width: `${barPct}%` }} />
              </div>
              <span className="ef-mono text-[11px] opacity-70 tabular-nums">{overallPct}%</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="outline" onClick={goPrev}>
              ← 上一页/章
            </Button>
            <Button size="sm" variant="accent" onClick={goNext}>
              下一页/章 →
            </Button>
          </div>
        </div>
      )}

      {/* Top-Right Settings Popover (ALL layout, column, vertical mode, theme, 6 fonts, line height, para gap, margin) */}
      {styleOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[54px] right-3 sm:right-5 z-30 w-[350px] max-w-[92vw] max-h-[calc(100dvh-130px)] overflow-y-auto border border-[#f3c704] p-4 shadow-2xl flex flex-col gap-3"
          style={{ background: pal.barBg, color: pal.fg }}
        >
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">SETTINGS // 排版与主题</span>
            <button
              type="button"
              onClick={() => setStyleOpen(false)}
              className="bg-transparent border-0 cursor-pointer font-bold text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold">阅读模式</span>
            <OptionGroup<EbookViewMode>
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: 'paginated', label: '分页翻阅' },
                { value: 'scroll', label: '连续滚动' },
              ]}
            />
          </div>

          {viewMode === 'paginated' && !verticalMode && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-bold">分栏排布</span>
              <OptionGroup<EbookCols>
                value={colsMode}
                onChange={setColsMode}
                options={[
                  { value: 'single', label: '单栏' },
                  { value: 'double', label: '双栏' },
                ]}
              />
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-bold">竖排模式</span>
            <Switch checked={verticalMode} onCheckedChange={setVerticalMode} />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">纸张背景主题</span>
            <div className="grid grid-cols-4 gap-1.5">
              {(Object.keys(THEME_STYLE) as PaperTheme[]).map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setPaperTheme(t)}
                  className="py-1.5 text-[11.5px] font-bold border cursor-pointer"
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

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold opacity-80">字体选择</span>
            <OptionGroup<EbookFont> value={fontFamily} onChange={setFontFamily} options={FONT_OPTIONS} />
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>字号 ({fontSize}PX)</span>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="outline" onClick={() => setFontSize(n => Math.max(13, n - 1))}>
                A-
              </Button>
              <Button size="sm" variant="outline" onClick={() => setFontSize(n => Math.min(32, n + 1))}>
                A+
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>行距 ({lineHeight.toFixed(2)})</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setLineHeight(n => Math.max(1.3, Number((n - 0.1).toFixed(2))))}
              >
                -
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setLineHeight(n => Math.min(2.6, Number((n + 0.1).toFixed(2))))}
              >
                +
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>段距 ({paraGap.toFixed(2)}EM)</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setParaGap(n => Math.max(0.2, Number((n - 0.15).toFixed(2))))}
              >
                -
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setParaGap(n => Math.min(2.2, Number((n + 0.15).toFixed(2))))}
              >
                +
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>页边距</span>
            <OptionGroup<number> value={marginPx} onChange={setMarginPx} options={MARGIN_OPTIONS} />
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>两端对齐</span>
            <Switch checked={justify} onCheckedChange={setJustify} />
          </div>
        </div>
      )}

      {/* Mutually Exclusive Side Drawer: TOC / Bookmarks / In-Book Search */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[52px] right-0 bottom-0 z-30 w-[320px] max-w-[88vw] border-l flex flex-col shadow-2xl"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          <div className="px-3.5 py-2.5 border-b flex items-center justify-between" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704] tracking-[0.06em]">
              {drawerTab === 'toc' ? 'TOC // 目录与分卷' : drawerTab === 'bookmarks' ? 'BOOKMARKS // 书签' : 'SEARCH // 全文检索'}
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              className="bg-transparent border-0 cursor-pointer font-bold text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          {drawerTab === 'toc' && (
            <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
              {session.volumes && session.volumes.length > 1 && (
                <div className="shrink-0 mb-2 pb-2 border-b" style={{ borderColor: pal.border }}>
                  <div className="ef-mono text-[10px] font-bold opacity-65 px-2 py-1">
                    VOLUMES // 分卷切换 ({session.volumes.length})
                  </div>
                  <div className="max-h-[180px] overflow-y-auto flex flex-col gap-1">
                    {session.volumes.map((v, vi) => {
                      const isCurVol = v.id === activeVolId;
                      return (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => {
                            setActiveVolId(v.id);
                            setChapterIdx(0);
                            setSubPage(0);
                          }}
                          className={`shrink-0 min-h-[34px] w-full text-left px-2.5 py-1.5 text-[12px] font-bold border cursor-pointer truncate ${
                            isCurVol
                              ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                              : 'bg-transparent border-transparent hover:border-[#f3c704]'
                          }`}
                          style={isCurVol ? undefined : { color: pal.fg }}
                        >
                          {String(vi + 1).padStart(2, '0')} · {v.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {toc.map(item => {
                const cur = item.index === chapterIdx;
                return (
                  <button
                    key={item.index}
                    type="button"
                    onClick={() => {
                      setChapterIdx(item.index);
                      setSubPage(0);
                      setDrawerTab(null);
                    }}
                    className={`shrink-0 min-h-[36px] w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
                      cur
                        ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                        : 'bg-transparent border-transparent hover:border-[#f3c704]'
                    }`}
                    style={cur ? undefined : { color: pal.fg }}
                  >
                    {String(item.index + 1).padStart(2, '0')} · {item.title}
                  </button>
                );
              })}
            </div>
          )}

          {drawerTab === 'bookmarks' && (
            <div className="flex-1 overflow-y-auto p-2.5 flex flex-col gap-2">
              <Button size="sm" variant="accent" onClick={() => void addCurrentBookmark()}>
                + 添加当前位置书签
              </Button>
              {bookmarks.length === 0 ? (
                <div className="py-8 text-center text-[12px] opacity-65">暂无书签，点击上方按钮收藏当前阅读位置。</div>
              ) : (
                bookmarks.map(bm => (
                  <div
                    key={bm.id}
                    className="shrink-0 p-2.5 border flex items-center justify-between gap-2"
                    style={{ borderColor: pal.border }}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (bm.chapter_id && session.volumes) setActiveVolId(bm.chapter_id);
                        pendingInitialPctRef.current = bm.scroll_pct || 0;
                        setChapterIdx(bm.chapter_index);
                        setSubPage(bm.page_index || 0);
                        setDrawerTab(null);
                      }}
                      className="flex-1 min-w-0 text-left bg-transparent border-0 p-0 cursor-pointer"
                      style={{ color: pal.fg }}
                    >
                      <div className="text-[12.5px] font-bold truncate">{bm.label || bm.chapter_title}</div>
                      <div className="ef-mono text-[10px] opacity-65">
                        CH {bm.chapter_index + 1} · {Math.round(bm.scroll_pct)}%
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!session.bookId) return;
                        await api.deleteBookmark(session.bookId, bm.id);
                        setBookmarks(prev => prev.filter(x => x.id !== bm.id));
                      }}
                      className="bg-transparent border-0 text-[var(--danger)] text-[11px] font-bold cursor-pointer shrink-0"
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {drawerTab === 'search' && (
            <div className="flex-1 overflow-y-auto p-2.5 flex flex-col gap-2.5">
              <form
                onSubmit={e => {
                  e.preventDefault();
                  void runInBookSearch();
                }}
                className="flex gap-1.5"
              >
                <input
                  type="text"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                  placeholder="输入正文关键词..."
                  className="flex-1 min-w-0 px-2.5 py-1.5 border text-[12.5px] bg-transparent outline-none"
                  style={{ borderColor: pal.border, color: pal.fg }}
                />
                <Button type="submit" size="sm" variant="accent" disabled={searching}>
                  {searching ? '...' : '检索'}
                </Button>
              </form>
              {searchHits.map((h, i) => (
                <button
                  key={`${h.chapter_index}-${i}`}
                  type="button"
                  onClick={() => {
                    setChapterIdx(h.chapter_index);
                    setSubPage(0);
                    setDrawerTab(null);
                  }}
                  className="shrink-0 w-full text-left p-2.5 border bg-transparent cursor-pointer hover:border-[#f3c704]"
                  style={{ borderColor: pal.border, color: pal.fg }}
                >
                  <div className="ef-mono text-[10.5px] font-bold text-[#f3c704] truncate">
                    CH {h.chapter_index + 1} · {h.chapter_title}
                  </div>
                  <div className="text-[12px] opacity-85 line-clamp-2 mt-0.5">{h.snippet}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
