import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AggregateSourceResult,
  type CloudBookItem,
  type CloudDetailTarget,
  type ReaderSession,
  type SourceItem,
  type SourceMangaItem,
  type SuwayomiFilterChange,
  type SuwayomiKernelStatus,
  type SuwayomiSortValue,
  type SuwayomiSourceFilter,
  type SuwayomiTriState,
} from '../api/client';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  OptionGroup,
  Panel,
  SearchBar,
  useToast,
} from '../components/endfield';
import { SuwayomiExtensionsPanel } from '../components/manga/SuwayomiExtensionsPanel';
import { SuwayomiSourcePrefsModal } from '../components/manga/SuwayomiSourcePrefsModal';

export interface SourcesPageProps {
  userId: number;
  isAdmin: boolean;
  initialViewTab?: 'sources' | 'extensions';
  initialSourceId?: string | null;
  onViewStateChange?: (state: { viewTab: 'sources' | 'extensions'; sourceId: string | null }) => void;
  onSelectCloudBook: (target: CloudDetailTarget) => void;
  onOpenReader: (session: ReaderSession) => void;
  onShelfChanged: () => void;
  onNavigateSettings: () => void;
}

type BrowseMode = 'filter' | 'popular' | 'latest';
type FilterValue = boolean | number | string | SuwayomiSortValue;
type FilterValues = Record<string, FilterValue>;

const KERNEL_LABEL: Record<SuwayomiKernelStatus['state'], string> = {
  disabled: '已禁用',
  not_installed: '未安装',
  downloading: '下载中',
  starting: '启动中',
  running: '运行中',
  stopped: '已停止',
  error: '异常',
  external: '外部内核',
};

const LANG_OPTIONS = [
  { value: '', label: '全部语言' },
  { value: 'zh', label: '中文 (ZH)' },
  { value: 'ja', label: '日文 (JA)' },
  { value: 'en', label: '英文 (EN)' },
  { value: 'all', label: '多语言 (ALL)' },
];

const FILTER_KEY_SEPARATOR = '.';
const INLINE_TEXT_FILTER_LIMIT = 2;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function filterPath(prefix: string, position: number): string {
  return prefix ? `${prefix}${FILTER_KEY_SEPARATOR}${position}` : String(position);
}

function defaultFilterValue(filter: SuwayomiSourceFilter): FilterValue | null {
  switch (filter.type) {
    case 'CheckBoxFilter':
      return typeof filter.default === 'boolean' ? filter.default : false;
    case 'TriStateFilter': {
      const value = String(filter.default || 'IGNORE').toUpperCase();
      return value === 'INCLUDE' || value === 'EXCLUDE' ? value : 'IGNORE';
    }
    case 'TextFilter':
      return filter.default == null ? '' : String(filter.default);
    case 'SelectFilter':
      return typeof filter.default === 'number' ? filter.default : 0;
    case 'SortFilter': {
      const raw = filter.default;
      if (raw && typeof raw === 'object' && 'index' in raw && 'ascending' in raw) {
        const sort = raw as SuwayomiSortValue;
        return { index: Number(sort.index) || 0, ascending: Boolean(sort.ascending) };
      }
      return { index: 0, ascending: true };
    }
    default:
      return null;
  }
}

function defaultsForFilters(
  filters: SuwayomiSourceFilter[],
  prefix = '',
  values: FilterValues = {},
): FilterValues {
  for (const filter of filters) {
    const key = filterPath(prefix, filter.position);
    if (filter.type === 'GroupFilter') {
      defaultsForFilters(filter.filters || [], key, values);
      continue;
    }
    const value = defaultFilterValue(filter);
    if (value !== null) values[key] = value;
  }
  return values;
}

function collectGroupKeys(filters: SuwayomiSourceFilter[], prefix = '', out: Record<string, boolean> = {}) {
  for (const filter of filters) {
    if (filter.type !== 'GroupFilter') continue;
    const key = filterPath(prefix, filter.position);
    out[key] = false;
    collectGroupKeys(filter.filters || [], key, out);
  }
  return out;
}

function valueFor(values: FilterValues, key: string, fallback: FilterValue): FilterValue {
  return values[key] ?? fallback;
}

function filterValuesEqual(filter: SuwayomiSourceFilter, current: FilterValue, fallback: FilterValue): boolean {
  if (filter.type === 'SortFilter') {
    const a = current as SuwayomiSortValue;
    const b = fallback as SuwayomiSortValue;
    return a.index === b.index && a.ascending === b.ascending;
  }
  return current === fallback;
}

function filterActiveCount(filters: SuwayomiSourceFilter[], values: FilterValues, prefix = ''): number {
  let count = 0;
  for (const filter of filters) {
    const key = filterPath(prefix, filter.position);
    const fallback = defaultFilterValue(filter);
    if (filter.type === 'GroupFilter') {
      count += filterActiveCount(filter.filters || [], values, key);
      continue;
    }
    if (fallback === null) continue;
    const current = valueFor(values, key, fallback);
    if (!filterValuesEqual(filter, current, fallback)) count += 1;
  }
  return count;
}

export function buildFilterChanges(
  filters: SuwayomiSourceFilter[],
  values: FilterValues,
  prefix = '',
): SuwayomiFilterChange[] {
  const changes: SuwayomiFilterChange[] = [];
  for (const filter of filters) {
    const key = filterPath(prefix, filter.position);
    if (filter.type === 'GroupFilter') {
      const nested = buildFilterChanges(filter.filters || [], values, key);
      for (const groupChange of nested) changes.push({ position: filter.position, groupChange });
      continue;
    }
    const fallback = defaultFilterValue(filter);
    if (fallback === null) continue;
    const current = valueFor(values, key, fallback);
    if (filterValuesEqual(filter, current, fallback)) continue;
    switch (filter.type) {
      case 'CheckBoxFilter':
        changes.push({ position: filter.position, checkBoxState: Boolean(current) });
        break;
      case 'TriStateFilter':
        changes.push({ position: filter.position, triState: String(current) as SuwayomiTriState });
        break;
      case 'TextFilter':
        changes.push({ position: filter.position, textState: String(current ?? '') });
        break;
      case 'SelectFilter':
        changes.push({ position: filter.position, selectState: Number(current) || 0 });
        break;
      case 'SortFilter': {
        const sort = current as SuwayomiSortValue;
        changes.push({
          position: filter.position,
          sortState: { index: Number(sort.index) || 0, ascending: Boolean(sort.ascending) },
        });
        break;
      }
      default:
        break;
    }
  }
  return changes;
}

