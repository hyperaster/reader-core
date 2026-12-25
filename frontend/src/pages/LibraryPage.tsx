import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type BookItem,
  type FacetEntry,
  type LibraryStats,
} from '../api/client';
import { Button, Dropdown, HeroBanner, KpiCard, OptionGroup, Panel, useToast } from '../components/endfield';
import { BookCard } from '../components/manga/BookCard';

interface LibraryPageProps {
  isAdmin: boolean;
  settings: Partial<AppSettings>;
  refreshTick: number;
  onSelectBook: (bookId: number) => void;
}

export function LibraryPage({ isAdmin, settings, refreshTick, onSelectBook }: LibraryPageProps) {
  const { toast } = useToast();
  const browseLayout = settings.browse_layout || 'pagination';
  const pageSize = settings.page_size || 30;

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [books, setBooks] = useState<BookItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  const [q, setQ] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [libraryFilter, setLibraryFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [collectionFilter, setCollectionFilter] = useState('');
  const [langFilter, setLangFilter] = useState('');
  const [kind, setKind] = useState('');
  const [fmt, setFmt] = useState('');
  const [rating, setRating] = useState('');
  const [readStatus, setReadStatus] = useState('');
  const [sort, setSort] = useState('updated');
  const [scanning, setScanning] = useState(false);

  const [facets, setFacets] = useState<{
    libraries: FacetEntry[];
    categories: FacetEntry[];
    collections: FacetEntry[];
    langs: FacetEntry[];
  }>({ libraries: [], categories: [], collections: [], langs: [] });

  const pollRef = useRef<number | null>(null);

  const loadStats = useCallback(async () => {
    try {
      const [res, fRes] = await Promise.all([
        api.libraryStats(),
        api.libraryFacets({ library: libraryFilter, kind }),
      ]);
      setStats(res.stats);
      setScanning(Boolean(res.stats.scan?.running));
      setFacets({
        libraries: fRes.libraries,
        categories: fRes.categories,
        collections: fRes.collections,
        langs: fRes.langs,
      });
    } catch {}
  }, [libraryFilter, kind]);

  const loadBooks = useCallback(
    async (targetPage: number, append = false) => {
      setLoading(true);
      try {
        const res = await api.listBooks({
          q,
          kind,
          library: libraryFilter,
          category: categoryFilter,
          collection: collectionFilter,
          lang: langFilter,
          format: fmt,
          rating,
          status: readStatus,
          sort,
          page: targetPage,
          page_size: pageSize,
        });
        setBooks(prev => (append ? [...prev, ...res.items] : res.items));
        setTotal(res.total);
        setTotalPages(res.total_pages);
        setPage(res.page);
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [q, kind, libraryFilter, categoryFilter, collectionFilter, langFilter, fmt, rating, readStatus, sort, pageSize, toast],
  );

  useEffect(() => {
    void loadStats();
    void loadBooks(1, false);
  }, [loadStats, loadBooks, refreshTick]);

  // Poll scan status while scanning
  useEffect(() => {
    if (!scanning) {
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = window.setInterval(async () => {
      try {
        const st = await api.scanStatus();
        if (!st.running) {
          setScanning(false);
          toast(`扫描完成：新增 ${st.added}、更新 ${st.updated}、移除 ${st.removed}`);
          void loadStats();
          void loadBooks(1, false);
        }
      } catch {}
    }, 1000);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [scanning, loadStats, loadBooks, toast]);

  const triggerScan = async (force: boolean) => {
    try {
      const res = await api.triggerScan(force);
      setScanning(true);
      if (!res.scan.running) {
        setScanning(false);
        toast(`扫描完成：新增 ${res.scan.added}、更新 ${res.scan.updated}`);
        void loadStats();
        void loadBooks(1, false);
      } else {
        toast(force ? '已启动全量重扫任务' : '已启动增量扫描任务');
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 01 // UNIFIED LOCAL LIBRARY"
        title="本地总书库"
        desc="统一收纳文件夹漫画、CBZ/CBR/CB7 压缩包与 EPUB/PDF/TXT 电子书，增量扫描与固实包智能缓存就绪。"
        actions={
          isAdmin ? (
            <>
              <Button variant="accent" disabled={scanning} onClick={() => void triggerScan(false)}>
                {scanning ? '扫描中...' : '增量扫描书库'}
              </Button>
              <Button variant="outline" disabled={scanning} onClick={() => void triggerScan(true)}>
                全量重扫
              </Button>
            </>
          ) : undefined
        }
      />

      {/* 4-Card White/Green Alternating KPI Bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="TOTAL // 总馆藏"
          value={stats?.total_books ?? 0}
          sub={`漫画 ${stats?.manga_count ?? 0} · 电子书 ${stats?.ebook_count ?? 0}`}
        />
        <KpiCard
          label="CHAPTERS // 章节与卷册"
          value={stats?.total_chapters ?? 0}
          sub="含漫画话次与电子书章节"
          accentGreen
        />
        <KpiCard
          label="PROGRESS // 阅读状态"
          value={stats?.reading_count ?? 0}
          sub={`正在阅读 · 已读完 ${stats?.completed_count ?? 0} 部`}
        />
        <KpiCard
          label="STORAGE // 馆藏体积"
          value={formatBytes(stats?.total_size_bytes ?? 0)}
          sub={scanning ? '增量索引扫描进行中...' : '全格式直读 + WebP 缓存'}
          accentGreen
        />
      </div>

      {/* Filter & Search Bar */}
      <Panel idx="01" title="检索与格式筛选" tag={`命中 ${total} 部`}>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <form
              onSubmit={e => {
                e.preventDefault();
                setQ(searchInput.trim());
              }}
              className="flex flex-1 min-w-[220px] gap-1.5"
            >
              <input
                type="text"
                value={searchInput}
                onChange={e => setSearchInput(e.target.value)}
                placeholder="搜索书名、作者、标签..."
                className="flex-1 min-w-0 px-3 py-1.5 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
              />
              <Button type="submit" variant="accent" size="sm">
                检索
              </Button>
              {q && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSearchInput('');
                    setQ('');
                  }}
                >
                  清空
                </Button>
              )}
            </form>
            <OptionGroup
              value={kind}
              onChange={setKind}
              options={[
                { value: '', label: '全部类型' },
                { value: 'manga', label: '漫画' },
                { value: 'ebook', label: '电子书' },
              ]}
            />
          </div>

          {/* Multi-library quick bar when multiple roots are configured */}
          {facets.libraries.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <OptionGroup
                value={libraryFilter}
                onChange={v => {
                  setLibraryFilter(v);
                  setCategoryFilter('');
                  setCollectionFilter('');
                }}
                options={[
                  { value: '', label: `全部书库 (${stats?.total_books ?? total})` },
                  ...facets.libraries.map(l => ({ value: l.name, label: `${l.name} (${l.count})` })),
                ]}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {facets.categories.length > 0 && (
              <Dropdown
                size="sm"
                value={categoryFilter}
                onChange={setCategoryFilter}
                active={Boolean(categoryFilter)}
                options={[
                  { value: '', label: '全部分类' },
                  ...facets.categories.map(c => ({ value: c.name, label: `${c.name} (${c.count})` })),
                ]}
              />
            )}
            {facets.collections.length > 0 && (
              <Dropdown
                size="sm"
                value={collectionFilter}
                onChange={setCollectionFilter}
                active={Boolean(collectionFilter)}
                options={[
                  { value: '', label: '全部合集' },
                  ...facets.collections.map(c => ({ value: c.name, label: `${c.name} (${c.count})` })),
                ]}
              />
            )}
            {facets.langs.length > 0 && (
              <Dropdown
                size="sm"
                value={langFilter}
                onChange={setLangFilter}
                active={Boolean(langFilter)}
                options={[
                  { value: '', label: '全部语言' },
                  ...facets.langs.map(l => ({ value: l.name, label: `${l.name} (${l.count})` })),
                ]}
              />
            )}
            <Dropdown
              size="sm"
              value={fmt}
              onChange={setFmt}
              active={Boolean(fmt)}
              options={[
                { value: '', label: '全部格式' },
                { value: 'dir', label: 'DIR 文件夹漫画' },
                { value: 'zip', label: 'CBZ / ZIP' },
                { value: '7z', label: 'CB7 / 7Z' },
                { value: 'rar', label: 'CBR / RAR' },
                { value: 'epub', label: 'EPUB 电子书' },
                { value: 'pdf', label: 'PDF 文档' },
                { value: 'txt', label: 'TXT 文本' },
              ]}
            />
            <Dropdown
              size="sm"
              value={rating}
              onChange={setRating}
              active={Boolean(rating)}
              options={[
                { value: '', label: '全部分级' },
                { value: 'all', label: '全年龄 (G/ALL)' },
                { value: 'r15', label: 'R-15 分级' },
                { value: 'r18', label: '成人分级 (R-18)' },
              ]}
            />
            <Dropdown
              size="sm"
              value={readStatus}
              onChange={setReadStatus}
              active={Boolean(readStatus)}
              options={[
                { value: '', label: '全部阅读状态' },
                { value: 'unread', label: '未读' },
                { value: 'reading', label: '阅读中' },
                { value: 'completed', label: '已读完' },
              ]}
            />
            <Dropdown
              size="sm"
              value={sort}
              onChange={setSort}
              options={[
                { value: 'updated', label: '排序：最近入库' },
                { value: 'date', label: '排序：出版日期' },
                { value: 'recent', label: '排序：最近阅读' },
                { value: 'title', label: '排序：书名 A-Z' },
                { value: 'chapters', label: '排序：章节/卷数' },
                { value: 'size', label: '排序：体积最大' },
              ]}
            />
            {(libraryFilter || categoryFilter || collectionFilter || langFilter || fmt || rating || readStatus || kind) && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setLibraryFilter('');
                  setCategoryFilter('');
                  setCollectionFilter('');
                  setLangFilter('');
                  setKind('');
                  setFmt('');
                  setRating('');
                  setReadStatus('');
                }}
              >
                重置筛选
              </Button>
            )}
          </div>
        </div>
      </Panel>

      {/* Poster Grid */}
      {loading && books.length === 0 ? (
        <div className="py-16 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING LIBRARY INDEX...</div>
      ) : books.length === 0 ? (
        <div className="bg-[var(--surface)] border border-[var(--border-strong)] p-10 text-center flex flex-col items-center gap-3">
          <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">LIBRARY EMPTY // 暂无匹配馆藏</div>
          <div className="text-[13px] text-[var(--text-2)]">
            请将漫画目录、CBZ/RAR/7Z 或 EPUB/PDF/TXT 文件挂载至书库根目录，并点击上方「增量扫描书库」。
          </div>
        </div>
      ) : (
        <>
          <div className="mg-poster-grid">
            {books.map(b => (
              <BookCard key={b.id} book={b} onClick={() => onSelectBook(b.id)} />
            ))}
          </div>

          {/* Pagination or Waterfall Load More */}
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2 pt-2 flex-wrap">
              {browseLayout === 'waterfall' ? (
                page < totalPages ? (
                  <Button variant="outline" disabled={loading} onClick={() => void loadBooks(page + 1, true)}>
                    {loading ? '加载中...' : `加载更多 (${books.length} / ${total})`}
                  </Button>
                ) : (
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">已展示全部 {total} 部馆藏</span>
                )
              ) : (
                <>
                  <Button size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => void loadBooks(page - 1)}>
                    ← 上一页
                  </Button>
                  <span className="ef-mono text-[12px] font-bold px-3 text-[var(--text)]">
                    {page} / {totalPages}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page >= totalPages || loading}
                    onClick={() => void loadBooks(page + 1)}
                  >
                    下一页 →
                  </Button>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
