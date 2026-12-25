import { useCallback, useEffect, useState } from 'react';
import {
  api,
  formatRelTime,
  type DownloadJob,
  type ReaderSession,
  type ShelfGroup,
  type ShelfItem,
} from '../api/client';
import { Button, HeroBanner, KpiCard, Panel, useDialog, useToast } from '../components/endfield';

interface ShelfPageProps {
  refreshTick: number;
  onSelectLocalBook: (bookId: number) => void;
  onOpenReader: (session: ReaderSession) => void;
}

export function ShelfPage({ refreshTick, onSelectLocalBook, onOpenReader }: ShelfPageProps) {
  const { toast } = useToast();
  const { prompt, confirm } = useDialog();

  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [activeShelfId, setActiveShelfId] = useState<number>(0);
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    try {
      const [sRes, jRes] = await Promise.all([api.shelves(), api.listDownloads()]);
      setShelves(sRes.shelves);
      setItems(sRes.items);
      setJobs(jRes.items);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const createGroup = async () => {
    const name = await prompt({
      title: '新建书架分组',
      message: '输入分组名称（例如：追更连载、轻小说、技术 PDF）：',
      label: '分组名称',
      confirmLabel: '创建',
    });
    if (!name || !name.trim()) return;
    try {
      await api.createShelf(name.trim());
      toast('分组已创建');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const deleteGroup = async (g: ShelfGroup) => {
    const ok = await confirm({
      title: '删除书架分组',
      message: `确认删除分组「${g.name}」及其内收藏记录？不会删除本地磁盘文件。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteShelf(g.id);
      if (activeShelfId === g.id) setActiveShelfId(0);
      toast('分组已删除');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const checkUpdates = async () => {
    setChecking(true);
    try {
      const res = await api.checkShelfUpdates();
      toast(`已检查 ${res.checked} 部云端追更，发现 ${res.updated} 部有新章节`);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const openCloudItem = async (it: ShelfItem) => {
    try {
      const cRes = await api.sourceChapters(it.cloud_source_id, it.cloud_remote_id);
      if (cRes.chapters.length === 0) {
        toast('未获取到该云端漫画章节');
        return;
      }
      onOpenReader({
        mode: 'image',
        sourceType: 'cloud',
        title: it.title,
        format: 'CLOUD',
        cloudSourceId: it.cloud_source_id,
        cloudRemoteId: it.cloud_remote_id,
        cloudChapters: cRes.chapters,
        chapterIndex: 0,
      });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const visibleItems = activeShelfId === 0 ? items : items.filter(i => i.shelf_id === activeShelfId);
  const localCnt = items.filter(i => i.item_type === 'local').length;
  const cloudCnt = items.filter(i => i.item_type === 'cloud').length;
  const unreadSum = items.reduce((acc, i) => acc + (i.unread_count || 0), 0);

  return (
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 03 // UNIFIED BOOKSHELF & TRACKER"
        title="订阅书架"
        desc="将本地漫画、电子书收藏与云端追更漫画汇入统一书架，按登录用户严格隔离，并实时追踪云端更新与 CBZ 归档队列。"
        actions={
          <>
            <Button variant="accent" disabled={checking} onClick={() => void checkUpdates()}>
              {checking ? '检查中...' : '↻ 检查云端更新'}
            </Button>
            <Button variant="outline" onClick={() => void createGroup()}>
              + 新建分组
            </Button>
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="BOOKSHELF // 书架总藏" value={items.length} sub={`共 ${shelves.length} 个自定义分组`} />
        <KpiCard label="LOCAL // 本地收藏" value={localCnt} sub="本地漫画与电子书" accentGreen />
        <KpiCard label="CLOUD // 云端追更" value={cloudCnt} sub="定时轮询并支持 NTFY 通知" />
        <KpiCard label="UNREAD // 未读新话" value={unreadSum} sub={`CBZ 归档任务 ${jobs.length} 条`} accentGreen />
      </div>

      {/* Shelf Group Tabs */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant={activeShelfId === 0 ? 'accent' : 'outline'}
          onClick={() => setActiveShelfId(0)}
        >
          全部书架 ({items.length})
        </Button>
        {shelves.map(g => {
          const cnt = items.filter(i => i.shelf_id === g.id).length;
          return (
            <div key={g.id} className="inline-flex items-center">
              <Button
                size="sm"
                variant={activeShelfId === g.id ? 'accent' : 'outline'}
                onClick={() => setActiveShelfId(g.id)}
              >
                {g.name} ({cnt})
              </Button>
              {shelves.length > 1 && (
                <button
                  type="button"
                  title="删除该分组"
                  onClick={() => void deleteGroup(g)}
                  className="px-1.5 py-1.5 border border-l-0 border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text-3)] hover:text-[var(--danger)] text-[11px] cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Unified Shelf Grid */}
      {visibleItems.length === 0 ? (
        <div className="bg-[var(--surface)] border border-[var(--border-strong)] p-10 text-center text-[13px] text-[var(--text-2)]">
          当前分组暂无收藏。可在「本地书库」或「云端书源」详情页点击「+ 加入书架」。
        </div>
      ) : (
        <div className="mg-poster-grid">
          {visibleItems.map(it => (
            <div key={it.id} className="mg-book-card">
              <div
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                  else void openCloudItem(it);
                }}
                onKeyDown={e => {
                  if (e.key !== 'Enter') return;
                  if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                  else void openCloudItem(it);
                }}
                className="mg-book-cover"
              >
                {it.cover_url ? (
                  <img src={it.cover_url} alt={it.title} loading="lazy" />
                ) : (
                  <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">
                    NO COVER
                  </div>
                )}
                <span
                  className={`absolute top-2 left-2 ef-mono text-[10px] font-extrabold px-1.5 py-0.5 border ${
                    it.item_type === 'cloud'
                      ? 'bg-[rgba(18,22,28,0.88)] text-[#00ffa2] border-[rgba(0,255,162,0.55)]'
                      : 'bg-[rgba(18,22,28,0.88)] text-[#f3c704] border-[rgba(243,199,4,0.55)]'
                  }`}
                >
                  {it.item_type === 'cloud' ? 'CLOUD' : (it.local_format || 'LOCAL').toUpperCase()}
                </span>
                {it.unread_count > 0 && (
                  <span className="absolute top-2 right-2 ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger)] text-white">
                    +{it.unread_count} 新话
                  </span>
                )}
              </div>
              <div className="p-2.5 flex flex-col gap-1.5 flex-1">
                <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2">{it.title}</div>
                <div className="text-[11px] text-[var(--text-2)] truncate">
                  {it.item_type === 'cloud'
                    ? it.latest_chapter || `来源：${it.cloud_source_id}`
                    : it.prog_chapter_title || it.author || '本地馆藏'}
                </div>
                <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex items-center justify-between">
                  <span className="ef-mono text-[10px] text-[var(--text-3)]">
                    {it.item_type === 'cloud' ? '追更中' : it.prog_status === 'completed' ? '已读完' : '本地书架'}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.removeShelfItem(it.id);
                      toast('已移出书架');
                      await load();
                    }}
                    className="bg-transparent border-0 text-[11px] font-bold text-[var(--text-3)] hover:text-[var(--danger)] cursor-pointer p-0"
                  >
                    移出
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* CBZ Download Queue Panel */}
      {jobs.length > 0 && (
        <Panel idx="02" title="云端 CBZ 离线归档队列" tag={`${jobs.length} JOBS`}>
          <div className="flex flex-col gap-2">
            {jobs.slice(0, 15).map(j => (
              <div
                key={j.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[var(--surface-2)] border border-[var(--border)] text-[12px]"
              >
                <div className="min-w-0">
                  <div className="font-bold truncate">
                    {j.book_title} · {j.chapter_title}
                  </div>
                  <div className="ef-mono text-[11px] text-[var(--text-3)]">
                    {j.status.toUpperCase()} · {j.progress}/{j.total_pages || '?'} 页 · {formatRelTime(j.updated_at)}
                  </div>
                  {j.error_msg && <div className="text-[11px] text-[var(--danger)]">{j.error_msg}</div>}
                </div>
                <span
                  className={`ef-mono text-[10.5px] font-bold px-2 py-0.5 border ${
                    j.status === 'completed'
                      ? 'bg-[var(--ok-bg)] border-[var(--ok)] text-[var(--ok)]'
                      : j.status === 'failed'
                        ? 'bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                        : 'bg-[var(--surface)] border-[var(--accent-ui)] text-[var(--accent-ui)]'
                  }`}
                >
                  {j.status === 'completed' ? '已入库' : j.status === 'failed' ? '失败' : '归档中'}
                </span>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}
