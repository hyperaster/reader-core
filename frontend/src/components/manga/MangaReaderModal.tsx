import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type AppSettings,
  type ImageReaderDir,
  type ImageReaderMode,
  type ReaderSession,
  type TranscodeFormat,
  type TranscodeMode,
  type TranscodeQuality,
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
  { value: 'single', label: '单页翻阅' },
  { value: 'spread', label: '双页对开' },
  { value: 'webtoon', label: '纵向连续' },
  { value: 'webtoon_gap', label: '纵向留白' },
];

function isCellularNetwork(): boolean {
  const nav = navigator as Navigator & { connection?: { type?: string; effectiveType?: string; saveData?: boolean } };
  const conn = nav.connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  if (conn.type === 'cellular') return true;
  return conn.effectiveType === '2g' || conn.effectiveType === '3g' || conn.effectiveType === 'slow-2g';
}

function resolveInitialMode(settings: Partial<AppSettings>, session: ReaderSession): ImageReaderMode {
  if (session.format.toLowerCase() === 'pdf') return 'single';
  const raw = String(settings.default_reader_mode || 'single');
  if (raw === 'spread' || raw === 'rtl_spread' || raw === 'ltr_spread') return 'spread';
  if (raw === 'webtoon' || raw === 'webtoon_gap') return raw;
  return 'single';
}

function resolveInitialDir(settings: Partial<AppSettings>, session: ReaderSession): ImageReaderDir {
  if (session.format.toLowerCase() === 'pdf') return 'ltr';
  if (settings.default_reader_dir === 'ltr' || settings.default_reader_dir === 'rtl') {
    return settings.default_reader_dir;
  }
  const raw = String(settings.default_reader_mode || '');
  if (raw === 'ltr' || raw === 'ltr_spread') return 'ltr';
  return 'rtl';
}

function shouldTranscodeByDefault(settings: Partial<AppSettings>): boolean {
  const strategy = (settings.transcode_mode || (settings.webp_transcode === false ? 'off' : 'always')) as TranscodeMode;
  if (strategy === 'off') return false;
  if (strategy === 'cellular') return isCellularNetwork();
  return true;
}

