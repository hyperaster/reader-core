import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AggregateSourceResult,
  type CloudBookItem,
  type CloudChapterItem,
  type CloudProgressItem,
  type ReaderSession,
  type SourceFilterOption,
  type SourceItem,
} from '../api/client';
import { useNavHistory } from '../hooks/useNavHistory';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  Modal,
  Panel,
  SearchBar,
  Switch,
  useDialog,
  useToast,
} from '../components/endfield';

interface SourcesPageProps {
  userId?: number;
  isAdmin: boolean;
  onOpenReader: (session: ReaderSession) => void;
  onShelfChanged: () => void;
}

function CloudCoverCard({
  item,
  onClick,
}: {
  item: CloudBookItem;
  onClick: () => void;
}) {
  const [imgErr, setImgErr] = useState(false);
  const coverSrc =
    item.proxied_cover_url ||
    (item.cover_url && item.cover_url.startsWith('data:image/') ? item.cover_url : '');

  useEffect(() => {
    setImgErr(false);
  }, [coverSrc]);

  return (
    <article
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={e => e.key === 'Enter' && onClick()}
      className="mg-book-card"
    >
      <div className="mg-book-cover">
        {coverSrc && !imgErr ? (
          <img
            src={coverSrc}
            alt={item.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgErr(true)}
          />
        ) : (
          <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">
            CLOUD
          </div>
        )}
        <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.5)]">
          {(item.source_name || item.source_id || 'CLOUD').toUpperCase()}
        </span>
      </div>
      <div className="p-2.5 flex flex-col gap-1">
        <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2">{item.title}</div>
        <div className="text-[11.5px] text-[var(--text-2)] truncate">{item.author || '云端作品'}</div>
      </div>
    </article>
  );
}

function CloudDetailCover({ src, alt }: { src: string; alt: string }) {
  const [imgErr, setImgErr] = useState(false);
  useEffect(() => {
    setImgErr(false);
  }, [src]);

  return (
    <div className="w-[126px] shrink-0 aspect-[2/3] bg-[var(--surface-3)] border border-[var(--border-strong)] overflow-hidden self-center sm:self-start grid place-items-center">
      {src && !imgErr ? (
        <img
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover"
          onError={() => setImgErr(true)}
        />
      ) : (
        <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">CLOUD</span>
      )}
    </div>
  );
}

