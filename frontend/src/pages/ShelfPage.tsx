import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type ReaderSession,
  type ShelfGroup,
  type ShelfItem,
} from '../api/client';
import { Button, Field, HeroBanner, KpiCard, Modal, Panel, useDialog, useToast } from '../components/endfield';

interface ShelfPageProps {
  refreshTick: number;
  onSelectLocalBook: (bookId: number) => void;
  onOpenReader: (session: ReaderSession) => void;
}

export function ShelfPage({ refreshTick, onSelectLocalBook, onOpenReader }: ShelfPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [activeShelfId, setActiveShelfId] = useState<number>(0);
  const [newShelfName, setNewShelfName] = useState('');
  const [creating, setCreating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<ShelfGroup | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    try {
      const sRes = await api.shelves();
      setShelves(sRes.shelves);
      setItems(sRes.items);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleCreateShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newShelfName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const res = await api.createShelf(trimmed);
      setNewShelfName('');
      setActiveShelfId(res.shelf.id);
      toast('书架已创建');
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    setRenaming(true);
    try {
      await api.renameShelf(renameTarget.id, trimmed);
      setRenameTarget(null);
      toast('书架名称已更新');
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setRenaming(false);
    }
  };

  const deleteGroup = async (g: ShelfGroup) => {
    const ok = await confirm({
      title: '删除书架分组',
      message: `确认删除分组「${g.name}」及其内收藏记录？不会删除本地磁盘文件。`,
      confirmLabel: '确认删除',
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
        coverUrl: it.cover_url || '',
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
  const activeGroup = shelves.find(s => s.id === activeShelfId) || null;
  const localCnt = items.filter(i => i.item_type === 'local').length;
  const cloudCnt = items.filter(i => i.item_type === 'cloud').length;
  const completedCnt = items.filter(i => i.prog_status === 'completed').length;
  const unreadCnt = items.filter(i => i.prog_status !== 'completed').length;

  const hasPanelActions = Boolean(activeGroup || cloudCnt > 0);
  const panelTitle = activeGroup ? `SHELF // ${activeGroup.name}` : 'BOOKSHELF // 全部书架馆藏';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 03 // PERSONAL BOOKSHELF"
        title="BOOKSHELF // 个人订阅架"
        desc="将本地漫画、文书收藏与云端追更漫画汇入统一书架，按登录账号严格隔离管理。"
        actions={
          <form onSubmit={handleCreateShelf} className="flex gap-2 items-center w-full sm:w-auto">
            <input
              type="text"
              value={newShelfName}
              onChange={e => setNewShelfName(e.target.value)}
              placeholder="新建书架名称..."
              maxLength={40}
              required
              className="flex-1 min-w-0 sm:w-[210px] h-[36px] px-3 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
            />
            <Button type="submit" variant="accent" disabled={creating}>
              {creating ? '创建中...' : '+ 新建书架'}
            </Button>
          </form>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="LOCAL // 本地收藏" value={localCnt} sub={`共 ${shelves.length} 个书架分组`} tone="default" />
        <KpiCard label="CLOUD // 云端收藏" value={cloudCnt} sub="支持追更的云端订阅" tone="default" />
        <KpiCard label="COMPLETED // 已读" value={completedCnt} sub="书架内已读完作品" tone="default" />
        <KpiCard label="UNREAD // 未读" value={unreadCnt} sub="尚未读完的收藏条目" tone="default" />
      </div>

      {/* Shelf Group Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 bg-[var(--surface)] border border-[var(--border)] p-3">
        <Button size="sm" variant={activeShelfId === 0 ? 'accent' : 'outline'} onClick={() => setActiveShelfId(0)}>
          全部书架 ({items.length})
        </Button>
        {shelves.map(g => {
          const cnt = items.filter(i => i.shelf_id === g.id).length;
          return (
            <Button
              key={g.id}
              size="sm"
              variant={activeShelfId === g.id ? 'accent' : 'outline'}
              onClick={() => setActiveShelfId(g.id)}
            >
              {g.name} ({cnt})
            </Button>
          );
        })}
      </div>

      <Panel
        idx="SHF"
        title={panelTitle}
        tag={hasPanelActions ? undefined : `${visibleItems.length} BOOKS`}
        headRight={
          hasPanelActions ? (
            <>
              {cloudCnt > 0 && (
                <Button size="sm" variant="topbar" disabled={checking} onClick={() => void checkUpdates()}>
                  {checking ? '检查中...' : '↻ 检查更新'}
                </Button>
              )}
              {activeGroup && (
                <>
                  <Button
                    size="sm"
                    variant="topbar"
                    onClick={() => {
                      setRenameTarget(activeGroup);
                      setRenameDraft(activeGroup.name);
                    }}
                  >
                    ✎ 重命名
                  </Button>
                  {shelves.length > 1 && (
                    <Button size="sm" variant="danger" onClick={() => void deleteGroup(activeGroup)}>
                      删除此书架
                    </Button>
                  )}
                </>
              )}
            </>
          ) : undefined
        }
      >
        {visibleItems.length === 0 ? (
          <div className="p-10 text-center text-[13px] text-[var(--text-2)] border border-dashed border-[var(--border-strong)]">
            当前分组暂无收藏。可在「本地书库」卡片右上角点击星标，或在详情页加入书架。
          </div>
        ) : (
          <div className="mg-poster-grid">
            {visibleItems.map(it => {
              const fmtBadge = (it.format_badge || (it.item_type === 'cloud' ? 'CLOUD' : 'IMG')).toUpperCase();
              const statusText =
                it.item_type === 'cloud'
                  ? 'CLOUD'
                  : it.prog_status === 'completed'
                    ? 'DONE'
                    : it.prog_status === 'reading'
                      ? 'READING'
                      : 'UNREAD';
              return (
                <article key={it.id} className="mg-book-card">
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
                        {fmtBadge}
                      </div>
                    )}
                    <span
                      className={`absolute top-[6px] left-[6px] h-[22px] px-1.5 inline-flex items-center ef-mono text-[10px] font-extrabold border ${
                        it.item_type === 'cloud'
                          ? 'bg-[rgba(24,26,31,0.88)] text-[#00ffa2] border-[rgba(0,255,162,0.5)]'
                          : 'bg-[rgba(24,26,31,0.88)] text-[#f3c704] border-[rgba(243,199,4,0.5)]'
                      }`}
                    >
                      {fmtBadge}
                    </span>
                    {it.unread_count > 0 && (
                      <span className="absolute top-[6px] right-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger)] text-white">
                        +{it.unread_count}
                      </span>
                    )}
                    <span className="absolute bottom-[6px] left-[6px] px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-extrabold bg-[rgba(18,20,25,0.86)] text-white/85 border border-white/20">
                      {statusText}
                    </span>
                    {it.local_pages ? (
                      <span className="absolute bottom-[6px] right-[6px] px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-extrabold bg-[rgba(18,20,25,0.88)] text-white/95 border border-white/20 tabular-nums">
                        {it.local_pages}P
                      </span>
                    ) : null}
                  </div>
                  <div className="p-2.5 flex flex-col gap-1 flex-1">
                    <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2">{it.title}</div>
                    <div className="text-[11.5px] text-[var(--text-2)] truncate">
                      {it.item_type === 'cloud'
                        ? it.latest_chapter || it.cloud_source_id
                        : it.author || '本地馆藏'}
                    </div>
                    <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex items-center justify-between">
                      <span className="ef-mono text-[10px] text-[var(--text-3)]">
                        {it.local_lang ? it.local_lang.toUpperCase() : it.item_type.toUpperCase()}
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
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <Modal
        open={renameTarget !== null}
        onClose={() => !renaming && setRenameTarget(null)}
        title="BOOKSHELF // 重命名书架"
        size="sm"
        footer={
          <>
            <Button variant="outline" disabled={renaming} onClick={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button variant="accent" disabled={renaming} type="submit" form="rd-rename-shelf-form">
              {renaming ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </>
        }
      >
        <form id="rd-rename-shelf-form" onSubmit={handleRenameSubmit} className="flex flex-col gap-3">
          <Field
            label="书架名称"
            value={renameDraft}
            onChange={e => setRenameDraft(e.target.value)}
            maxLength={40}
            autoFocus
            required
          />
        </form>
      </Modal>
    </section>
  );
}
