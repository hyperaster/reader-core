import { useCallback, useEffect, useState } from 'react';
import {
  api,
  formatRelTime,
  formatRelTimeEn,
  type HistoryItem,
  type ReaderSession,
} from '../api/client';
import { Button, HeroBanner, KpiCard, Panel, useDialog, useToast } from '../components/endfield';

interface HistoryPageProps {
  refreshTick: number;
  onSelectLocalBook: (bookId: number) => void;
  onOpenReader: (session: ReaderSession) => void;
}

const PAGE_SIZE = 40;

export function HistoryPage({ refreshTick, onSelectLocalBook, onOpenReader }: HistoryPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [scope, setScope] = useState<'all' | 'local' | 'cloud'>('all');
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [localCnt, setLocalCnt] = useState(0);
  const [cloudCnt, setCloudCnt] = useState(0);
  const [readingCnt, setReadingCnt] = useState(0);
  const [completedCnt, setCompletedCnt] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (targetPage = 1, append = false, targetScope = scope) => {
      setLoading(true);
      try {
        const res = await api.history(targetPage, PAGE_SIZE, targetScope);
        setItems(prev => {
          if (!append) return res.items;
          const keyOf = (x: HistoryItem) =>
            x.source_type === 'cloud' ? `c:${x.source_id}:${x.remote_id}` : `l:${x.book_id}`;
          const seen = new Set(prev.map(keyOf));
          return prev.concat(res.items.filter(i => !seen.has(keyOf(i))));
        });
        setTotal(res.total);
        setLocalCnt(res.local_count ?? 0);
        setCloudCnt(res.cloud_count ?? 0);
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
    [scope, toast],
  );

  useEffect(() => {
    void load(1, false, scope);
  }, [load, scope, refreshTick]);

  const resumeItem = async (it: HistoryItem) => {
    try {
      if (it.source_type === 'cloud' && it.source_id && it.remote_id) {
        const cRes = await api.sourceChapters(it.source_id, it.remote_id);
        if (cRes.chapters.length === 0) {
          toast('未获取到该云端漫画章节');
          return;
        }
        onOpenReader({
          mode: 'image',
          sourceType: 'cloud',
          title: it.title,
          coverUrl: it.cover_url,
          format: 'CLOUD',
          cloudSourceId: it.source_id,
          cloudRemoteId: it.remote_id,
          cloudChapters: cRes.chapters,
          chapterIndex: Math.min(it.chapter_index || 0, Math.max(0, cRes.chapters.length - 1)),
          initialPage: it.page_index || 0,
        });
        return;
      }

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

  const handleClearScope = async () => {
    const label = scope === 'local' ? '全部本地阅读记录' : scope === 'cloud' ? '全部云端阅读记录' : '全部阅读记录';
    const ok = await confirm({
      title: '清空阅读记录',
      message: `确认清空当前账号的${label}？该操作仅影响当前登录账号且不可恢复。`,
      confirmLabel: '确认清空',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.clearHistory(scope);
      toast(`已清空${label}`);
      await load(1, false, scope);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const scopeTitle =
    scope === 'local'
      ? 'LOCAL // 本地阅读时间线'
      : scope === 'cloud'
        ? 'CLOUD // 云端阅读时间线'
        : 'TIMELINE // 最近阅读时间线';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // PERSONAL READING TIMELINE"
        title="HISTORY // 阅读记录"
        desc="按当前账号独立记录本地与云端作品的精确阅读进度，支持分类筛选、一键续读与安全清空。"
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="RECORDS // 总阅读记录" value={localCnt + cloudCnt} sub={`本地 ${localCnt} · 云端 ${cloudCnt}`} />
        <KpiCard label="READING // 正在阅读" value={readingCnt} sub="当前筛选下未完结条目" accentGreen />
        <KpiCard label="COMPLETED // 已读完" value={completedCnt} sub="已抵达终章或末页" />
        <KpiCard
          label="LAST ACTIVE // 最近阅读"
          value={items[0] ? formatRelTimeEn(items[0].updated_at) : 'NONE'}
          sub={items[0]?.title || '打开任意作品开始记录'}
          accentGreen
        />
      </div>

      {/* Local / Cloud Scope Switcher + Clear Button */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 bg-[var(--surface)] border border-[var(--border)] p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant={scope === 'all' ? 'accent' : 'outline'} onClick={() => setScope('all')}>
            全部记录 ({localCnt + cloudCnt})
          </Button>
          <Button size="sm" variant={scope === 'local' ? 'accent' : 'outline'} onClick={() => setScope('local')}>
            本地阅读 ({localCnt})
          </Button>
          <Button size="sm" variant={scope === 'cloud' ? 'accent' : 'outline'} onClick={() => setScope('cloud')}>
            云端阅读 ({cloudCnt})
          </Button>
        </div>

        <Button size="sm" variant="danger" disabled={total === 0} onClick={() => void handleClearScope()}>
          清空当前记录
        </Button>
      </div>

      <Panel idx="01" title={scopeTitle} tag={`${total} ITEMS`}>
        {loading && items.length === 0 ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING HISTORY...</div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-[var(--text-2)]">
            {scope === 'cloud'
              ? '暂无云端阅读记录，可在「云端书源」在线阅读漫画。'
              : '暂无阅读记录，请从「本地书库」或「云端书源」开始阅读。'}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {items.map(it => {
              const isCloud = it.source_type === 'cloud';
              const rowKey = isCloud ? `cloud-${it.source_id}-${it.remote_id}` : `local-${it.book_id}`;
              const pct =
                it.status === 'completed'
                  ? 100
                  : it.total_pages > 0
                    ? Math.min(99, Math.round(((it.page_index + 1) / it.total_pages) * 100))
                    : Math.round(it.scroll_pct || 0);
              return (
                <div
                  key={rowKey}
                  className="flex items-center gap-3 p-3 bg-[var(--surface-2)] border border-[var(--border)] hover:border-[var(--accent-ui)] transition-colors"
                >
                  {it.cover_url ? (
                    <img
                      src={it.cover_url}
                      alt={it.title}
                      onClick={() => {
                        if (!isCloud) onSelectLocalBook(it.book_id);
                        else void resumeItem(it);
                      }}
                      className="w-[52px] h-[76px] object-cover border border-[var(--border-strong)] shrink-0 cursor-pointer"
                    />
                  ) : (
                    <div className="w-[52px] h-[76px] grid place-items-center bg-[var(--surface-3)] border border-[var(--border-strong)] ef-mono text-[10px] text-[var(--text-3)] shrink-0">
                      {isCloud ? 'CLOUD' : 'IMG'}
                    </div>
                  )}
                  <div className="flex-1 min-w-0 flex flex-col gap-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`ef-mono text-[10px] font-extrabold px-1.5 py-0.5 ${
                          isCloud
                            ? 'bg-[var(--ok-bg)] text-[var(--ok)] border border-[var(--ok)]'
                            : 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                        }`}
                      >
                        {isCloud ? (it.source_name || 'CLOUD').toUpperCase() : (it.format_badge || it.format).toUpperCase()}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          if (!isCloud) onSelectLocalBook(it.book_id);
                          else void resumeItem(it);
                        }}
                        className="text-[14px] font-extrabold text-[var(--text)] bg-transparent border-0 p-0 text-left hover:text-[var(--accent-ui)] cursor-pointer truncate"
                      >
                        {it.title}
                      </button>
                    </div>
                    <div className="ef-mono text-[11px] text-[var(--text-2)] truncate">
                      {it.chapter_title || `第 ${it.chapter_index + 1} 节`} · P{it.page_index + 1}/{it.total_pages} ·{' '}
                      {formatRelTime(it.updated_at)}
                    </div>
                    <div className="w-full max-w-[320px] h-[4px] bg-[var(--surface-3)] mt-0.5">
                      <div
                        className={`h-full ${it.status === 'completed' ? 'bg-[var(--ok)]' : 'bg-[var(--accent-ui)]'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button size="sm" variant="accent" onClick={() => void resumeItem(it)}>
                      ▶ 续读
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={async () => {
                        if (isCloud && it.source_id && it.remote_id) {
                          await api.deleteCloudHistory(it.source_id, it.remote_id);
                        } else {
                          await api.deleteHistory(it.book_id);
                        }
                        toast('已清除该条记录');
                        await load(1, false, scope);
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
                <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(page + 1, true, scope)}>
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
