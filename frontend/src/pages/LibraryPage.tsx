import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type BookItem,
  type LibraryFacets,
  type LibraryStats,
} from '../api/client';
import { Button, Dropdown, HeroBanner, KpiCard, OptionGroup, useToast } from '../components/endfield';
import { BookCard } from '../components/manga/BookCard';

interface LibraryPageProps {
  settings: Partial<AppSettings>;
  refreshTick: number;
  onSelectBook: (bookId: number) => void;
  onShelfChanged: () => void;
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

const FILTER_STORAGE_KEY = 'mghub_library_filters_v2';

function loadSavedFilters(): FilterState {
  try {
    const raw = sessionStorage.getItem(FILTER_STORAGE_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const parsed = JSON.parse(raw) as Partial<FilterState>;
    return { ...DEFAULT_FILTERS, ...parsed };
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

export function LibraryPage({ settings, refreshTick, onSelectBook, onShelfChanged }: LibraryPageProps) {
  const { toast } = useToast();
  const browseLayout = settings.browse_layout || 'pagination';
  const pageSize = settings.page_size || 30;
  const showBadges = settings.show_card_badges ?? true;
  const showMeta = settings.show_card_meta ?? true;

  const [filters, setFilters] = useState<FilterState>(loadSavedFilters);
  const [searchDraft, setSearchDraft] = useState<string>(() => loadSavedFilters().q);

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [facets, setFacets] = useState<LibraryFacets>({
    categories: [],
    authors: [],
    langs: [],
    formats: [],
    ratings: [],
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
        // Switching major kind resets kind-specific category/author/fmt so no stale conflicting filter stays active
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

  const loadStatsAndFacets = useCallback(async () => {
    facetsAbortRef.current?.abort();
    const ac = new AbortController();
    facetsAbortRef.current = ac;
    try {
      const [sRes, fRes] = await Promise.all([
        api.libraryStats(),
        api.libraryFacets(filters.kind ? { kind: filters.kind } : {}, ac.signal),
      ]);
      if (ac.signal.aborted) return;
      setStats(sRes.stats);
      setFacets({
        categories: fRes.categories,
        authors: fRes.authors,
        langs: fRes.langs,
        formats: fRes.formats,
        ratings: fRes.ratings,
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
    }
  }, [filters.kind]);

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
    void loadStatsAndFacets();
  }, [loadStatsAndFacets, refreshTick]);

  useEffect(() => {
    void loadBooks(1, false);
    return () => {
      booksAbortRef.current?.abort();
    };
  }, [loadBooks, refreshTick]);

  // Waterfall infinite scroll observer (aligned with VOICE HUB & CINEMA HUB)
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
        onShelfChanged();
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      }
    },
    [toast, onShelfChanged],
  );

  const handleRandomPick = async () => {
    try {
      const res = await api.listBooks({
        q: filters.q,
        kind: filters.kind,
        category: filters.category,
        author: filters.author,
        lang: filters.lang,
        format: filters.fmt,
        rating: filters.rating,
        status: filters.readStatus,
        sort: 'random',
        page: 1,
        page_size: 1,
      });
      if (res.items[0]) onSelectBook(res.items[0].id);
      else toast('当前筛选条件下没有可随机的作品');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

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

  const pageOptions = useMemo(
    () =>
      Array.from({ length: totalPages }, (_, i) => ({
        value: String(i + 1),
        label: `PAGE ${i + 1} / ${totalPages}`,
      })),
    [totalPages],
  );

  const catLabel = filters.kind === 'manga' ? '全部类型' : '全部分类';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 01 // UNIFIED LOCAL LIBRARY"
        title="LIBRARY // 本地书库"
        desc="统一管理本地漫画与文书馆藏，支持全格式直读、多卷自动聚合、动态标签筛选与多源元数据补全。"
        actions={
          <Button variant="outline" onClick={() => void handleRandomPick()}>
            ⇄ 随机挑一本
          </Button>
        }
      />

      {/* 4-Card Alternating White / Green KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="TOTAL // 总馆藏"
          value={stats?.total_books ?? 0}
          sub={`漫画 ${stats?.manga_count ?? 0} · 文书 ${stats?.ebook_count ?? 0}`}
        />
        <KpiCard
          label="METADATA // 已含简介"
          value={stats?.scraped_count ?? 0}
          sub={`总卷话 ${stats?.total_chapters ?? 0}`}
          accentGreen
        />
        <KpiCard
          label="PROGRESS // 阅读中"
          value={stats?.reading_count ?? 0}
          sub={`已读完 ${stats?.completed_count ?? 0} 部`}
        />
        <KpiCard
          label="STORAGE // 馆藏体积"
          value={formatBytes(stats?.total_size_bytes ?? 0)}
          sub={stats?.scan?.running ? '后台扫描索引进行中' : '全格式直读 + WEBP 缓存'}
          accentGreen
        />
      </div>

      {/* Unified Filter & Search Container */}
      <div className="bg-[var(--surface)] border border-[var(--border)] p-3 md:px-3.5 md:py-3 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex-1 basis-[240px] min-w-0 flex items-center gap-2 px-3 bg-[var(--surface-2)] border border-[var(--border-strong)] focus-within:border-[var(--accent-ui)]">
            <span className="ef-mono text-[11px] font-bold text-[var(--accent-tag-fg)] shrink-0">
              SEARCH &gt;
            </span>
            <input
              type="text"
              value={searchDraft}
              onChange={e => setSearchDraft(e.target.value)}
              placeholder="搜索书名、作者、分类或简介关键词..."
              className="flex-1 min-w-0 border-0 bg-transparent text-[var(--text)] py-2 text-[13px] outline-none"
            />
            {searchDraft && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchDraft('');
                  if (filters.q) updateFilter('q', '');
                }}
                className="border-0 bg-transparent text-[var(--text-3)] hover:text-[var(--text)] text-[12px] font-bold px-1 py-1 cursor-pointer shrink-0"
              >
                ✕
              </button>
            )}
          </div>

          <OptionGroup<'' | 'manga' | 'ebook'>
            value={filters.kind}
            onChange={v => updateFilter('kind', v)}
            options={[
              { value: '', label: '全部' },
              { value: 'manga', label: '漫画' },
              { value: 'ebook', label: '文书' },
            ]}
          />

          <span className="hidden xl:inline-block ef-mono text-[10.5px] font-bold tracking-[0.08em] text-[var(--text-3)] ml-auto">
            FILTER // {total} ITEMS
          </span>
        </div>

        {/* Dynamic Context-Aware Filter Dropdowns */}
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {/* Category / Manga Genre: shown only when Manga or Ebook major kind is selected, dynamically from DB */}
          {filters.kind !== '' && facets.categories.length > 0 && (
            <Dropdown
              size="sm"
              value={filters.category}
              onChange={v => updateFilter('category', v)}
              active={Boolean(filters.category)}
              options={[
                { value: '', label: catLabel },
                ...facets.categories.map(c => ({ value: c.name, label: `${c.name} (${c.count})` })),
              ]}
            />
          )}

          {/* Author: dynamically from DB */}
          {facets.authors.length > 0 && (
            <Dropdown
              size="sm"
              value={filters.author}
              onChange={v => updateFilter('author', v)}
              active={Boolean(filters.author)}
              options={[
                { value: '', label: '全部作者' },
                ...facets.authors.map(a => ({ value: a.name, label: `${a.name} (${a.count})` })),
              ]}
            />
          )}

          {/* Language: dynamically from DB */}
          {facets.langs.length > 0 && (
            <Dropdown
              size="sm"
              value={filters.lang}
              onChange={v => updateFilter('lang', v)}
              active={Boolean(filters.lang)}
              options={[
                { value: '', label: '全部语言' },
                ...facets.langs.map(l => ({
                  value: l.name,
                  label: `${LANG_LABELS[l.name] || l.name} (${l.count})`,
                })),
              ]}
            />
          )}

          {/* Format: dynamically from DB (ARC / EPUB / PDF / TXT only — DIR excluded!) */}
          {facets.formats.length > 0 && (
            <Dropdown
              size="sm"
              value={filters.fmt}
              onChange={v => updateFilter('fmt', v)}
              active={Boolean(filters.fmt)}
              options={[
                { value: '', label: '全部格式' },
                ...facets.formats.map(f => ({
                  value: f.name,
                  label: `${FMT_LABELS[f.name] || f.name.toUpperCase()} (${f.count})`,
                })),
              ]}
            />
          )}

          {/* Rating: dynamically from DB */}
          {facets.ratings.length > 0 && (
            <Dropdown
              size="sm"
              value={filters.rating}
              onChange={v => updateFilter('rating', v)}
              active={Boolean(filters.rating)}
              options={[
                { value: '', label: '全部分级' },
                ...facets.ratings.map(r => ({
                  value: r.name,
                  label: `${RATING_LABELS[r.name] || r.name.toUpperCase()} (${r.count})`,
                })),
              ]}
            />
          )}

          {/* Read Status (placed directly to the left of Sort) */}
          <Dropdown
            size="sm"
            value={filters.readStatus}
            onChange={v => updateFilter('readStatus', v)}
            active={Boolean(filters.readStatus)}
            options={[
              { value: '', label: '全部状态' },
              { value: 'unread', label: '未读' },
              { value: 'reading', label: '阅读中' },
              { value: 'completed', label: '已读完' },
            ]}
          />

          {/* Sort */}
          <Dropdown
            size="sm"
            value={filters.sort}
            onChange={v => updateFilter('sort', v)}
            options={SORT_OPTIONS}
          />

          {/* Persistent Reset Filter Button (Endfield v0.3.6 standard) */}
          <Button size="sm" variant="outline" onClick={resetFilters}>
            重置筛选
          </Button>
        </div>
      </div>

      {/* Poster Grid with anti-jitter semi-transparent transition */}
      {loading && books.length === 0 ? (
        <div className="py-16 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING LIBRARY INDEX...</div>
      ) : books.length === 0 ? (
        <div className="bg-[var(--surface)] border border-dashed border-[var(--border-strong)] p-10 text-center flex flex-col items-center gap-2.5">
          <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">
            {hasActiveFilter ? 'NO MATCH // 当前筛选条件无匹配馆藏' : 'LIBRARY EMPTY // 本地书库尚未入库作品'}
          </div>
          {!hasActiveFilter && (
            <div className="text-[13px] text-[var(--text-2)]">
              请前往「系统设置」配置本地书库分库路径并执行扫盘索引。
            </div>
          )}
        </div>
      ) : (
        <>
          <div className={`mg-poster-grid transition-opacity duration-150 ${loading ? 'opacity-60' : 'opacity-100'}`}>
            {books.map(b => (
              <BookCard
                key={b.id}
                book={b}
                showBadges={showBadges}
                showMeta={showMeta}
                onClick={() => onSelectBook(b.id)}
                onToggleFavorite={handleToggleFavorite}
              />
            ))}
          </div>

          {browseLayout === 'waterfall' ? (
            <div ref={sentinelRef} className="py-4 text-center ef-mono text-[11px] text-[var(--text-3)]">
              {loadingMore
                ? 'LOADING MORE...'
                : page < totalPages
                  ? `SCROLL TO LOAD MORE (${books.length} / ${total})`
                  : `END OF ARCHIVE // ${total} ITEMS`}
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
