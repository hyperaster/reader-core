import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AppSettings,
  type BookItem,
  type ReaderSession,
  type ShelfGroup,
  type ShelfItem,
} from '../api/client';
import { Button, Field, HeroBanner, KpiCard, Modal, Panel, useDialog, useToast } from '../components/endfield';

interface ShelfPageProps {
  settings: Partial<AppSettings>;
  refreshTick: number;
  onSelectLocalBook: (bookId: number) => void;
  onOpenReader: (session: ReaderSession) => void;
}

const PROGRESS_PAGE_SIZE = 100;

function ShelfCover({ url, alt, badge }: { url: string; alt: string; badge: string }) {
  const [err, setErr] = useState(false);
  useEffect(() => {
    setErr(false);
  }, [url]);
  if (!url || err) {
    return (
      <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">
        {badge}
      </div>
    );
  }
  return <img src={url} alt={alt} loading="lazy" onError={() => setErr(true)} />;
}

type ShelfTabId = 'default' | 'reading' | 'completed' | string;

const BUILTIN_TITLES: Record<'default' | 'reading' | 'completed', string> = {
  default: 'SHELF // 默认书架',
  reading: 'READING // 在读书籍',
  completed: 'COMPLETED // 已读书籍',
};

export function ShelfPage({ settings, refreshTick, onSelectLocalBook, onOpenReader }: ShelfPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const cardDensity = settings.card_density || 'standard';

  const [defaultShelfId, setDefaultShelfId] = useState<number>(0);
  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [readingBooks, setReadingBooks] = useState<BookItem[]>([]);
  const [completedBooks, setCompletedBooks] = useState<BookItem[]>([]);
  const [readingTotal, setReadingTotal] = useState(0);
  const [completedTotal, setCompletedTotal] = useState(0);
  const [loadingMoreProgress, setLoadingMoreProgress] = useState(false);
  const [activeTab, setActiveTab] = useState<ShelfTabId>('default');
  const [loading, setLoading] = useState(false);

  const [newShelfName, setNewShelfName] = useState('');
  const [creating, setCreating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<ShelfGroup | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [checking, setChecking] = useState(false);

  // Batch remove mode for built-in tabs (默认书架 / 在读 / 已读)
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const readingBooksRef = useRef<BookItem[]>([]);
  const completedBooksRef = useRef<BookItem[]>([]);
  readingBooksRef.current = readingBooks;
  completedBooksRef.current = completedBooks;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const fetchPages = async (status: 'reading' | 'completed', loadedLen: number) => {
        const pages = Math.max(1, Math.ceil(loadedLen / PROGRESS_PAGE_SIZE));
        const results = await Promise.all(
          Array.from({ length: pages }, (_, i) =>
            api.listBooks({ status, page: i + 1, page_size: PROGRESS_PAGE_SIZE }),
          ),
        );
        const itemsOut: BookItem[] = [];
        const seen = new Set<number>();
        for (const res of results) {
          for (const b of res.items || []) {
            if (!seen.has(b.id)) {
              seen.add(b.id);
              itemsOut.push(b);
            }
          }
        }
        const first = results[0];
        const last = results[results.length - 1];
        return {
          items: itemsOut,
          total: first?.total ?? itemsOut.length,
          totalPages: last?.total_pages ?? 1,
          page: last?.page ?? 1,
        };
      };
      const [sRes, rRes, cRes] = await Promise.all([
        api.shelves(),
        fetchPages('reading', readingBooksRef.current.length),
        fetchPages('completed', completedBooksRef.current.length),
      ]);
      const defId = sRes.default_shelf_id || sRes.shelves[0]?.id || 0;
      setDefaultShelfId(defId);
      setShelves(sRes.shelves);
      setItems(sRes.items);
      setReadingBooks(rRes.items);
      setCompletedBooks(cRes.items);
      setReadingTotal(rRes.total || rRes.items.length);
      setCompletedTotal(cRes.total || cRes.items.length);
      setActiveTab(prev => {
        if (prev === 'default' || prev === 'reading' || prev === 'completed') return prev;
        return sRes.shelves.some(g => String(g.id) === prev && g.id !== defId) ? prev : 'default';
      });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const loadMoreProgress = async () => {
    if (loadingMoreProgress) return;
    if (activeTab !== 'reading' && activeTab !== 'completed') return;
    const tab = activeTab;
    const cur = tab === 'reading' ? readingBooks : completedBooks;
    const total = tab === 'reading' ? readingTotal : completedTotal;
    if (cur.length >= total) return;
    setLoadingMoreProgress(true);
    try {
      const nextPage = Math.floor(cur.length / PROGRESS_PAGE_SIZE) + 1;
      const res = await api.listBooks({ status: tab, page: nextPage, page_size: PROGRESS_PAGE_SIZE });
      const append = res.items || [];
      if (tab === 'reading') {
        setReadingBooks(prev => {
          const seen = new Set(prev.map(b => b.id));
          return prev.concat(append.filter(b => !seen.has(b.id)));
        });
        setReadingTotal(res.total || total);
      } else {
        setCompletedBooks(prev => {
          const seen = new Set(prev.map(b => b.id));
          return prev.concat(append.filter(b => !seen.has(b.id)));
        });
        setCompletedTotal(res.total || total);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMoreProgress(false);
    }
  };

  const switchTab = (next: ShelfTabId) => {
    setActiveTab(next);
    setBatchMode(false);
    setSelectedIds(new Set());
  };

  const customShelves = useMemo(
    () => shelves.filter(g => g.id !== defaultShelfId),
    [shelves, defaultShelfId],
  );

  const isBuiltin = activeTab === 'default' || activeTab === 'reading' || activeTab === 'completed';
  const activeCustom = useMemo(
    () => customShelves.find(g => String(g.id) === activeTab) || null,
    [customShelves, activeTab],
  );

  const defaultItems = useMemo(
    () => items.filter(i => i.shelf_id === defaultShelfId),
    [items, defaultShelfId],
  );

  const visibleShelfItems = useMemo(() => {
    if (activeTab === 'default') return defaultItems;
    if (activeCustom) return items.filter(i => i.shelf_id === activeCustom.id);
    return [];
  }, [activeTab, defaultItems, activeCustom, items]);

  const visibleProgressBooks = useMemo(() => {
    if (activeTab === 'reading') return readingBooks;
    if (activeTab === 'completed') return completedBooks;
    return [];
  }, [activeTab, readingBooks, completedBooks]);

  const localCnt = items.filter(i => i.item_type === 'local').length;
  const cloudCnt = items.filter(i => i.item_type === 'cloud').length;
  const completedCnt = completedTotal;
  const readingCnt = readingTotal;

  const panelTitle = isBuiltin
    ? BUILTIN_TITLES[activeTab as 'default' | 'reading' | 'completed']
    : `SHELF // ${activeCustom?.name || ''}`;

  const handleCreateShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newShelfName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const res = await api.createShelf(trimmed);
      setNewShelfName('');
      switchTab(String(res.shelf.id));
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
      title: '删除书架',
      message: `确认删除书架「${g.name}」及其内收藏记录？不会删除本地磁盘文件。`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteShelf(g.id);
      if (activeTab === String(g.id)) switchTab('default');
      toast('书架已删除');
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

  const handleBatchConfirm = async () => {
    const ids = Array.from(selectedIds);
    if (!ids.length) return;
    const isDefaultTab = activeTab === 'default';
    const ok = await confirm({
      title: isDefaultTab ? '移出默认书架' : '移出所选记录',
      message: isDefaultTab
        ? `将从默认书架移出 ${ids.length} 部作品，不会删除本地磁盘文件。`
        : `将移出 ${ids.length} 部作品并重置其阅读进度，操作不可恢复。`,
      confirmLabel: '确认移出',
      danger: true,
    });
    if (!ok) return;
    try {
      if (isDefaultTab) {
        await Promise.all(ids.map(id => api.removeShelfItem(id)));
        toast(`已移出 ${ids.length} 部书架作品`);
      } else {
        await Promise.all(ids.map(bookId => api.updateBookStatus(bookId, 'unread')));
        toast(`已移除 ${ids.length} 条记录并重置阅读进度`);
      }
      setBatchMode(false);
      setSelectedIds(new Set());
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleSelectId = (id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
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

  const pills: { id: ShelfTabId; name: string; count: number }[] = [
    { id: 'default', name: '默认书架', count: defaultItems.length },
    { id: 'reading', name: '在读', count: readingTotal },
    { id: 'completed', name: '已读', count: completedTotal },
    ...customShelves.map(g => ({
      id: String(g.id),
      name: g.name,
      count: items.filter(i => i.shelf_id === g.id).length,
    })),
  ];

  const curBatchTotalIds =
    activeTab === 'default'
      ? defaultItems.map(i => i.id)
      : visibleProgressBooks.map(b => b.id);

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 03 // PERSONAL BOOKSHELF"
        title="BOOKSHELF // 个人订阅架"
        desc="按作品维度管理默认书架、在读、已读与自定义书架，同步记录各作品阅读进度。"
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
        <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('default')}>
          <KpiCard label="LOCAL // 本地收藏" value={localCnt} sub={`共 ${shelves.length} 个书架分组`} tone="default" />
        </div>
        <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('default')}>
          <KpiCard label="CLOUD // 云端收藏" value={cloudCnt} sub="支持追更的云端订阅" tone="default" />
        </div>
        <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('completed')}>
          <KpiCard label="COMPLETED // 已读" value={completedCnt} sub="已标记读完的馆藏作品" tone="default" />
        </div>
        <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('reading')}>
          <KpiCard label="READING // 在读" value={readingCnt} sub="当前正在阅读中的作品" tone="default" />
        </div>
      </div>

      {/* Shelf Group Tabs (1:1 unified with VOICE HUB CollectionsPage) */}
      <div className="flex flex-wrap items-center gap-1.5 bg-[var(--surface)] border border-[var(--border)] p-3">
        {pills.map(p => (
          <Button
            key={p.id}
            size="sm"
            variant={activeTab === p.id ? 'accent' : 'outline'}
            onClick={() => switchTab(p.id)}
          >
            {p.name} ({p.count})
          </Button>
        ))}
      </div>

      <Panel
        idx="SHF"
        title={panelTitle}
        headRight={
          <div className="flex items-center gap-2">
            {activeTab === 'default' && cloudCnt > 0 && (
              <Button size="sm" variant="topbar" disabled={checking} onClick={() => void checkUpdates()}>
                {checking ? '检查中...' : '↻ 检查更新'}
              </Button>
            )}
            {isBuiltin && (
              <Button
                size="sm"
                variant={batchMode ? 'danger' : 'topbar'}
                onClick={() => {
                  setBatchMode(m => {
                    if (m) setSelectedIds(new Set());
                    return !m;
                  });
                }}
              >
                {batchMode ? '取消多选' : '批量移出'}
              </Button>
            )}
            {activeCustom && (
              <>
                <Button
                  size="sm"
                  variant="topbar"
                  onClick={() => {
                    setRenameTarget(activeCustom);
                    setRenameDraft(activeCustom.name);
                  }}
                >
                  ✎ 重命名
                </Button>
                <Button size="sm" variant="danger" onClick={() => void deleteGroup(activeCustom)}>
                  删除书架
                </Button>
              </>
            )}
          </div>
        }
        bodyClassName="p-0"
      >
        {batchMode && isBuiltin && (
          <div className="ef-anim-page flex items-center justify-between gap-2.5 px-4 py-2.5 bg-[var(--surface-2)] border-b border-[var(--border)] flex-wrap">
            <span className="ef-mono text-[12px] font-extrabold text-[var(--accent-tag-fg)]">
              已选 {selectedIds.size} 项
            </span>
            <div className="flex gap-1.5 items-center">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (selectedIds.size === curBatchTotalIds.length) setSelectedIds(new Set());
                  else setSelectedIds(new Set(curBatchTotalIds));
                }}
              >
                全选
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={selectedIds.size === 0}
                onClick={() => void handleBatchConfirm()}
              >
                移出所选
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setBatchMode(false);
                  setSelectedIds(new Set());
                }}
              >
                取消
              </Button>
            </div>
          </div>
        )}

        <div className="p-4">
          {activeTab === 'reading' || activeTab === 'completed' ? (
            visibleProgressBooks.length === 0 ? (
              <div className="p-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                {loading ? '正在加载作品列表...' : activeTab === 'reading' ? '暂无在读书籍。' : '暂无已读书籍。'}
              </div>
            ) : (
              <>
              <div
                key={activeTab}
                className={`ef-anim-fade mg-poster-grid density-${cardDensity} transition-opacity duration-150 ${
                  loading ? 'opacity-60 pointer-events-none' : 'opacity-100'
                }`}
              >
                {visibleProgressBooks.map(b => {
                  const selected = selectedIds.has(b.id);
                  const fmtBadge = (b.format_badge || b.format || 'IMG').toUpperCase();
                  return (
                    <article
                      key={b.id}
                      className={`mg-book-card ${batchMode && selected ? '!border-[var(--accent-ui)] ring-1 ring-[var(--accent-ui)]' : ''}`}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (batchMode) toggleSelectId(b.id);
                          else onSelectLocalBook(b.id);
                        }}
                        onKeyDown={e => {
                          if (e.key !== 'Enter') return;
                          if (batchMode) toggleSelectId(b.id);
                          else onSelectLocalBook(b.id);
                        }}
                        className="mg-book-cover"
                      >
                        <ShelfCover url={b.cover_url || ''} alt={b.title} badge={fmtBadge} />
                        <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.45)]">
                          {fmtBadge}
                        </span>
                        {batchMode && (
                          <span
                            className={`absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                              selected
                                ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                                : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                            }`}
                          >
                            {selected ? '✓' : ''}
                          </span>
                        )}
                      </div>
                      <div className="p-2.5 flex flex-col gap-1.5 flex-1">
                        <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2 leading-[1.35]">
                          {b.title}
                        </div>
                        <div className="text-[11.5px] text-[var(--text-2)] truncate">
                          {b.author || '本地馆藏'}
                        </div>
                        <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex items-center justify-between gap-1.5">
                          <span className="ef-mono text-[10px] font-bold text-[var(--text-3)]">
                            {activeTab === 'completed' ? 'DONE' : 'READING'}
                          </span>
                          <span className="ef-mono text-[10.5px] text-[var(--text-3)]">
                            {b.progress ? `${Math.round(b.progress.scroll_pct || 0)}%` : `${b.page_count}P`}
                          </span>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
              {visibleProgressBooks.length < (activeTab === 'reading' ? readingTotal : completedTotal) && (
                <div className="pt-3 flex justify-center">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={loadingMoreProgress}
                    onClick={() => void loadMoreProgress()}
                  >
                    {loadingMoreProgress
                      ? '正在加载...'
                      : `加载更多 (${visibleProgressBooks.length} / ${
                          activeTab === 'reading' ? readingTotal : completedTotal
                        })`}
                  </Button>
                </div>
              )}
              </>
            )
          ) : visibleShelfItems.length === 0 ? (
            <div className="p-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
              {loading ? '正在加载书架内容...' : '当前书架暂无收藏。可在「本地书库」卡片右上角点击星标，或在详情页加入书架。'}
            </div>
          ) : (
            <div
              key={activeTab}
              className={`ef-anim-fade mg-poster-grid density-${cardDensity} transition-opacity duration-150 ${
                loading ? 'opacity-60 pointer-events-none' : 'opacity-100'
              }`}
            >
              {visibleShelfItems.map(it => {
                const selected = selectedIds.has(it.id);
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
                  <article
                    key={it.id}
                    className={`mg-book-card ${batchMode && selected ? '!border-[var(--accent-ui)] ring-1 ring-[var(--accent-ui)]' : ''}`}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (batchMode && activeTab === 'default') {
                          toggleSelectId(it.id);
                          return;
                        }
                        if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                        else void openCloudItem(it);
                      }}
                      onKeyDown={e => {
                        if (e.key !== 'Enter') return;
                        if (batchMode && activeTab === 'default') {
                          toggleSelectId(it.id);
                          return;
                        }
                        if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                        else void openCloudItem(it);
                      }}
                      className="mg-book-cover"
                    >
                      <ShelfCover url={it.cover_url || ''} alt={it.title} badge={fmtBadge} />
                      <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.45)]">
                        {fmtBadge}
                      </span>
                      {batchMode && activeTab === 'default' ? (
                        <span
                          className={`absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                            selected
                              ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                              : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                          }`}
                        >
                          {selected ? '✓' : ''}
                        </span>
                      ) : it.unread_count > 0 ? (
                        <span className="absolute top-[6px] right-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[#ff4769] text-white">
                          +{it.unread_count} 新章
                        </span>
                      ) : null}
                    </div>
                    <div className="p-2.5 flex flex-col gap-1.5 flex-1">
                      <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2 leading-[1.35]">
                        {it.title}
                      </div>
                      <div className="text-[11.5px] text-[var(--text-2)] truncate">
                        {it.author || (it.item_type === 'cloud' ? it.cloud_source_id : '本地馆藏')}
                      </div>
                      <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex items-center justify-between gap-1.5">
                        <span className="ef-mono text-[10px] font-bold text-[var(--text-3)]">{statusText}</span>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await api.removeShelfItem(it.id);
                              toast('已移出书架');
                              await load();
                            } catch (e) {
                              toast(e instanceof Error ? e.message : String(e));
                            }
                          }}
                          className="ef-pressable bg-transparent border-0 p-0 text-[11px] font-bold text-[var(--danger)] cursor-pointer hover:underline"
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
        </div>
      </Panel>

      <Modal
        open={Boolean(renameTarget)}
        onClose={() => !renaming && setRenameTarget(null)}
        title="SHELF // 重命名书架"
        size="sm"
        footer={
          <>
            <Button variant="outline" disabled={renaming} onClick={() => setRenameTarget(null)}>
              取消
            </Button>
            <Button variant="accent" disabled={renaming} type="submit" form="rh-rename-shelf-form">
              {renaming ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </>
        }
      >
        <form id="rh-rename-shelf-form" onSubmit={handleRenameSubmit} className="flex flex-col gap-3">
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
