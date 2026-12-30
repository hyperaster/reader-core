import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type CloudBookItem,
  type CloudChapterItem,
  type CloudDetailTarget,
  type CloudProgressItem,
  type CloudProgressStatus,
  type ReaderSession,
  type ShelfItem,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, Dropdown, SearchBar, useToast } from '../endfield';
import { CollectModal } from './CollectModal';

export interface CloudBookDetailPageProps {
  target: CloudDetailTarget | null;
  hasOverlayAbove?: boolean;
  refreshTick?: number;
  onClose: () => void;
  onOpenReader: (session: ReaderSession) => void;
  onChanged: () => void;
  onBookLoaded?: (title: string) => void;
}

interface CloudDetailData extends CloudBookItem {
  artist?: string;
  status?: string;
  real_url?: string;
}

interface CloudChapterData extends CloudChapterItem {
  chapter_num?: number;
  published_at?: number;
  scanlator?: string;
  source_order?: number;
}

const CLOUD_STATUS_OPTIONS: { value: CloudProgressStatus; label: string }[] = [
  { value: 'unread', label: '未读' },
  { value: 'reading', label: '在读' },
  { value: 'completed', label: '已读完' },
];

const SERIALIZATION_LABELS: Record<string, string> = {
  ONGOING: '连载中',
  PUBLISHING_FINISHED: '连载中',
  COMPLETED: '已完结',
  LICENSED: '已授权',
  ON_HIATUS: '休刊中',
  CANCELLED: '已取消',
};

function serializationLabel(status?: string): string {
  const key = (status || '').trim().toUpperCase();
  if (!key) return '';
  return SERIALIZATION_LABELS[key] || key;
}

function formatPublishedAt(value?: number): string {
  if (!value || !Number.isFinite(value)) return '';
  const ms = value > 1e12 ? value : value * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface CloudChapterRowProps {
  chapter: CloudChapterData;
  index: number;
  isLastRead: boolean;
  onSelect: () => void;
}

function CloudChapterRow({ chapter, index, isLastRead, onSelect }: CloudChapterRowProps) {
  const published = formatPublishedAt(chapter.published_at);
  return (
    <button
      id={`cloud-detail-chapter-${index}`}
      type="button"
      onClick={onSelect}
      className={`ef-pressable w-full flex items-start gap-2.5 px-3 py-2 min-h-[42px] sm:min-h-0 border text-left cursor-pointer min-w-0 transition-colors ${
        isLastRead
          ? 'border-[var(--accent-ui)] border-l-[3px] bg-[var(--accent-dim)]'
          : 'bg-[var(--surface)] border-[var(--border)] hover:border-[var(--accent-ui)] hover:bg-[var(--surface-2)]'
      }`}
    >
      <span className="ef-mono text-[11.5px] text-[var(--text-3)] w-6 shrink-0 pt-[2px]">
        {String(index + 1).padStart(2, '0')}
      </span>
      <span className="flex-1 min-w-0 flex flex-col gap-0.5">
        <span className="text-[13px] font-semibold text-[var(--text)] break-words">
          {chapter.title || `第 ${index + 1} 话`}
        </span>
        {(chapter.scanlator || published) && (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-3)]">
            {chapter.scanlator && <span className="break-words">{chapter.scanlator}</span>}
            {published && <span className="ef-mono">{published}</span>}
          </span>
        )}
      </span>
      {isLastRead && (
        <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] shrink-0">
          续读
        </span>
      )}
    </button>
  );
}

