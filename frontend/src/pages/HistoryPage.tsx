import { useCallback, useEffect, useState } from 'react';
import {
  api,
  formatRelTime,
  formatRelTimeEn,
  type HistoryItem,
  type ReaderSession,
} from '../api/client';
import { Button, HeroBanner, KpiCard, Panel, useToast } from '../components/endfield';

interface HistoryPageProps {
  refreshTick: number;
  onSelectLocalBook: (bookId: number) => void;
  onOpenReader: (session: ReaderSession) => void;
}

const PAGE_SIZE = 40;

export function HistoryPage({ refreshTick, onSelectLocalBook, onOpenReader }: HistoryPageProps) {
  const { toast } = useToast();
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [readingCnt, setReadingCnt] = useState(0);
  const [completedCnt, setCompletedCnt] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (targetPage = 1, append = false) => {
      setLoading(true);
      try {
        const res = await api.history(targetPage, PAGE_SIZE);
        setItems(prev => {
          if (!append) return res.items;
          const seen = new Set(prev.map(i => i.book_id));
          return prev.concat(res.items.filter(i => !seen.has(i.book_id)));
        });
        setTotal(res.total);
        setReadingCnt(res.reading_count);
        setCompletedCnt(res.completed_count);
        setPage(res.page);
        setHasMore(res.has_more);
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void load(1, false);
  }, [load, refreshTick]);

  const resumeBook = async (it: HistoryItem) => {
    try {
      const det = await api.bookDetail(it.book_id);
      if (det.book.format === 'epub' || det.book.format === 'txt') {
        onOpenReader({
          mode: 'ebook',
          sourceType: 'local',
          bookId: det.book.id,
          title: det.book.title,
          format: det.book.format,
          kind: det.book.kind,
          category: det.book.category,
          lang: det.book.lang,
          volumeChapterId: det.book.is_multi_volume ? it.chapter_id || det.chapters[0]?.id : undefined,
          volumes: det.book.is_multi_volume ? det.chapters : undefined,
          chapterIndex: it.chapter_index || 0,
          initialScrollPct: it.scroll_pct || 0,
        });
      } else {
        const chIdx = det.chapters.findIndex(c => c.id === it.chapter_id);
        onOpenReader({
          mode: 'image',
          sourceType: 'local',
          bookId: det.book.id,
          title: det.book.title,
          format: det.book.format,
          kind: det.book.kind,
          category: det.book.category,
          lang: det.book.lang,
          chapters: det.chapters,
          chapterIndex: chIdx >= 0 ? chIdx : it.chapter_index || 0,
          initialPage: it.page_index || 0,
        });
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // PERSONAL READING TIMELINE"
        title="HISTORY // 阅读记录"
        desc="按当前账号独立记录每部漫画与文书的精确章节、页码与滚动位置，支持一键无缝续读。"
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="RECORDS // 总阅读记录" value={total} sub="仅对当前登录用户可见" />
        <KpiCard label="READING // 正在阅读" value={readingCnt} sub="未完结进度条目" accentGreen />
        <KpiCard label="COMPLETED // 已读完" value={completedCnt} sub="已抵达终章或末页" />
        <KpiCard
          label="LAST ACTIVE // 最近阅读"
          value={items[0] ? formatRelTimeEn(items[0].updated_at) : 'NONE'}
          sub={items[0]?.title || '打开任意作品开始记录'}
          accentGreen
        />
      </div>

      <Panel idx="01" title="TIMELINE // 最近阅读时间线" tag={`${total} ITEMS`}>
        {loading && items.length === 0 ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING HISTORY...</div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-[var(--text-2)]">暂无阅读记录，请从「本地书库」开始阅读。</div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {items.map(it => {
              const pct =
                it.status === 'completed'
                  ? 100
                  : it.total_pages > 0
                    ? Math.min(99, Math.round(((it.page_index + 1) / it.total_pages) * 100))
                    : Math.round(it.scroll_pct || 0);
              return (
                <div
                  key={it.book_id}
                  className="flex items-center gap-3 p-3 bg-[var(--surface-2)] border border-[var(--border)] hover:border-[var(--accent-ui)] transition-colors"
                >
                  <img
                    src={it.cover_url}
                    alt={it.title}
                    onClick={() => onSelectLocalBook(it.book_id)}
                    className="w-[52px] h-[76px] object-cover border border-[var(--border-strong)] shrink-0 cursor-pointer"
                  />
                  <div className="flex-1 min-w-0 flex flex-col gap-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                        {(it.format_badge || it.format).toUpperCase()}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectLocalBook(it.book_id)}
                        className="text-[14px] font-extrabold text-[var(--text)] bg-transparent border-0 p-0 text-left hover:text-[var(--accent-ui)] cursor-pointer truncate"
                      >
                        {it.title}
                      </button>
                    </div>
                    <div className="ef-mono text-[11px] text-[var(--text-2)] truncate">
                      {it.chapter_title || `第 ${it.chapter_index + 1} 节`} · P{it.page_index + 1}/{it.total_pages} · {formatRelTime(it.updated_at)}
                    </div>
                    <div className="w-full max-w-[320px] h-[4px] bg-[var(--surface-3)] mt-0.5">
                      <div
                        className={`h-full ${it.status === 'completed' ? 'bg-[var(--ok)]' : 'bg-[var(--accent-ui)]'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button size="sm" variant="accent" onClick={() => void resumeBook(it)}>
                      ▶ 续读
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={async () => {
                        await api.deleteHistory(it.book_id);
                        toast('已清除该条记录');
                        await load(1, false);
                      }}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}

            {hasMore && (
              <div className="pt-2 flex justify-center">
                <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(page + 1, true)}>
                  {loading ? '加载中...' : `加载更多 (${items.length} / ${total})`}
                </Button>
              </div>
            )}
          </div>
        )}
      </Panel>
    </section>
  );
}
