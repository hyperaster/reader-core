import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type ReaderSession } from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, CloseRedButton, OptionGroup, useToast } from '../endfield';

type ImageMode = 'webtoon' | 'rtl' | 'ltr' | 'spread';

interface PageEntry {
  index: number;
  url: string;
  name?: string;
}

interface MangaReaderModalProps {
  session: ReaderSession | null;
  defaultMode?: ImageMode;
  defaultWebp?: boolean;
  onClose: () => void;
  onProgressSaved?: () => void;
}

export function MangaReaderModal({
  session,
  defaultMode = 'webtoon',
  defaultWebp = true,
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
  const [mode, setMode] = useState<ImageMode>(defaultMode);
  const [webp, setWebp] = useState(defaultWebp);
  const [zoom, setZoom] = useState(100);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [widePages, setWidePages] = useState<Record<number, boolean>>({});

  const stageRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);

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

  // Reset when session opens
  useEffect(() => {
    if (!active || !session) return;
    setChapterIdx(session.chapterIndex || 0);
    setPageIdx(session.initialPage || 0);
    setMode(defaultMode);
    setWebp(defaultWebp);
    setZoom(100);
    setChromeVisible(true);
    setDrawerOpen(false);
    setWidePages({});
  }, [active, session, defaultMode, defaultWebp]);

  // Load pages when chapter changes
  useEffect(() => {
    if (!active || !session) return;
    let cancelled = false;
    setLoading(true);
    setPages([]);
    setWidePages({});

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
      if (session?.sourceType !== 'local') return entry.url;
      return webp ? `${entry.url}?webp=1` : entry.url;
    },
    [session, webp],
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

  // Debounced progress sync for local books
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

  // Spread step helper (auto single-page for wide double-spreads)
  const stepForward = useCallback(() => {
    if (pages.length === 0) return;
    const step = mode === 'spread' && !widePages[pageIdx] && !widePages[pageIdx + 1] ? 2 : 1;
    if (pageIdx + step < pages.length) {
      setPageIdx(pageIdx + step);
    } else if (chapterIdx + 1 < chapterCount) {
      setChapterIdx(c => c + 1);
      setPageIdx(0);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    } else {
      toast('已读至最后一页');
    }
  }, [pages.length, mode, widePages, pageIdx, chapterIdx, chapterCount, toast]);

  const stepBackward = useCallback(() => {
    if (pages.length === 0) return;
    const step = mode === 'spread' && pageIdx >= 2 && !widePages[pageIdx - 1] && !widePages[pageIdx - 2] ? 2 : 1;
    if (pageIdx - step >= 0) {
      setPageIdx(pageIdx - step);
    } else if (chapterIdx > 0) {
      setChapterIdx(c => c - 1);
      setPageIdx(0);
      if (stageRef.current) stageRef.current.scrollTop = 0;
    }
  }, [pages.length, mode, widePages, pageIdx, chapterIdx]);

  // Non-passive Ctrl+Wheel zoom listener (React synthetic onWheel is passive!)
  useEffect(() => {
    const el = stageRef.current;
    if (!active || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setZoom(z => Math.max(50, Math.min(250, z + (e.deltaY < 0 ? 12 : -12))));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [active]);

  // Keyboard shortcuts
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawerOpen) setDrawerOpen(false);
        else onClose();
        return;
      }
      if (mode === 'webtoon') return;
      if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        if (mode === 'rtl') stepBackward();
        else stepForward();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (mode === 'rtl') stepForward();
        else stepBackward();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, mode, drawerOpen, onClose, stepForward, stepBackward]);

  // Track visible page in webtoon scroll mode
  const handleWebtoonScroll = () => {
    if (mode !== 'webtoon' || !stageRef.current || pages.length === 0) return;
    const el = stageRef.current;
    const ratio = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
    const est = Math.min(pages.length - 1, Math.max(0, Math.round(ratio * (pages.length - 1))));
    if (est !== pageIdx) setPageIdx(est);
  };

  if (!active || !session) return null;

  const spreadSecond =
    mode === 'spread' &&
    pageIdx + 1 < pages.length &&
    !widePages[pageIdx] &&
    !widePages[pageIdx + 1]
      ? pages[pageIdx + 1]
      : null;

  const handleTapZone = (clientX: number) => {
    const w = window.innerWidth;
    // 28px mobile edge-gesture safe zone so browser back swipe is never hijacked
    if (clientX < 28 || clientX > w - 28) return;
    if (mode === 'webtoon') {
      setChromeVisible(v => !v);
      return;
    }
    const rel = clientX / w;
    if (rel < 0.3) {
      if (mode === 'rtl') stepForward();
      else stepBackward();
    } else if (rel > 0.7) {
      if (mode === 'rtl') stepBackward();
      else stepForward();
    } else {
      setChromeVisible(v => !v);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[300] bg-[#0e1014] text-[#eef0f4] flex flex-col select-none"
    >
      {/* Top Floating Tactical Bar */}
      {chromeVisible && (
        <div className="absolute top-0 left-0 right-0 z-20 bg-[rgba(18,20,25,0.92)] backdrop-blur-md border-b border-white/15 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-3">
          <div className="min-w-0 flex items-center gap-2.5">
            <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
              {session.format.toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-[13.5px] font-extrabold truncate">{session.title}</div>
              <div className="ef-mono text-[10.5px] text-white/65 truncate">
                {currentChapterTitle} · {pages.length > 0 ? `${pageIdx + 1} / ${pages.length}` : '加载中'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button size="sm" variant="outline" onClick={() => setDrawerOpen(v => !v)}>
              目录 ({chapterCount})
            </Button>
            {session.sourceType === 'local' && (
              <Button size="sm" variant={webp ? 'accent' : 'outline'} onClick={() => setWebp(w => !w)}>
                {webp ? 'WebP 省流' : '原图'}
              </Button>
            )}
            <CloseRedButton onClick={onClose} />
          </div>
        </div>
      )}

      {/* Main Viewport Stage */}
      <div
        ref={stageRef}
        onScroll={handleWebtoonScroll}
        onClick={e => handleTapZone(e.clientX)}
        className="flex-1 w-full h-full overflow-y-auto overflow-x-auto bg-[#0e1014]"
      >
        {loading ? (
          <div className="h-full grid place-items-center ef-mono text-[12px] text-white/70">
            LOADING PAGES...
          </div>
        ) : pages.length === 0 ? (
          <div className="h-full grid place-items-center text-[13px] text-white/60">当前章节暂无图像页</div>
        ) : mode === 'webtoon' ? (
          <div
            className="mx-auto flex flex-col items-center py-14"
            style={{ width: `min(100%, ${Math.round((860 * zoom) / 100)}px)` }}
          >
            {pages.map(p => (
              <img
                key={p.index}
                src={pageUrl(p)}
                alt={`P${p.index + 1}`}
                loading="lazy"
                className="w-full h-auto block bg-[#151820]"
              />
            ))}
            <div className="py-8 flex items-center gap-3">
              {chapterIdx > 0 && (
                <Button
                  variant="outline"
                  onClick={e => {
                    e.stopPropagation();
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
                  onClick={e => {
                    e.stopPropagation();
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
        ) : (
          <div className="min-h-full w-full flex items-center justify-center p-2 sm:p-4">
            <div
              className={`flex items-center justify-center gap-1 ${mode === 'rtl' || mode === 'spread' ? 'flex-row-reverse' : 'flex-row'}`}
              style={{ transform: `scale(${zoom / 100})`, transformOrigin: 'center center' }}
            >
              {pages[pageIdx] && (
                <img
                  src={pageUrl(pages[pageIdx])}
                  alt={`P${pageIdx + 1}`}
                  onLoad={e => {
                    const im = e.currentTarget;
                    const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                    setWidePages(prev => (prev[pageIdx] === isWide ? prev : { ...prev, [pageIdx]: isWide }));
                  }}
                  className="max-h-[92vh] max-w-[96vw] object-contain"
                />
              )}
              {spreadSecond && (
                <img
                  src={pageUrl(spreadSecond)}
                  alt={`P${spreadSecond.index + 1}`}
                  onLoad={e => {
                    const im = e.currentTarget;
                    const isWide = im.naturalWidth > im.naturalHeight * 1.15;
                    setWidePages(prev =>
                      prev[spreadSecond.index] === isWide ? prev : { ...prev, [spreadSecond.index]: isWide },
                    );
                  }}
                  className="max-h-[92vh] max-w-[48vw] object-contain"
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Floating Control Bar */}
      {chromeVisible && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute bottom-0 left-0 right-0 z-20 bg-[rgba(18,20,25,0.92)] backdrop-blur-md border-t border-white/15 px-3 sm:px-5 py-2.5 flex flex-col gap-2"
        >
          {pages.length > 1 && (
            <div className="flex items-center gap-3">
              <span className="ef-mono text-[11px] font-bold text-[#f3c704] min-w-[54px]">
                {pageIdx + 1} / {pages.length}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(0, pages.length - 1)}
                value={pageIdx}
                onChange={e => {
                  const v = Number(e.target.value);
                  setPageIdx(v);
                  if (mode === 'webtoon' && stageRef.current) {
                    const el = stageRef.current;
                    el.scrollTop = (v / Math.max(1, pages.length - 1)) * (el.scrollHeight - el.clientHeight);
                  }
                }}
                className="flex-1 accent-[#f3c704] cursor-pointer"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <OptionGroup<ImageMode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'webtoon', label: '条漫' },
                { value: 'rtl', label: 'RTL 日漫' },
                { value: 'ltr', label: 'LTR 单页' },
                { value: 'spread', label: '双页跨页' },
              ]}
            />
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setZoom(z => Math.max(50, z - 15))}>
                -
              </Button>
              <span className="ef-mono text-[11px] min-w-[42px] text-center">{zoom}%</span>
              <Button size="sm" variant="outline" onClick={() => setZoom(z => Math.min(250, z + 15))}>
                +
              </Button>
              <Button size="sm" variant="outline" onClick={() => setZoom(100)}>
                重置
              </Button>
              {mode !== 'webtoon' && (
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

      {/* Chapter Drawer */}
      {drawerOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[52px] right-0 bottom-0 z-30 w-[280px] max-w-[85vw] bg-[#16181e] border-l border-white/20 flex flex-col"
        >
          <div className="px-3.5 py-2.5 border-b border-white/15 flex items-center justify-between">
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[#f3c704]">
              CHAPTERS // 章节目录
            </span>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              className="text-white/70 hover:text-white bg-transparent border-0 cursor-pointer text-[13px] font-bold"
            >
              ✕
            </button>
          </div>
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
                    setDrawerOpen(false);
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
        </div>
      )}
    </div>,
    document.body,
  );
}
