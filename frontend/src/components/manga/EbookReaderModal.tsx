import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type ReaderSession } from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, CloseRedButton, OptionGroup, useToast } from '../endfield';

type EbookTheme = 'dark' | 'sepia' | 'light';

interface EbookReaderModalProps {
  session: ReaderSession | null;
  onClose: () => void;
  onProgressSaved?: () => void;
}

const THEME_STYLE: Record<EbookTheme, { bg: string; fg: string; barBg: string; border: string }> = {
  dark: { bg: '#15171c', fg: '#dce0e8', barBg: '#1c1f26', border: 'rgba(255,255,255,0.14)' },
  sepia: { bg: '#f4ecd8', fg: '#3b2f1e', barBg: '#ebe0c4', border: 'rgba(59,47,30,0.18)' },
  light: { bg: '#ffffff', fg: '#191b20', barBg: '#f2f4f7', border: 'rgba(25,27,32,0.14)' },
};

export function EbookReaderModal({ session, onClose, onProgressSaved }: EbookReaderModalProps) {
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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [ebookTheme, setEbookTheme] = useState<EbookTheme>('dark');
  const [fontSize, setFontSize] = useState(18);
  const [lineHeight, setLineHeight] = useState(1.85);
  const [maxWidth, setMaxWidth] = useState(780);
  const [scrollPct, setScrollPct] = useState(0);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active || !session?.bookId) return;
    setActiveVolId(session.volumeChapterId || 0);
    setChapterIdx(session.chapterIndex || 0);
    setDrawerOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.bookId, session?.volumeChapterId]);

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

  useEffect(() => {
    if (!active || !session?.bookId) return;
    let cancelled = false;
    setLoading(true);
    void api
      .ebookChapter(session.bookId, chapterIdx, activeVolId || undefined)
      .then(res => {
        if (cancelled) return;
        setChapterTitle(res.title);
        setHtmlContent(res.html);
        requestAnimationFrame(() => {
          const el = scrollerRef.current;
          if (!el) return;
          if (chapterIdx === (session.chapterIndex || 0) && (session.initialScrollPct || 0) > 2) {
            el.scrollTop = ((session.initialScrollPct || 0) / 100) * Math.max(1, el.scrollHeight - el.clientHeight);
          } else {
            el.scrollTop = 0;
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

  // Save reading progress
  useEffect(() => {
    if (!active || !session?.bookId || toc.length === 0) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const isLast = chapterIdx >= toc.length - 1;
      void api
        .saveProgress({
          book_id: session.bookId,
          chapter_id: activeVolId || 0,
          chapter_index: chapterIdx,
          chapter_title: chapterTitle || toc[chapterIdx]?.title || `第 ${chapterIdx + 1} 章`,
          page_index: chapterIdx,
          total_pages: toc.length,
          scroll_pct: scrollPct,
          status: isLast && scrollPct >= 90 ? 'completed' : 'reading',
        })
        .then(() => onProgressSaved?.())
        .catch(() => {});
    }, 650);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [active, session?.bookId, activeVolId, chapterIdx, chapterTitle, toc, scrollPct, onProgressSaved]);

  // Keyboard shortcuts
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawerOpen) setDrawerOpen(false);
        else onClose();
      } else if (e.key === 'ArrowRight' && chapterIdx + 1 < toc.length) {
        setChapterIdx(c => c + 1);
      } else if (e.key === 'ArrowLeft' && chapterIdx > 0) {
        setChapterIdx(c => c - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, drawerOpen, onClose, chapterIdx, toc.length]);

  if (!active || !session) return null;
  const pal = THEME_STYLE[ebookTheme];

  const onScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const denom = Math.max(1, el.scrollHeight - el.clientHeight);
    setScrollPct(Math.round((el.scrollTop / denom) * 100));
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[300] flex flex-col"
      style={{ background: pal.bg, color: pal.fg }}
    >
      {/* Top Bar */}
      <div
        className="shrink-0 px-3 sm:px-5 py-2.5 flex items-center justify-between gap-3 border-b"
        style={{ background: pal.barBg, borderColor: pal.border }}
      >
        <div className="min-w-0 flex items-center gap-2.5">
          <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[#f3c704] text-[#181a1f] shrink-0">
            {session.format.toUpperCase()}
          </span>
          <div className="min-w-0">
            <div className="text-[13.5px] font-extrabold truncate">{volumeTitle || session.title}</div>
            <div className="ef-mono text-[10.5px] opacity-70 truncate">
              {chapterTitle || '加载中'} · {toc.length > 0 ? `${chapterIdx + 1} / ${toc.length} 章` : ''}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button size="sm" variant="outline" onClick={() => setDrawerOpen(v => !v)}>
            目录 ({toc.length})
          </Button>
          <CloseRedButton onClick={onClose} />
        </div>
      </div>

      {/* Reflowable Content Area */}
      <div ref={scrollerRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-10">
        {loading ? (
          <div className="py-16 text-center ef-mono text-[12px] opacity-70">LOADING CHAPTER...</div>
        ) : (
          <div
            className="mx-auto"
            style={{
              maxWidth: `${maxWidth}px`,
              fontSize: `${fontSize}px`,
              lineHeight,
            }}
          >
            <div dangerouslySetInnerHTML={{ __html: htmlContent }} />
            <div className="mt-12 pt-6 border-t flex items-center justify-between gap-3" style={{ borderColor: pal.border }}>
              <Button
                variant="outline"
                disabled={chapterIdx <= 0}
                onClick={() => setChapterIdx(c => Math.max(0, c - 1))}
              >
                ← 上一章
              </Button>
              <span className="ef-mono text-[11px] opacity-65">
                {chapterIdx + 1} / {Math.max(1, toc.length)}
              </span>
              <Button
                variant="accent"
                disabled={chapterIdx + 1 >= toc.length}
                onClick={() => setChapterIdx(c => Math.min(toc.length - 1, c + 1))}
              >
                下一章 →
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Typography Controls */}
      <div
        className="shrink-0 px-3 sm:px-5 py-2 border-t flex flex-wrap items-center justify-between gap-2"
        style={{ background: pal.barBg, borderColor: pal.border }}
      >
        <OptionGroup<EbookTheme>
          value={ebookTheme}
          onChange={setEbookTheme}
          options={[
            { value: 'dark', label: '暗夜' },
            { value: 'sepia', label: '暖纸' },
            { value: 'light', label: '象牙白' },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2 ef-mono text-[11px]">
          <span>字号</span>
          <Button size="sm" variant="outline" onClick={() => setFontSize(s => Math.max(14, s - 1))}>
            A-
          </Button>
          <span className="min-w-[28px] text-center">{fontSize}</span>
          <Button size="sm" variant="outline" onClick={() => setFontSize(s => Math.min(28, s + 1))}>
            A+
          </Button>
          <span className="ml-1">行距</span>
          <Button size="sm" variant="outline" onClick={() => setLineHeight(l => Math.max(1.4, Number((l - 0.15).toFixed(2))))}>
            -
          </Button>
          <span>{lineHeight.toFixed(2)}</span>
          <Button size="sm" variant="outline" onClick={() => setLineHeight(l => Math.min(2.4, Number((l + 0.15).toFixed(2))))}>
            +
          </Button>
          <span className="hidden sm:inline ml-1">版宽</span>
          <Button
            size="sm"
            variant="outline"
            className="hidden sm:inline-flex"
            onClick={() => setMaxWidth(w => (w >= 960 ? 660 : w + 120))}
          >
            {maxWidth}px
          </Button>
        </div>
      </div>

      {/* TOC Drawer */}
      {drawerOpen && (
        <div
          className="absolute top-[52px] right-0 bottom-0 z-30 w-[300px] max-w-[85vw] border-l flex flex-col shadow-2xl"
          style={{ background: pal.barBg, borderColor: pal.border }}
        >
          <div className="px-3.5 py-2.5 border-b flex items-center justify-between" style={{ borderColor: pal.border }}>
            <span className="ef-mono text-[11px] font-bold tracking-[0.08em]">TOC // 电子书目录</span>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              className="bg-transparent border-0 cursor-pointer font-bold text-[13px]"
              style={{ color: pal.fg }}
            >
              ✕
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
            {session.volumes && session.volumes.length > 1 && (
              <div className="mb-2 pb-2 border-b" style={{ borderColor: pal.border }}>
                <div className="ef-mono text-[10px] font-bold opacity-65 px-2 py-1">VOLUMES // 分卷切换 ({session.volumes.length})</div>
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
                    setDrawerOpen(false);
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
        </div>
      )}
    </div>,
    document.body,
  );
}
