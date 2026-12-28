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
  settings: Partial<AppSettings>;
  refreshTick: number;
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

const FILTER_STORAGE_KEY = 'rdhub_library_filters_v1';

function loadSavedFilters(): FilterState {
  try {
    const raw = sessionStorage.getItem(FILTER_STORAGE_KEY);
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
];

export function LibraryPage({ settings, refreshTick, onSelectBook }: LibraryPageProps) {
  const { toast } = useToast();
  const browseLayout = settings.browse_layout || 'pagination';
  const cardDensity = settings.card_density || 'standard';
  const pageSize = settings.page_size || 30;

  const [filters, setFilters] = useState<FilterState>(loadSavedFilters);
  const [searchDraft, setSearchDraft] = useState<string>(() => loadSavedFilters().q);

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

  const booksAbortRef = useRef<AbortController | null>(null);
  const facetsAbortRef = useRef<AbortController | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // Persist filters across navigation
  useEffect(() => {
    try {
      sessionStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify(filters));
    } catch {}
  }, [filters]);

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
  }, [loadStats, refreshTick]);

  useEffect(() => {
    void loadFacets();
    return () => {
      facetsAbortRef.current?.abort();
    };
  }, [loadFacets, refreshTick]);

  useEffect(() => {
    void loadBooks(1, false);
    return () => {
      booksAbortRef.current?.abort();
    };
  }, [loadBooks]);

  const lastRefreshTickRef = useRef(refreshTick);
  useEffect(() => {
    if (lastRefreshTickRef.current === refreshTick) return;
    lastRefreshTickRef.current = refreshTick;
    let cancelled = false;
    const ac = new AbortController();
    booksAbortRef.current?.abort();
    booksAbortRef.current = ac;
    const pages = Math.max(1, page);
    void (async () => {
      try {
        const results = await Promise.all(
          Array.from({ length: pages }, (_, i) =>
            api.listBooks(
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
                page: i + 1,
                page_size: pageSize,
              },
              ac.signal,
            ),
          ),
        );
        if (cancelled || ac.signal.aborted) return;
        const merged: BookItem[] = [];
        const seen = new Set<number>();
        for (const res of results) {
          for (const b of res.items || []) {
            if (!seen.has(b.id)) {
              seen.add(b.id);
              merged.push(b);
            }
          }
        }
        const last = results[results.length - 1];
        setBooks(merged);
        setTotal(last.total);
        setTotalPages(last.total_pages);
        if (last.page && last.page !== page) setPage(last.page);
      } catch (e) {
        if ((e as Error)?.name === 'AbortError' || cancelled) return;
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [refreshTick]);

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
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
    },
    [toast],
  );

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
          />

          <div className="ml-auto shrink-0">
            <Button size="sm" variant="outline" onClick={resetFilters}>
              重置筛选
            </Button>
          </div>
        </div>
      </div>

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
            {books.map(b => (
              <BookCard
                key={b.id}
                book={b}
                onClick={() => onSelectBook(b.id)}
                onToggleFavorite={handleToggleFavorite}
              />
            ))}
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
            <div className="flex items-center justify-center gap-2 pt-2 flex-wrap">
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
                  <div className="w-[152px]">
                    <Dropdown
                      size="sm"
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
