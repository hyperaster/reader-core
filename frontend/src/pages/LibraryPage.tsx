import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type BookItem,
  type LibraryFacets,
  type LibraryStats,
} from '../api/client';
import { Button, Dropdown, HeroBanner, KpiCard, OptionGroup, SearchBar, useToast } from '../components/endfield';
import { BookCard } from '../components/manga/BookCard';

interface LibraryPageProps {
  userId?: number;
  settings: Partial<AppSettings>;
  refreshTick: number;
  hasOverlayAbove?: boolean;
  onSelectBook: (bookId: number) => void;
}

interface FilterState {
  q: string;
  kind: '' | 'manga' | 'ebook';
  category: string;
  author: string;
  lang: string;
  fmt: string;
  rating: string;
  readStatus: string;
  sort: string;
}

const DEFAULT_FILTERS: FilterState = {
  q: '',
  kind: '',
  category: '',
  author: '',
  lang: '',
  fmt: '',
  rating: '',
  readStatus: '',
  sort: 'updated_desc',
};

function filterStorageKey(userId?: number) {
  return `rdhub_library_filters_u${userId || 0}_v1`;
}

function loadSavedFilters(userId?: number): FilterState {
  try {
    const raw = localStorage.getItem(filterStorageKey(userId));
    if (!raw) return DEFAULT_FILTERS;
    const parsed = JSON.parse(raw) as Partial<FilterState>;
    const merged = { ...DEFAULT_FILTERS, ...parsed };
    if (merged.kind !== '' && merged.kind !== 'manga' && merged.kind !== 'ebook') merged.kind = '';
    if (merged.readStatus !== '' && merged.readStatus !== 'unread' && merged.readStatus !== 'reading' && merged.readStatus !== 'completed') {
      merged.readStatus = '';
    }
    if (!SORT_OPTIONS.some(o => o.value === merged.sort)) merged.sort = DEFAULT_FILTERS.sort;
    return merged;
  } catch {
    return DEFAULT_FILTERS;
  }
}

const LANG_LABELS: Record<string, string> = {
  ZH: '中文 (ZH)',
  JA: '日文 (JA)',
  EN: '英文 (EN)',
};

const FMT_LABELS: Record<string, string> = {
  arc: 'ARC 压缩包',
  epub: 'EPUB',
  pdf: 'PDF',
  txt: 'TXT',
};

const RATING_LABELS: Record<string, string> = {
  all: '全年龄',
  r15: 'R-15',
  r18: 'R-18',
};

const SORT_OPTIONS = [
  { value: 'updated_desc', label: '最近入库：降序' },
  { value: 'updated_asc', label: '最近入库：升序' },
  { value: 'title_asc', label: '书名：A-Z / 0-9' },
  { value: 'title_desc', label: '书名：Z-A / 9-0' },
  { value: 'date_desc', label: '出版日期：降序' },
  { value: 'date_asc', label: '出版日期：升序' },
  { value: 'recent', label: '最近阅读' },
  { value: 'random', label: '随机推荐' },
];