export function CloudBookDetailPage({
  target,
  hasOverlayAbove = false,
  refreshTick = 0,
  onClose,
  onOpenReader,
  onChanged,
  onBookLoaded,
}: CloudBookDetailPageProps) {
  const { toast } = useToast();
  useScrollLock(Boolean(target));

  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [detail, setDetail] = useState<CloudDetailData | null>(null);
  const [chapters, setChapters] = useState<CloudChapterData[]>([]);
  const [progress, setProgress] = useState<CloudProgressItem | null>(null);
  const [shelfItem, setShelfItem] = useState<ShelfItem | null>(null);
  const [chapterQuery, setChapterQuery] = useState('');
  const [chapterOrder, setChapterOrder] = useState<'asc' | 'desc'>('asc');
  const [compact, setCompact] = useState(false);
  const [coverErr, setCoverErr] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [updatingShelf, setUpdatingShelf] = useState(false);
  const [collectOpen, setCollectOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef(false);
  const compactLockRef = useRef(0);
  const compactRafRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const onCloseRef = useRef(onClose);
  const onBookLoadedRef = useRef(onBookLoaded);
  onCloseRef.current = onClose;
  onBookLoadedRef.current = onBookLoaded;
  const loadSeqRef = useRef(0);
  const lastDetailRefreshRef = useRef(refreshTick);
  const pendingDetailRefreshRef = useRef(false);

  const setCompactState = useCallback((next: boolean) => {
    compactRef.current = next;
    setCompact(next);
  }, []);

  const load = useCallback(
    async (current: CloudDetailTarget, silent = false) => {
      const seq = ++loadSeqRef.current;
      if (silent) setRefreshing(true);
      else setLoading(true);
      const [detailRes, chaptersRes, progressRes, shelfRes] = await Promise.allSettled([
        api.sourceDetail(current.sourceId, current.remoteId),
        api.sourceChapters(current.sourceId, current.remoteId),
        api.listCloudProgress({ source_id: current.sourceId, remote_id: current.remoteId, limit: 1 }),
        api.getShelves(),
      ]);
      if (seq !== loadSeqRef.current) return;
      const failures: string[] = [];

      if (detailRes.status === 'fulfilled') {
        const next = detailRes.value.detail as CloudDetailData;
        setDetail(next);
        setCoverErr(false);
        onBookLoadedRef.current?.(next.title || current.title || '');
      } else {
        failures.push(`档案：${errText(detailRes.reason)}`);
      }

      if (chaptersRes.status === 'fulfilled') {
        setChapters((chaptersRes.value.chapters || []) as CloudChapterData[]);
      } else {
        setChapters([]);
        failures.push(`章节：${errText(chaptersRes.reason)}`);
      }

      if (progressRes.status === 'fulfilled') {
        const items = progressRes.value.items || [];
        setProgress(
          items.find(
            item => item.source_id === current.sourceId && item.remote_id === current.remoteId,
          ) ||
            items[0] ||
            null,
        );
      } else {
        failures.push(`进度：${errText(progressRes.reason)}`);
      }

      if (shelfRes.status === 'fulfilled') {
        const items = shelfRes.value.items || [];
        const matched =
          items.find(
            item =>
              item.item_type === 'cloud' &&
              item.cloud_source_id === current.sourceId &&
              item.cloud_remote_id === current.remoteId,
          ) ||
          (current.shelfItemId
            ? items.find(item => item.item_type === 'cloud' && item.id === current.shelfItemId)
            : undefined);
        setShelfItem(matched || null);
      } else {
        failures.push(`书架：${errText(shelfRes.reason)}`);
      }

      if (failures.length > 0) {
        toast(failures.slice(0, 2).join(' · '));
      }
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    loadSeqRef.current += 1;
    setDetail(null);
    setChapters([]);
    setProgress(null);
    setShelfItem(null);
    setLoading(false);
    setRefreshing(false);
    setChapterQuery('');
    setChapterOrder('asc');
    setCompactState(false);
    setCoverErr(false);
    setUpdatingStatus(false);
    setUpdatingShelf(false);
    setCollectOpen(false);
    lastScrollTopRef.current = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (!target) return;
    void load(target);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [target?.sourceId, target?.remoteId, load, setCompactState]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (lastDetailRefreshRef.current === refreshTick) return;
    lastDetailRefreshRef.current = refreshTick;
    if (!target) return;
    if (hasOverlayAbove) {
      pendingDetailRefreshRef.current = true;
      return;
    }
    pendingDetailRefreshRef.current = false;
    void load(target, true);
  }, [refreshTick, hasOverlayAbove, target, load]);

  useEffect(() => {
    if (hasOverlayAbove || !pendingDetailRefreshRef.current || !target) return;
    pendingDetailRefreshRef.current = false;
    void load(target, true);
  }, [hasOverlayAbove, target, load]);

  useEffect(() => {
    if (!target || hasOverlayAbove || collectOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, hasOverlayAbove, collectOpen]);

  useEffect(() => {
    return () => {
      if (compactRafRef.current) cancelAnimationFrame(compactRafRef.current);
    };
  }, []);

  const handleBodyScroll = () => {
    if (compactRafRef.current) return;
    compactRafRef.current = requestAnimationFrame(() => {
      compactRafRef.current = 0;
      const el = scrollRef.current;
      if (!el || window.innerWidth > 900) {
        if (compactRef.current) setCompactState(false);
        return;
      }
      const y = el.scrollTop;
      const prevY = lastScrollTopRef.current;
      lastScrollTopRef.current = y;
      const now = Date.now();
      if (now < compactLockRef.current) return;
      const hasOverflow = el.scrollHeight - el.clientHeight > 72;
      if (y > 32 && hasOverflow && !compactRef.current) {
        setCompactState(true);
        compactLockRef.current = now + 360;
      } else if (y <= 2 && compactRef.current && y < prevY) {
        setCompactState(false);
        compactLockRef.current = now + 360;
      }
    });
  };

  const displayTitle = detail?.title || target?.title || '加载云端档案...';
  const displayAuthor = detail?.author || target?.author || '';
  const displayArtist = detail?.artist?.trim() || '';
  const displaySource =
    detail?.source_name || target?.sourceName || detail?.source_id || target?.sourceId || '';
  const displayCover =
    detail?.proxied_cover_url || target?.coverUrl || detail?.cover_url || '';
  const serialLabel = serializationLabel(detail?.status);
  const currentStatus: CloudProgressStatus =
    progress?.status === 'completed'
      ? 'completed'
      : progress?.status === 'reading'
        ? 'reading'
        : 'unread';

  const lastReadChapterIndex = useMemo(() => {
    if (!progress || chapters.length === 0) return -1;
    if (progress.chapter_id) {
      const byId = chapters.findIndex(ch => ch.remote_chapter_id === progress.chapter_id);
      if (byId >= 0) return byId;
    }
    const byIndex = Number(progress.chapter_index);
    return byIndex >= 0 && byIndex < chapters.length ? byIndex : -1;
  }, [progress, chapters]);

  const chapterList = useMemo(() => {
    const query = chapterQuery.trim().toLowerCase();
    const rows = chapters.map((chapter, index) => ({ chapter, index }));
    const filtered = query
      ? rows.filter(({ chapter, index }) => {
          const published = formatPublishedAt(chapter.published_at).toLowerCase();
          return (
            String(index + 1).includes(query) ||
            (chapter.title || '').toLowerCase().includes(query) ||
            (chapter.scanlator || '').toLowerCase().includes(query) ||
            published.includes(query)
          );
        })
      : rows;
    return chapterOrder === 'desc' ? filtered.slice().reverse() : filtered;
  }, [chapters, chapterQuery, chapterOrder]);

  if (!target) return null;

  const startReading = (chapterIndex = 0, pageIndex = 0) => {
    if (chapters.length === 0) {
      toast('未检测到可阅读章节');
      return;
    }
    const idx = Math.max(0, Math.min(chapterIndex, chapters.length - 1));
    onOpenReader({
      mode: 'image',
      sourceType: 'cloud',
      format: 'CLOUD',
      title: displayTitle,
      coverUrl: displayCover,
      cloudSourceId: target.sourceId,
      cloudRemoteId: target.remoteId,
      cloudChapters: chapters,
      chapterIndex: idx,
      initialPage: Math.max(0, pageIndex),
    });
  };

  const resumeReading = () => {
    if (!progress) {
      startReading(0, 0);
      return;
    }
    const idx = lastReadChapterIndex >= 0 ? lastReadChapterIndex : progress.chapter_index || 0;
    startReading(idx, progress.page_index || 0);
  };

  const handleStatusChange = async (value: string) => {
    if (updatingStatus) return;
    const nextStatus: CloudProgressStatus =
      value === 'reading' || value === 'completed' ? value : 'unread';
    if (nextStatus === currentStatus) return;
    setUpdatingStatus(true);
    try {
      const res = await api.updateCloudProgressStatus({
        source_id: target.sourceId,
        remote_id: target.remoteId,
        status: nextStatus,
        title: displayTitle,
        cover_url: displayCover,
      });
      if (res.item) {
        setProgress(res.item);
      } else {
        setProgress(prev => (prev ? { ...prev, status: nextStatus } : prev));
      }
      onChanged();
      toast(
        nextStatus === 'completed'
          ? '已标记为已读完'
          : nextStatus === 'reading'
            ? '已标记为在读'
            : '已重置为未读',
      );
    } catch (error) {
      toast(errText(error));
    } finally {
      setUpdatingStatus(false);
    }
  };

  const handleMarkRead = async () => {
    if (!shelfItem || shelfItem.unread_count <= 0 || updatingShelf) return;
    setUpdatingShelf(true);
    try {
      const res = await api.updateShelfItem(shelfItem.id, { mark_read: true });
      setShelfItem(prev =>
        res.item ? res.item : prev ? { ...prev, unread_count: 0 } : prev,
      );
      toast('已将云端书架更新标记为已读');
      onChanged();
    } catch (error) {
      toast(errText(error));
    } finally {
      setUpdatingShelf(false);
    }
  };

  const locateResume = () => {
    if (lastReadChapterIndex < 0) return;
    setChapterQuery('');
    setChapterOrder('asc');
    window.setTimeout(() => {
      const container = scrollRef.current;
      const el = document.getElementById(`cloud-detail-chapter-${lastReadChapterIndex}`);
      if (!container || !el) return;
      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      const top =
        container.scrollTop +
        (eRect.top - cRect.top) -
        (container.clientHeight - eRect.height) / 2;
      container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }, 0);
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="ef-anim-page fixed inset-0 z-[150] w-screen h-[100dvh] bg-[var(--bg)] flex flex-col overflow-hidden"
    >
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-2 sm:px-4 sm:py-2.5 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] border-t-[3px] border-t-[#f3c704] flex-nowrap"
        style={{ paddingTop: 'calc(8px + env(safe-area-inset-top))' }}
      >
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 overflow-hidden flex-nowrap">
          <Button
            variant="topbar"
            onClick={() => onCloseRef.current()}
            className="!px-2.5 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
          >
            ← 返回<span className="hidden sm:inline">{target.backLabel || '书源'}</span>
          </Button>
          <span className="ef-mono text-[11px] sm:text-[12px] font-extrabold px-1.5 sm:px-2 py-0.5 bg-[#f3c704] text-[#181a1f] whitespace-nowrap shrink-0">
            CLOUD
          </span>
          <span
            title={displaySource}
            className="ef-mono inline-block text-[10px] sm:text-[11px] font-bold px-1.5 py-0.5 border border-white/25 text-white/85 whitespace-nowrap shrink-0 max-w-[110px] sm:max-w-[240px] truncate"
          >
            {displaySource}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
          <Button
            variant="topbar"
            disabled={loading || refreshing}
            onClick={() => void load(target, true)}
            className="!px-2 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
          >
            ↻ 刷新章节
          </Button>
        </div>
      </div>

      <div className={`mg-detail-fixed-head ${compact ? 'compact' : ''}`}>
        <div
          className="mg-detail-hero"
          onClick={event => {
            if (
              compactRef.current &&
              window.innerWidth <= 900 &&
              !(event.target as HTMLElement).closest('button, a')
            ) {
              setCompactState(false);
              compactLockRef.current = Date.now() + 360;
            }
          }}
        >
          <div className="mg-detail-cover-wrap">
            {displayCover && !coverErr ? (
              <img
                src={displayCover}
                alt={displayTitle}
                onError={() => setCoverErr(true)}
                className="w-full h-full object-cover block"
              />
            ) : (
              <div className="w-full h-full grid place-items-center ef-mono text-[12px] font-bold text-[var(--text-3)]">
                CLOUD
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <h1 className="mg-detail-title m-0 text-[15px] md:text-[20px] font-extrabold leading-[1.3] text-[var(--text)] break-words line-clamp-2 md:line-clamp-none">
              {displayTitle}
            </h1>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] md:text-[12.5px] text-[var(--text-2)]">
              {displayAuthor && (
                <span className="inline-flex items-baseline gap-1.5">
                  <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">作者</span>
                  <span className="text-[var(--text)] font-bold">{displayAuthor}</span>
                </span>
              )}
              {displayArtist && displayArtist !== displayAuthor.trim() && (
                <span className="inline-flex items-baseline gap-1.5">
                  <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">画师</span>
                  <span className="text-[var(--text)] font-bold">{displayArtist}</span>
                </span>
              )}
              {serialLabel && (
                <span
                  title={detail?.status || serialLabel}
                  className="ef-mono text-[10.5px] font-extrabold px-1.5 py-0.5 border border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--accent-tag-fg)]"
                >
                  {serialLabel}
                </span>
              )}
              {displaySource && (
                <span className="inline-flex items-baseline gap-1.5 min-w-0">
                  <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">书源</span>
                  <span className="text-[var(--text)] font-bold break-words">{displaySource}</span>
                </span>
              )}
              <span className="inline-flex items-baseline gap-1.5">
                <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">章节</span>
                <span className="ef-mono text-[var(--text)] font-bold">{chapters.length} 话</span>
              </span>
            </div>

            <div className="mg-detail-extra">
              <div className="mg-detail-extra-inner">
                {detail?.tags && detail.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {detail.tags.map(tag => (
                      <span
                        key={tag}
                        className="ef-mono text-[10.5px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
                <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed whitespace-pre-wrap max-h-[96px] overflow-y-auto pr-1">
                  {detail?.description || '暂无简介信息。'}
                </p>
              </div>
            </div>

            <div className="mg-detail-ops-wrap">
              <div className="mg-detail-ops-inner">
                <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
                  <Button variant="accent" size="sm" onClick={resumeReading}>
                    {progress ? '▶ 继续阅读' : '▶ 开始阅读'}
                  </Button>
                  <Button
                    variant={shelfItem ? 'accent' : 'outline'}
                    size="sm"
                    onClick={() => setCollectOpen(true)}
                  >
                    {shelfItem ? '云端书架管理' : '+ 加入云端书架'}
                  </Button>
                  <Dropdown
                    size="sm"
                    options={CLOUD_STATUS_OPTIONS}
                    value={currentStatus}
                    className={updatingStatus ? 'pointer-events-none opacity-50' : ''}
                    onChange={value => void handleStatusChange(value)}
                  />
                  {shelfItem && shelfItem.unread_count > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={updatingShelf}
                      onClick={() => void handleMarkRead()}
                    >
                      标记更新已读
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={handleBodyScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pt-3 pb-[calc(64px+env(safe-area-inset-bottom))] sm:px-[22px] sm:pt-4"
      >
        {loading && chapters.length === 0 ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
            正在加载云端书源档案...
          </div>
        ) : (
          <div className="ef-anim-page w-full flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[var(--border)] pb-2">
              <span className="ef-mono text-[11.5px] font-extrabold tracking-[0.08em] text-[var(--text-2)]">
                CHAPTERS // 章节目录 ({chapters.length})
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                {progress && (
                  <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">
                    上次读至：{progress.chapter_title || `第 ${Math.max(1, lastReadChapterIndex + 1)} 话`}
                    {(progress.page_index || 0) > 0 ? ` · P${progress.page_index + 1}` : ''}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setChapterOrder(prev => (prev === 'asc' ? 'desc' : 'asc'))}
                >
                  {chapterOrder === 'asc' ? '正序 ↓' : '倒序 ↑'}
                </Button>
              </div>
            </div>

            {chapters.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                <SearchBar
                  value={chapterQuery}
                  onChange={setChapterQuery}
                  onClear={() => setChapterQuery('')}
                  placeholder="过滤章节标题、译者或日期..."
                />
                {progress && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={lastReadChapterIndex < 0}
                    onClick={locateResume}
                  >
                    定位上次阅读
                  </Button>
                )}
              </div>
            )}

            {chapters.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                该来源暂无可阅读章节。
              </div>
            ) : chapterList.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                没有匹配的章节。
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5">
                {chapterList.map(({ chapter, index }) => {
                  const isLastRead = lastReadChapterIndex === index;
                  return (
                    <CloudChapterRow
                      key={`${chapter.remote_chapter_id}-${index}`}
                      chapter={chapter}
                      index={index}
                      isLastRead={isLastRead}
                      onSelect={() =>
                        startReading(index, isLastRead ? progress?.page_index || 0 : 0)
                      }
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <CollectModal
        cloudItem={
          collectOpen
            ? {
                sourceId: target.sourceId,
                remoteId: target.remoteId,
                title: displayTitle,
                author: displayAuthor || undefined,
                coverUrl: displayCover || undefined,
                latestChapter: chapters[chapters.length - 1]?.title || undefined,
                knownChapterCount: chapters.length,
              }
            : null
        }
        onClose={() => setCollectOpen(false)}
        onChanged={() => {
          void load(target, true);
          onChanged();
        }}
      />
    </div>,
    document.body,
  );
}
