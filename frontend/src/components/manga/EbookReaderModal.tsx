import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

type EbookTheme = 'light' | 'sepia' | 'slate' | 'dark';
type EbookFont = 'sans' | 'serif' | 'kai';
type EbookCols = 'single' | 'double';

interface EbookReaderModalProps {
  session: ReaderSession | null;
  settings: Partial<AppSettings>;
  onSettingsUpdated?: (next: Partial<AppSettings>) => void;
  onClose: () => void;
  onProgressSaved?: () => void;
}

const THEME_STYLE: Record<EbookTheme, { bg: string; fg: string; barBg: string; border: string; label: string }> = {
  light: { bg: '#ffffff', fg: '#191b20', barBg: '#f3f4f6', border: 'rgba(25,27,32,0.15)', label: '象牙白' },
  sepia: { bg: '#f4ecd8', fg: '#3b2f1e', barBg: '#eae0c8', border: 'rgba(59,47,30,0.18)', label: '暖纸' },
  slate: { bg: '#272b34', fg: '#dde1e9', barBg: '#1f222a', border: 'rgba(255,255,255,0.14)', label: '柔和灰' },
  dark: { bg: '#13151a', fg: '#d6dae3', barBg: '#1b1e25', border: 'rgba(255,255,255,0.14)', label: '暗夜' },
};

const FONT_STACK: Record<EbookFont, string> = {
  sans: '"PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif',
  serif: '"Songti SC", "Noto Serif CJK SC", "STSong", "SimSun", Georgia, serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "Noto Serif CJK SC", serif',
};

