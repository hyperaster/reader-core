import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type AppSettings,
  type ImageReaderMode,
  type ReaderSession,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, CloseRedButton, OptionGroup, Switch, useToast } from '../endfield';

type ScaleMode = 'fit_screen' | 'fit_width' | 'fit_height' | 'original';
type BgTone = 'black' | 'gray' | 'white';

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
}

const BG_MAP: Record<BgTone, { bg: string; label: string }> = {
  black: { bg: '#0b0d11', label: '纯黑' },
  gray: { bg: '#1e2129', label: '深灰' },
  white: { bg: '#f1f3f6', label: '纯白' },
};

const MODE_LABELS: { value: ImageReaderMode; label: string }[] = [
  { value: 'rtl', label: 'RTL 日漫' },
  { value: 'ltr', label: 'LTR 单页' },
  { value: 'rtl_spread', label: 'RTL 双页' },
  { value: 'ltr_spread', label: 'LTR 双页' },
  { value: 'webtoon', label: '条漫无缝' },
  { value: 'webtoon_gap', label: '条漫带间距' },
];

export function MangaReaderModal({
  session,
  settings,
  onSettingsUpdated,
  onClose,
  onProgressSaved,
}: MangaReaderModalProps) {
  const { toast } = useToast();
  const active = Boolean(session && session.mode === 'image');
  useScrollLock(active);

  const [chapterIdx, setChapterIdx] = useState(0);
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [pageIdx, setPageIdx] = useState(0);
  const [loading, setLoading] = useState(false);

  // Suwayomi-grade per-book & per-category remembered settings
  const [mode, setMode] = useState<ImageReaderMode>('rtl');
  const [scaleMode, setScaleMode] = useState<ScaleMode>('fit_screen');
  const [offsetFirstPage, setOffsetFirstPage] = useState(true);
  const [webtoonPadding, setWebtoonPadding] = useState(0);
  const [bgTone, setBgTone] = useState<BgTone>('black');
  const [webp, setWebp] = useState(true);
  const [zoom, setZoom] = useState(100);

  // UI Chrome & Drawers
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'chapters' | 'pages'>(null);
  const [optsOpen, setOptsOpen] = useState(false);
  const [widePages, setWidePages] = useState<Record<number, boolean>>({});
  const [failedPages, setFailedPages] = useState<Record<number, number>>({});

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const prefLoadedRef = useRef(false);

  const isWebtoon = mode === 'webtoon' || mode === 'webtoon_gap';
  const isSpread = mode === 'rtl_spread' || mode === 'ltr_spread';
  const isRtl = mode === 'rtl' || mode === 'rtl_spread';

  const catKey = useMemo(() => {
    if (!session) return 'image:manga';
    if (session.format.toLowerCase() === 'pdf') return 'image:pdf';
    return `image:${session.category || 'manga'}`;
  }, [session]);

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

  const persistReaderPref = useCallback(
    (patch: Record<string, unknown>) => {
      if (!prefLoadedRef.current) return;
      if (session?.sourceType === 'local' && session.bookId) {
        void api.saveBookPrefs(session.bookId, patch).catch(() => {});
      }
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
    [session, catKey, settings.category_reader_defaults, onSettingsUpdated],
  );

  // Initialize session & load per-book + category memory
  useEffect(() => {
    if (!active || !session) return;
    let cancelled = false;
    prefLoadedRef.current = false;
    setChapterIdx(session.chapterIndex || 0);
    setPageIdx(session.initialPage || 0);
    setZoom(100);
    setChromeVisible(true);
    setDrawerTab(null);
    setOptsOpen(false);
    setWidePages({});
    setFailedPages({});

    const catDef = ((settings.category_reader_defaults || {})[catKey] || {}) as Record<string, unknown>;
    const fallbackMode: ImageReaderMode =
      session.format.toLowerCase() === 'pdf'
        ? 'ltr'
        : (settings.default_reader_mode as ImageReaderMode) || 'rtl';

    const applyPrefs = (p: Record<string, unknown>) => {
      const m = (p.mode || catDef.mode || fallbackMode) as ImageReaderMode;
      setMode(MODE_LABELS.some(x => x.value === m) ? m : fallbackMode);
      const sm = (p.scaleMode || catDef.scaleMode || (session.format.toLowerCase() === 'pdf' ? 'fit_width' : 'fit_screen')) as ScaleMode;
      setScaleMode(sm);
      setOffsetFirstPage(p.offsetFirstPage !== undefined ? Boolean(p.offsetFirstPage) : Boolean(catDef.offsetFirstPage ?? true));
      setWebtoonPadding(Number(p.webtoonPadding ?? catDef.webtoonPadding ?? 0));
      const bg = (p.bgTone || catDef.bgTone || 'black') as BgTone;
      setBgTone(bg in BG_MAP ? bg : 'black');
      setWebp(p.webp !== undefined ? Boolean(p.webp) : Boolean(catDef.webp ?? settings.webp_transcode ?? true));
    };

    if (session.sourceType === 'local' && session.bookId) {
      void api
        .getBookPrefs(session.bookId)
        .then(res => {
          if (cancelled) return;
          applyPrefs(res.prefs || {});
          prefLoadedRef.current = true;
        })
        .catch(() => {
          if (cancelled) return;
          applyPrefs({});
          prefLoadedRef.current = true;
        });
    } else {
      applyPrefs({});
      prefLoadedRef.current = true;
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session]);

  // Load chapter pages
  useEffect(() => {
    if (!active || !session) return;
    let cancelled = false;
    setLoading(true);
    setPages([]);
    setWidePages({});
    setFailedPages({});

    const run = async () => {
      try {
        if (session.sourceType === 'local') {
          const ch = session.chapters?.[chapterIdx];
          if (!ch) return;
          const res = await api.chapterPages(ch.id);
          if (!cancelled) {
            setPages(res.pages);
            setPageIdx(prev => Math.max(0, Math.min(prev, Math.max(0, res.pages.length - 1))));
          }
        } else if (session.cloudSourceId) {
          const ch = session.cloudChapters?.[chapterIdx];
          if (!ch) return;
          const res = await api.sourcePages(session.cloudSourceId, ch.remote_chapter_id);
          if (!cancelled) {
            setPages(res.pages.map(p => ({ index: p.index, url: p.url })));
            setPageIdx(0);
          }
        }
      } catch (e) {
        if (!cancelled) toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session, chapterIdx]);

  const pageUrl = useCallback(
    (entry: PageEntry) => {
      const retry = failedPages[entry.index] || 0;
      const base = session?.sourceType === 'local' && webp ? `${entry.url}?webp=1` : entry.url;
      if (retry > 0) {
        return `${base}${base.includes('?') ? '&' : '?'}r=${retry}`;
      }
      return base;
    },
    [session, webp, failedPages],
  );

  // Silent +4 page preload
  useEffect(() => {
    if (!active || pages.length === 0) return;
    for (let offset = 1; offset <= 4; offset++) {
      const target = pages[pageIdx + offset];
      if (!target) break;
      const img = new Image();
      img.src = pageUrl(target);
    }
  }, [active, pages, pageIdx, pageUrl]);

  // Debounced reading progress sync for local books
  useEffect(() => {
    if (!active || !session || session.sourceType !== 'local' || !session.bookId || pages.length === 0) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    const ch = session.chapters?.[chapterIdx];
    saveTimerRef.current = window.setTimeout(() => {
      const pct = pages.length > 0 ? Math.round(((pageIdx + 1) / pages.length) * 100) : 0;
      const isLastCh = chapterIdx >= chapterCount - 1;
      void api
        .saveProgress({
          book_id: session.bookId,
          chapter_id: ch?.id || 0,
          chapter_index: chapterIdx,
          chapter_title: currentChapterTitle,
          page_index: pageIdx,
          total_pages: pages.length,
          scroll_pct: pct,
          status: isLastCh && pageIdx >= pages.length - 1 ? 'completed' : 'reading',
        })
        .then(() => onProgressSaved?.())
        .catch(() => {});
    }, 600);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [active, session, chapterIdx, pageIdx, pages.length, chapterCount, currentChapterTitle, onProgressSaved]);

  // Spread helper respecting Cover Offset & Wide-Page detection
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

  const stepForward = useCallback(() => {
    if (pages.length === 0) return;
    const step = hasSpreadPartner(pageIdx) ? 2 : 1;
    if (pageIdx + step < pages.length) {
      setPageIdx(pageIdx + step);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    } else if (chapterIdx + 1 < chapterCount) {
      setChapterIdx(c => c + 1);
      setPageIdx(0);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    } else {
      toast('已读至最后一页');
    }
  }, [pages.length, hasSpreadPartner, pageIdx, chapterIdx, chapterCount, toast]);

  const stepBackward = useCallback(() => {
    if (pages.length === 0) return;
    let step = 1;
    if (isSpread && pageIdx >= 2) {
      const prevPairStart = pageIdx - 2;
      if (!(offsetFirstPage && prevPairStart === 0) && !widePages[prevPairStart] && !widePages[prevPairStart + 1]) {
        step = 2;
      }
    }
    if (pageIdx - step >= 0) {
      setPageIdx(pageIdx - step);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    } else if (chapterIdx > 0) {
      setChapterIdx(c => c - 1);
      setPageIdx(0);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    }
  }, [pages.length, isSpread, offsetFirstPage, widePages, pageIdx, chapterIdx]);

  // Non-passive Ctrl+Wheel zoom listener (Guidelines §03.5)
  useEffect(() => {
    const el = stageRef.current;
    if (!active || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom(z => Math.max(50, Math.min(260, z + (e.deltaY < 0 ? 12 : -12))));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [active]);

  // Suwayomi keyboard shortcuts
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawerTab) setDrawerTab(null);
        else if (optsOpen) setOptsOpen(false);
        else onClose();
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        if (!document.fullscreenElement) {
          void rootRef.current?.requestFullscreen?.().catch(() => {});
        } else {
          void document.exitFullscreen?.().catch(() => {});
        }
        return;
      }
      if (e.key === 'm' || e.key === 'M') {
        const curI = MODE_LABELS.findIndex(x => x.value === mode);
        const nextM = MODE_LABELS[(curI + 1) % MODE_LABELS.length].value;
        setMode(nextM);
        persistReaderPref({ mode: nextM });
        toast(`切换阅读模式：${MODE_LABELS[(curI + 1) % MODE_LABELS.length].label}`);
        return;
      }
      if (e.key === 'o' || e.key === 'O') {
        if (isSpread) {
          const next = !offsetFirstPage;
          setOffsetFirstPage(next);
          persistReaderPref({ offsetFirstPage: next });
          toast(next ? '双页封面偏移：开启' : '双页封面偏移：关闭');
        }
        return;
      }
      if (isWebtoon) return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        if (isRtl) stepBackward();
        else stepForward();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (isRtl) stepForward();
        else stepBackward();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, mode, isWebtoon, isSpread, isRtl, offsetFirstPage, drawerTab, optsOpen, onClose, stepForward, stepBackward, persistReaderPref, toast]);

  const handleWebtoonScroll = () => {
    if (!isWebtoon || !stageRef.current || pages.length === 0) return;
    const el = stageRef.current;
    const ratio = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
    const est = Math.min(pages.length - 1, Math.max(0, Math.round(ratio * (pages.length - 1))));
    if (est !== pageIdx) setPageIdx(est);
  };

  if (!active || !session) return null;

  const spreadSecond = hasSpreadPartner(pageIdx) ? pages[pageIdx + 1] : null;
  const imgScaleClass = (() => {
    if (scaleMode === 'fit_width') return spreadSecond ? 'w-[49vw] h-auto' : 'w-[96vw] max-w-[1200px] h-auto';
    if (scaleMode === 'fit_height') return 'h-[94vh] w-auto max-w-none';
    if (scaleMode === 'original') return 'w-auto h-auto max-w-none';
    return spreadSecond ? 'max-h-[92vh] max-w-[48vw] object-contain' : 'max-h-[92vh] max-w-[96vw] object-contain';
  })();

  const handleTapZone = (clientX: number) => {
    const w = window.innerWidth;
    if (clientX < 28 || clientX > w - 28) return;
    if (optsOpen) {
      setOptsOpen(false);
      return;
    }
    if (isWebtoon) {
      setChromeVisible(v => !v);
      return;
    }
    const rel = clientX / w;
    if (rel < 0.3) {
      if (isRtl) stepForward();
      else stepBackward();
    } else if (rel > 0.7) {
      if (isRtl) stepBackward();
      else stepForward();
    } else {
      setChromeVisible(v => !v);
    }
  };

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[300] text-[#eef0f4] flex flex-col select-none"
      style={{ background: BG_MAP[bgTone].bg }}
    >
      {/* Top Floating Tactical Bar */}
      {chromeVisible && (
        <div className="absolute top-0 left-0 right-0 z-20 bg-[rgba(18,20,25,0.92)] backdrop-blur-md border-b border-white/15 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-3">
          <div className="min-w-0 flex items-center gap-2.5">
            <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
              {session.format === 'dir' ? 'IMG' : session.format.toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-extrabold truncate">{session.title}</div>
              <div className="ef-mono text-[10.5px] text-white/65 truncate">
                {currentChapterTitle} · {pages.length > 0 ? `P${pageIdx + 1} / ${pages.length}` : 'LOADING'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button size="sm" variant={drawerTab === 'chapters' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'chapters' ? null : 'chapters'))}>
              章节 ({chapterCount})
            </Button>
            <Button size="sm" variant={drawerTab === 'pages' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'pages' ? null : 'pages'))}>
              页码
            </Button>
            <Button size="sm" variant={optsOpen ? 'accent' : 'outline'} onClick={() => setOptsOpen(v => !v)}>
              ⚙ 阅读设置
            </Button>
            <CloseRedButton onClick={onClose} />
          </div>
        </div>
      )}

      {/* Main Viewport Stage */}
      <div
        ref={stageRef}
        onScroll={handleWebtoonScroll}
        onClick={e => handleTapZone(e.clientX)}
        onDoubleClick={e => {
          e.stopPropagation();
          setZoom(z => (z > 105 ? 100 : 165));
        }}
        className="flex-1 w-full h-full overflow-y-auto overflow-x-auto"
      >
        {loading ? (
          <div className="h-full grid place-items-center ef-mono text-[12px] text-white/70">LOADING PAGES...</div>
        ) : pages.length === 0 ? (
          <div className="h-full grid place-items-center text-[13px] text-white/60">当前章节暂无图像页</div>
        ) : isWebtoon ? (
          <div
            className={`mx-auto flex flex-col items-center py-14 ${mode === 'webtoon_gap' ? 'gap-3' : 'gap-0'}`}
            style={{
              width: `min(100%, ${Math.round(((100 - webtoonPadding * 2) * zoom) / 100)}%)`,
              maxWidth: `${Math.round((960 * zoom) / 100)}px`,
            }}
          >
            {pages.map(p => (
              <div key={p.index} className="w-full relative">
                {failedPages[p.index] === -1 ? (
                  <div className="py-12 bg-[#161920] border border-white/15 flex flex-col items-center gap-2">
                    <span className="ef-mono text-[11px] text-white/60">P{p.index + 1} 加载失败</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={e => {
                        e.stopPropagation();
                        setFailedPages(prev => ({ ...prev, [p.index]: Date.now() }));
                      }}
                    >
                      ↻ 重新加载
                    </Button>
                  </div>
                ) : (
                  <img
                    src={pageUrl(p)}
                    alt={`P${p.index + 1}`}
                    loading="lazy"
                    onError={() => setFailedPages(prev => ({ ...prev, [p.index]: -1 }))}
                    className="w-full h-auto block bg-[#151820]"
                  />
                )}
              </div>
            ))}
            {/* Chapter Transition Card (Suwayomi style) */}
            <div
              onClick={e => e.stopPropagation()}
              className="mt-8 mb-6 w-full p-5 bg-[rgba(24,26,31,0.9)] border border-white/15 flex flex-col items-center gap-3 text-center"
            >
              <div className="ef-mono text-[10.5px] text-white/60">CHAPTER COMPLETE // 已读完当前章节</div>
              <div className="text-[14px] font-extrabold text-white">{currentChapterTitle}</div>
              <div className="flex items-center gap-3">
                {chapterIdx > 0 && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setChapterIdx(c => c - 1);
                      setPageIdx(0);
                      if (stageRef.current) stageRef.current.scrollTop = 0;
                    }}
                  >
                    ← 上一话
                  </Button>
                )}
                {chapterIdx + 1 < chapterCount && (
                  <Button
                    variant="accent"
                    onClick={() => {
                      setChapterIdx(c => c + 1);
                      setPageIdx(0);
                      if (stageRef.current) stageRef.current.scrollTop = 0;
                    }}
                  >
                    下一话 →
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-full w-full flex items-center justify-center p-2 sm:p-4">
            <div
              className={`flex items-center justify-center gap-1 ${isRtl ? 'flex-row-reverse' : 'flex-row'}`}
              style={{ transform: zoom === 100 ? undefined : `scale(${zoom / 100})`, transformOrigin: 'center center' }}
            >
              {pages[pageIdx] &&
                (failedPages[pageIdx] === -1 ? (
                  <div className="p-10 bg-[#161920] border border-white/15 flex flex-col items-center gap-2">
                    <span className="ef-mono text-[11px] text-white/60">P{pageIdx + 1} 加载失败</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={e => {
                        e.stopPropagation();
                        setFailedPages(prev => ({ ...prev, [pageIdx]: Date.now() }));
                      }}
                    >
                      ↻ 重新加载
                    </Button>
                  </div>
                ) : (
                  <img
                    src={pageUrl(pages[pageIdx])}
                    alt={`P${pageIdx + 1}`}
                    onError={() => setFailedPages(prev => ({ ...prev, [pageIdx]: -1 }))}
                    onLoad={e => {
                      const im = e.currentTarget;
                      const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                      setWidePages(prev => (prev[pageIdx] === isWide ? prev : { ...prev, [pageIdx]: isWide }));
                    }}
                    className={imgScaleClass}
                  />
                ))}
              {spreadSecond && (
                <img
                  src={pageUrl(spreadSecond)}
                  alt={`P${spreadSecond.index + 1}`}
                  onError={() => setFailedPages(prev => ({ ...prev, [spreadSecond.index]: -1 }))}
                  onLoad={e => {
                    const im = e.currentTarget;
                    const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                    setWidePages(prev =>
                      prev[spreadSecond.index] === isWide ? prev : { ...prev, [spreadSecond.index]: isWide },
                    );
                  }}
                  className={imgScaleClass}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Floating Control Bar (Direction-aware Suwayomi slider) */}
      {chromeVisible && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute bottom-0 left-0 right-0 z-20 bg-[rgba(18,20,25,0.92)] backdrop-blur-md border-t border-white/15 px-3 sm:px-5 py-2.5 flex flex-col gap-2"
        >
          {pages.length > 1 && (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-bold text-[#f3c704] min-w-[66px]">
                {spreadSecond ? `${pageIdx + 1}-${spreadSecond.index + 1}` : pageIdx + 1} / {pages.length}
              </span>
              <input
                type="range"
                dir={isRtl ? 'rtl' : 'ltr'}
                min={0}
                max={Math.max(0, pages.length - 1)}
                value={pageIdx}
                onChange={e => {
                  const v = Number(e.target.value);
                  setPageIdx(v);
                  if (isWebtoon && stageRef.current) {
                    const el = stageRef.current;
                    el.scrollTop = (v / Math.max(1, pages.length - 1)) * (el.scrollHeight - el.clientHeight);
                  }
                }}
                className="flex-1 accent-[#f3c704] cursor-pointer"
              />
              <span className="ef-mono text-[10.5px] text-white/60 shrink-0">{isRtl ? 'RTL ◀' : '▶ LTR'}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <OptionGroup<ImageReaderMode>
              value={mode}
              onChange={v => {
                setMode(v);
                persistReaderPref({ mode: v });
              }}
              options={MODE_LABELS}
            />
            <div className="flex items-center gap-1.5 flex-wrap">
              <Button size="sm" variant="outline" onClick={() => setZoom(z => Math.max(50, z - 15))}>
                -
              </Button>
              <span className="ef-mono text-[11px] min-w-[40px] text-center">{zoom}%</span>
              <Button size="sm" variant="outline" onClick={() => setZoom(z => Math.min(260, z + 15))}>
                +
              </Button>
              <Button size="sm" variant="outline" onClick={() => setZoom(100)}>
                100%
              </Button>
              {!isWebtoon && (
                <>
                  <Button size="sm" variant="default" onClick={stepBackward}>
                    上一页
                  </Button>
                  <Button size="sm" variant="accent" onClick={stepForward}>
                    下一页
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Suwayomi Reader Settings Popover */}
      {optsOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[54px] right-3 sm:right-5 z-30 w-[330px] max-w-[92vw] bg-[#161920] border border-white/20 p-4 shadow-2xl flex flex-col gap-3"
        >
          <div className="flex items-center justify-between border-b border-white/15 pb-2">
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[#f3c704]">
              READER // 图像阅读设置（单作记忆）
            </span>
            <button
              type="button"
              onClick={() => setOptsOpen(false)}
              className="bg-transparent border-0 text-white/70 hover:text-white cursor-pointer font-bold"
            >
              ✕
            </button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="ef-mono text-[10.5px] text-white/60">SCALE // 缩放适配方式</span>
            <OptionGroup<ScaleMode>
              value={scaleMode}
              onChange={v => {
                setScaleMode(v);
                setZoom(100);
                persistReaderPref({ scaleMode: v });
              }}
              options={[
                { value: 'fit_screen', label: '适应屏幕' },
                { value: 'fit_width', label: '适应宽度' },
                { value: 'fit_height', label: '适应高度' },
                { value: 'original', label: '原始尺寸' },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="ef-mono text-[10.5px] text-white/60">BACKGROUND // 阅读背景</span>
            <OptionGroup<BgTone>
              value={bgTone}
              onChange={v => {
                setBgTone(v);
                persistReaderPref({ bgTone: v });
              }}
              options={[
                { value: 'black', label: '纯黑' },
                { value: 'gray', label: '深灰' },
                { value: 'white', label: '纯白' },
              ]}
            />
          </div>

          {isSpread && (
            <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
              <div>
                <div>双页封面偏移 (OFFSET)</div>
                <div className="text-[11px] font-normal text-white/55">第 1 页封面独立展示，对齐后续跨页</div>
              </div>
              <Switch
                checked={offsetFirstPage}
                onCheckedChange={v => {
                  setOffsetFirstPage(v);
                  persistReaderPref({ offsetFirstPage: v });
                }}
              />
            </div>
          )}

          {isWebtoon && (
            <div className="flex flex-col gap-1">
              <div className="flex justify-between ef-mono text-[11px]">
                <span>条漫侧边留白</span>
                <span>{webtoonPadding}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={30}
                step={5}
                value={webtoonPadding}
                onChange={e => {
                  const v = Number(e.target.value);
                  setWebtoonPadding(v);
                  persistReaderPref({ webtoonPadding: v });
                }}
                className="accent-[#f3c704] cursor-pointer"
              />
            </div>
          )}

          {session.sourceType === 'local' && (
            <div className="flex items-center justify-between gap-2 text-[12px] font-bold">
              <div>
                <div>WEBP 省流转码</div>
                <div className="text-[11px] font-normal text-white/55">关闭后直出原始未压缩漫页</div>
              </div>
              <Switch
                checked={webp}
                onCheckedChange={v => {
                  setWebp(v);
                  persistReaderPref({ webp: v });
                }}
              />
            </div>
          )}

          <div className="ef-mono text-[10px] text-white/50 pt-1 border-t border-white/10">
            快捷键：←/→ 翻页 · F 全屏 · M 切模式 · O 封面偏移 · 双击缩放
          </div>
        </div>
      )}

      {/* Side Drawer: Chapters / Quick Page Grid */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[52px] right-0 bottom-0 z-30 w-[300px] max-w-[85vw] bg-[#16181e] border-l border-white/20 flex flex-col"
        >
          <div className="px-3.5 py-2.5 border-b border-white/15 flex items-center justify-between">
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[#f3c704]">
              {drawerTab === 'chapters' ? 'CHAPTERS // 章节分卷' : `PAGES // 页码快跳 (${pages.length})`}
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              className="text-white/70 hover:text-white bg-transparent border-0 cursor-pointer text-[13px] font-bold"
            >
              ✕
            </button>
          </div>
          {drawerTab === 'chapters' ? (
            <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
              {Array.from({ length: chapterCount }).map((_, idx) => {
                const title =
                  session.sourceType === 'local'
                    ? session.chapters?.[idx]?.title
                    : session.cloudChapters?.[idx]?.title;
                const isCur = idx === chapterIdx;
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setChapterIdx(idx);
                      setPageIdx(0);
                      setDrawerTab(null);
                      if (stageRef.current) stageRef.current.scrollTop = 0;
                    }}
                    className={`w-full text-left px-3 py-2 text-[12.5px] font-bold border cursor-pointer truncate ${
                      isCur
                        ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                        : 'bg-[#1e2129] text-white/85 border-white/10 hover:border-[#f3c704]'
                    }`}
                  >
                    {String(idx + 1).padStart(2, '0')} · {title || `第 ${idx + 1} 话`}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-2.5 grid grid-cols-4 gap-1.5 content-start">
              {pages.map(p => (
                <button
                  key={p.index}
                  type="button"
                  onClick={() => {
                    setPageIdx(p.index);
                    if (isWebtoon && stageRef.current) {
                      const el = stageRef.current;
                      el.scrollTop = (p.index / Math.max(1, pages.length - 1)) * (el.scrollHeight - el.clientHeight);
                    }
                    setDrawerTab(null);
                  }}
                  className={`py-2 ef-mono text-[11px] font-bold border cursor-pointer ${
                    p.index === pageIdx
                      ? 'bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                      : 'bg-[#1e2129] text-white/80 border-white/10 hover:border-[#f3c704]'
                  }`}
                >
                  P{p.index + 1}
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
