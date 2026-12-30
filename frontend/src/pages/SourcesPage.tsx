import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api, type AggregateSourceResult, type CloudBookItem, type CloudChapterItem, type CloudProgressItem,
  type ReaderSession, type SourceItem, type SuwayomiKernelStatus,
} from '../api/client';
import { useNavHistory } from '../hooks/useNavHistory';
import { Button, Dropdown, HeroBanner, KpiCard, Modal, OptionGroup, Panel, SearchBar, useToast } from '../components/endfield';
import { SuwayomiExtensionsPanel } from '../components/manga/SuwayomiExtensionsPanel';
import { SuwayomiSourcePrefsModal } from '../components/manga/SuwayomiSourcePrefsModal';
interface SourcesPageProps {
  userId?: number;
  isAdmin: boolean;
  onOpenReader: (session: ReaderSession) => void;
  onShelfChanged: () => void;
  onNavigateSettings?: () => void;
}
const KERNEL_LABEL: Record<SuwayomiKernelStatus['state'], string> = {
  disabled: '已禁用', not_installed: '未安装', downloading: '下载中', starting: '启动中',
  running: '运行中', stopped: '已停止', error: '异常', external: '外部内核',
};
const LANG_OPTIONS = [
  { value: '', label: '全部语言' }, { value: 'zh', label: '中文 zh' }, { value: 'ja', label: '日文 ja' },
  { value: 'en', label: '英文 en' }, { value: 'all', label: '多语言 all' },
];
const RANK_OPTIONS: { value: 'popular' | 'latest'; label: string }[] = [
  { value: 'popular', label: '热门' }, { value: 'latest', label: '最新' },
];
function SourceIcon({ src }: { src: SourceItem }) {
  const [err, setErr] = useState(false);
  const name = src.display_name || src.name;
  useEffect(() => { setErr(false); }, [src.icon_url]);
  return (
    <div className="w-10 h-10 shrink-0 bg-[var(--surface-3)] border border-[var(--border)] overflow-hidden grid place-items-center">
      {src.icon_url && !err ? <img src={src.icon_url} alt={name} loading="lazy" referrerPolicy="no-referrer" className="w-full h-full object-cover" onError={() => setErr(true)} />
      : <span className="ef-mono text-[14px] font-extrabold text-[var(--text-2)]">{name.slice(0, 1).toUpperCase()}</span>}
    </div>
  );
}
function CloudCoverCard({ item, onClick }: { item: CloudBookItem; onClick: () => void }) {
  const [err, setErr] = useState(false);
  const src = item.proxied_cover_url || (item.cover_url?.startsWith('data:image/') ? item.cover_url : '');
  useEffect(() => { setErr(false); }, [src]);
  return (
    <article role="button" tabIndex={0} onClick={onClick} onKeyDown={e => e.key === 'Enter' && onClick()} className="mg-book-card">
      <div className="mg-book-cover">
        {src && !err ? <img src={src} alt={item.title} loading="lazy" referrerPolicy="no-referrer" onError={() => setErr(true)} />
        : <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">CLOUD</div>}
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
  const [err, setErr] = useState(false);
  useEffect(() => { setErr(false); }, [src]);
  return (
    <div className="w-[126px] shrink-0 aspect-[2/3] bg-[var(--surface-3)] border border-[var(--border-strong)] overflow-hidden self-center sm:self-start grid place-items-center">
      {src && !err ? <img src={src} alt={alt} referrerPolicy="no-referrer" className="w-full h-full object-cover" onError={() => setErr(true)} />
      : <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">CLOUD</span>}
    </div>
  );
}
function progressMatchesChapter(
  progress: CloudProgressItem | null,
  chapter: CloudChapterItem,
  chapterIndex: number,
): boolean {
  if (!progress) return false;
  if (progress.chapter_id) return progress.chapter_id === chapter.remote_chapter_id;
  return (
    progress.chapter_index === chapterIndex &&
    (!progress.chapter_title || progress.chapter_title === chapter.title)
  );
}
export function SourcesPage({ userId, isAdmin, onOpenReader, onShelfChanged, onNavigateSettings }: SourcesPageProps) {
  const { toast } = useToast();
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [kernel, setKernel] = useState<SuwayomiKernelStatus | null>(null);
  const [warning, setWarning] = useState('');
  const [reloading, setReloading] = useState(false);
  const [viewTab, setViewTab] = useState<'sources' | 'extensions'>('sources');
  const [shelfGroups, setShelfGroups] = useState<{ id: number; name: string }[]>([]);
  const [defaultShelfId, setDefaultShelfId] = useState(0);
  const [aggQuery, setAggQuery] = useState('');
  const [aggLang, setAggLang] = useState('');
  const [aggSubmittedQuery, setAggSubmittedQuery] = useState('');
  const [aggResults, setAggResults] = useState<AggregateSourceResult[]>([]);
  const [aggSearching, setAggSearching] = useState(false);
  const aggSeqRef = useRef(0);
  const [activeSource, setActiveSource] = useState<SourceItem | null>(null);
  const [prefsTarget, setPrefsTarget] = useState<SourceItem | null>(null);
  const [browseMode, setBrowseMode] = useState<'popular' | 'latest'>('popular');
  const [searchQ, setSearchQ] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [browsePage, setBrowsePage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [cloudItems, setCloudItems] = useState<CloudBookItem[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const browseSeqRef = useRef(0);
  const [cloudTarget, setCloudTarget] = useState<CloudBookItem | null>(null);
  const [cloudDetail, setCloudDetail] = useState<CloudBookItem | null>(null);
  const [cloudChapters, setCloudChapters] = useState<CloudChapterItem[]>([]);
  const [cloudProgress, setCloudProgress] = useState<CloudProgressItem | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [chapterAsc, setChapterAsc] = useState(true);
  const [targetShelfId, setTargetShelfId] = useState('');
  const [addingToShelf, setAddingToShelf] = useState(false);
  const detailSeqRef = useRef(0);
  const loadAll = useCallback(async (silent = false) => {
    try {
      const res = await api.listSources();
      setSources(res.items || []);
      setKernel(res.kernel || null);
      setWarning(res.warning || '');
    } catch (e) {
      if (!silent) toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);
  useEffect(() => { void loadAll(); }, [loadAll]);
  const isBusy = kernel?.state === 'downloading' || kernel?.state === 'starting';
  useEffect(() => {
    if (!isBusy) return;
    const timer = window.setInterval(() => void loadAll(true), 2000);
    return () => window.clearInterval(timer);
  }, [isBusy, loadAll]);
  useEffect(() => {
    void api.listShelves().then(res => {
      setShelfGroups(res.shelves || []);
      setDefaultShelfId(res.default_shelf_id || res.shelves?.[0]?.id || 0);
    }).catch(() => setShelfGroups([]));
  }, [userId]);
  const runAggSearch = useCallback(async (rawQuery?: string, rawLang?: string) => {
    const q = (rawQuery ?? aggQuery).trim();
    const lang = rawLang ?? aggLang;
    if (!q) { aggSeqRef.current += 1; setAggSubmittedQuery(''); setAggResults([]); setAggSearching(false); return; }
    const seq = ++aggSeqRef.current;
    setAggSubmittedQuery(q); setAggSearching(true);
    try {
      const res = await api.searchAllSources(q, lang || undefined);
      if (seq !== aggSeqRef.current) return;
      setAggResults((res.results || []).map(group => ({
        ...group,
        items: (group.items || []).map(item => ({ ...item, source_id: item.source_id || group.source_id, source_name: item.source_name || group.source_name })),
      })));
    } catch (e) {
      if (seq !== aggSeqRef.current) return;
      setAggResults([]); toast(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === aggSeqRef.current) setAggSearching(false);
    }
  }, [aggQuery, aggLang, toast]);
  const openCloudDetail = async (item: CloudBookItem) => {
    const seq = ++detailSeqRef.current;
    setCloudTarget(item); setCloudDetail(item); setCloudChapters([]); setCloudProgress(null);
    setChapterAsc(true); setAddingToShelf(false); setLoadingDetail(true);
    setTargetShelfId(String(defaultShelfId || shelfGroups[0]?.id || ''));
    try {
      const [detailRes, chapterRes, progressRes] = await Promise.all([
        api.sourceDetail(item.source_id, item.remote_id),
        api.sourceChapters(item.source_id, item.remote_id),
        api.getCloudProgress({ source_id: item.source_id, remote_id: item.remote_id }).catch(() => ({ items: [] as CloudProgressItem[] })),
      ]);
      if (seq !== detailSeqRef.current) return;
      setCloudDetail({ ...item, ...detailRes.detail });
      setCloudChapters(chapterRes.chapters || []);
      setCloudProgress(progressRes.items?.[0] || null);
    } catch (e) {
      if (seq === detailSeqRef.current) toast(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === detailSeqRef.current) setLoadingDetail(false);
    }
  };
  const closeCloudDetail = () => {
    detailSeqRef.current += 1;
    setCloudTarget(null); setCloudDetail(null); setCloudChapters([]); setCloudProgress(null); setLoadingDetail(false);
  };
  const openCloudReader = (item: CloudBookItem, chapters: CloudChapterItem[], chapterIndex: number) => {
    const chapter = chapters[chapterIndex];
    if (!chapter) return;
    const prev = cloudProgress;
    const initialPage = progressMatchesChapter(prev, chapter, chapterIndex) ? prev?.page_index || 0 : 0;
    const coverUrl = item.proxied_cover_url || item.cover_url || '';
    void api.saveCloudProgress({
      source_id: item.source_id, remote_id: item.remote_id, title: item.title, cover_url: coverUrl,
      chapter_id: chapter.remote_chapter_id, chapter_index: chapterIndex, chapter_title: chapter.title,
      page_index: initialPage, total_pages: chapter.page_count || 0,
    }).catch(() => {});
    onOpenReader({
      mode: 'image', sourceType: 'cloud', title: item.title, coverUrl, format: 'CLOUD',
      cloudSourceId: item.source_id, cloudRemoteId: item.remote_id, cloudChapters: chapters, chapterIndex, initialPage,
    });
  };
  const selectedShelfId = targetShelfId || String(defaultShelfId || shelfGroups[0]?.id || '');
  const addCloudToShelf = async () => {
    if (!cloudDetail || addingToShelf) return;
    const destinationShelfId = Number(selectedShelfId) || defaultShelfId || shelfGroups[0]?.id || 0;
    setAddingToShelf(true);
    try {
      await api.addShelfItem({
        item_type: 'cloud', shelf_id: destinationShelfId || undefined, cloud_source_id: cloudDetail.source_id,
        cloud_remote_id: cloudDetail.remote_id, title: cloudDetail.title, author: cloudDetail.author || '',
        cover_url: cloudDetail.cover_url || '', track_updates: true,
        latest_chapter: cloudChapters[cloudChapters.length - 1]?.title || '', known_chapter_count: cloudChapters.length,
      });
      toast('已加入书架'); onShelfChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally { setAddingToShelf(false); }
  };
  const fetchBrowse = useCallback(async (src: SourceItem, kind: 'popular' | 'latest' | 'search', page: number, q: string) => {
    const seq = ++browseSeqRef.current;
    setBrowsing(true);
    try {
      const res = await api.sourceBrowse(src.id, kind, page, q);
      if (seq !== browseSeqRef.current) return;
      setCloudItems((res.items || []).map(it => ({ ...it, source_id: it.source_id || src.id, source_name: it.source_name || src.name })));
      setHasMore(Boolean(res.has_more));
    } catch (e) {
      if (seq !== browseSeqRef.current) return;
      setCloudItems([]); setHasMore(false); toast(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === browseSeqRef.current) setBrowsing(false);
    }
  }, [toast]);
  const openSource = (src: SourceItem) => {
    setActiveSource(src); setBrowseMode('popular'); setSearchQ(''); setActiveQuery('');
    setBrowsePage(1); setHasMore(false); setCloudItems([]); void fetchBrowse(src, 'popular', 1, '');
  };
  const refresh = async () => { setReloading(true); try { await loadAll(); } finally { setReloading(false); } };
  useNavHistory([
    {
      id: 'sources-cloud-browse',
      active: activeSource !== null,
      onBack: () => { setActiveSource(null); closeCloudDetail(); },
    },
    { id: 'sources-cloud-detail', active: cloudTarget !== null, onBack: closeCloudDetail },
  ], '#/sources', hash => {
    const clean = hash.replace(/^#\/?/, '').split('/')[0];
    if (!clean || clean === 'sources') return;
    closeCloudDetail(); setActiveSource(null);
  });
  useEffect(() => {
    setActiveSource(null); closeCloudDetail(); setPrefsTarget(null);
    setAggQuery(''); setAggLang(''); setAggSubmittedQuery(''); setAggResults([]); setAggSearching(false);
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps
  const needsSetup = !isBusy && (
    kernel?.state === 'not_installed' || kernel?.state === 'stopped' || kernel?.state === 'error' ||
    kernel?.state === 'disabled' || (Boolean(warning) && sources.length === 0)
  );
  const setupMessage = kernel?.state === 'disabled' ? '云端书源服务当前已禁用，请在系统设置中启用 Suwayomi 内核。'
    : kernel?.state === 'not_installed' ? '尚未安装 Suwayomi 内核，请前往系统设置完成下载与初始化。'
    : kernel?.state === 'stopped' ? 'Suwayomi 内核当前已停止，请前往系统设置启动。'
    : kernel?.state === 'error' ? kernel.error || 'Suwayomi 内核运行异常，请前往系统设置查看详情。'
    : warning || '云端书源暂不可用，请前往系统设置检查内核配置。';
  const displayChapters = (chapterAsc ? cloudChapters : [...cloudChapters].reverse()).map((ch, idx) => ({ ch, idx: chapterAsc ? idx : cloudChapters.length - 1 - idx }));
  const progressIdx = cloudChapters.findIndex(ch => ch.remote_chapter_id === cloudProgress?.chapter_id);
  const resumeIndex = cloudProgress ? Math.max(0, Math.min(cloudChapters.length - 1, progressIdx >= 0 ? progressIdx : cloudProgress.chapter_index || 0)) : 0;
  const detailStatus = (cloudDetail as (CloudBookItem & { status?: string }) | null)?.status || 'ONLINE';
  const activeName = activeSource ? activeSource.display_name || activeSource.name : '';
  const kernelTone = kernel?.state === 'running' || kernel?.state === 'external' ? 'ok' : kernel?.state === 'error' || kernel?.state === 'stopped' ? 'danger' : 'default';
  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      {activeSource === null && (
        <HeroBanner kicker="SYS.MODULE // SUWAYOMI CLOUD KERNEL" title="云端书源"
          desc="由 Suwayomi 内核驱动的云端漫画书库，兼容 Tachiyomi / Mihon 扩展仓库与本地 APK 扩展。"
          actions={isAdmin ? (
            <div className="flex flex-wrap items-center gap-2 max-w-full">
              <OptionGroup<'sources' | 'extensions'> value={viewTab} onChange={setViewTab} options={[{ value: 'sources', label: '已装书源' }, { value: 'extensions', label: '扩展商店' }]} />
              <Button variant="outline" disabled={reloading} onClick={() => void refresh()}>{reloading ? '刷新中...' : '刷新'}</Button>
            </div>
          ) : undefined} />
      )}
      {isBusy && kernel && (
        <div className="bg-[var(--surface)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="ef-mono text-[11.5px] font-extrabold text-[var(--accent-tag-fg)]">KERNEL // {kernel.state === 'downloading' ? '正在下载 Suwayomi 内核' : '内核启动中'}</span>
            <span className="ef-mono text-[11px] text-[var(--text-2)]">{Math.round(kernel.progress_pct || 0)}% · {kernel.stage || kernel.state}</span>
          </div>
          <div className="w-full h-2 bg-[var(--surface-3)] border border-[var(--border)] overflow-hidden">
            <div className="h-full bg-[var(--accent-ui)] transition-[width] duration-300" style={{ width: `${kernel.progress_pct}%` }} />
          </div>
          <div className="text-[12px] text-[var(--text-2)] truncate">内核就绪后将自动刷新书源列表，请稍候。</div>
        </div>
      )}
      {activeSource !== null ? (
        <Panel key={activeSource.id} className="ef-anim-fade" idx="SRC" title={`BROWSE // ${activeName}`}
          headRight={<Button size="sm" variant="topbar" onClick={() => setActiveSource(null)}>← 返回书源</Button>}>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <OptionGroup<'popular' | 'latest'> value={browseMode}
                onChange={next => {
                  if (next === 'latest' && !activeSource.supports_latest) return;
                  setBrowseMode(next); setSearchQ(''); setActiveQuery(''); setBrowsePage(1); void fetchBrowse(activeSource, next, 1, '');
                }} options={activeSource.supports_latest ? RANK_OPTIONS : RANK_OPTIONS.slice(0, 1)} />
              <SearchBar value={searchQ} onChange={setSearchQ}
                onClear={() => { setSearchQ(''); setActiveQuery(''); setBrowsePage(1); void fetchBrowse(activeSource, browseMode, 1, ''); }}
                onEnter={() => { const q = searchQ.trim(); setActiveQuery(q); setBrowsePage(1); void fetchBrowse(activeSource, q ? 'search' : browseMode, 1, q); }}
                placeholder={`在 ${activeName} 中搜索...`} />
            </div>
            {browsing && cloudItems.length === 0 ? <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">正在加载 {activeName}...</div>
            : cloudItems.length === 0 ? <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">{activeQuery ? `未找到「${activeQuery}」` : '该来源暂无作品'}</div>
            : (
              <div className={`mg-poster-grid transition-opacity duration-150 ${browsing ? 'opacity-60' : 'opacity-100'}`}>
                {cloudItems.map((it, idx) => (
                  <CloudCoverCard key={`${it.source_id}-${it.remote_id}-${idx}`} item={it} onClick={() => void openCloudDetail(it)} />
                ))}
              </div>
            )}
            <div className="flex items-center justify-center gap-2 pt-1">
              <Button size="sm" variant="outline" disabled={browsePage <= 1 || browsing}
                onClick={() => { const p = Math.max(1, browsePage - 1); setBrowsePage(p); void fetchBrowse(activeSource, activeQuery ? 'search' : browseMode, p, activeQuery); }}>上一页</Button>
              <span className="ef-mono text-[11.5px] font-bold px-3 py-1 bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text)]">第 {browsePage} 页</span>
              <Button size="sm" variant="outline" disabled={!hasMore || browsing}
                onClick={() => { const p = browsePage + 1; setBrowsePage(p); void fetchBrowse(activeSource, activeQuery ? 'search' : browseMode, p, activeQuery); }}>下一页</Button>
            </div>
          </div>
        </Panel>
      ) : isAdmin && viewTab === 'extensions' ? (
        <SuwayomiExtensionsPanel onSourcesChanged={() => void loadAll()} />
      ) : needsSetup ? (
        <Panel idx="SYS" title="KERNEL // 内核状态" tagTone="warn" tag={kernel ? KERNEL_LABEL[kernel.state] : '未连接'}>
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <div className="text-[13px] font-bold text-[var(--text-2)] max-w-[560px]">{setupMessage}</div>
            {isAdmin && onNavigateSettings && <Button variant="accent" onClick={onNavigateSettings}>前往系统设置</Button>}
          </div>
        </Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiCard label="SOURCES // 已安装书源数" value={sources.length} sub="当前云端扩展书源总量" tone="default" />
            <KpiCard label="LANGS // 语言覆盖数" value={new Set(sources.map(s => s.lang)).size} sub="已安装书源覆盖语种" tone="default" />
            <KpiCard label="KERNEL // 内核状态" value={kernel ? KERNEL_LABEL[kernel.state] : '未连接'} sub={kernel?.version || 'Suwayomi 云内核'} tone={kernelTone} />
            <KpiCard label="CONFIG // 可配置书源数" value={sources.filter(s => s.is_configurable).length} sub="支持参数调节的书源" tone="default" />
          </div>
          <Panel idx="01" title="AGGREGATE // 全源聚合搜索" tag="ALL SOURCES">
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <SearchBar value={aggQuery} onChange={setAggQuery}
                  onClear={() => { setAggQuery(''); aggSeqRef.current += 1; setAggSearching(false); setAggSubmittedQuery(''); setAggResults([]); }}
                  onEnter={() => void runAggSearch()} placeholder="跨书源聚合搜索漫画标题..." prefix="ALL SRC >" />
                <Dropdown value={aggLang} active={aggLang !== ''} onChange={v => { setAggLang(v); if (aggSubmittedQuery) void runAggSearch(aggSubmittedQuery, v); }}
                  options={LANG_OPTIONS} className="w-full sm:w-[142px] shrink-0" />
                <Button variant="accent" className="w-full sm:w-auto" disabled={aggSearching || !aggQuery.trim()} onClick={() => void runAggSearch()}>{aggSearching ? '搜索中...' : '搜索'}</Button>
              </div>
              {aggSearching && aggResults.length === 0 && <div className="py-5 text-center ef-mono text-[12px] text-[var(--text-3)]">正在并发搜索「{aggSubmittedQuery}」...</div>}
              {!aggSearching && aggSubmittedQuery && aggResults.length === 0 && <div className="py-5 text-center text-[12.5px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">未找到与「{aggSubmittedQuery}」匹配的作品</div>}
              {aggResults.map(group => (
                <div key={group.source_id} className="border border-[var(--border)] bg-[var(--surface-2)] p-3">
                  <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">{group.source_name || group.source_id}</span>
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)]">{group.ok ? `${group.items.length} 部作品` : group.error || '书源请求失败'}</span>
                    </div>
                    <span className={`ef-mono text-[10px] font-bold ${group.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'}`}>{group.ok ? 'OK' : 'FAILED'}</span>
                  </div>
                  {group.items.length === 0 ? (
                    <div className="text-[12px] text-[var(--text-3)]">{group.ok ? '该来源暂无匹配结果' : group.error || '该来源搜索失败'}</div>
                  ) : (
                    <div className="mg-poster-grid density-compact">
                      {group.items.map((it, idx) => (
                        <CloudCoverCard key={`${group.source_id}-${it.remote_id}-${idx}`} item={it} onClick={() => void openCloudDetail(it)} />
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </Panel>
          <Panel idx="02" title="SUWAYOMI // 已装书源" tag={`${sources.length} SRC`}>
            {sources.length === 0 ? (
              <div className="py-10 text-center flex flex-col items-center gap-3">
                <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">尚未安装任何 Suwayomi 书源</div>
                <div className="text-[13px] text-[var(--text-2)] max-w-[520px]">在扩展商店安装 Tachiyomi / Mihon 仓库或本地 APK 扩展后，书源会自动出现在这里。</div>
                {isAdmin && <Button variant="accent" onClick={() => setViewTab('extensions')}>前往扩展商店</Button>}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {sources.map(src => {
                  const name = src.display_name || src.name;
                  return <div key={src.id} role="button" tabIndex={0} onClick={() => openSource(src)}
                    onKeyDown={e => { if (e.target === e.currentTarget && e.key === 'Enter') openSource(src); }}
                    className="ef-pressable bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2.5 transition-all hover:-translate-y-0.5 hover:border-[var(--accent-ui)] cursor-pointer">
                    <div className="flex items-center gap-3 min-w-0">
                      <SourceIcon src={src} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[14px] font-extrabold text-[var(--text)] truncate">{name}</div>
                        <div className="flex items-center gap-1.5 flex-wrap mt-1">
                          <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] uppercase">{src.lang.toUpperCase()}</span>
                          {src.nsfw && <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">NSFW</span>}
                          {src.supports_latest && <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--ok-bg)] border border-[var(--ok)] text-[var(--ok)]">最新</span>}
                        </div>
                      </div>
                      {isAdmin && src.is_configurable && <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); setPrefsTarget(src); }}>设置</Button>}
                    </div>
                    <div className="ef-mono text-[11px] text-[var(--text-3)] truncate">{src.id}</div>
                  </div>;
                })}
              </div>
            )}
          </Panel>
        </>
      )}
      <Modal open={cloudTarget !== null} onClose={closeCloudDetail} size="lg" title={cloudDetail?.title || cloudTarget?.title || ''}
        kicker={`CLOUD SOURCE // ${(cloudTarget?.source_name || cloudTarget?.source_id || '').toUpperCase()}`}>
        {loadingDetail ? <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">正在获取云端章节...</div> : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col sm:flex-row gap-4">
              <CloudDetailCover src={cloudDetail?.proxied_cover_url || cloudTarget?.proxied_cover_url || ''} alt={cloudDetail?.title || cloudTarget?.title || ''} />
              <div className="flex-1 min-w-0 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-extrabold text-[var(--text)]">{cloudDetail?.author || '未知作者'}</span>
                  <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--surface-3)] border border-[var(--border-strong)] text-[var(--text-2)] uppercase">{detailStatus}</span>
                </div>
                {cloudDetail?.tags && cloudDetail.tags.length > 0 && <div className="flex flex-wrap gap-1.5">{cloudDetail.tags.map(tag => <span key={tag} className="text-[11px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]">{tag}</span>)}</div>}
                <p className="m-0 text-[13px] text-[var(--text-2)] leading-relaxed">{cloudDetail?.description || '暂无简介信息'}</p>
                {cloudProgress && <div className="bg-[var(--surface-2)] border border-[var(--border)] px-3 py-2">
                  <div className="text-[11.5px] font-bold text-[var(--text-2)]">上次阅读：{cloudProgress.chapter_title || `第 ${Math.max(1, (cloudProgress.chapter_index || 0) + 1)} 话`}</div>
                  <div className="ef-mono text-[10.5px] text-[var(--text-3)] mt-1">PAGE {Math.max(1, (cloudProgress.page_index || 0) + 1)} / {Math.max(1, cloudProgress.total_pages || 1)}</div>
                </div>}
                {cloudDetail && <div className="flex flex-wrap items-center gap-2">
                  {cloudProgress && <Button variant="accent" disabled={cloudChapters.length === 0} onClick={() => openCloudReader(cloudDetail, cloudChapters, resumeIndex)}>继续阅读</Button>}
                  {shelfGroups.length > 0 && <Dropdown size="sm" value={selectedShelfId} onChange={setTargetShelfId} options={shelfGroups.map(g => ({ value: String(g.id), label: g.name }))} className="!w-full sm:!w-auto sm:min-w-[132px] max-w-full" />}
                  <Button variant="outline" disabled={addingToShelf || shelfGroups.length === 0} onClick={() => void addCloudToShelf()}>{addingToShelf ? '添加中...' : '加入书架'}</Button>
                </div>}
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="ef-mono text-[11px] font-bold text-[var(--text-2)]">CHAPTERS // 章节列表 ({cloudChapters.length})</span>
                <Button size="sm" variant="outline" onClick={() => setChapterAsc(v => !v)}>{chapterAsc ? '章节：正序' : '章节：倒序'}</Button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[min(300px,45dvh)] overflow-y-auto overscroll-contain">
                {displayChapters.map(({ ch, idx }) => {
                  const isLastRead = progressMatchesChapter(cloudProgress, ch, idx);
                  return <button key={`${ch.remote_chapter_id}-${idx}`} type="button" onClick={() => { if (cloudDetail) openCloudReader(cloudDetail, cloudChapters, idx); }}
                    className={`ef-pressable flex items-center justify-between gap-2 px-3 py-2 border hover:border-[var(--accent-ui)] text-left text-[12.5px] font-bold text-[var(--text)] truncate cursor-pointer ${isLastRead ? 'bg-[var(--accent-ui)]/15 border-[var(--accent-ui)]' : 'bg-[var(--surface)] border-[var(--border)]'}`}>
                    <span className="truncate"><span className="ef-mono text-[11px] text-[var(--text-3)] mr-2">{String(idx + 1).padStart(2, '0')}</span>{ch.title}</span>
                    {isLastRead && <span className="ef-mono text-[10px] font-extrabold text-[var(--accent-tag-fg)] shrink-0">续读</span>}
                  </button>;
                })}
              </div>
            </div>
          </div>
        )}
      </Modal>
      <SuwayomiSourcePrefsModal source={prefsTarget} onClose={() => setPrefsTarget(null)} />
    </section>
  );
}