export function EbookReaderModal({
  session,
  settings,
  onSettingsUpdated,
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

  // Chrome & Drawers
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'toc' | 'bookmarks' | 'search'>(null);
  const [styleOpen, setStyleOpen] = useState(false);

  // Apple Books style reading preferences (persisted per-book & per-category!)
  const [viewMode, setViewMode] = useState<EbookViewMode>('paginated');
  const [colsMode, setColsMode] = useState<EbookCols>('single');
  const [verticalMode, setVerticalMode] = useState(false);
  const [ebookTheme, setEbookTheme] = useState<EbookTheme>('dark');
  const [fontFamily, setFontFamily] = useState<EbookFont>('sans');
  const [fontSize, setFontSize] = useState(18);
  const [lineHeight, setLineHeight] = useState(1.85);
  const [marginPx, setMarginPx] = useState(40);
  const [justify, setJustify] = useState(true);

  // Pagination state (true multi-column Apple Books pagination)
  const [subPage, setSubPage] = useState(0);
  const [subTotalPages, setSubTotalPages] = useState(1);
  const [scrollPct, setScrollPct] = useState(0);
  const [vpSize, setVpSize] = useState({ w: 800, h: 600 });

  // Bookmarks & Search
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<{ chapter_index: number; chapter_title: string; snippet: string }[]>([]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const pageFrameRef = useRef<HTMLDivElement>(null);
  const pageContentRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const prefLoadedRef = useRef(false);
  const pendingInitialPctRef = useRef(0);

  const catKey = useMemo(() => {
    if (!session) return 'ebook:default';
    return `ebook:${session.lang || 'ZH'}:${session.category || 'general'}`;
  }, [session]);

  const activeVolIndex = useMemo(() => {
    if (!session?.volumes || !activeVolId) return -1;
    return session.volumes.findIndex(v => v.id === activeVolId);
  }, [session?.volumes, activeVolId]);

  const hasNextVolume = Boolean(
    session?.volumes && activeVolIndex >= 0 && activeVolIndex + 1 < session.volumes.length,
  );

  // Persist reading mode & typography memory per-book + per-category
  const persistReaderPref = useCallback(
    (patch: Record<string, unknown>) => {
      if (!session?.bookId || !prefLoadedRef.current) return;
      void api.saveBookPrefs(session.bookId, patch).catch(() => {});
      const nextCatDefaults = {
        ...(settings.category_reader_defaults || {}),
        [catKey]: {
          ...((settings.category_reader_defaults || {})[catKey] || {}),
          ...patch,
        },
      };
      void api
        .updatePrefs({ category_reader_defaults: nextCatDefaults })
        .then(r => onSettingsUpdated?.(r.settings))
        .catch(() => {});
    },
    [session?.bookId, catKey, settings.category_reader_defaults, onSettingsUpdated],
  );

  // Initialize session + load per-book memory & bookmarks
  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    prefLoadedRef.current = false;
    setActiveVolId(session.volumeChapterId || 0);
    setChapterIdx(session.chapterIndex || 0);
    pendingInitialPctRef.current = session.initialScrollPct || 0;
    setDrawerTab(null);
    setStyleOpen(false);
    setChromeVisible(true);
    setSearchHits([]);
    setSearchQ('');

    const catDef = ((settings.category_reader_defaults || {})[catKey] || {}) as Record<string, unknown>;
    const applyPrefs = (p: Record<string, unknown>) => {
      const vm = (p.viewMode || catDef.viewMode || settings.default_ebook_mode || 'paginated') as EbookViewMode;
      setViewMode(vm === 'scroll' ? 'scroll' : 'paginated');
      setColsMode((p.colsMode || catDef.colsMode || 'single') === 'double' ? 'double' : 'single');
      setVerticalMode(Boolean(p.verticalMode ?? catDef.verticalMode ?? false));
      const th = (p.ebookTheme || catDef.ebookTheme || (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')) as EbookTheme;
      setEbookTheme(th in THEME_STYLE ? th : 'dark');
      const ff = (p.fontFamily || catDef.fontFamily || 'sans') as EbookFont;
      setFontFamily(ff in FONT_STACK ? ff : 'sans');
      setFontSize(Number(p.fontSize || catDef.fontSize || 18));
      setLineHeight(Number(p.lineHeight || catDef.lineHeight || 1.85));
      setMarginPx(Number(p.marginPx || catDef.marginPx || 40));
      setJustify(p.justify !== undefined ? Boolean(p.justify) : true);
    };

    void Promise.all([
      api.getBookPrefs(session.bookId).catch(() => ({ prefs: {} })),
      api.listBookmarks(session.bookId).catch(() => ({ items: [] })),
    ]).then(([pRes, bRes]) => {
      if (cancelled) return;
      applyPrefs(pRes.prefs || {});
      setBookmarks(bRes.items || []);
      prefLoadedRef.current = true;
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

  // Measure paginated viewport & compute total pages whenever layout/typography changes
  const measurePaginated = useCallback(() => {
    const frame = pageFrameRef.current;
    const content = pageContentRef.current;
    if (!frame || !content || viewMode !== 'paginated' || verticalMode) return;
    const fw = Math.max(260, frame.clientWidth);
    const fh = Math.max(240, frame.clientHeight);
    setVpSize(prev => (prev.w === fw && prev.h === fh ? prev : { w: fw, h: fh }));
    requestAnimationFrame(() => {
      if (!pageFrameRef.current || !pageContentRef.current) return;
      const stride = pageFrameRef.current.clientWidth;
      const totalW = pageContentRef.current.scrollWidth;
      const pages = Math.max(1, Math.round(totalW / Math.max(1, stride)));
      setSubTotalPages(pages);
      if (pendingInitialPctRef.current > 2) {
        const target = Math.min(pages - 1, Math.round((pendingInitialPctRef.current / 100) * (pages - 1)));
        setSubPage(target);
        pendingInitialPctRef.current = 0;
      } else {
        setSubPage(p => Math.min(p, pages - 1));
      }
    });
  }, [viewMode, verticalMode]);

  useEffect(() => {
    if (!active || viewMode !== 'paginated' || verticalMode) return;
    measurePaginated();
    const onResize = () => measurePaginated();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [active, viewMode, verticalMode, htmlContent, fontSize, lineHeight, marginPx, colsMode, fontFamily, justify, measurePaginated]);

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
  }, [viewMode, verticalMode, subPage, subTotalPages, chapterIdx, toc.length, hasNextVolume, session?.volumes, activeVolIndex, toast]);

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

  // Keyboard shortcuts
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.activeElement?.tagName === 'INPUT') return;
      if (e.key === 'Escape') {
        if (drawerTab) setDrawerTab(null);
        else if (styleOpen) setStyleOpen(false);
        else onClose();
      } else if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        if (verticalMode) goPrev();
        else goNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (verticalMode) goNext();
        else goPrev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, drawerTab, styleOpen, verticalMode, onClose, goNext, goPrev]);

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
  const pal = THEME_STYLE[ebookTheme];
  const isDouble = colsMode === 'double' && vpSize.w >= 960 && viewMode === 'paginated' && !verticalMode;
  const colGap = isDouble ? 56 : Math.max(24, marginPx);
  const colWidth = isDouble ? Math.floor((vpSize.w - colGap) / 2) : vpSize.w;

  const handleStageTap = (clientX: number) => {
    const w = window.innerWidth;
    if (clientX < 28 || clientX > w - 28) return;
    if (styleOpen) {
      setStyleOpen(false);
      return;
    }
    if (viewMode === 'paginated' && !verticalMode) {
      const rel = clientX / w;
      if (rel < 0.28) {
        goPrev();
        return;
      }
      if (rel > 0.72) {
        goNext();
        return;
      }
    }
    setChromeVisible(v => !v);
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

  const overallPct = toc.length > 0 ? Math.min(100, Math.round(((chapterIdx + scrollPct / 100) / toc.length) * 100)) : 0;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[300] flex flex-col select-text"
      style={{ background: pal.bg, color: pal.fg, fontFamily: FONT_STACK[fontFamily] }}
    >
      {/* Top Bar (Apple Books minimalist floating header) */}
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
          <div className="flex items-center gap-1.5 shrink-0">
            <Button size="sm" variant={drawerTab === 'toc' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'toc' ? null : 'toc'))}>
              目录
            </Button>
            <Button size="sm" variant={drawerTab === 'bookmarks' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'bookmarks' ? null : 'bookmarks'))}>
              书签 ({bookmarks.length})
            </Button>
            <Button size="sm" variant={drawerTab === 'search' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'search' ? null : 'search'))}>
              检索
            </Button>
            <Button size="sm" variant="outline" title="添加当前页书签" onClick={() => void addCurrentBookmark()}>
              + 书签
            </Button>
            <Button size="sm" variant={styleOpen ? 'accent' : 'outline'} onClick={() => setStyleOpen(v => !v)}>
              Aa 排版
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
          onClick={e => handleStageTap(e.clientX)}
          className="flex-1 min-h-0 w-full flex flex-col justify-center overflow-hidden relative"
          style={{ padding: `20px ${Math.max(16, marginPx)}px 16px` }}
        >
          <div ref={pageFrameRef} className="flex-1 min-h-0 w-full overflow-hidden relative mx-auto" style={{ maxWidth: isDouble ? '1240px' : '780px' }}>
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
                transform: `translateX(-${subPage * (vpSize.w + colGap)}px)`,
                transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <div dangerouslySetInnerHTML={{ __html: htmlContent }} />
            </div>
          </div>
          {/* Subtle Apple Books page footer */}
          <div className="shrink-0 pt-2 flex items-center justify-between ef-mono text-[10.5px] opacity-55 max-w-[1240px] w-full mx-auto">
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
          className={`flex-1 min-h-0 px-4 sm:px-8 py-6 sm:py-10 ${
            verticalMode ? 'overflow-x-auto overflow-y-hidden ef-ebook-vertical' : 'overflow-y-auto overflow-x-hidden'
          }`}
        >
          <div
            className="mx-auto"
            style={{
              maxWidth: verticalMode ? 'none' : `${Math.max(540, 960 - marginPx * 2)}px`,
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

      {/* Bottom Progress & Navigation Bar */}
      {chromeVisible && (
        <div
          onClick={e => e.stopPropagation()}
          className="shrink-0 px-3 sm:px-5 py-2 border-t flex flex-col gap-2 z-20"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          {viewMode === 'paginated' && !verticalMode && subTotalPages > 1 ? (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-bold text-[#f3c704] min-w-[68px]">
                P{subPage + 1} / {subTotalPages}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(0, subTotalPages - 1)}
                value={subPage}
                onChange={e => setSubPage(Number(e.target.value))}
                className="flex-1 accent-[#f3c704] cursor-pointer"
              />
              <span className="ef-mono text-[11px] opacity-70">{overallPct}%</span>
            </div>
          ) : toc.length > 1 ? (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-bold text-[#f3c704] min-w-[78px]">
                CH {chapterIdx + 1} / {toc.length}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(0, toc.length - 1)}
                value={chapterIdx}
                onChange={e => {
                  setChapterIdx(Number(e.target.value));
                  setSubPage(0);
                }}
                className="flex-1 accent-[#f3c704] cursor-pointer"
              />
              <span className="ef-mono text-[11px] opacity-70">{overallPct}%</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <OptionGroup<EbookViewMode>
                value={viewMode}
                onChange={v => {
                  setViewMode(v);
                  persistReaderPref({ viewMode: v });
                }}
                options={[
                  { value: 'paginated', label: '分页翻页' },
                  { value: 'scroll', label: '连续滚动' },
                ]}
              />
              {viewMode === 'paginated' && !verticalMode && (
                <OptionGroup<EbookCols>
                  value={colsMode}
                  onChange={v => {
                    setColsMode(v);
                    persistReaderPref({ colsMode: v });
                  }}
                  options={[
                    { value: 'single', label: '单栏' },
                    { value: 'double', label: '双栏' },
                  ]}
                />
              )}
              <Button
                size="sm"
                variant={verticalMode ? 'accent' : 'outline'}
                onClick={() => {
                  const next = !verticalMode;
                  setVerticalMode(next);
                  persistReaderPref({ verticalMode: next });
                }}
              >
                {verticalMode ? '竖排 ON' : '横排'}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={goPrev}>
                ← 上一页/章
              </Button>
              <Button size="sm" variant="accent" onClick={goNext}>
                下一页/章 →
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Apple Books Typography & Appearance Floating Sheet */}
      {styleOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[54px] right-3 sm:right-5 z-30 w-[330px] max-w-[92vw] border p-4 shadow-2xl flex flex-col gap-3"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          <div className="flex items-center justify-between border-b pb-2" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em]">APPEARANCE // 排版与主题（单书记忆）</span>
            <button
              type="button"
              onClick={() => setStyleOpen(false)}
              className="bg-transparent border-0 cursor-pointer font-bold text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="ef-mono text-[10.5px] opacity-70">THEME // 纸张主题</span>
            <div className="grid grid-cols-4 gap-1.5">
              {(Object.keys(THEME_STYLE) as EbookTheme[]).map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    setEbookTheme(t);
                    persistReaderPref({ ebookTheme: t });
                  }}
                  className="py-2 text-[11.5px] font-bold border cursor-pointer"
                  style={{
                    background: THEME_STYLE[t].bg,
                    color: THEME_STYLE[t].fg,
                    borderColor: ebookTheme === t ? '#f3c704' : THEME_STYLE[t].border,
                    boxShadow: ebookTheme === t ? 'inset 0 0 0 1px #f3c704' : undefined,
                  }}
                >
                  {THEME_STYLE[t].label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="ef-mono text-[10.5px] opacity-70">FONT // 字体族</span>
            <OptionGroup<EbookFont>
              value={fontFamily}
              onChange={v => {
                setFontFamily(v);
                persistReaderPref({ fontFamily: v });
              }}
              options={[
                { value: 'sans', label: '无衬线黑体' },
                { value: 'serif', label: '宋体明朝' },
                { value: 'kai', label: '楷体' },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-2 ef-mono text-[11px]">
            <span>字号 ({fontSize}PX)</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.max(13, fontSize - 1);
                  setFontSize(n);
                  persistReaderPref({ fontSize: n });
                }}
              >
                A-
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.min(30, fontSize + 1);
                  setFontSize(n);
                  persistReaderPref({ fontSize: n });
                }}
              >
                A+
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 ef-mono text-[11px]">
            <span>行距 ({lineHeight.toFixed(2)})</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.max(1.35, Number((lineHeight - 0.1).toFixed(2)));
                  setLineHeight(n);
                  persistReaderPref({ lineHeight: n });
                }}
              >
                -
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.min(2.5, Number((lineHeight + 0.1).toFixed(2)));
                  setLineHeight(n);
                  persistReaderPref({ lineHeight: n });
                }}
              >
                +
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 ef-mono text-[11px]">
            <span>页边距 ({marginPx}PX)</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.max(16, marginPx - 12);
                  setMarginPx(n);
                  persistReaderPref({ marginPx: n });
                }}
              >
                窄
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const n = Math.min(120, marginPx + 12);
                  setMarginPx(n);
                  persistReaderPref({ marginPx: n });
                }}
              >
                宽
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
            <span>两端对齐</span>
            <Switch
              checked={justify}
              onCheckedChange={v => {
                setJustify(v);
                persistReaderPref({ justify: v });
              }}
            />
          </div>
        </div>
      )}

      {/* Side Drawer: TOC / Bookmarks / In-Book Search */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[52px] right-0 bottom-0 z-30 w-[320px] max-w-[88vw] border-l flex flex-col shadow-2xl"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          <div className="px-3.5 py-2.5 border-b flex items-center justify-between" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em]">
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
                <div className="mb-2 pb-2 border-b" style={{ borderColor: pal.border }}>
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
                          className={`w-full text-left px-2.5 py-1.5 text-[12px] font-bold border cursor-pointer truncate ${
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
                    className={`w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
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
                  <div key={bm.id} className="p-2.5 border flex items-center justify-between gap-2" style={{ borderColor: pal.border }}>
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
                      className="bg-transparent border-0 text-[var(--danger)] text-[11px] font-bold cursor-pointer"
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
                  className="w-full text-left p-2.5 border bg-transparent cursor-pointer hover:border-[#f3c704]"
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