export function LibraryPage({
  userId,
  settings,
  refreshTick,
  hasOverlayAbove = false,
  onSelectBook,
}: LibraryPageProps) {
  const { toast } = useToast();
  const browseLayout = settings.browse_layout || 'pagination';
  const cardDensity = settings.card_density || 'standard';
  const pageSize = settings.page_size || 30;

  const [filters, setFilters] = useState<FilterState>(() => loadSavedFilters(userId));
  const [searchDraft, setSearchDraft] = useState<string>(() => loadSavedFilters(userId).q);

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [facets, setFacets] = useState<LibraryFacets>({
    categories: [],
    authors: [],
    langs: [],
    formats: [],
    ratings: [],
    statuses: [],
  });
  const [books, setBooks] = useState<BookItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [dataRefreshSeq, setDataRefreshSeq] = useState(0);

  const booksAbortRef = useRef<AbortController | null>(null);
  const facetsAbortRef = useRef<AbortController | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const lastRefreshTickRef = useRef(refreshTick);
  const pendingRefreshRef = useRef(false);
  const lastBooksRefreshSeqRef = useRef(dataRefreshSeq);
  const busyStarIds = useRef<Set<number>>(new Set());

  // Persist filters across navigation
  useEffect(() => {
    try {
      localStorage.setItem(filterStorageKey(userId), JSON.stringify(filters));
    } catch {}
  }, [filters, userId]);

  // Debounce search typing
  useEffect(() => {
    const trimmed = searchDraft.trim();
    if (trimmed === filters.q) return;
    const tid = window.setTimeout(() => {
      setFilters(prev => ({ ...prev, q: trimmed }));
    }, 240);
    return () => window.clearTimeout(tid);
  }, [searchDraft, filters.q]);

  const updateFilter = useCallback(<K extends keyof FilterState>(key: K, val: FilterState[K]) => {
    setFilters(prev => {
      if (key === 'kind') {
        return {
          ...prev,
          kind: val as FilterState['kind'],
          category: '',
          author: '',
          fmt: '',
        };
      }
      return { ...prev, [key]: val };
    });
  }, []);

  const resetFilters = useCallback(() => {
    setSearchDraft('');
    setFilters(DEFAULT_FILTERS);
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const sRes = await api.libraryStats();
      setStats(sRes.stats);
    } catch {}
  }, []);

  const loadFacets = useCallback(async () => {
    facetsAbortRef.current?.abort();
    const ac = new AbortController();
    facetsAbortRef.current = ac;
    try {
      const fRes = await api.libraryFacets(
        {
          q: filters.q,
          kind: filters.kind,
          category: filters.category,
          author: filters.author,
          lang: filters.lang,
          format: filters.fmt,
          rating: filters.rating,
          status: filters.readStatus,
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      setFacets({
        categories: fRes.categories,
        authors: fRes.authors,
        langs: fRes.langs,
        formats: fRes.formats,
        ratings: fRes.ratings,
        statuses: fRes.statuses || [],
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
    }
  }, [
    filters.q,
    filters.kind,
    filters.category,
    filters.author,
    filters.lang,
    filters.fmt,
    filters.rating,
    filters.readStatus,
  ]);

  const loadBooks = useCallback(
    async (targetPage: number, append = false) => {
      booksAbortRef.current?.abort();
      const ac = new AbortController();
      booksAbortRef.current = ac;
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const res = await api.listBooks(
          {
            q: filters.q,
            kind: filters.kind,
            category: filters.category,
            author: filters.author,
            lang: filters.lang,
            format: filters.fmt,
            rating: filters.rating,
            status: filters.readStatus,
            sort: filters.sort,
            page: targetPage,
            page_size: pageSize,
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        setBooks(prev => {
          if (!append) return res.items;
          const seen = new Set(prev.map(b => b.id));
          return prev.concat(res.items.filter(b => !seen.has(b.id)));
        });
        setTotal(res.total);
        setTotalPages(res.total_pages);
        setPage(res.page);
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return;
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (!ac.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [filters, pageSize, toast],
  );

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    void loadFacets();
    return () => {
      facetsAbortRef.current?.abort();
    };
  }, [loadFacets]);

  useEffect(() => {
    void loadBooks(1, false);
    return () => {
      booksAbortRef.current?.abort();
    };
  }, [loadBooks]);

  // When refreshTick advances while an overlay is open, defer until the overlay closes.
  useEffect(() => {
    if (lastRefreshTickRef.current === refreshTick) return;
    lastRefreshTickRef.current = refreshTick;
    if (hasOverlayAbove) {
      pendingRefreshRef.current = true;
      return;
    }
    pendingRefreshRef.current = false;
    void loadStats();
    void loadFacets();
    setDataRefreshSeq(v => v + 1);
  }, [refreshTick, hasOverlayAbove, loadFacets, loadStats]);

  // Deferred data refresh after overlay closes: re-fetch only the current page for pagination.
  useEffect(() => {
    if (hasOverlayAbove || !pendingRefreshRef.current) return;
    pendingRefreshRef.current = false;
    void loadStats();
    void loadFacets();
    setDataRefreshSeq(v => v + 1);
  }, [hasOverlayAbove, loadFacets, loadStats]);

  useEffect(() => {
    if (lastBooksRefreshSeqRef.current === dataRefreshSeq) return;
    lastBooksRefreshSeqRef.current = dataRefreshSeq;
    void loadBooks(browseLayout === 'waterfall' ? 1 : page, false);
    // Only re-fetch when an explicit refresh sequence increments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataRefreshSeq]);

  const handleRefreshCurrentPage = useCallback(() => {
    setDataRefreshSeq(v => v + 1);
  }, []);

  // Waterfall infinite scroll observer
  useEffect(() => {
    if (browseLayout !== 'waterfall') return;
    const el = sentinelRef.current;
    if (!el || !('IntersectionObserver' in window)) return;
    const obs = new IntersectionObserver(
      entries => {
        if (entries.some(ent => ent.isIntersecting) && !loading && !loadingMore && page < totalPages) {
          void loadBooks(page + 1, true);
        }
      },
      { rootMargin: '240px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [browseLayout, loading, loadingMore, page, totalPages, loadBooks]);

  const handleToggleFavorite = useCallback(
    async (book: BookItem) => {
      if (busyStarIds.current.has(book.id)) return;
      busyStarIds.current.add(book.id);
      try {
        if (book.in_shelf && book.shelf_item_id) {
          await api.removeShelfItem(book.shelf_item_id);
          setBooks(prev => prev.map(b => (b.id === book.id ? { ...b, in_shelf: false, shelf_item_id: null } : b)));
          toast('已移出订阅书架');
        } else {
          const res = await api.addShelfItem({ item_type: 'local', book_id: book.id });
          setBooks(prev => prev.map(b => (b.id === book.id ? { ...b, in_shelf: true, shelf_item_id: res.id } : b)));
          toast('已加入默认书架');
        }
        await loadStats();
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        busyStarIds.current.delete(book.id);
      }
    },
    [loadStats, toast],
  );

  useEffect(() => {
    setSelectedIds(prev => {
      const visible = new Set(books.map(b => b.id));
      const next = new Set<number>();
      for (const id of prev) if (visible.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
  }, [books]);

  const toggleBatchMode = useCallback(() => {
    setBatchMode(prev => {
      if (prev) setSelectedIds(new Set());
      return !prev;
    });
  }, []);

  const toggleSelectedId = useCallback((id: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    const visibleIds = books.map(b => b.id);
    setSelectedIds(prev => {
      const allSelected = visibleIds.length > 0 && visibleIds.every(id => prev.has(id));
      return allSelected ? new Set() : new Set(visibleIds);
    });
  }, [books]);

  const handleBatchShelf = useCallback(async () => {
    if (batchBusy) return;
    const selectedBooks = books.filter(b => selectedIds.has(b.id));
    const ids = selectedBooks.filter(b => !b.in_shelf).map(b => b.id);
    const skipped = selectedBooks.length - ids.length;
    if (!ids.length) {
      toast(skipped ? `所选 ${skipped} 部作品已在书架中` : '请先选择要加入书架的作品');
      return;
    }
    setBatchBusy(true);
    try {
      const results = await Promise.all(ids.map(id => api.addShelfItem({ item_type: 'local', book_id: id })));
      const shelfIdByBook = new Map<number, number>();
      ids.forEach((id, idx) => {
        if (results[idx]?.id) shelfIdByBook.set(id, results[idx].id);
      });
      setBooks(prev =>
        prev.map(b =>
          shelfIdByBook.has(b.id)
            ? { ...b, in_shelf: true, shelf_item_id: shelfIdByBook.get(b.id) ?? b.shelf_item_id }
            : b,
        ),
      );
      await loadStats();
      toast(
        skipped
          ? `已将 ${ids.length} 部作品加入默认书架，跳过 ${skipped} 部已在书架中的作品`
          : `已将 ${ids.length} 部作品加入默认书架`,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchBusy(false);
    }
  }, [batchBusy, books, loadStats, selectedIds, toast]);

  const handleBatchStatus = useCallback(
    async (status: 'unread' | 'reading' | 'completed') => {
      if (batchBusy) return;
      const ids = Array.from(selectedIds);
      if (!ids.length) return;
      setBatchBusy(true);
      try {
        await Promise.all(ids.map(id => api.updateBookStatus(id, status)));
        await loadStats();
        handleRefreshCurrentPage();
        toast(
          status === 'completed'
            ? `已将 ${ids.length} 部作品标为已读`
            : status === 'reading'
              ? `已将 ${ids.length} 部作品标为在读`
              : `已将 ${ids.length} 部作品标为未读`,
        );
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, handleRefreshCurrentPage, loadStats, selectedIds, toast],
  );

  const handleRandomRefresh = useCallback(() => {
    handleRefreshCurrentPage();
  }, [handleRefreshCurrentPage]);

  const hasActiveFilter = Boolean(
    filters.q ||
      filters.kind ||
      filters.category ||
      filters.author ||
      filters.lang ||
      filters.fmt ||
      filters.rating ||
      filters.readStatus,
  );

  const statusCountMap = useMemo(() => {
    const m: Record<string, number> = {};
    for (const s of facets.statuses || []) m[s.name] = s.count;
    return m;
  }, [facets.statuses]);

  const pageOptions = useMemo(
    () =>
      Array.from({ length: totalPages }, (_, i) => ({
        value: String(i + 1),
        label: `PAGE ${i + 1} / ${totalPages}`,
      })),
    [totalPages],
  );

  const withCurrentOption = (options: { value: string; label: string }[], value: string, label: string) =>
    value && !options.some(o => o.value === value) ? [{ value, label }, ...options] : options;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 01 // UNIFIED LOCAL ARCHIVE"
        title="ARCHIVE // 馆藏档案库"
        desc="统一管理本地漫画与文书馆藏，支持全格式直读、多卷自动聚合、动态联动筛选与多源元数据补全。"
      />

      {/* 4-Card KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="TOTAL // 总馆藏"
          value={stats?.total_books ?? 0}
          sub={`漫画 ${stats?.manga_count ?? 0} · 文书 ${stats?.ebook_count ?? 0}`}
          tone="default"
        />
        <KpiCard
          label="CHAPTERS // 总卷话数"
          value={stats?.total_chapters ?? 0}
          sub="全库索引卷与章节总数"
          tone="default"
        />
        <KpiCard
          label="COMPLETED // 已读完"
          value={stats?.completed_count ?? 0}
          sub={`未读 ${stats?.unread_count ?? 0} 部`}
          tone="default"
        />
        <KpiCard
          label="STORAGE // 馆藏体积"
          value={formatBytes(stats?.total_size_bytes ?? 0)}
          sub={stats?.scan?.running ? '后台扫描索引进行中' : '本地书库原始文件总计'}
          tone="default"
        />
      </div>

      {/* Unified Search + Filter Container */}
      <div className="bg-[var(--surface)] border border-[var(--border)] p-3 md:px-3.5 md:py-3 flex flex-col gap-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <SearchBar
            value={searchDraft}
            onChange={setSearchDraft}
            onClear={() => {
              setSearchDraft('');
              if (filters.q) updateFilter('q', '');
            }}
            onEnter={() => {
              const trimmed = searchDraft.trim();
              if (trimmed !== filters.q) updateFilter('q', trimmed);
            }}
            placeholder="搜索书名、作者、分类或简介关键词..."
          />

          <OptionGroup<'' | 'manga' | 'ebook'>
            size="md"
            value={filters.kind}
            onChange={v => updateFilter('kind', v)}
            options={[
              { value: '', label: '全部' },
              { value: 'manga', label: '漫画' },
              { value: 'ebook', label: '文书' },
            ]}
          />
        </div>

        {/* Dynamic Cross-Filtered Dropdowns packed left-aligned + Reset flush-right */}
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {(facets.categories.length > 0 || filters.category) && (
            <Dropdown
              size="sm"
              className="max-w-full"
              value={filters.category}
              onChange={v => updateFilter('category', v)}
              active={Boolean(filters.category)}
              options={[
                { value: '', label: '全部类型' },
                ...withCurrentOption(
                  facets.categories.map(c => ({ value: c.name, label: `${c.name} (${c.count})` })),
                  filters.category,
                  `${filters.category} (0)`,
                ),
              ]}
            />
          )}

          {(facets.authors.length > 0 || filters.author) && (
            <Dropdown
              size="sm"
              className="max-w-full"
              value={filters.author}
              onChange={v => updateFilter('author', v)}
              active={Boolean(filters.author)}
              options={[
                { value: '', label: '全部作者' },
                ...withCurrentOption(
                  facets.authors.map(a => ({ value: a.name, label: `${a.name} (${a.count})` })),
                  filters.author,
                  `${filters.author} (0)`,
                ),
              ]}
            />
          )}

          {(facets.langs.length > 0 || filters.lang) && (
            <Dropdown
              size="sm"
              className="max-w-full"
              value={filters.lang}
              onChange={v => updateFilter('lang', v)}
              active={Boolean(filters.lang)}
              options={[
                { value: '', label: '全部语言' },
                ...withCurrentOption(
                  facets.langs.map(l => ({
                    value: l.name,
                    label: `${LANG_LABELS[l.name] || l.name} (${l.count})`,
                  })),
                  filters.lang,
                  `${LANG_LABELS[filters.lang] || filters.lang} (0)`,
                ),
              ]}
            />
          )}

          {(facets.formats.length > 0 || filters.fmt) && (
            <Dropdown
              size="sm"
              className="max-w-full"
              value={filters.fmt}
              onChange={v => updateFilter('fmt', v)}
              active={Boolean(filters.fmt)}
              options={[
                { value: '', label: '全部格式' },
                ...withCurrentOption(
                  facets.formats.map(f => ({
                    value: f.name,
                    label: `${FMT_LABELS[f.name] || f.name.toUpperCase()} (${f.count})`,
                  })),
                  filters.fmt,
                  `${FMT_LABELS[filters.fmt] || filters.fmt.toUpperCase()} (0)`,
                ),
              ]}
            />
          )}

          {(facets.ratings.length > 0 || filters.rating) && (
            <Dropdown
              size="sm"
              className="max-w-full"
              value={filters.rating}
              onChange={v => updateFilter('rating', v)}
              active={Boolean(filters.rating)}
              options={[
                { value: '', label: '全部分级' },
                ...withCurrentOption(
                  facets.ratings.map(r => ({
                    value: r.name,
                    label: `${RATING_LABELS[r.name] || r.name.toUpperCase()} (${r.count})`,
                  })),
                  filters.rating,
                  `${RATING_LABELS[filters.rating] || filters.rating.toUpperCase()} (0)`,
                ),
              ]}
            />
          )}

          <Dropdown
            size="sm"
            className="max-w-full"
            value={filters.readStatus}
            onChange={v => updateFilter('readStatus', v)}
            active={Boolean(filters.readStatus)}
            options={[
              { value: '', label: '全部状态' },
              ...withCurrentOption(
                [
                  { value: 'unread', label: `未读 (${statusCountMap.unread ?? 0})` },
                  { value: 'reading', label: `在读 (${statusCountMap.reading ?? 0})` },
                  { value: 'completed', label: `已读完 (${statusCountMap.completed ?? 0})` },
                ],
                filters.readStatus,
                `${filters.readStatus} (0)`,
              ),
            ]}
          />

          <Dropdown
            size="sm"
            value={filters.sort}
            onChange={v => updateFilter('sort', v)}
            options={SORT_OPTIONS}
            className="max-w-full"
          />

          {filters.sort === 'random' && (
            <Button size="sm" variant="outline" disabled={loading} onClick={handleRandomRefresh}>
              ↻ 换一批
            </Button>
          )}

          <div className="ml-auto shrink-0 max-w-full flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant={batchMode ? 'accent' : 'outline'}
              onClick={toggleBatchMode}
            >
              {batchMode ? '退出批量管理' : '批量管理'}
            </Button>
            <Button size="sm" variant="outline" onClick={resetFilters}>
              重置筛选
            </Button>
          </div>
        </div>
      </div>

      {batchMode && (
        <div className="ef-anim-page flex items-center justify-between gap-2 flex-wrap px-3 py-2 bg-[var(--surface-2)] border border-[var(--border-strong)]">
          <span className="ef-mono text-[11.5px] font-extrabold text-[var(--accent-tag-fg)]">
            已选 {selectedIds.size} 部
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" onClick={toggleSelectAllVisible}>
              全选
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={batchBusy || selectedIds.size === 0}
              onClick={() => void handleBatchShelf()}
            >
              批量加入书架
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={batchBusy || selectedIds.size === 0}
              onClick={() => void handleBatchStatus('completed')}
            >
              批量标为已读
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={batchBusy || selectedIds.size === 0}
              onClick={() => void handleBatchStatus('reading')}
            >
              批量标为在读
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={batchBusy || selectedIds.size === 0}
              onClick={() => void handleBatchStatus('unread')}
            >
              批量标为未读
            </Button>
            <Button
              size="sm"
              variant="outline"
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

      {/* Poster Grid */}
      {loading && books.length === 0 ? (
        <div className="py-16 text-center ef-mono text-[12px] text-[var(--text-3)]">正在加载馆藏索引...</div>
      ) : books.length === 0 ? (
        <div className="bg-[var(--surface)] border border-dashed border-[var(--border-strong)] p-10 text-center flex flex-col items-center gap-2.5">
          <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">
            {hasActiveFilter ? '当前筛选条件下暂无匹配馆藏' : '本地书库尚未入库作品'}
          </div>
          {!hasActiveFilter && (
            <div className="text-[13px] text-[var(--text-2)]">
              请前往「系统设置」配置本地书库分库路径并执行扫盘索引。
            </div>
          )}
        </div>
      ) : (
        <>
          <div
            className={`mg-poster-grid density-${cardDensity} transition-opacity duration-150 ${loading ? 'opacity-60' : 'opacity-100'}`}
          >
            {books.map(b => {
              const selected = selectedIds.has(b.id);
              return (
                <div
                  key={b.id}
                  className={`relative h-full [&>article]:h-full ${
                    batchMode && selected
                      ? '[&>article]:!border-[var(--accent-ui)] [&>article]:ring-1 [&>article]:ring-[var(--accent-ui)]'
                      : ''
                  }`}
                >
                  <BookCard
                    book={b}
                    onClick={() => {
                      if (batchMode) toggleSelectedId(b.id);
                      else onSelectBook(b.id);
                    }}
                    onToggleFavorite={batchMode ? undefined : handleToggleFavorite}
                  />
                  {batchMode && (
                    <span
                      className={`pointer-events-none absolute top-[6px] right-[6px] z-10 w-[22px] h-[22px] grid place-items-center ef-mono text-[12px] font-extrabold border ${
                        selected
                          ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                          : 'bg-[rgba(24,26,31,0.82)] border-white/40 text-white'
                      }`}
                    >
                      {selected ? '✓' : ''}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {browseLayout === 'waterfall' ? (
            <div ref={sentinelRef} className="py-4 text-center ef-mono text-[11px] text-[var(--text-3)]">
              {loadingMore
                ? '正在加载更多...'
                : page < totalPages
                  ? `继续向下滚动加载更多 (${books.length} / ${total})`
                  : `已加载全部馆藏 · 共 ${total} 部`}
            </div>
          ) : (
            <div className="flex items-center justify-center gap-1.5 sm:gap-2 pt-2 flex-wrap">
              {totalPages > 1 ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page <= 1 || loading}
                    onClick={() => {
                      void loadBooks(page - 1, false);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  >
                    ← 上一页
                  </Button>
                  <div className="w-[124px] max-w-full sm:w-[152px]">
                    <Dropdown
                      size="sm"
                      className="!w-full"
                      value={String(page)}
                      onChange={v => {
                        void loadBooks(Number(v), false);
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                      options={pageOptions}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page >= totalPages || loading}
                    onClick={() => {
                      void loadBooks(page + 1, false);
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    }}
                  >
                    下一页 →
                  </Button>
                </>
              ) : (
                <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                  PAGE 1 / 1 · {total} 部
                </span>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
