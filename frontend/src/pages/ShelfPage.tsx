import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AppSettings,
  type BookItem,
  type CloudDetailTarget,
  type CloudProgressItem,
  type ReaderSession,
  type ShelfGroup,
  type ShelfItem,
  type ShelfScope,
} from '../api/client';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  Modal,
  OptionGroup,
  Panel,
  SearchBar,
  useDialog,
  useToast,
} from '../components/endfield';

interface ShelfPageProps {
  userId: number;
  settings: Partial<AppSettings>;
  cloudEnabled: boolean;
  refreshTick: number;
  initialScope?: ShelfScope;
  onScopeChange?: (scope: ShelfScope) => void;
  onSelectLocalBook: (bookId: number) => void;
  onSelectCloudBook: (target: CloudDetailTarget) => void;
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

const shelfItemKey = (id: number) => `shelf:${id}`;
const localBookKey = (id: number) => `local:${id}`;
const cloudProgressKey = (item: CloudProgressItem) => `cloud:${item.source_id}\u0000${item.remote_id}`;

export function ShelfPage({
  userId,
  settings,
  cloudEnabled,
  refreshTick,
  initialScope,
  onScopeChange,
  onSelectLocalBook,
  onSelectCloudBook,
}: ShelfPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const cardDensity = settings.card_density || 'standard';

  const [defaultLocalShelfId, setDefaultLocalShelfId] = useState<number>(0);
  const [defaultCloudShelfId, setDefaultCloudShelfId] = useState<number>(0);
  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [readingBooks, setReadingBooks] = useState<BookItem[]>([]);
  const [completedBooks, setCompletedBooks] = useState<BookItem[]>([]);
  const [readingTotal, setReadingTotal] = useState(0);
  const [completedTotal, setCompletedTotal] = useState(0);
  const [cloudReading, setCloudReading] = useState<CloudProgressItem[]>([]);
  const [cloudCompleted, setCloudCompleted] = useState<CloudProgressItem[]>([]);
  const [cloudReadingTotal, setCloudReadingTotal] = useState(0);
  const [cloudCompletedTotal, setCloudCompletedTotal] = useState(0);
  const [loadingMoreProgress, setLoadingMoreProgress] = useState(false);
  const [activeTab, setActiveTab] = useState<ShelfTabId>('default');
  const [loading, setLoading] = useState(false);
  const [scope, setScope] = useState<ShelfScope>(() =>
    cloudEnabled && initialScope === 'cloud' ? 'cloud' : 'local',
  );

  const [newShelfName, setNewShelfName] = useState('');
  const [creating, setCreating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<ShelfGroup | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [checking, setChecking] = useState(false);
  const [shelfSearch, setShelfSearch] = useState('');

  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const readingBooksRef = useRef<BookItem[]>([]);
  const completedBooksRef = useRef<BookItem[]>([]);
  const cloudReadingRef = useRef<CloudProgressItem[]>([]);
  const cloudCompletedRef = useRef<CloudProgressItem[]>([]);
  const scopeRef = useRef<ShelfScope>(scope);
  readingBooksRef.current = readingBooks;
  completedBooksRef.current = completedBooks;
  cloudReadingRef.current = cloudReading;
  cloudCompletedRef.current = cloudCompleted;
  scopeRef.current = scope;

  const applyScope = useCallback(
    (nextScope: ShelfScope) => {
      const normalized: ShelfScope = cloudEnabled && nextScope === 'cloud' ? 'cloud' : 'local';
      if (scopeRef.current === normalized) return;
      scopeRef.current = normalized;
      setScope(normalized);
      setActiveTab('default');
      setBatchMode(false);
      setSelectedIds(new Set());
      setShelfSearch('');
      onScopeChange?.(normalized);
    },
    [cloudEnabled, onScopeChange],
  );

  useEffect(() => {
    const nextScope: ShelfScope = cloudEnabled && initialScope === 'cloud' ? 'cloud' : 'local';
    if (scopeRef.current !== nextScope) applyScope(nextScope);
  }, [cloudEnabled, initialScope, applyScope]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const fetchLocalPages = async (status: 'reading' | 'completed', loadedLen: number) => {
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
      const fetchCloudPages = async (status: 'reading' | 'completed', loadedLen: number) => {
        const pages = Math.max(1, Math.ceil(loadedLen / PROGRESS_PAGE_SIZE));
        const results = await Promise.all(
          Array.from({ length: pages }, (_, i) =>
            api.listCloudProgress({
              status,
              limit: PROGRESS_PAGE_SIZE,
              offset: i * PROGRESS_PAGE_SIZE,
            }),
          ),
        );
        const itemsOut: CloudProgressItem[] = [];
        const seen = new Set<string>();
        for (const res of results) {
          for (const item of res.items || []) {
            const key = `${item.source_id}\u0000${item.remote_id}`;
            if (!seen.has(key)) {
              seen.add(key);
              itemsOut.push(item);
            }
          }
        }
        const first = results[0];
        return {
          items: itemsOut,
          total: first?.total ?? itemsOut.length,
        };
      };
      const emptyCloud = { items: [] as CloudProgressItem[], total: 0 };
      const [sRes, lrRes, lcRes, crRes, ccRes] = await Promise.all([
        api.listShelves(),
        fetchLocalPages('reading', readingBooksRef.current.length),
        fetchLocalPages('completed', completedBooksRef.current.length),
        cloudEnabled
          ? fetchCloudPages('reading', cloudReadingRef.current.length)
          : Promise.resolve(emptyCloud),
        cloudEnabled
          ? fetchCloudPages('completed', cloudCompletedRef.current.length)
          : Promise.resolve(emptyCloud),
      ]);
      const everyShelf = sRes.shelves || [];
      const localShelvesNow = everyShelf.filter(s => (s.scope || 'local') === 'local');
      const cloudShelvesNow = everyShelf.filter(s => s.scope === 'cloud');
      const fallbackLocal =
        sRes.default_local_shelf_id || sRes.default_shelf_id || localShelvesNow[0]?.id || 0;
      const fallbackCloud = sRes.default_cloud_shelf_id || cloudShelvesNow[0]?.id || 0;
      const currentScope = scopeRef.current;
      const currentShelvesNow = currentScope === 'cloud' ? cloudShelvesNow : localShelvesNow;
      const currentDefaultId = currentScope === 'cloud' ? fallbackCloud : fallbackLocal;
      setDefaultLocalShelfId(fallbackLocal);
      setDefaultCloudShelfId(fallbackCloud);
      setShelves(everyShelf);
      setItems(sRes.items || []);
      setReadingBooks(lrRes.items);
      setCompletedBooks(lcRes.items);
      setReadingTotal(lrRes.total || lrRes.items.length);
      setCompletedTotal(lcRes.total || lcRes.items.length);
      setCloudReading(crRes.items);
      setCloudCompleted(ccRes.items);
      setCloudReadingTotal(crRes.total || crRes.items.length);
      setCloudCompletedTotal(ccRes.total || ccRes.items.length);
      setActiveTab(prev => {
        if (prev === 'default' || prev === 'reading' || prev === 'completed') return prev;
        return currentShelvesNow.some(g => String(g.id) === prev && g.id !== currentDefaultId)
          ? prev
          : 'default';
      });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [cloudEnabled, toast]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  useEffect(() => {
    setActiveTab('default');
    setBatchMode(false);
    setSelectedIds(new Set());
    setShelfSearch('');
    // Reset page-local state whenever the active user changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const loadMoreProgress = async () => {
    if (loadingMoreProgress) return;
    if (activeTab !== 'reading' && activeTab !== 'completed') return;
    const tab = activeTab;
    if (scope === 'cloud') {
      const cur = tab === 'reading' ? cloudReading : cloudCompleted;
      const total = tab === 'reading' ? cloudReadingTotal : cloudCompletedTotal;
      if (cur.length >= total) return;
      setLoadingMoreProgress(true);
      try {
        const res = await api.listCloudProgress({
          status: tab,
          limit: PROGRESS_PAGE_SIZE,
          offset: cur.length,
        });
        const append = res.items || [];
        const merge = (prev: CloudProgressItem[]) => {
          const seen = new Set(prev.map(item => `${item.source_id}\u0000${item.remote_id}`));
          return prev.concat(
            append.filter(item => !seen.has(`${item.source_id}\u0000${item.remote_id}`)),
          );
        };
        if (tab === 'reading') {
          setCloudReading(merge);
          setCloudReadingTotal(res.total ?? total);
        } else {
          setCloudCompleted(merge);
          setCloudCompletedTotal(res.total ?? total);
        }
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingMoreProgress(false);
      }
      return;
    }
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
    setShelfSearch('');
  };

  const localShelves = useMemo(
    () => shelves.filter(s => (s.scope || 'local') === 'local'),
    [shelves],
  );
  const cloudShelves = useMemo(
    () => shelves.filter(s => s.scope === 'cloud'),
    [shelves],
  );
  const localDefaultShelfId = defaultLocalShelfId || localShelves[0]?.id || 0;
  const cloudDefaultShelfId = defaultCloudShelfId || cloudShelves[0]?.id || 0;
  const activeShelves = scope === 'cloud' ? cloudShelves : localShelves;
  const activeDefaultShelfId =
    scope === 'cloud'
      ? defaultCloudShelfId || cloudShelves[0]?.id || 0
      : defaultLocalShelfId || localShelves[0]?.id || 0;
  const customShelves = useMemo(
    () => activeShelves.filter(g => g.id !== activeDefaultShelfId),
    [activeShelves, activeDefaultShelfId],
  );
  const scopeItemType = scope === 'cloud' ? 'cloud' : 'local';

  const isBuiltin = activeTab === 'default' || activeTab === 'reading' || activeTab === 'completed';
  const isProgressTab = activeTab === 'reading' || activeTab === 'completed';
  const activeCustom = useMemo(
    () => customShelves.find(g => String(g.id) === activeTab) || null,
    [customShelves, activeTab],
  );

  const defaultItems = useMemo(
    () => items.filter(i => i.shelf_id === activeDefaultShelfId && i.item_type === scopeItemType),
    [items, activeDefaultShelfId, scopeItemType],
  );

  const baseShelfItems = useMemo(() => {
    if (activeTab === 'default') return defaultItems;
    if (activeCustom) {
      return items.filter(i => i.shelf_id === activeCustom.id && i.item_type === scopeItemType);
    }
    return [];
  }, [activeTab, defaultItems, activeCustom, items, scopeItemType]);

  const baseProgressBooks = useMemo(() => {
    if (activeTab === 'reading') return readingBooks;
    if (activeTab === 'completed') return completedBooks;
    return [];
  }, [activeTab, readingBooks, completedBooks]);

  const baseCloudProgress = useMemo(() => {
    if (activeTab === 'reading') return cloudReading;
    if (activeTab === 'completed') return cloudCompleted;
    return [];
  }, [activeTab, cloudReading, cloudCompleted]);

  const normalizedSearch = shelfSearch.trim().toLowerCase();

  const visibleShelfItems = useMemo(
    () =>
      baseShelfItems.filter(it => {
        if (!normalizedSearch) return true;
        return (
          it.title.toLowerCase().includes(normalizedSearch) ||
          (it.author || '').toLowerCase().includes(normalizedSearch)
        );
      }),
    [baseShelfItems, normalizedSearch],
  );

  const visibleProgressBooks = useMemo(
    () =>
      baseProgressBooks.filter(b => {
        if (!normalizedSearch) return true;
        return (
          b.title.toLowerCase().includes(normalizedSearch) ||
          (b.author || '').toLowerCase().includes(normalizedSearch)
        );
      }),
    [baseProgressBooks, normalizedSearch],
  );

  const visibleCloudProgress = useMemo(
    () =>
      baseCloudProgress.filter(item => {
        if (!normalizedSearch) return true;
        return (
          item.title.toLowerCase().includes(normalizedSearch) ||
          (item.chapter_title || '').toLowerCase().includes(normalizedSearch)
        );
      }),
    [baseCloudProgress, normalizedSearch],
  );

  const localCnt = items.filter(i => i.item_type === 'local').length;
  const cloudCnt = items.filter(i => i.item_type === 'cloud').length;
  const localCustomCount = localShelves.filter(g => g.id !== localDefaultShelfId).length;
  const cloudCustomCount = cloudShelves.filter(g => g.id !== cloudDefaultShelfId).length;

  const panelTitle = isBuiltin
    ? BUILTIN_TITLES[activeTab as 'default' | 'reading' | 'completed']
    : `SHELF // ${activeCustom?.name || ''}`;

  const handleCreateShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newShelfName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const res = await api.createShelf(trimmed, scope);
      setNewShelfName('');
      switchTab(String(res.shelf.id));
      toast(scope === 'cloud' ? '云端书架已创建' : '本地书架已创建');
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
    if (!cloudEnabled) {
      toast('云端书库功能未开启，请在系统设置中开启 Suwayomi 内核');
      return;
    }
    setChecking(true);
    try {
      const res = await api.checkShelfUpdates();
      const base = `已检查 ${res.checked} 部云端追更，发现 ${res.updated} 部有新章节`;
      toast(res.errors?.length ? `${base}，${res.errors.length} 项失败` : base);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const handleBatchConfirm = async () => {
    if (selectedIds.size === 0) return;
    const selectedCount = selectedIds.size;
    const isCloudProgress = scope === 'cloud' && isProgressTab;
    const isLocalProgress = scope === 'local' && isProgressTab;
    const ok = await confirm({
      title: isProgressTab
        ? '移出所选记录'
        : scope === 'cloud'
          ? '移出云端书架作品'
          : '移出书架作品',
      message: isCloudProgress
        ? `将移出 ${selectedCount} 部云端作品并重置其阅读状态为未读，操作不可恢复。`
        : isLocalProgress
          ? `将移出 ${selectedCount} 部作品并重置其阅读进度，操作不可恢复。`
          : scope === 'cloud'
            ? `将从云端书架移出 ${selectedCount} 部作品，不会删除云端阅读进度。`
            : `将从当前书架移出 ${selectedCount} 部作品，不会删除本地磁盘文件。`,
      confirmLabel: '确认移出',
      danger: true,
    });
    if (!ok) return;
    try {
      if (isCloudProgress) {
        const targets = visibleCloudProgress.filter(item => selectedIds.has(cloudProgressKey(item)));
        await Promise.all(
          targets.map(item =>
            api.updateCloudProgressStatus({
              source_id: item.source_id,
              remote_id: item.remote_id,
              status: 'unread',
            }),
          ),
        );
        toast(`已移除 ${targets.length} 条云端阅读记录并重置为未读`);
      } else if (isLocalProgress) {
        const targets = visibleProgressBooks.filter(book => selectedIds.has(localBookKey(book.id)));
        await Promise.all(targets.map(book => api.updateBookStatus(book.id, 'unread')));
        toast(`已移除 ${targets.length} 条记录并重置阅读进度`);
      } else {
        const targets = visibleShelfItems.filter(item => selectedIds.has(shelfItemKey(item.id)));
        await Promise.all(targets.map(item => api.removeShelfItem(item.id)));
        toast(`已从${scope === 'cloud' ? '云端' : '当前'}书架移出 ${targets.length} 部作品`);
      }
      setBatchMode(false);
      setSelectedIds(new Set());
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleSelectKey = (key: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const openCloudShelfItem = (it: ShelfItem) => {
    const extra = it as ShelfItem & { source_id?: string; remote_id?: string };
    const sourceId = it.cloud_source_id || extra.source_id || '';
    const remoteId = it.cloud_remote_id || extra.remote_id || '';
    if (!sourceId || !remoteId) {
      toast('云端书架条目缺少来源或作品标识');
      return;
    }
    onSelectCloudBook({
      sourceId,
      remoteId,
      title: it.title,
      coverUrl: it.cover_url,
      author: it.author,
      backLabel: '书架',
      shelfItemId: it.id,
      unreadCount: it.unread_count,
    });
  };

  const openCloudProgressItem = (item: CloudProgressItem) => {
    onSelectCloudBook({
      sourceId: item.source_id,
      remoteId: item.remote_id,
      title: item.title,
      coverUrl: item.cover_url,
      backLabel: '书架',
    });
  };

  const removeSingleShelfItem = async (it: ShelfItem) => {
    const ok = await confirm({
      title: '移出书架',
      message:
        it.item_type === 'cloud'
          ? `确认将「${it.title}」移出当前云端书架？不会删除云端阅读进度。`
          : `确认将「${it.title}」移出当前书架？不会删除本地磁盘文件或阅读进度。`,
      confirmLabel: '确认移出',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.removeShelfItem(it.id);
      toast('已移出书架');
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const moveShelfItem = async (it: ShelfItem, shelfId: number) => {
    if (shelfId === it.shelf_id) return;
    const target = activeShelves.find(g => g.id === shelfId);
    try {
      await api.updateShelfItem(it.id, { shelf_id: shelfId });
      toast(`已移至「${target?.name || '目标书架'}」`);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const pills: { id: ShelfTabId; name: string; count: number }[] = [
    { id: 'default', name: '默认书架', count: defaultItems.length },
    { id: 'reading', name: '在读', count: scope === 'cloud' ? cloudReadingTotal : readingTotal },
    {
      id: 'completed',
      name: '已读',
      count: scope === 'cloud' ? cloudCompletedTotal : completedTotal,
    },
    ...customShelves.map(g => ({
      id: String(g.id),
      name: g.name,
      count: items.filter(i => i.shelf_id === g.id && i.item_type === scopeItemType).length,
    })),
  ];

  const curBatchKeys =
    scope === 'cloud' && isProgressTab
      ? visibleCloudProgress.map(cloudProgressKey)
      : isProgressTab
        ? visibleProgressBooks.map(book => localBookKey(book.id))
        : visibleShelfItems.map(item => shelfItemKey(item.id));

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 03 // PERSONAL BOOKSHELF"
        title="BOOKSHELF // 个人订阅架"
        desc="按作品维度管理默认书架、在读、已读与自定义书架，同步记录各作品阅读进度。"
        actions={
          <form onSubmit={handleCreateShelf} className="flex gap-2 items-center w-full sm:w-auto">
            <div className="flex-1 min-w-0 sm:flex-none">
              <Field
                value={newShelfName}
                onChange={e => setNewShelfName(e.target.value)}
                placeholder="新建书架名称..."
                maxLength={40}
                required
                className="sm:w-[210px]"
              />
            </div>
            <Button type="submit" variant="accent" disabled={creating} className="shrink-0">
              {creating ? '创建中...' : '+ 新建书架'}
            </Button>
          </form>
        }
      />

      {cloudEnabled && (
        <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-wrap items-center gap-2">
          <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[var(--text-3)]">
            DOMAIN // 书架分区
          </span>
          <OptionGroup<ShelfScope>
            size="md"
            value={scope}
            onChange={nextScope => applyScope(nextScope)}
            options={[
              { value: 'local', label: `本地书架 (${localCnt})` },
              { value: 'cloud', label: `云端书架 (${cloudCnt})` },
            ]}
          />
        </div>
      )}

      {scope === 'cloud' ? (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('default')}>
            <KpiCard label="CLOUD SHELF // 云端默认" value={defaultItems.length} sub={`共 ${cloudShelves.length} 个云端书架分组`} tone="default" />
          </div>
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('reading')}>
            <KpiCard label="READING // 云端正在读" value={cloudReadingTotal} sub="云端正在阅读中的作品" tone="default" />
          </div>
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('completed')}>
            <KpiCard label="COMPLETED // 云端已读完" value={cloudCompletedTotal} sub="云端已标记读完的作品" tone="default" />
          </div>
          <div className="min-w-0">
            <KpiCard label="CUSTOM // 云端自建书架" value={cloudCustomCount} sub="云端自定义书架分组" tone="default" />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('default')}>
            <KpiCard label="LOCAL SHELF // 本地默认" value={defaultItems.length} sub={`共 ${localShelves.length} 个本地书架分组`} tone="default" />
          </div>
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('reading')}>
            <KpiCard label="READING // 本地正在读" value={readingTotal} sub="本地正在阅读中的馆藏作品" tone="default" />
          </div>
          <div className="ef-pressable group cursor-pointer transition-transform hover:-translate-y-0.5 [&>div]:transition-colors [&>div]:hover:border-[var(--accent-ui)]" onClick={() => switchTab('completed')}>
            <KpiCard label="COMPLETED // 本地已读完" value={completedTotal} sub="本地已标记读完的馆藏作品" tone="default" />
          </div>
          <div className="min-w-0">
            <KpiCard label="CUSTOM // 本地自建书架" value={localCustomCount} sub="本地自定义书架分组" tone="default" />
          </div>
        </div>
      )}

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

      <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-wrap items-center gap-2">
        <SearchBar
          value={shelfSearch}
          onChange={setShelfSearch}
          onClear={() => setShelfSearch('')}
          placeholder="在当前书架中搜索书名或作者..."
          prefix="SHELF >"
        />
      </div>

      <Panel
        idx={scope === 'cloud' ? 'CLOUD' : 'LOCAL'}
        title={panelTitle}
        headRight={
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {scope === 'cloud' && cloudEnabled && !isProgressTab && (
              <Button size="sm" variant="topbar" disabled={checking} onClick={() => void checkUpdates()}>
                {checking ? '检查中...' : '↻ 检查更新'}
              </Button>
            )}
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
        {batchMode && (
          <div className="ef-anim-page flex items-center justify-between gap-2.5 px-4 py-2.5 bg-[var(--surface-2)] border-b border-[var(--border)] flex-wrap">
            <span className="ef-mono text-[12px] font-extrabold text-[var(--accent-tag-fg)]">
              已选 {selectedIds.size} 项
            </span>
            <div className="flex gap-1.5 items-center flex-wrap">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (selectedIds.size === curBatchKeys.length) setSelectedIds(new Set());
                  else setSelectedIds(new Set(curBatchKeys));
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
          {scope === 'cloud' && isProgressTab ? (
            visibleCloudProgress.length === 0 ? (
              <div className="p-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                {loading
                  ? '正在加载云端作品列表...'
                  : activeTab === 'reading'
                    ? '暂无云端在读书籍。'
                    : '暂无云端已读书籍。'}
              </div>
            ) : (
              <>
                <div
                  key={`${scope}-${activeTab}`}
                  className={`ef-anim-fade mg-poster-grid density-${cardDensity} transition-opacity duration-150 ${
                    loading ? 'opacity-60 pointer-events-none' : 'opacity-100'
                  }`}
                >
                  {visibleCloudProgress.map(item => {
                    const key = cloudProgressKey(item);
                    const selected = selectedIds.has(key);
                    const chapterNo = Math.max(1, (item.chapter_index || 0) + 1);
                    const pageNo = Math.max(1, (item.page_index || 0) + 1);
                    const totalPages = Math.max(1, item.total_pages || 1);
                    return (
                      <article
                        key={`${item.source_id}-${item.remote_id}`}
                        className={`mg-book-card ${batchMode && selected ? '!border-[var(--accent-ui)] ring-1 ring-[var(--accent-ui)]' : ''}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (batchMode) toggleSelectKey(key);
                          else openCloudProgressItem(item);
                        }}
                        onKeyDown={e => {
                          if (e.key !== 'Enter' && e.key !== ' ') return;
                          e.preventDefault();
                          if (batchMode) toggleSelectKey(key);
                          else openCloudProgressItem(item);
                        }}
                      >
                        <div className="mg-book-cover">
                          <ShelfCover url={item.cover_url || ''} alt={item.title} badge="CLOUD" />
                          <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.45)]">
                            CLOUD
                          </span>
                          {batchMode && (
                            <button
                              type="button"
                              aria-label={selected ? '取消选择' : '选择作品'}
                              onClick={e => {
                                e.stopPropagation();
                                toggleSelectKey(key);
                              }}
                              className={`absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                                selected
                                  ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                                  : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                              }`}
                            >
                              {selected ? '✓' : ''}
                            </button>
                          )}
                        </div>
                        <div className="p-2.5 flex flex-col gap-1.5 flex-1">
                          <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2 leading-[1.35]">
                            {item.title}
                          </div>
                          <div className="text-[11.5px] text-[var(--text-2)] truncate">
                            {item.chapter_title || item.source_id}
                          </div>
                          <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex items-center justify-between gap-1.5">
                            <span className="ef-mono text-[10px] font-bold text-[var(--text-3)]">
                              {activeTab === 'completed' ? 'DONE' : 'READING'}
                            </span>
                            <span className="ef-mono text-[10.5px] font-bold text-[var(--text-2)] text-right">
                              第 {chapterNo} 话 · P{pageNo}/{totalPages}
                            </span>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
                {visibleCloudProgress.length <
                  (activeTab === 'reading' ? cloudReadingTotal : cloudCompletedTotal) && (
                  <div className="pt-3 flex justify-center">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={loadingMoreProgress}
                      onClick={() => void loadMoreProgress()}
                    >
                      {loadingMoreProgress
                        ? '正在加载...'
                        : `加载更多 (${visibleCloudProgress.length} / ${
                            activeTab === 'reading' ? cloudReadingTotal : cloudCompletedTotal
                          })`}
                    </Button>
                  </div>
                )}
              </>
            )
          ) : isProgressTab ? (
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
                  const key = localBookKey(b.id);
                  const selected = selectedIds.has(key);
                  const fmtBadge = (b.format_badge || b.format || 'IMG').toUpperCase();
                  return (
                    <article
                      key={b.id}
                      className={`mg-book-card ${batchMode && selected ? '!border-[var(--accent-ui)] ring-1 ring-[var(--accent-ui)]' : ''}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (batchMode) toggleSelectKey(key);
                        else onSelectLocalBook(b.id);
                      }}
                      onKeyDown={e => {
                        if (e.key !== 'Enter' && e.key !== ' ') return;
                        e.preventDefault();
                        if (batchMode) toggleSelectKey(key);
                        else onSelectLocalBook(b.id);
                      }}
                    >
                      <div
                        className="mg-book-cover"
                      >
                        <ShelfCover url={b.cover_url || ''} alt={b.title} badge={fmtBadge} />
                        <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.45)]">
                          {fmtBadge}
                        </span>
                        {batchMode && (
                          <button
                            type="button"
                            aria-label={selected ? '取消选择' : '选择作品'}
                            onClick={e => {
                              e.stopPropagation();
                              toggleSelectKey(key);
                            }}
                            className={`absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                              selected
                                ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                                : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                            }`}
                          >
                            {selected ? '✓' : ''}
                          </button>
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
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              if (!batchMode) onSelectLocalBook(b.id);
                            }}
                            className="ef-pressable border-0 bg-transparent p-0 ef-mono text-[10.5px] text-[var(--text-3)] cursor-pointer hover:text-[var(--text)]"
                          >
                            {b.progress ? `${Math.round(b.progress.scroll_pct || 0)}%` : `${b.page_count}P`}
                          </button>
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
                const key = shelfItemKey(it.id);
                const selected = selectedIds.has(key);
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
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      if (batchMode) {
                        toggleSelectKey(key);
                        return;
                      }
                      if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                      else if (it.item_type === 'cloud') openCloudShelfItem(it);
                    }}
                    onKeyDown={e => {
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      e.preventDefault();
                      if (batchMode) {
                        toggleSelectKey(key);
                        return;
                      }
                      if (it.item_type === 'local' && it.book_id) onSelectLocalBook(it.book_id);
                      else if (it.item_type === 'cloud') openCloudShelfItem(it);
                    }}
                  >
                    <div className="mg-book-cover">
                      <ShelfCover url={it.cover_url || ''} alt={it.title} badge={fmtBadge} />
                      <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.45)]">
                        {fmtBadge}
                      </span>
                      {batchMode ? (
                        <button
                          type="button"
                          aria-label={selected ? '取消选择' : '选择作品'}
                          onClick={e => {
                            e.stopPropagation();
                            toggleSelectKey(key);
                          }}
                          className={`absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                            selected
                              ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                              : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                          }`}
                        >
                          {selected ? '✓' : ''}
                        </button>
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
                      <div className="mt-auto pt-1.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-1.5">
                        <span className="ef-mono text-[10px] font-bold text-[var(--text-3)]">{statusText}</span>
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                          {activeShelves.length > 1 && (
                            <Dropdown
                              size="sm"
                              value={String(it.shelf_id)}
                              active={activeCustom !== null}
                              onChange={value => {
                                const nextShelfId = Number(value);
                                if (Number.isFinite(nextShelfId)) {
                                  void moveShelfItem(it, nextShelfId);
                                }
                              }}
                              options={activeShelves.map(g => ({ value: String(g.id), label: g.name }))}
                              className="!w-auto max-w-full [&>button]:!h-[28px] [&>button]:!px-2 [&>button]:!text-[10.5px]"
                            />
                          )}
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              if (!batchMode) void removeSingleShelfItem(it);
                            }}
                            className="ef-pressable bg-transparent border-0 p-0 text-[11px] font-bold text-[var(--danger)] cursor-pointer hover:underline"
                          >
                            移出
                          </button>
                        </div>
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