export function SourcesPage({ userId, isAdmin, onOpenReader, onShelfChanged }: SourcesPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [sources, setSources] = useState<SourceItem[]>([]);
  const [testingAll, setTestingAll] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [shelfGroups, setShelfGroups] = useState<{ id: number; name: string }[]>([]);
  const [defaultShelfId, setDefaultShelfId] = useState(0);

  // Overview cross-source aggregate search state
  const [aggQuery, setAggQuery] = useState('');
  const [aggSubmittedQuery, setAggSubmittedQuery] = useState('');
  const [aggResults, setAggResults] = useState<AggregateSourceResult[]>([]);
  const [aggSearching, setAggSearching] = useState(false);
  const aggSeqRef = useRef(0);

  // Active dedicated plugin browse view (null = plugin management list)
  const [activeSource, setActiveSource] = useState<SourceItem | null>(null);
  const [browseMode, setBrowseMode] = useState<'ranking' | 'category'>('category');
  const [rankType, setRankType] = useState<'popular' | 'latest'>('popular');
  const [categoryOptions, setCategoryOptions] = useState<SourceFilterOption[]>([]);
  const [sortOptions, setSortOptions] = useState<SourceFilterOption[]>([]);
  const [selectedCategory, setSelectedCategory] = useState('');
  const [selectedSort, setSelectedSort] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [browsePage, setBrowsePage] = useState(1);
  const [cloudItems, setCloudItems] = useState<CloudBookItem[]>([]);
  const [browsing, setBrowsing] = useState(false);

  // Plugin Config Modal
  const [cfgTarget, setCfgTarget] = useState<SourceItem | null>(null);
  const [formBaseUrl, setFormBaseUrl] = useState('');
  const [formUseProxy, setFormUseProxy] = useState(false);
  const [formEnabled, setFormEnabled] = useState(true);
  const [formConfig, setFormConfig] = useState<Record<string, string>>({});
  const [savingSrc, setSavingSrc] = useState(false);

  // Cloud Detail Modal
  const [cloudTarget, setCloudTarget] = useState<CloudBookItem | null>(null);
  const [cloudDetail, setCloudDetail] = useState<CloudBookItem | null>(null);
  const [cloudChapters, setCloudChapters] = useState<CloudChapterItem[]>([]);
  const [loadingCloudDetail, setLoadingCloudDetail] = useState(false);
  const [cloudProgress, setCloudProgress] = useState<CloudProgressItem | null>(null);
  const [targetShelfId, setTargetShelfId] = useState('');
  const [addingToShelf, setAddingToShelf] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const browseSeqRef = useRef(0);
  const filtersSeqRef = useRef(0);
  const cloudDetailSeqRef = useRef(0);

  const loadAll = useCallback(async () => {
    try {
      const sRes = await api.listSources();
      setSources(sRes.items);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const loadShelfGroups = useCallback(async () => {
    try {
      const res = await api.shelves();
      setDefaultShelfId(res.default_shelf_id || res.shelves[0]?.id || 0);
      setShelfGroups(res.shelves.map(g => ({ id: g.id, name: g.name })));
    } catch {
      setShelfGroups([]);
    }
  }, []);

  useEffect(() => {
    void loadShelfGroups();
  }, [loadShelfGroups, userId]);

  const fetchPluginResults = useCallback(
    async (
      src: SourceItem,
      opts: {
        mode: 'ranking' | 'category';
        rank: 'popular' | 'latest';
        category: string;
        sort: string;
        q: string;
        page: number;
      },
    ) => {
      const seq = ++browseSeqRef.current;
      setBrowsing(true);
      try {
        const extra: Record<string, string> = {};
        if (opts.category) extra.category = opts.category;
        if (opts.sort) extra.sort = opts.sort;
        const tab: 'popular' | 'latest' | 'search' = opts.q.trim() ? 'search' : opts.rank;
        const res = await api.sourceBrowse(src.id, tab, opts.page, opts.q.trim(), extra);
        if (seq !== browseSeqRef.current) return;
        setCloudItems(
          (res.items || []).map(it => ({
            ...it,
            source_id: it.source_id || src.id,
            source_name: it.source_name || src.name,
          })),
        );
      } catch (e) {
        if (seq !== browseSeqRef.current) return;
        toast(e instanceof Error ? e.message : String(e));
        setCloudItems([]);
      } finally {
        if (seq === browseSeqRef.current) setBrowsing(false);
      }
    },
    [toast],
  );

  const runAggregateSearch = useCallback(
    async (rawQuery?: string) => {
      const q = (rawQuery ?? aggQuery).trim();
      if (!q) {
        aggSeqRef.current += 1;
        setAggSearching(false);
        setAggSubmittedQuery('');
        setAggResults([]);
        return;
      }
      const seq = ++aggSeqRef.current;
      setAggSubmittedQuery(q);
      setAggSearching(true);
      try {
        const res = await api.searchAllSources(q);
        if (seq !== aggSeqRef.current) return;
        setAggResults(
          (res.results || []).map(group => ({
            ...group,
            items: (group.items || []).map(item => ({
              ...item,
              source_id: item.source_id || group.source_id,
              source_name: item.source_name || group.source_name,
            })),
          })),
        );
      } catch (e) {
        if (seq !== aggSeqRef.current) return;
        setAggResults([]);
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === aggSeqRef.current) setAggSearching(false);
      }
    },
    [aggQuery, toast],
  );

  // Enter a plugin's dedicated browse view & default to category filter view
  const enterPluginBrowse = useCallback(
    async (src: SourceItem) => {
      setActiveSource(src);
      setBrowseMode('category');
      setRankType('latest');
      setSelectedCategory('');
      setSelectedSort('');
      setSearchQ('');
      setActiveQuery('');
      setBrowsePage(1);
      setCloudItems([]);
      setCategoryOptions([]);
      setSortOptions([]);

      // Fetch plugin filter metadata in parallel with initial category browse listing
      const filterSeq = ++filtersSeqRef.current;
      void api
        .sourceFilters(src.id)
        .then(fRes => {
          if (filterSeq !== filtersSeqRef.current) return;
          setCategoryOptions(Array.isArray(fRes.categories) ? fRes.categories : []);
          setSortOptions(Array.isArray(fRes.sorts) ? fRes.sorts : []);
        })
        .catch(() => {});

      await fetchPluginResults(src, {
        mode: 'category',
        rank: 'latest',
        category: '',
        sort: '',
        q: '',
        page: 1,
      });
    },
    [fetchPluginResults],
  );

  // 350ms debounced auto-search when typing in dedicated plugin browse view
  useEffect(() => {
    if (!activeSource) return;
    const trimmed = searchQ.trim();
    if (trimmed === activeQuery) return;
    const tid = window.setTimeout(() => {
      setActiveQuery(trimmed);
      setBrowsePage(1);
      void fetchPluginResults(activeSource, {
        mode: browseMode,
        rank: rankType,
        category: selectedCategory,
        sort: selectedSort,
        q: trimmed,
        page: 1,
      });
    }, 350);
    return () => window.clearTimeout(tid);
  }, [activeSource, searchQ, activeQuery, browseMode, rankType, selectedCategory, selectedSort, fetchPluginResults]);

  const resetBrowseFilters = () => {
    if (!activeSource) return;
    setBrowseMode('category');
    setRankType('latest');
    setSelectedCategory('');
    setSelectedSort('');
    setSearchQ('');
    setActiveQuery('');
    setBrowsePage(1);
    void fetchPluginResults(activeSource, {
      mode: 'category',
      rank: 'latest',
      category: '',
      sort: '',
      q: '',
      page: 1,
    });
  };

  const openConfigModal = (src: SourceItem) => {
    setCfgTarget(src);
    setFormBaseUrl(src.base_url || '');
    setFormUseProxy(src.use_proxy);
    setFormEnabled(src.enabled);
    const nextCfg: Record<string, string> = {};
    for (const [k, v] of Object.entries(src.config || {})) {
      nextCfg[k] = v === '__KEEP__' ? '' : String(v ?? '');
    }
    setFormConfig(nextCfg);
  };

  const submitConfig = async () => {
    if (!cfgTarget) return;
    setSavingSrc(true);
    try {
      await api.updateSource(cfgTarget.id, {
        name: cfgTarget.name,
        adapter_type: cfgTarget.adapter_type,
        base_url: formBaseUrl.trim(),
        use_proxy: formUseProxy,
        enabled: formEnabled,
        config: formConfig,
      });
      toast(`插件「${cfgTarget.name}」配置已保存`);
      setCfgTarget(null);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSrc(false);
    }
  };

  const removeSource = async (src: SourceItem) => {
    const ok = await confirm({
      title: '卸载云端插件',
      message: `确认卸载插件「${src.name}」(${src.id})？`,
      confirmLabel: '确认卸载',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSource(src.id);
      if (activeSource?.id === src.id) setActiveSource(null);
      toast('插件已卸载');
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const testSingle = async (src: SourceItem) => {
    try {
      const res = await api.testSource(src.id);
      toast(`${src.name}：${res.message} (${res.latency_ms}MS)`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      await loadAll();
    }
  };

  const testAll = async () => {
    setTestingAll(true);
    try {
      const res = await api.testAllSources();
      const okCnt = res.results.filter(r => r.ok).length;
      toast(`批量测速完成：${okCnt} / ${res.results.length} 可用`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingAll(false);
    }
  };

  const reloadDir = async () => {
    setReloading(true);
    try {
      const res = await api.reloadSources();
      setSources(res.items);
      toast(`已重载插件目录：装载 ${res.loaded} 个${res.errors.length ? `，异常 ${res.errors.length}` : ''}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setReloading(false);
    }
  };

  const handlePluginUpload = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const b64 = btoa(bin);
      const res = await api.uploadPluginZip(b64);
      toast(`书源插件「${res.item.name}」安装成功`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const openCloudDetail = async (item: CloudBookItem) => {
    const seq = ++cloudDetailSeqRef.current;
    setCloudTarget(item);
    setCloudDetail(item);
    setCloudChapters([]);
    setCloudProgress(null);
    setTargetShelfId(String(defaultShelfId || shelfGroups[0]?.id || 0));
    setAddingToShelf(false);
    setLoadingCloudDetail(true);
    try {
      const [dRes, cRes, pRes] = await Promise.all([
        api.sourceDetail(item.source_id, item.remote_id),
        api.sourceChapters(item.source_id, item.remote_id),
        api
          .getCloudProgress({ source_id: item.source_id, remote_id: item.remote_id })
          .catch(() => ({ items: [] as CloudProgressItem[] })),
      ]);
      if (seq !== cloudDetailSeqRef.current) return;
      setCloudDetail({ ...item, ...dRes.detail });
      setCloudChapters(cRes.chapters);
      setCloudProgress(pRes.items?.[0] || null);
    } catch (e) {
      if (seq !== cloudDetailSeqRef.current) return;
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === cloudDetailSeqRef.current) setLoadingCloudDetail(false);
    }
  };

  const closeCloudDetail = () => {
    cloudDetailSeqRef.current += 1;
    setCloudTarget(null);
    setCloudDetail(null);
    setCloudChapters([]);
    setCloudProgress(null);
    setLoadingCloudDetail(false);
  };

  const openCloudReader = (item: CloudBookItem, chapters: CloudChapterItem[], chapterIndex: number) => {
    const chapter = chapters[chapterIndex];
    if (!chapter) return;
    const prev = cloudProgress;
    const sameChapter =
      prev &&
      (prev.chapter_id === chapter.remote_chapter_id ||
        prev.chapter_index === chapterIndex ||
        prev.chapter_title === chapter.title);
    const initialPage = sameChapter && chapterIndex === prev?.chapter_index ? prev.page_index || 0 : 0;
    void api
      .saveCloudProgress({
        source_id: item.source_id,
        remote_id: item.remote_id,
        title: item.title,
        cover_url: item.cover_url || '',
        chapter_id: chapter.remote_chapter_id,
        chapter_index: chapterIndex,
        chapter_title: chapter.title,
        page_index: initialPage,
        total_pages: chapter.page_count || 0,
      })
      .catch(() => {});
    onOpenReader({
      mode: 'image',
      sourceType: 'cloud',
      title: item.title,
      coverUrl: item.cover_url || '',
      format: 'CLOUD',
      cloudSourceId: item.source_id,
      cloudRemoteId: item.remote_id,
      cloudChapters: chapters,
      chapterIndex,
      initialPage,
    });
  };

  const addCloudToShelf = async () => {
    if (!cloudDetail || addingToShelf) return;
    const destinationShelfId = Number(targetShelfId) || defaultShelfId || shelfGroups[0]?.id || 0;
    setAddingToShelf(true);
    try {
      await api.addShelfItem({
        item_type: 'cloud',
        shelf_id: destinationShelfId || undefined,
        cloud_source_id: cloudDetail.source_id,
        cloud_remote_id: cloudDetail.remote_id,
        title: cloudDetail.title,
        author: cloudDetail.author || '',
        cover_url: cloudDetail.cover_url || '',
        track_updates: true,
        latest_chapter: cloudChapters[cloudChapters.length - 1]?.title || '',
        known_chapter_count: cloudChapters.length,
      });
      const targetName = shelfGroups.find(g => g.id === destinationShelfId)?.name;
      toast(targetName ? `已加入书架「${targetName}」` : '已加入云端追更书架');
      onShelfChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setAddingToShelf(false);
    }
  };

  // Combine plugin browse view (layer 1) and cloud detail modal (layer 2) into the
  // shared history stack so edge-swipe/browser Back closes them instead of leaving
  // the Sources tab. Route hash stays #/sources so App.tsx tab sync remains intact.
  useNavHistory(
    [
      {
        id: 'sources-plugin-browse',
        active: activeSource !== null,
        onBack: () => setActiveSource(null),
      },
      {
        id: 'sources-cloud-detail',
        active: cloudTarget !== null,
        onBack: closeCloudDetail,
      },
    ],
    '#/sources',
    hash => {
      const clean = hash.replace(/^#\/?/, '').split('/')[0];
      if (!clean || clean === 'sources') return;
      setCloudTarget(null);
      setActiveSource(null);
    },
  );

  useEffect(() => {
    setActiveSource(null);
    closeCloudDetail();
    setAggQuery('');
    setAggSubmittedQuery('');
    setAggResults([]);
    setAggSearching(false);
    // Reset page-local layers when switching accounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const enabledCount = sources.filter(s => s.enabled).length;
  const onlineCount = sources.filter(s => s.enabled && s.last_status === 'ok').length;
  const hasSearchQuery = activeQuery.trim() !== '' || searchQ.trim() !== '';
  const selectedShelfName = useMemo(
    () =>
      shelfGroups.find(g => String(g.id) === targetShelfId)?.name ||
      shelfGroups.find(g => g.id === defaultShelfId)?.name ||
      shelfGroups[0]?.name ||
      '默认书架',
    [defaultShelfId, shelfGroups, targetShelfId],
  );

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 02 // EXTENSIBLE CLOUD SOURCES"
        title="SOURCES // 扩展书源站"
        desc="纯框架插件调度台（零内置第三方站点），通过上传 .ZIP 书源插件包接入云端在线浏览与追更。"
        actions={
          isAdmin && !activeSource ? (
            <>
              <Button variant="accent" onClick={() => fileInputRef.current?.click()}>
                + 上传插件包 (.ZIP)
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip"
                className="hidden"
                onChange={e => {
                  const f = e.target.files?.[0];
                  if (f) void handlePluginUpload(f);
                  e.target.value = '';
                }}
              />
            </>
          ) : undefined
        }
      />

      {!activeSource ? (
        <>
          <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <SearchBar
                value={aggQuery}
                onChange={setAggQuery}
                onClear={() => {
                  setAggQuery('');
                  aggSeqRef.current += 1;
                  setAggSearching(false);
                  setAggSubmittedQuery('');
                  setAggResults([]);
                }}
                onEnter={() => void runAggregateSearch()}
                placeholder="全源聚合搜索：同时检索所有已启用书源..."
                prefix="ALL SRC >"
              />
              <Button
                variant="accent"
                disabled={aggSearching || !aggQuery.trim()}
                onClick={() => void runAggregateSearch()}
              >
                {aggSearching ? '聚合搜索中...' : '全源搜索'}
              </Button>
            </div>
            {aggSearching && aggResults.length === 0 && (
              <div className="py-6 text-center ef-mono text-[12px] text-[var(--text-3)]">
                正在向所有已启用书源并发请求「{aggSubmittedQuery}」...
              </div>
            )}
            {!aggSearching && aggSubmittedQuery && aggResults.length === 0 && (
              <div className="py-6 text-center text-[12.5px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                未在各书源中找到与「{aggSubmittedQuery}」匹配的作品
              </div>
            )}
            {aggResults.length > 0 && (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="ef-mono text-[11.5px] font-bold text-[var(--text-2)]">
                    AGGREGATE // 「{aggSubmittedQuery}」共命中{' '}
                    {aggResults.reduce((sum, g) => sum + g.items.length, 0)} 部
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      aggSeqRef.current += 1;
                      setAggSubmittedQuery('');
                      setAggResults([]);
                      setAggSearching(false);
                      setAggQuery('');
                    }}
                  >
                    清除结果
                  </Button>
                </div>
                {aggResults.map(group => (
                  <div
                    key={group.source_id}
                    className="border border-[var(--border)] bg-[var(--surface-2)] p-3"
                  >
                    <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                          {group.source_name || group.source_id}
                        </span>
                        <span className="ef-mono text-[10.5px] text-[var(--text-3)]">
                          {group.ok
                            ? `${group.items.length} 部作品`
                            : group.error || '书源请求失败'}
                        </span>
                      </div>
                      <span
                        className={`ef-mono text-[10px] font-bold ${
                          group.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'
                        }`}
                      >
                        {group.ok ? 'OK' : 'FAILED'}
                      </span>
                    </div>
                    {group.items.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-3)]">
                        {group.ok ? '该来源暂无匹配结果' : group.error || '该来源搜索失败'}
                      </div>
                    ) : (
                      <div className="mg-poster-grid density-compact">
                        {group.items.map((it, idx) => (
                          <CloudCoverCard
                            key={`${it.source_id}-${it.remote_id}-${idx}`}
                            item={{
                              ...it,
                              source_id: it.source_id || group.source_id,
                              source_name: it.source_name || group.source_name,
                            }}
                            onClick={() =>
                              void openCloudDetail({
                                ...it,
                                source_id: it.source_id || group.source_id,
                                source_name: it.source_name || group.source_name,
                              })
                            }
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiCard label="PLUGINS // 已装插件" value={sources.length} sub="独立目录持久化装载" tone="default" />
            <KpiCard
              label="ONLINE // 健康可用"
              value={onlineCount}
              sub="最近一次测速通过"
              tone={onlineCount > 0 ? 'ok' : 'default'}
            />
            <KpiCard label="ACTIVE // 已启用" value={enabledCount} sub="可参与浏览与追更" tone="default" />
            <KpiCard
              label="DISABLED // 已禁用"
              value={Math.max(0, sources.length - enabledCount)}
              sub="已停用的云端扩展插件"
              tone="default"
            />
          </div>

          <Panel
            idx="01"
            title="PLUGINS // 已装载书源插件"
            tag={isAdmin ? undefined : `${sources.length} EXT`}
            headRight={
              isAdmin ? (
                <>
                  <Button size="sm" variant="topbar" disabled={reloading} onClick={() => void reloadDir()}>
                    {reloading ? '重载中...' : '↻ 重载插件目录'}
                  </Button>
                  <Button
                    size="sm"
                    variant="topbar"
                    disabled={testingAll || sources.length === 0}
                    onClick={() => void testAll()}
                  >
                    {testingAll ? '测速中...' : '▶ 批量测速'}
                  </Button>
                </>
              ) : undefined
            }
          >
            {sources.length === 0 ? (
              <div className="py-10 text-center flex flex-col items-center gap-3">
                <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">
                  尚未装载任何云端书源插件
                </div>
                <div className="text-[13px] text-[var(--text-2)] max-w-[540px]">
                  READER HUB 镜像零内置第三方漫画站点，请点击右上角「+ 上传插件包 (.ZIP)」安装书源插件。
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {sources.map(src => (
                  <div
                    key={src.id}
                    className="ef-pressable bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2.5 transition-all hover:-translate-y-0.5 hover:border-[var(--accent-ui)]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] uppercase">
                            {src.lang.toUpperCase()}
                          </span>
                          {src.nsfw && (
                            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">
                              R-18
                            </span>
                          )}
                          <span className="text-[14px] font-extrabold text-[var(--text)] truncate">{src.name}</span>
                        </div>
                        <div className="ef-mono text-[11px] text-[var(--text-3)] truncate mt-0.5">
                          {src.id} · V{src.version} {src.use_proxy ? '· PROXY' : '· DIRECT'}
                        </div>
                      </div>
                      <span
                        className={`ef-mono text-[10.5px] font-bold px-2 py-0.5 border shrink-0 ${
                          src.last_status === 'ok'
                            ? 'bg-[var(--ok-bg)] border-[var(--ok)] text-[var(--ok)]'
                            : src.last_status === 'error'
                              ? 'bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                              : 'bg-[var(--surface)] border-[var(--border)] text-[var(--text-3)]'
                        }`}
                      >
                        {src.last_status === 'ok'
                          ? `${src.last_latency_ms}MS`
                          : src.last_status === 'error'
                            ? 'ERR'
                            : 'IDLE'}
                      </span>
                    </div>
                    {src.description && (
                      <div className="text-[12px] text-[var(--text-2)] line-clamp-2">{src.description}</div>
                    )}
                    <div className="ef-mono text-[11px] text-[var(--text-3)] truncate">
                      {src.base_url || '自定义入口'}
                    </div>
                    {src.last_error && (
                      <div
                        className="text-[11px] text-[var(--danger)] bg-[var(--danger-bg)] px-2 py-1 truncate"
                        title={src.last_error}
                      >
                        {src.last_error}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5 pt-1.5 mt-auto border-t border-[var(--border)] flex-wrap">
                      <Button
                        size="sm"
                        variant="accent"
                        disabled={!src.enabled}
                        onClick={() => void enterPluginBrowse(src)}
                      >
                        ▶ 浏览
                      </Button>
                      {isAdmin && (
                        <>
                          <Button size="sm" variant="outline" onClick={() => void testSingle(src)}>
                            ▶ 测速
                          </Button>
                          <Button size="sm" variant="default" onClick={() => openConfigModal(src)}>
                            ⚙ 参数配置
                          </Button>
                          <Button size="sm" variant="danger" onClick={() => void removeSource(src)}>
                            卸载
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </>
      ) : (
        <Panel
          key={activeSource.id}
          className="ef-anim-fade"
          idx="SRC"
          title={`BROWSE // ${activeSource.name}`}
          headRight={
            <Button size="sm" variant="topbar" onClick={() => setActiveSource(null)}>
              ← 返回插件列表
            </Button>
          }
        >
          <div className="flex flex-col gap-4">
            {/* Unified Browse Search & Filter Bar */}
            <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-col gap-2.5">
              {/* Row 1: SearchBar top-left, 分类筛选 & 热门榜单 directly to its right */}
              <div className="flex flex-wrap items-center gap-2">
                <SearchBar
                  value={searchQ}
                  onChange={setSearchQ}
                  onClear={() => {
                    setSearchQ('');
                    if (activeQuery) {
                      setActiveQuery('');
                      setBrowsePage(1);
                      void fetchPluginResults(activeSource, {
                        mode: browseMode,
                        rank: rankType,
                        category: selectedCategory,
                        sort: selectedSort,
                        q: '',
                        page: 1,
                      });
                    }
                  }}
                  onEnter={() => {
                    const q = searchQ.trim();
                    setActiveQuery(q);
                    setBrowsePage(1);
                    void fetchPluginResults(activeSource, {
                      mode: browseMode,
                      rank: rankType,
                      category: selectedCategory,
                      sort: selectedSort,
                      q,
                      page: 1,
                    });
                  }}
                  placeholder={`在 ${activeSource.name} 中搜索关键词...`}
                />

                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    size="md"
                    variant={browseMode === 'category' ? 'accent' : 'outline'}
                    onClick={() => {
                      setBrowseMode('category');
                      setRankType('latest');
                      setActiveQuery('');
                      setSearchQ('');
                      setBrowsePage(1);
                      void fetchPluginResults(activeSource, {
                        mode: 'category',
                        rank: 'latest',
                        category: selectedCategory,
                        sort: selectedSort,
                        q: '',
                        page: 1,
                      });
                    }}
                  >
                    分类筛选
                  </Button>
                  <Button
                    size="md"
                    variant={!hasSearchQuery && browseMode === 'ranking' ? 'accent' : 'outline'}
                    onClick={() => {
                      setBrowseMode('ranking');
                      setRankType('popular');
                      setActiveQuery('');
                      setSearchQ('');
                      setBrowsePage(1);
                      void fetchPluginResults(activeSource, {
                        mode: 'ranking',
                        rank: 'popular',
                        category: selectedCategory,
                        sort: selectedSort,
                        q: '',
                        page: 1,
                      });
                    }}
                  >
                    热门榜单
                  </Button>
                </div>
              </div>

              {/* Row 2: Additional filters packed left-aligned, 重置筛选 flush-right */}
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                {categoryOptions.length > 0 && (
                  <Dropdown
                    size="sm"
                    value={selectedCategory}
                    active={Boolean(selectedCategory)}
                    onChange={val => {
                      setSelectedCategory(val);
                      setBrowsePage(1);
                      void fetchPluginResults(activeSource, {
                        mode: browseMode,
                        rank: rankType,
                        category: val,
                        sort: selectedSort,
                        q: activeQuery,
                        page: 1,
                      });
                    }}
                    options={[{ value: '', label: '全部分类' }, ...categoryOptions]}
                  />
                )}

                <Dropdown
                  size="sm"
                  value={rankType}
                  active={!hasSearchQuery && 'popular' === rankType}
                  onChange={val => {
                    const nextRank = val as 'popular' | 'latest';
                    setRankType(nextRank);
                    if (!hasSearchQuery) {
                      setBrowseMode(nextRank === 'popular' ? 'ranking' : 'category');
                    }
                    setBrowsePage(1);
                    void fetchPluginResults(activeSource, {
                      mode: hasSearchQuery
                        ? browseMode
                        : nextRank === 'popular'
                          ? 'ranking'
                          : 'category',
                      rank: nextRank,
                      category: selectedCategory,
                      sort: selectedSort,
                      q: activeQuery,
                      page: 1,
                    });
                  }}
                  options={[
                    { value: 'popular', label: '排序：热门优先' },
                    { value: 'latest', label: '排序：最新发布' },
                  ]}
                />

                {sortOptions.length > 0 && (
                  <Dropdown
                    size="sm"
                    value={selectedSort}
                    active={Boolean(selectedSort)}
                    onChange={val => {
                      setSelectedSort(val);
                      setBrowsePage(1);
                      void fetchPluginResults(activeSource, {
                        mode: browseMode,
                        rank: rankType,
                        category: selectedCategory,
                        sort: val,
                        q: activeQuery,
                        page: 1,
                      });
                    }}
                    options={[{ value: '', label: '默认排序' }, ...sortOptions]}
                  />
                )}

                <div className="ml-auto shrink-0">
                  <Button size="sm" variant="outline" onClick={resetBrowseFilters}>
                    重置筛选
                  </Button>
                </div>
              </div>
            </div>

            {/* Results Grid */}
            {browsing && cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
                正在加载 {activeSource.name}...
              </div>
            ) : cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                当前条件下未返回条目，请尝试调整关键词或重置筛选
              </div>
            ) : (
              <div
                key={`${browseMode}:${browsePage}`}
                className={`ef-anim-fade mg-poster-grid transition-opacity duration-150 ${browsing ? 'opacity-60' : 'opacity-100'}`}
              >
                {cloudItems.map((it, idx) => (
                  <CloudCoverCard
                    key={`${it.source_id}-${it.remote_id}-${idx}`}
                    item={it}
                    onClick={() => void openCloudDetail(it)}
                  />
                ))}
              </div>
            )}

            {/* Page Navigation (always visible once browsing started to avoid layout jumps) */}
            {activeSource && (
              <div
                className={`flex items-center justify-center gap-2 pt-2 transition-opacity duration-150 ${
                  cloudItems.length > 0 || browsePage > 1 || browsing
                    ? 'opacity-100'
                    : 'opacity-0 pointer-events-none'
                }`}
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={browsePage <= 1 || browsing}
                  onClick={() => {
                    const nextP = Math.max(1, browsePage - 1);
                    setBrowsePage(nextP);
                    void fetchPluginResults(activeSource, {
                      mode: browseMode,
                      rank: rankType,
                      category: selectedCategory,
                      sort: selectedSort,
                      q: activeQuery,
                      page: nextP,
                    });
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                >
                  ← 上一页
                </Button>
                <span className="ef-mono text-[11.5px] font-bold px-3 py-1 bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text)]">
                  PAGE {browsePage}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={browsing}
                  onClick={() => {
                    const nextP = browsePage + 1;
                    setBrowsePage(nextP);
                    void fetchPluginResults(activeSource, {
                      mode: browseMode,
                      rank: rankType,
                      category: selectedCategory,
                      sort: selectedSort,
                      q: activeQuery,
                      page: nextP,
                    });
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                >
                  下一页 →
                </Button>
              </div>
            )}
          </div>
        </Panel>
      )}

      {/* Plugin Configuration Modal */}
      <Modal
        open={cfgTarget !== null}
        onClose={() => !savingSrc && setCfgTarget(null)}
        kicker={`PLUGIN CONFIG // ${cfgTarget?.id.toUpperCase() || ''}`}
        title={cfgTarget ? `配置：${cfgTarget.name}` : '插件参数配置'}
        size="md"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={savingSrc} onClick={() => setCfgTarget(null)}>
              取消
            </Button>
            <Button variant="accent" disabled={savingSrc} onClick={() => void submitConfig()}>
              {savingSrc ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </>
        }
      >
        {cfgTarget && (
          <div className="flex flex-col gap-3.5">
            <div className="flex flex-wrap items-center gap-6">
              <label className="flex items-center gap-2 text-[12.5px] font-bold">
                <span>启用插件</span>
                <Switch checked={formEnabled} onCheckedChange={setFormEnabled} />
              </label>
              <label className="flex items-center gap-2 text-[12.5px] font-bold">
                <span>走代理通道</span>
                <Switch checked={formUseProxy} onCheckedChange={setFormUseProxy} />
              </label>
            </div>

            <Field
              label="站点镜像地址"
              optional
              value={formBaseUrl}
              onChange={e => setFormBaseUrl(e.target.value)}
              hint="留空或保持默认则使用插件内置主域名。"
            />

            {(cfgTarget.config_schema || []).map(field => (
              <div key={field.key} className="flex flex-col gap-1.5">
                {field.type === 'select' && field.options ? (
                  <>
                    <label className="text-[12.5px] font-bold text-[var(--text)]">{field.label}</label>
                    <Dropdown
                      value={formConfig[field.key] ?? ''}
                      onChange={v => setFormConfig(prev => ({ ...prev, [field.key]: v }))}
                      options={field.options}
                    />
                    {field.hint && <span className="text-[11.5px] text-[var(--text-2)]">{field.hint}</span>}
                  </>
                ) : (
                  <Field
                    label={field.label}
                    passwordToggle={field.type === 'password'}
                    value={formConfig[field.key] ?? ''}
                    onChange={e => setFormConfig(prev => ({ ...prev, [field.key]: e.target.value }))}
                    hint={field.hint}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Cloud Manga Detail Modal */}
      <Modal
        open={cloudTarget !== null}
        onClose={closeCloudDetail}
        kicker={`CLOUD SOURCE // ${(cloudTarget?.source_name || cloudTarget?.source_id || '').toUpperCase()}`}
        title={cloudDetail?.title || cloudTarget?.title || ''}
        size="lg"
      >
        {loadingCloudDetail ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">正在获取云端章节...</div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col sm:flex-row gap-4">
              <CloudDetailCover
                src={cloudDetail?.proxied_cover_url || cloudTarget?.proxied_cover_url || ''}
                alt={cloudDetail?.title || cloudTarget?.title || ''}
              />
              <div className="flex-1 min-w-0 flex flex-col gap-3">
                {cloudDetail?.author && (
                  <div className="text-[12px] font-bold text-[var(--text-2)]">作者：{cloudDetail.author}</div>
                )}
                {cloudProgress && (
                  <div className="bg-[var(--surface-2)] border border-[var(--border)] px-3 py-2">
                    <div className="text-[11.5px] font-bold text-[var(--text-2)]">
                      上次阅读：
                      {cloudProgress.chapter_title ||
                        `第 ${Math.max(1, (cloudProgress.chapter_index || 0) + 1)} 话`}
                    </div>
                    <div className="ef-mono text-[10.5px] text-[var(--text-3)] mt-1">
                      PAGE {Math.max(1, (cloudProgress.page_index || 0) + 1)} /{' '}
                      {Math.max(1, cloudProgress.total_pages || 1)}
                    </div>
                  </div>
                )}
                <p className="m-0 text-[13px] text-[var(--text-2)] leading-relaxed">
                  {cloudDetail?.description || '暂无简介信息'}
                </p>
                {cloudDetail && (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      {cloudProgress && (
                        <Button
                          variant="accent"
                          disabled={cloudChapters.length === 0}
                          onClick={() =>
                            openCloudReader(
                              cloudDetail,
                              cloudChapters,
                              Math.max(
                                0,
                                Math.min(cloudChapters.length - 1, cloudProgress.chapter_index || 0),
                              ),
                            )
                          }
                        >
                          继续阅读（第 {Math.max(1, (cloudProgress.chapter_index || 0) + 1)} 话）
                        </Button>
                      )}
                      <Button
                        variant={cloudProgress ? 'outline' : 'accent'}
                        disabled={cloudChapters.length === 0}
                        onClick={() => openCloudReader(cloudDetail, cloudChapters, 0)}
                      >
                        ▶ 在线阅读
                      </Button>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {shelfGroups.length > 0 && (
                        <Dropdown
                          size="sm"
                          value={targetShelfId || String(defaultShelfId || shelfGroups[0]?.id || 0)}
                          active={true}
                          onChange={setTargetShelfId}
                          options={shelfGroups.map(g => ({ value: String(g.id), label: g.name }))}
                          className="w-auto min-w-[132px]"
                        />
                      )}
                      <Button
                        variant="outline"
                        disabled={addingToShelf || shelfGroups.length === 0}
                        onClick={() => void addCloudToShelf()}
                      >
                        {addingToShelf ? '添加中...' : `+ 加入「${selectedShelfName}」`}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[300px] overflow-y-auto">
              {cloudChapters.map((ch, idx) => {
                const isLastRead =
                  Boolean(cloudProgress) &&
                  (cloudProgress?.chapter_index === idx ||
                    cloudProgress?.chapter_id === ch.remote_chapter_id);
                return (
                  <button
                    key={`${ch.remote_chapter_id}-${idx}`}
                    type="button"
                    onClick={() => {
                      if (!cloudDetail) return;
                      openCloudReader(cloudDetail, cloudChapters, idx);
                    }}
                    className={`ef-pressable flex items-center justify-between gap-2 px-3 py-2 border hover:border-[var(--accent-ui)] text-left text-[12.5px] font-bold text-[var(--text)] truncate cursor-pointer ${
                      isLastRead
                        ? 'bg-[var(--accent-ui)]/15 border-[var(--accent-ui)]'
                        : 'bg-[var(--surface)] border-[var(--border)]'
                    }`}
                  >
                    <span className="truncate">
                      <span className="ef-mono text-[11px] text-[var(--text-3)] mr-2">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      {ch.title}
                    </span>
                    {isLastRead && (
                      <span className="ef-mono text-[10px] font-extrabold text-[var(--accent-tag-fg)] shrink-0">
                        续读
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