export function MangaReaderModal({
  session,
  settings,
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

  // Active reader state initialized strictly from global default settings (no per-book memory)
  const [mode, setMode] = useState<ImageReaderMode>('single');
  const [readDir, setReadDir] = useState<ImageReaderDir>('rtl');
  const [scaleMode, setScaleMode] = useState<ScaleMode>('fit_screen');
  const [offsetFirstPage, setOffsetFirstPage] = useState(true);
  const [webtoonPadding, setWebtoonPadding] = useState(0);
  const [bgTone, setBgTone] = useState<BgTone>('black');
  const [transcodeOn, setTranscodeOn] = useState(true);
  const [zoom, setZoom] = useState(100);

  // Page turn slide animation & mobile touch drag state
  const [turnAnim, setTurnAnim] = useState<'' | 'next' | 'prev'>('');
  const [turnSeq, setTurnSeq] = useState(0);
  const [dragX, setDragX] = useState(0);

  // UI Chrome & Drawers
  const [chromeVisible, setChromeVisible] = useState(true);
  const [drawerTab, setDrawerTab] = useState<null | 'chapters' | 'pages'>(null);
  const [optsOpen, setOptsOpen] = useState(false);
  const [widePages, setWidePages] = useState<Record<number, boolean>>({});
  const [failedPages, setFailedPages] = useState<Record<number, number>>({});

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const touchRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startTime: number;
    lockedAxis: '' | 'x' | 'y';
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, startTime: 0, lockedAxis: '', moved: false });
  const suppressNextClickRef = useRef(false);

  const isWebtoon = mode === 'webtoon' || mode === 'webtoon_gap';
  const isSpread = mode === 'spread';
  const isRtl = readDir === 'rtl';

  const tcFormat = (settings.transcode_format || 'webp') as TranscodeFormat;
  const tcQuality = (settings.transcode_quality || 'standard') as TranscodeQuality;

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

  // Initialize session purely from global default settings
  useEffect(() => {
    if (!active || !session) return;
    setChapterIdx(session.chapterIndex || 0);
    setPageIdx(session.initialPage || 0);
    setMode(resolveInitialMode(settings, session));
    setReadDir(resolveInitialDir(settings, session));
    setScaleMode(session.format.toLowerCase() === 'pdf' ? 'fit_width' : 'fit_screen');
    setOffsetFirstPage(true);
    setWebtoonPadding(0);
    setBgTone('black');
    setTranscodeOn(shouldTranscodeByDefault(settings));
    setZoom(100);
    setDragX(0);
    setTurnAnim('');
    setChromeVisible(true);
    setDrawerTab(null);
    setOptsOpen(false);
    setWidePages({});
    setFailedPages({});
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
            setPageIdx(prev => (chapterIdx === (session.chapterIndex || 0) ? Math.min(prev, Math.max(0, res.pages.length - 1)) : 0));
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
      let base = entry.url;
      if (session?.sourceType === 'local' && transcodeOn) {
        const sep = base.includes('?') ? '&' : '?';
        base = `${base}${sep}fmt=${tcFormat}&quality=${tcQuality}`;
      }
      if (retry > 0) {
        return `${base}${base.includes('?') ? '&' : '?'}r=${retry}`;
      }
      return base;
    },
    [session, transcodeOn, tcFormat, tcQuality, failedPages],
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

  // Debounced reading progress sync for BOTH local AND cloud sessions
  useEffect(() => {
    if (!active || !session || pages.length === 0) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    const isLastCh = chapterIdx >= chapterCount - 1;
    const isDone = isLastCh && pageIdx >= pages.length - 1;
    saveTimerRef.current = window.setTimeout(() => {
      if (session.sourceType === 'local' && session.bookId) {
        const ch = session.chapters?.[chapterIdx];
        const pct = Math.round(((pageIdx + 1) / pages.length) * 100);
        void api
          .saveProgress({
            source_type: 'local',
            book_id: session.bookId,
            chapter_id: ch?.id || 0,
            chapter_index: chapterIdx,
            chapter_title: currentChapterTitle,
            page_index: pageIdx,
            total_pages: pages.length,
            scroll_pct: pct,
            status: isDone ? 'completed' : 'reading',
          })
          .then(() => onProgressSaved?.())
          .catch(() => {});
      } else if (session.sourceType === 'cloud' && session.cloudSourceId && session.cloudRemoteId) {
        void api
          .saveProgress({
            source_type: 'cloud',
            cloud_source_id: session.cloudSourceId,
            cloud_remote_id: session.cloudRemoteId,
            title: session.title,
            cover_url: session.coverUrl || '',
            chapter_index: chapterIdx,
            chapter_title: currentChapterTitle,
            page_index: pageIdx,
            total_pages: pages.length,
            status: isDone ? 'completed' : 'reading',
          })
          .then(() => onProgressSaved?.())
          .catch(() => {});
      }
    }, 600);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [active, session, chapterIdx, pageIdx, pages.length, chapterCount, currentChapterTitle, onProgressSaved]);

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

  const stepForward = useCallback(
    (visualDir?: 'next' | 'prev') => {
      if (pages.length === 0) return;
      const step = hasSpreadPartner(pageIdx) ? 2 : 1;
      if (pageIdx + step < pages.length) {
        setTurnAnim(visualDir || (isRtl ? 'prev' : 'next'));
        setTurnSeq(s => s + 1);
        setPageIdx(pageIdx + step);
        if (stageRef.current) stageRef.current.scrollTop = 0;
      } else if (chapterIdx + 1 < chapterCount) {
        setTurnAnim(visualDir || (isRtl ? 'prev' : 'next'));
        setTurnSeq(s => s + 1);
        setChapterIdx(c => c + 1);
        setPageIdx(0);
        if (stageRef.current) stageRef.current.scrollTop = 0;
      } else {
        toast('已读至最后一页');
      }
    },
    [pages.length, hasSpreadPartner, pageIdx, chapterIdx, chapterCount, isRtl, toast],
  );

  const stepBackward = useCallback(
    (visualDir?: 'next' | 'prev') => {
      if (pages.length === 0) return;
      let step = 1;
      if (isSpread && pageIdx >= 2) {
        const prevPairStart = pageIdx - 2;
        if (!(offsetFirstPage && prevPairStart === 0) && !widePages[prevPairStart] && !widePages[prevPairStart + 1]) {
          step = 2;
        }
      }
      if (pageIdx - step >= 0) {
        setTurnAnim(visualDir || (isRtl ? 'next' : 'prev'));
        setTurnSeq(s => s + 1);
        setPageIdx(pageIdx - step);
        if (stageRef.current) stageRef.current.scrollTop = 0;
      } else if (chapterIdx > 0) {
        setTurnAnim(visualDir || (isRtl ? 'next' : 'prev'));
        setTurnSeq(s => s + 1);
        setChapterIdx(c => c - 1);
        setPageIdx(0);
        if (stageRef.current) stageRef.current.scrollTop = 0;
      }
    },
    [pages.length, isSpread, offsetFirstPage, widePages, pageIdx, chapterIdx, isRtl],
  );

  // Non-passive Ctrl+Wheel zoom listener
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

  // Bulletproof PC keyboard shortcuts (works reliably even when range slider / buttons had focus)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl &&
        ((activeEl.tagName === 'INPUT' && (activeEl as HTMLInputElement).type !== 'range') ||
          activeEl.tagName === 'TEXTAREA');
      if (isTextInput) return;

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
        const nextItem = MODE_LABELS[(curI + 1) % MODE_LABELS.length];
        setMode(nextItem.value);
        toast(`切换阅读模式：${nextItem.label}`);
        return;
      }
      if (e.key === 'o' || e.key === 'O') {
        if (isSpread) {
          setOffsetFirstPage(v => {
            toast(!v ? '双页封面偏移：开启' : '双页封面偏移：关闭');
            return !v;
          });
        }
        return;
      }
      if (isWebtoon) {
        if (e.key === 'ArrowRight' && chapterIdx + 1 < chapterCount) {
          e.preventDefault();
          setChapterIdx(c => c + 1);
          setPageIdx(0);
          if (stageRef.current) stageRef.current.scrollTop = 0;
        } else if (e.key === 'ArrowLeft' && chapterIdx > 0) {
          e.preventDefault();
          setChapterIdx(c => c - 1);
          setPageIdx(0);
          if (stageRef.current) stageRef.current.scrollTop = 0;
        }
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        if (activeEl?.tagName === 'INPUT' || activeEl?.tagName === 'BUTTON') activeEl.blur();
        if (e.key === 'ArrowRight' && isRtl) stepBackward('next');
        else stepForward('next');
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        if (activeEl?.tagName === 'INPUT' || activeEl?.tagName === 'BUTTON') activeEl.blur();
        if (e.key === 'ArrowLeft' && isRtl) stepForward('prev');
        else stepBackward('prev');
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [active, mode, isWebtoon, isSpread, isRtl, chapterIdx, chapterCount, drawerTab, optsOpen, onClose, stepForward, stepBackward, toast]);

  // Mobile Touch Swipe Handlers (with 28px edge safety zone, live follow drag & smooth page flip)
  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isWebtoon || zoom > 105 || e.touches.length !== 1) {
      touchRef.current.active = false;
      return;
    }
    const t = e.touches[0];
    const w = window.innerWidth;
    if (t.clientX < 28 || t.clientX > w - 28) {
      touchRef.current.active = false;
      return;
    }
    touchRef.current = {
      active: true,
      startX: t.clientX,
      startY: t.clientY,
      startTime: Date.now(),
      lockedAxis: '',
      moved: false,
    };
    setDragX(0);
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active || e.touches.length !== 1) {
      touchRef.current.active = false;
      setDragX(0);
      return;
    }
    const t = e.touches[0];
    const dx = t.clientX - touchRef.current.startX;
    const dy = t.clientY - touchRef.current.startY;
    if (!touchRef.current.lockedAxis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      touchRef.current.lockedAxis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
    }
    if (touchRef.current.lockedAxis === 'x') {
      touchRef.current.moved = true;
      setDragX(Math.max(-140, Math.min(140, dx * 0.65)));
    }
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!touchRef.current.active) return;
    const { startX, startTime, lockedAxis, moved } = touchRef.current;
    touchRef.current.active = false;
    setDragX(0);
    if (lockedAxis !== 'x' || !moved) return;
    const endX = e.changedTouches[0]?.clientX ?? startX;
    const dx = endX - startX;
    const dt = Math.max(1, Date.now() - startTime);
    const velocity = Math.abs(dx) / dt;
    if (Math.abs(dx) > 46 || velocity > 0.35) {
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 280);
      if (dx < 0) {
        // Swiped left -> reveal page on right
        if (isRtl) stepBackward('next');
        else stepForward('next');
      } else {
        // Swiped right -> reveal page on left
        if (isRtl) stepForward('prev');
        else stepBackward('prev');
      }
    }
  };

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
    if (suppressNextClickRef.current) return;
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
      if (isRtl) stepForward('prev');
      else stepBackward('prev');
    } else if (rel > 0.7) {
      if (isRtl) stepBackward('next');
      else stepForward('next');
    } else {
      setChromeVisible(v => !v);
    }
  };

  const pageAnimCls =
    dragX !== 0
      ? ''
      : turnAnim === 'next'
        ? 'mg-page-enter-next'
        : turnAnim === 'prev'
          ? 'mg-page-enter-prev'
          : '';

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
        <div className="absolute top-0 left-0 right-0 z-20 bg-[rgba(18,20,25,0.92)] backdrop-blur-md border-b border-white/15 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-2 sm:gap-3">
          <div className="min-w-0 flex items-center gap-2">
            <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
              {session.format === 'dir' ? 'IMG' : session.format.toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] sm:text-[13.5px] font-extrabold truncate">{session.title}</div>
              <div className="ef-mono text-[10px] sm:text-[10.5px] text-white/65 truncate">
                {currentChapterTitle} · {pages.length > 0 ? `P${pageIdx + 1} / ${pages.length}` : 'LOADING'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button size="sm" variant={drawerTab === 'chapters' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'chapters' ? null : 'chapters'))}>
              章节
            </Button>
            <Button size="sm" variant={drawerTab === 'pages' ? 'accent' : 'outline'} onClick={() => setDrawerTab(t => (t === 'pages' ? null : 'pages'))}>
              页码
            </Button>
            <Button size="sm" variant={optsOpen ? 'accent' : 'outline'} onClick={() => setOptsOpen(v => !v)}>
              ⚙ 设置
            </Button>
            <CloseRedButton onClick={onClose} />
          </div>
        </div>
      )}

      {/* Main Viewport Stage */}
      <div
        ref={stageRef}
        onScroll={handleWebtoonScroll}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onClick={e => handleTapZone(e.clientX)}
        onDoubleClick={e => {
          e.stopPropagation();
          setZoom(z => (z > 105 ? 100 : 165));
        }}
        className="flex-1 w-full h-full overflow-y-auto overflow-x-auto touch-pan-y"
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
          <div className="min-h-full w-full flex items-center justify-center p-2 sm:p-4 overflow-hidden">
            <div
              key={`${chapterIdx}-${pageIdx}-${turnSeq}`}
              className={`flex items-center justify-center gap-1 ${isRtl ? 'flex-row-reverse' : 'flex-row'} ${pageAnimCls}`}
              style={{
                transform: `${dragX !== 0 ? `translateX(${dragX}px) ` : ''}${zoom === 100 ? '' : `scale(${zoom / 100})`}`.trim() || undefined,
                transition: dragX !== 0 ? 'none' : 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
                transformOrigin: 'center center',
              }}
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
                    draggable={false}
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
                  draggable={false}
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

      {/* Bottom Floating Control Bar */}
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
                dir={isRtl && !isWebtoon ? 'rtl' : 'ltr'}
                min={0}
                max={Math.max(0, pages.length - 1)}
                value={pageIdx}
                onChange={e => {
                  const v = Number(e.target.value);
                  setTurnAnim('');
                  setPageIdx(v);
                  if (isWebtoon && stageRef.current) {
                    const el = stageRef.current;
                    el.scrollTop = (v / Math.max(1, pages.length - 1)) * (el.scrollHeight - el.clientHeight);
                  }
                }}
                className="flex-1 accent-[#f3c704] cursor-pointer"
              />
              <span className="ef-mono text-[10.5px] text-white/60 shrink-0">
                {isWebtoon ? 'SCROLL' : isRtl ? 'RTL ◀' : '▶ LTR'}
              </span>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <OptionGroup<ImageReaderMode>
                value={mode}
                onChange={v => {
                  setTurnAnim('');
                  setMode(v);
                }}
                options={MODE_LABELS}
              />
              {!isWebtoon && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setReadDir(d => (d === 'rtl' ? 'ltr' : 'rtl'))}
                  title="切换左右翻页方向"
                >
                  {isRtl ? '右开 ◀' : '左开 ▶'}
                </Button>
              )}
            </div>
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
              {session.sourceType === 'local' && (
                <Button
                  size="sm"
                  variant={transcodeOn ? 'accent' : 'outline'}
                  onClick={() => setTranscodeOn(v => !v)}
                >
                  {transcodeOn ? tcFormat.toUpperCase() : '原图'}
                </Button>
              )}
              {chapterCount > 1 && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={chapterIdx <= 0}
                    onClick={() => {
                      setChapterIdx(c => Math.max(0, c - 1));
                      setPageIdx(0);
                    }}
                  >
                    ← 上话
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={chapterIdx >= chapterCount - 1}
                    onClick={() => {
                      setChapterIdx(c => Math.min(chapterCount - 1, c + 1));
                      setPageIdx(0);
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

      {/* Reader Options Popover */}
      {optsOpen && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[58px] right-3 sm:right-5 z-30 w-[330px] max-w-[calc(100vw-24px)] bg-[#1d2027] border border-[#f3c704] shadow-2xl p-4 flex flex-col gap-3.5 text-[#eef0f4]"
        >
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">READER // 阅读参数</span>
            <button
              type="button"
              onClick={() => setOptsOpen(false)}
              className="border-0 bg-transparent text-white/60 hover:text-white cursor-pointer text-[13px]"
            >
              ✕
            </button>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold text-white/70">画面缩放模式</span>
            <OptionGroup<ScaleMode>
              value={scaleMode}
              onChange={setScaleMode}
              options={[
                { value: 'fit_screen', label: '适应屏幕' },
                { value: 'fit_width', label: '适应宽度' },
                { value: 'fit_height', label: '适应高度' },
                { value: 'original', label: '原始尺寸' },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-bold text-white/70">阅读背景色调</span>
            <OptionGroup<BgTone>
              value={bgTone}
              onChange={setBgTone}
              options={[
                { value: 'black', label: '纯黑' },
                { value: 'gray', label: '深灰' },
                { value: 'white', label: '纯白' },
              ]}
            />
          </div>

          {!isWebtoon && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-bold text-white/85">翻页方向</span>
              <OptionGroup<ImageReaderDir>
                value={readDir}
                onChange={setReadDir}
                options={[
                  { value: 'rtl', label: '从右至左' },
                  { value: 'ltr', label: '从左至右' },
                ]}
              />
            </div>
          )}

          {isSpread && (
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-bold text-white/85">双页封面偏移</div>
                <div className="text-[11px] text-white/55">首页单独展示，避免跨页错位。</div>
              </div>
              <Switch checked={offsetFirstPage} onCheckedChange={setOffsetFirstPage} />
            </div>
          )}

          {isWebtoon && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[11.5px] font-bold text-white/70">两侧留白 ({webtoonPadding}%)</span>
              <OptionGroup<number>
                value={webtoonPadding}
                onChange={setWebtoonPadding}
                options={[
                  { value: 0, label: '0%' },
                  { value: 8, label: '8%' },
                  { value: 16, label: '16%' },
                  { value: 24, label: '24%' },
                ]}
              />
            </div>
          )}

          <div className="pt-2 border-t border-white/10 ef-mono text-[10.5px] text-white/55 leading-relaxed">
            快捷键：←/→ 翻页 · F 全屏 · M 切模式 · O 封面偏移 · 双击/CTRL+滚轮缩放
          </div>
        </div>
      )}

      {/* Chapters / Page Jump Side Drawer */}
      {drawerTab && (
        <div
          onClick={e => e.stopPropagation()}
          className="absolute top-[56px] bottom-0 right-0 z-30 w-[300px] max-w-[85vw] bg-[#1b1e25] border-l border-white/15 flex flex-col"
        >
          <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
            <span className="ef-mono text-[11px] font-extrabold text-[#f3c704]">
              {drawerTab === 'chapters' ? `CHAPTERS // ${chapterCount}` : `PAGES // ${pages.length}`}
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              className="border-0 bg-transparent text-white/60 hover:text-white cursor-pointer"
            >
              ✕
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
            {drawerTab === 'chapters' ? (
              (session.sourceType === 'local' ? session.chapters || [] : session.cloudChapters || []).map((ch, idx) => (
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
                    idx === chapterIdx
                      ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                      : 'bg-white/5 text-white/85 border-white/10 hover:border-[#f3c704]'
                  }`}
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
                      setTurnAnim('');
                      setPageIdx(p.index);
                      setDrawerTab(null);
                      if (isWebtoon && stageRef.current) {
                        const el = stageRef.current;
                        el.scrollTop =
                          (p.index / Math.max(1, pages.length - 1)) * (el.scrollHeight - el.clientHeight);
                      }
                    }}
                    className={`py-2 ef-mono text-[11.5px] font-bold border cursor-pointer ${
                      p.index === pageIdx
                        ? 'ef-active-accent bg-[#f3c704] text-[#181a1f] border-[#f3c704]'
                        : 'bg-white/5 text-white/80 border-white/10 hover:border-[#f3c704]'
                    }`}
                  >
                    {p.index + 1}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