function SourceIcon({ src, size = 'md' }: { src: SourceItem; size?: 'sm' | 'md' }) {
  const [err, setErr] = useState(false);
  const name = src.display_name || src.name;
  useEffect(() => { setErr(false); }, [src.icon_url]);
  return (
    <div className={`${size === 'sm' ? 'w-7 h-7' : 'w-10 h-10'} shrink-0 bg-[var(--surface-3)] border border-[var(--border)] overflow-hidden grid place-items-center`}>
      {src.icon_url && !err ? (
        <img
          src={src.icon_url}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover"
          onError={() => setErr(true)}
        />
      ) : (
        <span className={`ef-mono ${size === 'sm' ? 'text-[10px]' : 'text-[14px]'} font-extrabold text-[var(--text-2)]`}>
          {name.slice(0, 1).toUpperCase()}
        </span>
      )}
    </div>
  );
}

function CloudCoverCard({ item, onClick }: { item: CloudBookItem; onClick: () => void }) {
  const [err, setErr] = useState(false);
  const src = item.proxied_cover_url || (item.cover_url?.startsWith('data:image/') ? item.cover_url : '');
  useEffect(() => { setErr(false); }, [src]);
  return (
    <article
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      className="mg-book-card"
    >
      <div className="mg-book-cover">
        {src && !err ? (
          <img src={src} alt={item.title} loading="lazy" referrerPolicy="no-referrer" onError={() => setErr(true)} />
        ) : (
          <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">CLOUD</div>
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

interface InlineFiltersBarProps {
  filters: SuwayomiSourceFilter[];
  values: FilterValues;
  onValueChange: (key: string, value: FilterValue) => void;
}

function InlineFiltersBar({ filters, values, onValueChange }: InlineFiltersBarProps) {
  return (
    <>
      {filters.map(filter => {
        const key = filterPath('', filter.position);
        if (filter.type === 'SelectFilter') {
          const fallback = Number(defaultFilterValue(filter) ?? 0) || 0;
          const selected = Number(valueFor(values, key, fallback)) || 0;
          return (
            <div key={`inline-${filter.position}-${filter.type}`} className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
              <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0">{filter.name}</span>
              <Dropdown
                size="sm"
                className="max-w-full"
                active={selected !== fallback}
                value={String(selected)}
                options={(filter.values || []).map((label, index) => ({
                  value: String(index),
                  label: label || `选项 ${index + 1}`,
                }))}
                onChange={value => onValueChange(key, Number(value) || 0)}
              />
            </div>
          );
        }
        if (filter.type === 'SortFilter') {
          const fallback = defaultFilterValue(filter) as SuwayomiSortValue;
          const sort = valueFor(values, key, fallback) as SuwayomiSortValue;
          const active = sort.index !== fallback.index || sort.ascending !== fallback.ascending;
          return (
            <div key={`inline-${filter.position}-${filter.type}`} className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
              <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0">{filter.name}</span>
              <Dropdown
                size="sm"
                className="max-w-full"
                active={active}
                value={String(sort.index)}
                options={(filter.values || []).map((label, index) => ({
                  value: String(index),
                  label: label || `排序 ${index + 1}`,
                }))}
                onChange={value => onValueChange(key, { index: Number(value) || 0, ascending: sort.ascending })}
              />
              <Button
                size="sm"
                variant="outline"
                className="ef-chamfer-btn !w-[32px] !px-0 shrink-0"
                aria-label={`${filter.name}：${sort.ascending ? '升序' : '降序'}`}
                title={`${filter.name}：${sort.ascending ? '升序' : '降序'}`}
                onClick={() => onValueChange(key, { index: sort.index, ascending: !sort.ascending })}
              >
                {sort.ascending ? '↑' : '↓'}
              </Button>
            </div>
          );
        }
        if (filter.type === 'TextFilter') {
          const fallback = defaultFilterValue(filter) ?? '';
          const current = valueFor(values, key, fallback);
          return (
            <div key={`inline-${filter.position}-${filter.type}`} className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
              <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0">{filter.name}</span>
              <div className="w-[150px] max-w-full min-w-0">
                <Field
                  className="!h-[32px] !text-[12px]"
                  value={String(current ?? '')}
                  aria-label={filter.name}
                  placeholder={filter.name}
                  onChange={e => onValueChange(key, e.target.value)}
                />
              </div>
            </div>
          );
        }
        return null;
      })}
    </>
  );
}

interface AdvancedFilterNodeProps {
  filter: SuwayomiSourceFilter;
  prefix: string;
  values: FilterValues;
  groupOpen: Record<string, boolean>;
  onValueChange: (key: string, value: FilterValue) => void;
  onToggleGroup: (key: string) => void;
}

function AdvancedFilterNode({
  filter,
  prefix,
  values,
  groupOpen,
  onValueChange,
  onToggleGroup,
}: AdvancedFilterNodeProps) {
  const key = filterPath(prefix, filter.position);
  if (filter.type === 'HeaderFilter') {
    return (
      <div className="basis-full ef-mono text-[11px] font-extrabold tracking-[0.06em] text-[var(--text-2)] border-b border-[var(--border)] pb-1">
        {filter.name}
      </div>
    );
  }
  if (filter.type === 'SeparatorFilter') {
    return <div className="basis-full border-t border-[var(--border)]" />;
  }
  if (filter.type === 'GroupFilter') {
    const expanded = groupOpen[key] ?? false;
    const active = filterActiveCount(filter.filters || [], values, key);
    return (
      <div className="basis-full bg-[var(--surface)] border border-[var(--border)]">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onToggleGroup(key)}
          className="ef-pressable w-full flex items-center justify-between gap-2 px-2.5 py-2 border-0 bg-[var(--surface-2)] text-left cursor-pointer"
        >
          <span className="flex items-center gap-2 min-w-0">
            <span className="ef-mono text-[11px] font-extrabold text-[var(--accent-tag-fg)]">{expanded ? '▾' : '▸'}</span>
            <span className="text-[12px] font-extrabold text-[var(--text)] break-words">{filter.name || '筛选分组'}</span>
          </span>
          <span className="text-[11px] font-bold text-[var(--text-3)] shrink-0">已选 {active} 项</span>
        </button>
        {expanded && (
          <div className="ef-anim-fade p-2.5 flex flex-wrap items-center gap-1.5">
            {(filter.filters || []).map(child => (
              <AdvancedFilterNode
                key={`${filter.position}-${child.position}-${child.type}`}
                filter={child}
                prefix={key}
                values={values}
                groupOpen={groupOpen}
                onValueChange={onValueChange}
                onToggleGroup={onToggleGroup}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  const fallback = defaultFilterValue(filter) ?? '';
  const current = valueFor(values, key, fallback);
  if (filter.type === 'CheckBoxFilter') {
    const checked = Boolean(current);
    return (
      <Button
        size="sm"
        variant={checked ? 'accent' : 'outline'}
        aria-pressed={checked}
        aria-label={`${filter.name}：${checked ? '已启用' : '未启用'}`}
        className="ef-chamfer-btn !h-[28px] !px-2.5 !text-[12px]"
        onClick={() => onValueChange(key, !checked)}
      >
        {filter.name}
      </Button>
    );
  }
  if (filter.type === 'TriStateFilter') {
    const state = String(current) as SuwayomiTriState;
    const next: SuwayomiTriState = state === 'IGNORE' ? 'INCLUDE' : state === 'INCLUDE' ? 'EXCLUDE' : 'IGNORE';
    const label = state === 'INCLUDE' ? `+ ${filter.name}` : state === 'EXCLUDE' ? `− ${filter.name}` : filter.name;
    return (
      <Button
        size="sm"
        variant={state === 'INCLUDE' ? 'accent' : state === 'EXCLUDE' ? 'danger' : 'outline'}
        aria-label={`${filter.name}：${state === 'INCLUDE' ? '包含' : state === 'EXCLUDE' ? '排除' : '忽略'}`}
        className="ef-chamfer-btn !h-[28px] !px-2.5 !text-[12px]"
        onClick={() => onValueChange(key, next)}
      >
        {label}
      </Button>
    );
  }
  if (filter.type === 'TextFilter') {
    return (
      <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
        <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0 break-words">{filter.name}</span>
        <div className="w-[170px] max-w-full min-w-0">
          <Field
            className="!h-[30px] !text-[12px]"
            value={String(current ?? '')}
            aria-label={filter.name}
            placeholder={filter.name}
            onChange={e => onValueChange(key, e.target.value)}
          />
        </div>
      </div>
    );
  }
  if (filter.type === 'SelectFilter') {
    const defaultIndex = Number(defaultFilterValue(filter) ?? 0) || 0;
    const selected = Number(current) || 0;
    return (
      <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
        <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0">{filter.name}</span>
        <Dropdown
          size="sm"
          className="max-w-full"
          active={selected !== defaultIndex}
          value={String(selected)}
          options={(filter.values || []).map((label, index) => ({
            value: String(index),
            label: label || `选项 ${index + 1}`,
          }))}
          onChange={value => onValueChange(key, Number(value) || 0)}
        />
      </div>
    );
  }
  if (filter.type === 'SortFilter') {
    const fallbackSort = defaultFilterValue(filter) as SuwayomiSortValue;
    const sort = current as SuwayomiSortValue;
    const active = sort.index !== fallbackSort.index || sort.ascending !== fallbackSort.ascending;
    return (
      <div className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
        <span className="text-[11.5px] font-bold text-[var(--text-2)] shrink-0">{filter.name}</span>
        <Dropdown
          size="sm"
          className="max-w-full"
          active={active}
          value={String(sort.index)}
          options={(filter.values || []).map((label, index) => ({
            value: String(index),
            label: label || `排序 ${index + 1}`,
          }))}
          onChange={value => onValueChange(key, { index: Number(value) || 0, ascending: sort.ascending })}
        />
        <Button
          size="sm"
          variant="outline"
          className="ef-chamfer-btn !w-[32px] !px-0 shrink-0"
          aria-label={`${filter.name}：${sort.ascending ? '升序' : '降序'}`}
          title={`${filter.name}：${sort.ascending ? '升序' : '降序'}`}
          onClick={() => onValueChange(key, { index: sort.index, ascending: !sort.ascending })}
        >
          {sort.ascending ? '↑' : '↓'}
        </Button>
      </div>
    );
  }
  return null;
}

interface AdvancedFiltersPanelProps {
  filters: SuwayomiSourceFilter[];
  values: FilterValues;
  groupOpen: Record<string, boolean>;
  onValueChange: (key: string, value: FilterValue) => void;
  onToggleGroup: (key: string) => void;
}

function AdvancedFiltersPanel({ filters, values, groupOpen, onValueChange, onToggleGroup }: AdvancedFiltersPanelProps) {
  return (
    <div className="bg-[var(--surface)] border border-[var(--border)] p-2.5 flex flex-wrap items-center gap-1.5">
      {filters.map(filter => (
        <AdvancedFilterNode
          key={`${filter.position}-${filter.type}-${filter.name}`}
          filter={filter}
          prefix=""
          values={values}
          groupOpen={groupOpen}
          onValueChange={onValueChange}
          onToggleGroup={onToggleGroup}
        />
      ))}
    </div>
  );
}

export function SourcesPage({
  userId,
  isAdmin,
  initialViewTab,
  initialSourceId,
  onViewStateChange,
  onSelectCloudBook,
  onOpenReader: _onOpenReader,
  onShelfChanged: _onShelfChanged,
  onNavigateSettings,
}: SourcesPageProps) {
  const { toast } = useToast();
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [kernel, setKernel] = useState<SuwayomiKernelStatus | null>(null);
  const [warning, setWarning] = useState('');
  const [reloading, setReloading] = useState(false);
  const [viewTab, setViewTab] = useState<'sources' | 'extensions'>(initialViewTab || 'sources');
  const [aggQuery, setAggQuery] = useState('');
  const [aggLang, setAggLang] = useState('');
  const [aggSubmittedQuery, setAggSubmittedQuery] = useState('');
  const [aggResults, setAggResults] = useState<AggregateSourceResult[]>([]);
  const [aggSearching, setAggSearching] = useState(false);
  const aggSeqRef = useRef(0);
  const [activeSource, setActiveSource] = useState<SourceItem | null>(null);
  const [prefsTarget, setPrefsTarget] = useState<SourceItem | null>(null);
  const [browseMode, setBrowseMode] = useState<BrowseMode>('filter');
  const [searchQ, setSearchQ] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [browsePage, setBrowsePage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [cloudItems, setCloudItems] = useState<CloudBookItem[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const [filtersDef, setFiltersDef] = useState<SuwayomiSourceFilter[]>([]);
  const [filterValues, setFilterValues] = useState<FilterValues>({});
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({});
  const [filterExpanded, setFilterExpanded] = useState(false);
  const [filterLoading, setFilterLoading] = useState(false);
  const [filterHint, setFilterHint] = useState('');
  const browseSeqRef = useRef(0);
  const appliedInitialSourceRef = useRef<string | null | undefined>(undefined);

  const loadAll = useCallback(async (silent = false) => {
    try {
      const res = await api.listSources();
      setSources(res.items || []);
      setKernel(res.kernel || null);
      setWarning(res.warning || '');
    } catch (e) {
      if (!silent) toast(errText(e));
    } finally {
      setSourcesLoaded(true);
    }
  }, [toast]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const isBusy = kernel?.state === 'downloading' || kernel?.state === 'starting';
  useEffect(() => {
    if (!isBusy) return;
    const timer = window.setInterval(() => void loadAll(true), 2000);
    return () => window.clearInterval(timer);
  }, [isBusy, loadAll]);

  const refresh = async () => {
    setReloading(true);
    try { await loadAll(); } finally { setReloading(false); }
  };

  const mapCloudItems = (items: SourceMangaItem[], src: SourceItem): CloudBookItem[] =>
    items.map(item => ({
      ...item,
      source_id: item.source_id || src.id,
      source_name: item.source_name || src.display_name || src.name,
    }));

  function clearBrowse() {
    browseSeqRef.current += 1;
    setBrowseMode('filter');
    setSearchQ('');
    setActiveQuery('');
    setBrowsePage(1);
    setHasMore(false);
    setCloudItems([]);
    setBrowsing(false);
    setFiltersDef([]);
    setFilterValues({});
    setGroupOpen({});
    setFilterExpanded(false);
    setFilterLoading(false);
    setFilterHint('');
  }

  function loadedInitialHint(filtersFailed: string, searchFailed: string): string {
    const parts: string[] = [];
    if (filtersFailed) parts.push(`筛选条件加载失败：${filtersFailed}`);
    if (searchFailed) parts.push(searchFailed);
    return parts.join(' · ');
  }

  function loadInitialSource(src: SourceItem) {
    const seq = ++browseSeqRef.current;
    setBrowsing(true);
    setFilterLoading(true);
    setFilterHint('');
    void (async () => {
      let filters: SuwayomiSourceFilter[] = [];
      let values: FilterValues = {};
      let filtersFailed = '';
      try {
        const res = await api.sourceFilters(src.id);
        if (seq !== browseSeqRef.current) return;
        filters = res.filters || [];
        values = defaultsForFilters(filters);
        setFiltersDef(filters);
        setFilterValues(values);
        setGroupOpen(collectGroupKeys(filters));
      } catch (error) {
        if (seq !== browseSeqRef.current) return;
        setFiltersDef([]);
        setFilterValues({});
        setGroupOpen({});
        filtersFailed = errText(error);
      }
      if (seq !== browseSeqRef.current) return;
      setFilterLoading(false);

      let items: SourceMangaItem[] = [];
      let more = false;
      let searchFailed = '';
      let errorReason = '';
      try {
        const res = await api.sourceFilterSearch(src.id, {
          page: 1,
          query: '',
          filters: buildFilterChanges(filters, values),
        });
        if (seq !== browseSeqRef.current) return;
        items = res.items || [];
        more = Boolean(res.has_more);
        if (items.length === 0) searchFailed = '默认筛选无结果，已自动切换为热门列表。';
      } catch (error) {
        if (seq !== browseSeqRef.current) return;
        errorReason = `默认筛选加载失败：${errText(error)}`;
      }

      if (searchFailed || errorReason) {
        try {
          const fallback = await api.sourceBrowse(src.id, 'popular', 1, '');
          if (seq !== browseSeqRef.current) return;
          items = (fallback.items || []) as SourceMangaItem[];
          more = Boolean(fallback.has_more);
          if (errorReason) searchFailed = `${errorReason}，已自动切换为热门列表。`;
        } catch (fallbackError) {
          if (seq !== browseSeqRef.current) return;
          searchFailed = `${errorReason || '默认筛选无结果'}；热门列表加载失败：${errText(fallbackError)}`;
        }
      }
      setCloudItems(mapCloudItems(items, src));
      setHasMore(more);
      setFilterHint(loadedInitialHint(filtersFailed, searchFailed));
    })().finally(() => {
      if (seq !== browseSeqRef.current) return;
      setBrowsing(false);
      setFilterLoading(false);
    });
  }

  function runBrowse(
    src: SourceItem,
    mode: BrowseMode,
    page: number,
    query: string,
    valuesOverride?: FilterValues,
  ) {
    const seq = ++browseSeqRef.current;
    const values = valuesOverride ?? filterValues;
    const defaultAttempt =
      mode === 'filter' && page === 1 && !query.trim() &&
      filterActiveCount(filtersDef, values) === 0;
    setBrowsing(true);
    setFilterHint('');
    void (async () => {
      let items: SourceMangaItem[] = [];
      let more = false;
      let hint = '';
      try {
        if (mode === 'filter') {
          const res = await api.sourceFilterSearch(src.id, {
            page,
            query,
            filters: buildFilterChanges(filtersDef, values),
          });
          if (seq !== browseSeqRef.current) return;
          items = res.items || [];
          more = Boolean(res.has_more);
          if (defaultAttempt && items.length === 0) {
            const fallback = await api.sourceBrowse(src.id, 'popular', 1, '');
            if (seq !== browseSeqRef.current) return;
            items = (fallback.items || []) as SourceMangaItem[];
            more = Boolean(fallback.has_more);
            hint = '默认筛选无结果，已自动切换为热门列表。';
          }
        } else if (query.trim()) {
          const res = await api.sourceBrowse(src.id, 'search', page, query.trim());
          if (seq !== browseSeqRef.current) return;
          items = (res.items || []) as SourceMangaItem[];
          more = Boolean(res.has_more);
        } else {
          const res = await api.sourceBrowse(src.id, mode, page, '');
          if (seq !== browseSeqRef.current) return;
          items = (res.items || []) as SourceMangaItem[];
          more = Boolean(res.has_more);
        }
      } catch (error) {
        if (seq !== browseSeqRef.current) return;
        if (defaultAttempt) {
          try {
            const fallback = await api.sourceBrowse(src.id, 'popular', 1, '');
            if (seq !== browseSeqRef.current) return;
            items = (fallback.items || []) as SourceMangaItem[];
            more = Boolean(fallback.has_more);
            hint = `默认筛选加载失败，已自动切换为热门列表：${errText(error)}`;
          } catch (fallbackError) {
            if (seq !== browseSeqRef.current) return;
            hint = `默认筛选加载失败：${errText(error)}；热门列表加载失败：${errText(fallbackError)}`;
          }
        } else {
          hint = mode === 'filter'
            ? `筛选列表加载失败：${errText(error)}`
            : `书源请求失败：${errText(error)}`;
        }
      }
      setCloudItems(mapCloudItems(items, src));
      setHasMore(more);
      setFilterHint(hint);
    })().finally(() => {
      if (seq === browseSeqRef.current) setBrowsing(false);
    });
  }

  function openSource(src: SourceItem, notify = true) {
    appliedInitialSourceRef.current = src.id;
    setViewTab('sources');
    setActiveSource(src);
    clearBrowse();
    if (notify) onViewStateChange?.({ viewTab: 'sources', sourceId: src.id });
    loadInitialSource(src);
  }

  function leaveSource() {
    appliedInitialSourceRef.current = null;
    clearBrowse();
    setActiveSource(null);
    onViewStateChange?.({ viewTab: 'sources', sourceId: null });
  }

  function changeViewTab(next: 'sources' | 'extensions') {
    if (next === 'extensions') {
      appliedInitialSourceRef.current = null;
      clearBrowse();
      setActiveSource(null);
      setViewTab(next);
      onViewStateChange?.({ viewTab: next, sourceId: null });
      return;
    }
    setViewTab(next);
    onViewStateChange?.({ viewTab: next, sourceId: activeSource?.id ?? null });
  }

  function changeBrowseMode(next: BrowseMode) {
    if (!activeSource) return;
    if (next === 'latest' && !activeSource.supports_latest) return;
    setBrowseMode(next);
    setSearchQ('');
    setActiveQuery('');
    setBrowsePage(1);
    setFilterHint('');
    if (next === 'filter') setFilterExpanded(false);
    runBrowse(activeSource, next, 1, '');
  }

  function submitSearch() {
    if (!activeSource) return;
    const query = searchQ.trim();
    setActiveQuery(query);
    setBrowsePage(1);
    runBrowse(activeSource, browseMode, 1, query);
  }

  function clearSearch() {
    if (!activeSource) return;
    setSearchQ('');
    setActiveQuery('');
    setBrowsePage(1);
    runBrowse(activeSource, browseMode, 1, '');
  }

  function updateFilterValue(key: string, value: FilterValue) {
    setFilterValues(prev => ({ ...prev, [key]: value }));
  }

  function toggleFilterGroup(key: string) {
    setGroupOpen(prev => ({ ...prev, [key]: !(prev[key] ?? false) }));
  }

  function applyFilters() {
    if (!activeSource) return;
    const query = searchQ.trim();
    setFilterExpanded(false);
    setActiveQuery(query);
    setBrowsePage(1);
    runBrowse(activeSource, 'filter', 1, query);
  }

  function resetFilters() {
    if (!activeSource) return;
    const defaults = defaultsForFilters(filtersDef);
    setFilterValues(defaults);
    setFilterHint('');
    setBrowsePage(1);
    setActiveQuery(searchQ.trim());
    runBrowse(activeSource, 'filter', 1, searchQ.trim(), defaults);
  }

  function goToPage(page: number) {
    if (!activeSource) return;
    const next = Math.max(1, page);
    setBrowsePage(next);
    runBrowse(activeSource, browseMode, next, activeQuery);
  }

  useEffect(() => {
    if (initialViewTab) setViewTab(initialViewTab);
  }, [initialViewTab]);

  useEffect(() => {
    const requested = initialSourceId ?? null;
    if (requested === appliedInitialSourceRef.current) return;
    if (viewTab !== 'sources') return;
    if (!sourcesLoaded) return;

    if (!requested) {
      appliedInitialSourceRef.current = null;
      if (activeSource) {
        clearBrowse();
        setActiveSource(null);
      }
      return;
    }
    const resolved = sources.find(src => src.id === requested) || null;
    appliedInitialSourceRef.current = requested;
    if (resolved) {
      openSource(resolved, false);
    } else if (activeSource) {
      clearBrowse();
      setActiveSource(null);
    }
  }, [initialSourceId, sources, sourcesLoaded, viewTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const runAggSearch = useCallback(async (rawQuery?: string, rawLang?: string) => {
    const query = (rawQuery ?? aggQuery).trim();
    const lang = rawLang ?? aggLang;
    if (!query) {
      aggSeqRef.current += 1;
      setAggSubmittedQuery('');
      setAggResults([]);
      setAggSearching(false);
      return;
    }
    const seq = ++aggSeqRef.current;
    setAggSubmittedQuery(query);
    setAggSearching(true);
    try {
      const res = await api.searchAllSources(query, lang || undefined);
      if (seq !== aggSeqRef.current) return;
      setAggResults((res.results || []).map(group => ({
        ...group,
        items: (group.items || []).map(item => ({
          ...item,
          source_id: item.source_id || group.source_id,
          source_name: item.source_name || group.source_name,
        })),
      })));
    } catch (error) {
      if (seq !== aggSeqRef.current) return;
      setAggResults([]);
      toast(errText(error));
    } finally {
      if (seq === aggSeqRef.current) setAggSearching(false);
    }
  }, [aggQuery, aggLang, toast]);

  useEffect(() => {
    aggSeqRef.current += 1;
    appliedInitialSourceRef.current = null;
    clearBrowse();
    setActiveSource(null);
    setPrefsTarget(null);
    setAggQuery('');
    setAggLang('');
    setAggSubmittedQuery('');
    setAggResults([]);
    setAggSearching(false);
  }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps

  function selectCloudBook(item: CloudBookItem, fallbackSource?: AggregateSourceResult) {
    const sourceId = item.source_id || fallbackSource?.source_id || '';
    if (!sourceId || !item.remote_id) return;
    onSelectCloudBook({
      sourceId,
      remoteId: item.remote_id,
      sourceName: item.source_name || fallbackSource?.source_name || sourceId,
      title: item.title,
      coverUrl: item.proxied_cover_url || item.cover_url || '',
      author: item.author || '',
      backLabel: '书源',
    });
  }

  const filterPartition = useMemo(() => {
    const inline: SuwayomiSourceFilter[] = [];
    const advanced: SuwayomiSourceFilter[] = [];
    let inlineTextCount = 0;
    for (const filter of filtersDef) {
      if (filter.type === 'SelectFilter' || filter.type === 'SortFilter') {
        inline.push(filter);
      } else if (filter.type === 'TextFilter' && inlineTextCount < INLINE_TEXT_FILTER_LIMIT) {
        inline.push(filter);
        inlineTextCount += 1;
      } else {
        advanced.push(filter);
      }
    }
    return { inline, advanced };
  }, [filtersDef]);
  const advancedFilterCount = useMemo(
    () => filterActiveCount(filterPartition.advanced, filterValues),
    [filterPartition, filterValues],
  );
  const needsSetup = !isBusy && (
    kernel?.state === 'not_installed' ||
    kernel?.state === 'stopped' ||
    kernel?.state === 'error' ||
    kernel?.state === 'disabled' ||
    (Boolean(warning) && sources.length === 0)
  );
  const setupMessage = kernel?.state === 'disabled'
    ? '云端书源服务当前已禁用，请在系统设置中启用 SUWAYOMI 内核。'
    : kernel?.state === 'not_installed'
      ? '尚未安装 SUWAYOMI 内核，请前往系统设置完成下载与初始化。'
      : kernel?.state === 'stopped'
        ? 'SUWAYOMI 内核当前已停止，请前往系统设置启动。'
        : kernel?.state === 'error'
          ? kernel.error || 'SUWAYOMI 内核运行异常，请前往系统设置查看详情。'
          : warning || '云端书源暂不可用，请前往系统设置检查内核配置。';
  const activeName = activeSource ? activeSource.display_name || activeSource.name : '';
  const kernelTone = kernel?.state === 'running' || kernel?.state === 'external'
    ? 'ok'
    : kernel?.state === 'error' || kernel?.state === 'stopped'
      ? 'danger'
      : 'default';

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      {activeSource === null && (
        <HeroBanner
          kicker="SECTOR 02 // SUWAYOMI CLOUD KERNEL"
          title="SOURCES // 云端书源"
          desc="由 SUWAYOMI 内核驱动的云端漫画书库，兼容 TACHIYOMI / MIHON 扩展仓库与本地 APK 扩展。"
          actions={(
            <Button variant="outline" disabled={reloading} onClick={() => void refresh()}>
              {reloading ? '刷新中...' : '↻ 刷新'}
            </Button>
          )}
        />
      )}
      {isBusy && kernel && (
        <div className="bg-[var(--surface)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="ef-mono text-[11.5px] font-extrabold text-[var(--accent-tag-fg)]">
              KERNEL // {kernel.state === 'downloading' ? '正在下载 SUWAYOMI 内核' : '内核启动中'}
            </span>
            <span className="ef-mono text-[11px] text-[var(--text-2)]">
              {Math.round(kernel.progress_pct || 0)}% · {kernel.stage || kernel.state}
            </span>
          </div>
          <div className="w-full h-2 bg-[var(--surface-3)] border border-[var(--border)] overflow-hidden">
            <div className="h-full bg-[var(--accent-ui)] transition-[width] duration-300" style={{ width: `${kernel.progress_pct}%` }} />
          </div>
          <div className="text-[12px] text-[var(--text-2)] truncate">内核就绪后将自动刷新书源列表，请稍候。</div>
        </div>
      )}

      {activeSource !== null ? (
        <div
          key={activeSource.id}
          className="ef-anim-fade bg-[var(--surface)] border border-[var(--border)] shadow-[var(--card-shadow)] flex flex-col min-w-0 max-w-full"
        >
          <div className="min-h-[48px] px-3 sm:px-4 py-2 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
              <span className="ef-mono inline-flex items-center justify-center min-w-[28px] h-[22px] px-1.5 bg-[#f3c704] text-[#181a1f] text-[11px] font-extrabold tracking-[0.04em] shrink-0">
                SRC
              </span>
              <SourceIcon src={activeSource} size="sm" />
              <h2 className="m-0 text-[14px] font-extrabold tracking-[0.02em] text-[var(--panel-head-fg)] truncate min-w-0">
                {activeName}
              </h2>
              <Button size="sm" variant="topbar" onClick={leaveSource}>← 返回书源</Button>
            </div>
            {isAdmin && activeSource.is_configurable && (
              <div className="flex items-center gap-2 flex-wrap justify-end max-w-full sm:shrink-0">
                <Button size="sm" variant="topbar" onClick={() => setPrefsTarget(activeSource)}>
                  ⚙ 书源设置
                </Button>
              </div>
            )}
          </div>
          <div className="min-w-0 p-4 flex flex-col gap-3">
            <div className="bg-[var(--surface-2)] border border-[var(--border-strong)] p-3 flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <SearchBar
                  value={searchQ}
                  onChange={setSearchQ}
                  onClear={clearSearch}
                  onEnter={submitSearch}
                  placeholder={`在 ${activeName} 中搜索...`}
                  prefix="SRC >"
                />
                <OptionGroup<BrowseMode>
                  size="md"
                  value={browseMode}
                  onChange={changeBrowseMode}
                  options={[
                    { value: 'filter', label: '筛选' },
                    { value: 'popular', label: '热门' },
                    ...(activeSource.supports_latest
                      ? [{ value: 'latest' as BrowseMode, label: '最新' }]
                      : []),
                  ]}
                />
              </div>
              {browseMode === 'filter' && (
                <>
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    {filterLoading ? (
                      <span className="ef-mono text-[11.5px] text-[var(--text-3)]">正在加载筛选条件...</span>
                    ) : filtersDef.length === 0 ? (
                      <span className="text-[11.5px] text-[var(--text-3)]">该书源未提供可配置的筛选条件</span>
                    ) : (
                      <InlineFiltersBar
                        filters={filterPartition.inline}
                        values={filterValues}
                        onValueChange={updateFilterValue}
                      />
                    )}
                    {!filterLoading && filterPartition.advanced.length > 0 && (
                      <Button
                        size="sm"
                        variant={filterExpanded ? 'accent' : 'outline'}
                        aria-expanded={filterExpanded}
                        onClick={() => setFilterExpanded(prev => !prev)}
                      >
                        更多条件{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ''}
                      </Button>
                    )}
                    <div className="ml-auto flex flex-wrap items-center gap-1.5 shrink-0">
                      <Button size="sm" variant="outline" onClick={resetFilters}>重置筛选</Button>
                      <Button size="sm" variant="accent" onClick={applyFilters}>应用筛选</Button>
                    </div>
                  </div>
                  {filterExpanded && !filterLoading && filterPartition.advanced.length > 0 && (
                    <div className="ef-anim-fade border-t border-[var(--border)] pt-2.5">
                      <AdvancedFiltersPanel
                        filters={filterPartition.advanced}
                        values={filterValues}
                        groupOpen={groupOpen}
                        onValueChange={updateFilterValue}
                        onToggleGroup={toggleFilterGroup}
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            {filterHint && (
              <div className="ef-mono text-[11px] leading-relaxed text-[var(--warn)] break-words">
                {filterHint}
              </div>
            )}

            {browsing && cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
                正在加载 {activeName}...
              </div>
            ) : cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                {activeQuery ? `未找到「${activeQuery}」` : '该来源暂无作品'}
              </div>
            ) : (
              <div className={`mg-poster-grid density-standard transition-opacity duration-150 ${browsing ? 'opacity-60' : 'opacity-100'}`}>
                {cloudItems.map((item, index) => (
                  <CloudCoverCard
                    key={`${item.source_id}-${item.remote_id}-${index}`}
                    item={item}
                    onClick={() => selectCloudBook(item)}
                  />
                ))}
              </div>
            )}

            <div className="flex items-center justify-center gap-2 pt-1 flex-wrap">
              <Button
                size="sm"
                variant="outline"
                disabled={browsePage <= 1 || browsing}
                onClick={() => goToPage(browsePage - 1)}
              >
                ← 上一页
              </Button>
              <span className="ef-mono text-[11.5px] font-bold px-3 py-1 bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text)]">
                PAGE {browsePage}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={!hasMore || browsing}
                onClick={() => goToPage(browsePage + 1)}
              >
                下一页 →
              </Button>
            </div>
          </div>
        </div>
      ) : needsSetup ? (
        <Panel idx="SYS" title="KERNEL // 内核状态" tagTone="warn" tag={kernel ? KERNEL_LABEL[kernel.state] : '未连接'}>
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <div className="text-[13px] font-bold text-[var(--text-2)] max-w-[560px]">{setupMessage}</div>
            {isAdmin && onNavigateSettings && (
              <Button variant="accent" onClick={onNavigateSettings}>前往系统设置</Button>
            )}
          </div>
        </Panel>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiCard label="SOURCES // 已安装书源数" value={sources.length} sub="当前云端扩展书源总量" tone="default" />
            <KpiCard label="LANGS // 语言覆盖数" value={new Set(sources.map(src => src.lang)).size} sub="已安装书源覆盖语种" tone="default" />
            <KpiCard label="KERNEL // 内核状态" value={kernel ? KERNEL_LABEL[kernel.state] : '未连接'} sub={kernel?.version || 'SUWAYOMI 云端内核'} tone={kernelTone} />
            <KpiCard label="CONFIG // 可配置书源数" value={sources.filter(src => src.is_configurable).length} sub="支持参数调节的书源" tone="default" />
          </div>

          {isAdmin && (
            <div className="bg-[var(--surface)] border border-[var(--border)] p-3 flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={viewTab === 'sources' ? 'accent' : 'outline'}
                onClick={() => changeViewTab('sources')}
              >
                已装书源 ({sources.length})
              </Button>
              <Button
                size="sm"
                variant={viewTab === 'extensions' ? 'accent' : 'outline'}
                onClick={() => changeViewTab('extensions')}
              >
                扩展商店
              </Button>
            </div>
          )}

          {isAdmin && viewTab === 'extensions' ? (
            <SuwayomiExtensionsPanel onSourcesChanged={() => void loadAll()} />
          ) : (
            <>
          <Panel idx="01" title="AGGREGATE // 全源聚合搜索" tag="ALL SOURCES">
            <div className="flex flex-col gap-3">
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
                  onEnter={() => void runAggSearch()}
                  placeholder="跨书源聚合搜索漫画标题..."
                  prefix="ALL SRC >"
                />
                <Dropdown
                  value={aggLang}
                  active={aggLang !== ''}
                  onChange={value => {
                    setAggLang(value);
                    if (aggSubmittedQuery) void runAggSearch(aggSubmittedQuery, value);
                  }}
                  options={LANG_OPTIONS}
                  className="w-full sm:w-[142px] shrink-0"
                />
                <Button
                  variant="accent"
                  className="w-full sm:w-auto"
                  disabled={aggSearching || !aggQuery.trim()}
                  onClick={() => void runAggSearch()}
                >
                  {aggSearching ? '搜索中...' : '搜索'}
                </Button>
              </div>
              {aggSearching && aggResults.length === 0 && (
                <div className="py-5 text-center ef-mono text-[12px] text-[var(--text-3)]">
                  正在并发搜索「{aggSubmittedQuery}」...
                </div>
              )}
              {!aggSearching && aggSubmittedQuery && aggResults.length === 0 && (
                <div className="py-5 text-center text-[12.5px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                  未找到与「{aggSubmittedQuery}」匹配的作品
                </div>
              )}
              {aggResults.map(group => (
                <div key={group.source_id} className="border border-[var(--border)] bg-[var(--surface-2)] p-3">
                  <div className="flex items-center justify-between gap-2 mb-2.5 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                        {group.source_name || group.source_id}
                      </span>
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)]">
                        {group.ok ? `${group.items.length} 部作品` : group.error || '书源请求失败'}
                      </span>
                    </div>
                    <span className={`ef-mono text-[10px] font-bold ${group.ok ? 'text-[var(--ok)]' : 'text-[var(--danger)]'}`}>
                      {group.ok ? 'OK' : 'FAILED'}
                    </span>
                  </div>
                  {group.items.length === 0 ? (
                    <div className="text-[12px] text-[var(--text-3)]">
                      {group.ok ? '该来源暂无匹配结果' : group.error || '该来源搜索失败'}
                    </div>
                  ) : (
                    <div className="mg-poster-grid density-compact">
                      {group.items.map((item, index) => (
                        <CloudCoverCard
                          key={`${group.source_id}-${item.remote_id}-${index}`}
                          item={item}
                          onClick={() => selectCloudBook(item, group)}
                        />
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
                <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">尚未安装任何 SUWAYOMI 书源</div>
                <div className="text-[13px] text-[var(--text-2)] max-w-[520px]">
                  在扩展商店安装 TACHIYOMI / MIHON 仓库或本地 APK 扩展后，书源会自动出现在这里。
                </div>
                {isAdmin && (
                  <Button variant="accent" onClick={() => changeViewTab('extensions')}>前往扩展商店</Button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {sources.map(src => {
                  const name = src.display_name || src.name;
                  return (
                    <div
                      key={src.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => openSource(src)}
                      onKeyDown={e => {
                        if (e.target === e.currentTarget && e.key === 'Enter') openSource(src);
                      }}
                      className="ef-pressable bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2.5 transition-all hover:-translate-y-0.5 hover:border-[var(--accent-ui)] cursor-pointer"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <SourceIcon src={src} />
                        <div className="min-w-0 flex-1">
                          <div className="text-[14px] font-extrabold text-[var(--text)] truncate">{name}</div>
                          <div className="flex items-center gap-1.5 flex-wrap mt-1">
                            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] uppercase">
                              {src.lang.toUpperCase()}
                            </span>
                            {src.nsfw && (
                              <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">
                                NSFW
                              </span>
                            )}
                            {src.supports_latest && (
                              <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--ok-bg)] border border-[var(--ok)] text-[var(--ok)]">
                                最新
                              </span>
                            )}
                          </div>
                        </div>
                        {isAdmin && src.is_configurable && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={e => {
                              e.stopPropagation();
                              setPrefsTarget(src);
                            }}
                          >
                            ⚙ 设置
                          </Button>
                        )}
                      </div>
                      <div className="ef-mono text-[11px] text-[var(--text-3)] truncate">{src.id}</div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
            </>
          )}
        </>
      )}

      <SuwayomiSourcePrefsModal source={prefsTarget} onClose={() => setPrefsTarget(null)} />
    </section>
  );
}
