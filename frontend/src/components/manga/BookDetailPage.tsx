import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  formatBytes,
  type BookItem,
  type ChapterItem,
  type ReaderSession,
  type ScrapeCandidate,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, Dropdown, Field, OptionGroup, useToast } from '../endfield';

interface BookDetailPageProps {
  bookId: number | null;
  isAdmin: boolean;
  hasOverlayAbove?: boolean;
  onClose: () => void;
  onOpenReader: (session: ReaderSession) => void;
  onChanged: () => void;
  onBookLoaded?: (title: string) => void;
}

const READ_STATUS_OPTIONS: { value: 'unread' | 'reading' | 'completed'; label: string }[] = [
  { value: 'unread', label: '未读' },
  { value: 'reading', label: '在读' },
  { value: 'completed', label: '已读完' },
];

export function BookDetailPage({
  bookId,
  isAdmin,
  hasOverlayAbove = false,
  onClose,
  onOpenReader,
  onChanged,
  onBookLoaded,
}: BookDetailPageProps) {
  const { toast } = useToast();
  useScrollLock(bookId !== null);

  const [loading, setLoading] = useState(false);
  const [book, setBook] = useState<BookItem | null>(null);
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [mode, setMode] = useState<'view' | 'edit' | 'scrape'>('view');
  const [compact, setCompact] = useState(false);
  const [coverErr, setCoverErr] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);

  // Admin metadata edit form
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editPublisher, setEditPublisher] = useState('');
  const [editIsbn, setEditIsbn] = useState('');
  const [editPublishDate, setEditPublishDate] = useState('');
  const [editLang, setEditLang] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editRating, setEditRating] = useState<'all' | 'r15' | 'r18'>('all');
  const [editDesc, setEditDesc] = useState('');
  const [saving, setSaving] = useState(false);

  // Online scrape matcher
  const [scrapeQ, setScrapeQ] = useState('');
  const [scraping, setScraping] = useState(false);
  const [candidates, setCandidates] = useState<ScrapeCandidate[]>([]);
  const [applyingIdx, setApplyingIdx] = useState<number | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef(false);
  const compactLockRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const setCompactState = useCallback((next: boolean) => {
    compactRef.current = next;
    setCompact(next);
  }, []);

  const load = useCallback(
    async (id: number) => {
      setLoading(true);
      try {
        const res = await api.bookDetail(id);
        setBook(res.book);
        setChapters(res.chapters);
        setCoverErr(false);
        setEditTitle(res.book.title);
        setEditAuthor(res.book.author || '');
        setEditCategory(res.book.category || '');
        setEditPublisher(res.book.publisher || '');
        setEditIsbn(res.book.isbn || '');
        setEditPublishDate(res.book.publish_date || '');
        setEditLang(res.book.lang || '');
        setEditTags((res.book.tags || []).join(', '));
        setEditRating(res.book.rating_age || 'all');
        setEditDesc(res.book.description || '');
        setScrapeQ(res.book.title);
        onBookLoaded?.(res.book.title);
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
        onCloseRef.current();
      } finally {
        setLoading(false);
      }
    },
    [toast, onBookLoaded],
  );

  useEffect(() => {
    if (bookId) {
      setMode('view');
      setCandidates([]);
      setCompactState(false);
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      void load(bookId);
    } else {
      setBook(null);
      setChapters([]);
    }
  }, [bookId, load, setCompactState]);

  // Escape key closes inline editor/scraper first, or returns to library
  useEffect(() => {
    if (!bookId || hasOverlayAbove) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (mode !== 'view') setMode('view');
      else onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bookId, hasOverlayAbove, mode]);

  const handleBodyScroll = () => {
    const el = scrollRef.current;
    if (!el || window.innerWidth > 900 || mode !== 'view') {
      if (compactRef.current) setCompactState(false);
      return;
    }
    const now = Date.now();
    if (now < compactLockRef.current) return;
    const y = el.scrollTop;
    const hasOverflow = el.scrollHeight - el.clientHeight > 72;
    if (y > 32 && hasOverflow && !compactRef.current) {
      setCompactState(true);
      compactLockRef.current = now + 320;
    } else if (y <= 2 && compactRef.current) {
      setCompactState(false);
      compactLockRef.current = now + 320;
    }
  };

  const startReading = (chapterIdx = 0, pageIdx = 0) => {
    if (!book) return;
    if (book.format === 'epub' || book.format === 'txt') {
      if (book.is_multi_volume) {
        const vol = chapters[Math.max(0, Math.min(chapterIdx, chapters.length - 1))];
        onOpenReader({
          mode: 'ebook',
          sourceType: 'local',
          bookId: book.id,
          title: book.title,
          format: book.format,
          kind: book.kind,
          category: book.category,
          lang: book.lang,
          volumeChapterId: vol?.id,
          volumes: chapters,
          chapterIndex: book.progress?.chapter_id === vol?.id ? book.progress.chapter_index || 0 : 0,
          initialScrollPct: book.progress?.chapter_id === vol?.id ? book.progress.scroll_pct : 0,
        });
        return;
      }
      onOpenReader({
        mode: 'ebook',
        sourceType: 'local',
        bookId: book.id,
        title: book.title,
        format: book.format,
        kind: book.kind,
        category: book.category,
        lang: book.lang,
        chapterIndex: chapterIdx,
        initialScrollPct: book.progress?.chapter_index === chapterIdx ? book.progress.scroll_pct : 0,
      });
      return;
    }
    if (chapters.length === 0) {
      toast('未检测到可阅读章节');
      return;
    }
    onOpenReader({
      mode: 'image',
      sourceType: 'local',
      bookId: book.id,
      title: book.title,
      format: book.format,
      kind: book.kind,
      category: book.category,
      lang: book.lang,
      chapters,
      chapterIndex: Math.max(0, Math.min(chapterIdx, chapters.length - 1)),
      initialPage: pageIdx,
    });
  };

  const resumeReading = () => {
    if (!book) return;
    const p = book.progress;
    if (!p) {
      startReading(0, 0);
      return;
    }
    if ((book.format === 'epub' || book.format === 'txt') && !book.is_multi_volume) {
      startReading(p.chapter_index || 0, 0);
    } else {
      const idx = chapters.findIndex(c => c.id === p.chapter_id);
      startReading(idx >= 0 ? idx : p.chapter_index || 0, p.page_index || 0);
    }
  };

  const handleStatusChange = async (nextStatus: 'unread' | 'reading' | 'completed') => {
    if (!book || updatingStatus) return;
    const curStatus: 'unread' | 'reading' | 'completed' =
      book.progress?.status === 'completed'
        ? 'completed'
        : book.progress?.status === 'reading'
          ? 'reading'
          : 'unread';
    if (nextStatus === curStatus) return;
    setUpdatingStatus(true);
    try {
      const res = await api.updateBookStatus(book.id, nextStatus);
      setBook(prev => (prev ? { ...prev, progress: res.progress } : prev));
      onChanged();
      toast(
        nextStatus === 'completed'
          ? '已标记为已读完'
          : nextStatus === 'reading'
            ? '已标记为在读'
            : '已重置为未读',
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdatingStatus(false);
    }
  };

  const toggleShelf = async () => {
    if (!book) return;
    try {
      if (book.in_shelf && book.shelf_item_id) {
        await api.removeShelfItem(book.shelf_item_id);
        toast('已移出订阅书架');
      } else {
        await api.addShelfItem({ item_type: 'local', book_id: book.id });
        toast('已加入默认书架');
      }
      await load(book.id);
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const saveMeta = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!book) return;
    setSaving(true);
    try {
      await api.updateBookMeta(book.id, {
        title: editTitle,
        author: editAuthor,
        category: editCategory,
        publisher: editPublisher,
        isbn: editIsbn,
        publish_date: editPublishDate,
        lang: editLang,
        tags: editTags,
        rating_age: editRating,
        description: editDesc,
      });
      toast('元数据已保存并锁定手动覆写');
      setMode('view');
      await load(book.id);
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runAutoScrape = async () => {
    if (!book) return;
    setScraping(true);
    try {
      const res = await api.scrapeBook(book.id);
      toast(`已从 ${res.source || '在线源'} 补全元数据`);
      setMode('view');
      await load(book.id);
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      setMode('scrape');
      void runSearchCandidates(book.title);
    } finally {
      setScraping(false);
    }
  };

  const runSearchCandidates = async (keyword?: string) => {
    if (!book) return;
    const kw = (keyword ?? scrapeQ).trim();
    if (!kw) return;
    setScraping(true);
    try {
      const res = await api.searchScrapeCandidates(book.id, kw);
      setCandidates(res.items);
      if (res.items.length === 0) toast('未检索到匹配条目，请尝试精简关键词');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setScraping(false);
    }
  };

  const applyCandidate = async (cand: ScrapeCandidate, idx: number) => {
    if (!book) return;
    setApplyingIdx(idx);
    try {
      await api.applyScrapeCandidate(book.id, { ...cand, overwrite_title: false });
      toast(`已应用 ${cand.source} 元数据`);
      setMode('view');
      await load(book.id);
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setApplyingIdx(null);
    }
  };

  if (!bookId) return null;

  const fmtBadge = book ? (book.format_badge || book.format.toUpperCase()) : 'ARCHIVE';
  const curReadStatus: 'unread' | 'reading' | 'completed' =
    book?.progress?.status === 'completed'
      ? 'completed'
      : book?.progress?.status === 'reading'
        ? 'reading'
        : 'unread';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="ef-anim-page fixed inset-0 z-[150] w-screen h-[100dvh] bg-[var(--bg)] flex flex-col overflow-hidden"
    >
      {/* Tactical Single-Line Topbar (modeled after VOICE HUB WorkDetailPage) */}
      <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-2 sm:px-4 sm:py-2.5 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] border-t-[3px] border-t-[#f3c704] flex-nowrap">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 overflow-hidden flex-nowrap">
          <Button
            variant="topbar"
            onClick={onClose}
            className="!px-2.5 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
          >
            ← 返回馆藏
          </Button>
          <span className="ef-mono text-[11px] sm:text-[12px] font-extrabold px-1.5 sm:px-2 py-0.5 bg-[#f3c704] text-[#181a1f] whitespace-nowrap shrink-0">
            {fmtBadge}
          </span>
          {book && (
            <span className="ef-mono text-[10px] sm:text-[11px] font-bold px-1.5 py-0.5 border border-white/25 text-white/85 whitespace-nowrap shrink-0">
              {book.kind === 'ebook' ? '文书' : '漫画'}
            </span>
          )}
          {book?.rating_age === 'r18' && (
            <span className="ef-mono text-[10px] sm:text-[11px] font-extrabold px-1.5 py-0.5 border border-[rgba(255,71,105,0.65)] text-[#ff6b86] whitespace-nowrap shrink-0">
              R-18
            </span>
          )}
          {book?.rating_age === 'r15' && (
            <span className="ef-mono text-[10px] sm:text-[11px] font-extrabold px-1.5 py-0.5 border border-[rgba(243,199,4,0.55)] text-[#f3c704] whitespace-nowrap shrink-0">
              R-15
            </span>
          )}
          {book?.rating_age === 'all' && (
            <span className="ef-mono text-[10px] sm:text-[11px] font-extrabold px-1.5 py-0.5 border border-[rgba(0,255,162,0.55)] text-[#00ffa2] whitespace-nowrap shrink-0">
              全年龄
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
          {isAdmin && book && (
            <>
              <Button
                variant="topbar"
                disabled={scraping}
                onClick={() => {
                  setCompactState(false);
                  setMode(m => (m === 'scrape' ? 'view' : 'scrape'));
                }}
                className="!px-2 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
              >
                {scraping ? '刮削中...' : '↻ 在线刮削'}
              </Button>
              <Button
                variant="topbar"
                onClick={() => {
                  setCompactState(false);
                  setMode(m => (m === 'edit' ? 'view' : 'edit'));
                }}
                className="!px-2 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
              >
                {mode === 'edit' ? '关闭编辑' : '✎ 编辑元数据'}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Fixed Hero Header + Inline Editor / Scraper */}
      <div className={`mg-detail-fixed-head ${mode !== 'view' ? 'editing' : ''} ${compact ? 'compact' : ''}`}>
        <div
          className="mg-detail-hero"
          onClick={e => {
            if (
              compactRef.current &&
              window.innerWidth <= 900 &&
              !(e.target as HTMLElement).closest('button, a')
            ) {
              setCompactState(false);
              compactLockRef.current = Date.now() + 320;
            }
          }}
        >
          <div className="mg-detail-cover-wrap">
            {book?.cover_url && !coverErr ? (
              <img
                src={book.cover_url}
                alt={book.title}
                onError={() => setCoverErr(true)}
                className="w-full h-full object-cover block"
              />
            ) : (
              <div className="w-full h-full grid place-items-center ef-mono text-[12px] font-bold text-[var(--text-3)]">
                {fmtBadge}
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <h1 className="mg-detail-title m-0 text-[15px] md:text-[20px] font-extrabold leading-[1.3] text-[var(--text)] break-words line-clamp-2 md:line-clamp-none">
              {loading && !book ? '加载馆藏档案...' : book?.title || ''}
            </h1>

            {book && (
              <>
                {/* Primary Metadata Badges */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] md:text-[12.5px] text-[var(--text-2)]">
                  {book.author && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">作者</span>
                      <span className="text-[var(--text)] font-bold">{book.author}</span>
                    </span>
                  )}
                  {book.category && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">分类</span>
                      <span className="text-[var(--text)] font-bold">{book.category}</span>
                    </span>
                  )}
                  {book.lang && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">语言</span>
                      <span className="ef-mono text-[var(--text)] font-bold">{book.lang.toUpperCase()}</span>
                    </span>
                  )}
                  <span className="inline-flex items-baseline gap-1.5">
                    <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">页/卷</span>
                    <span className="ef-mono text-[var(--text)] font-bold">
                      {book.page_count}P · {book.chapter_count}
                    </span>
                  </span>
                  <span className="inline-flex items-baseline gap-1.5">
                    <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">体积</span>
                    <span className="ef-mono text-[var(--text)] font-bold">{formatBytes(book.size_bytes)}</span>
                  </span>
                  {book.publish_date && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">出版</span>
                      <span className="ef-mono text-[var(--text)] font-bold">{book.publish_date}</span>
                    </span>
                  )}
                  {book.publisher && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">发行</span>
                      <span className="text-[var(--text)] font-bold">{book.publisher}</span>
                    </span>
                  )}
                  {book.isbn && (
                    <span className="inline-flex items-baseline gap-1.5">
                      <span className="ef-mono text-[10.5px] text-[var(--text-3)] font-bold">ISBN</span>
                      <span className="ef-mono text-[var(--text)] font-bold">{book.isbn}</span>
                    </span>
                  )}
                  {book.community_rating ? (
                    <span className="ef-mono text-[11px] font-extrabold text-[var(--ok)]">
                      SCORE {book.community_rating.toFixed(1)}
                    </span>
                  ) : null}
                  {book.metadata_source && (
                    <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)]">
                      SRC: {book.metadata_source.toUpperCase()}
                    </span>
                  )}
                </div>

                {/* Extra Metadata (Tags & Synopsis — smooth collapsible on mobile) */}
                <div className="mg-detail-extra">
                  <div className="mg-detail-extra-inner">
                    {book.tags && book.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {book.tags.map(t => (
                          <span
                            key={t}
                            className="ef-mono text-[10.5px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]"
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}

                    <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed whitespace-pre-wrap max-h-[110px] overflow-y-auto pr-1">
                      {book.description || '暂无简介信息，管理员可点击右上角「在线刮削」或「编辑元数据」补全。'}
                    </p>
                  </div>
                </div>

                {/* Primary Actions + Reading Status Selector */}
                <div className="mg-detail-ops-wrap">
                  <div className="mg-detail-ops-inner">
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button variant="accent" size="sm" onClick={resumeReading}>
                        {book.progress ? '▶ 继续阅读' : '▶ 开始阅读'}
                      </Button>
                      <Button
                        variant={book.in_shelf ? 'accent' : 'outline'}
                        size="sm"
                        onClick={() => void toggleShelf()}
                      >
                        {book.in_shelf ? '★ 已在书架' : '+ 加入书架'}
                      </Button>
                      <div className="flex items-center gap-1.5 ml-0 sm:ml-2">
                        <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">状态</span>
                        <OptionGroup<'unread' | 'reading' | 'completed'>
                          size="sm"
                          value={curReadStatus}
                          onChange={v => void handleStatusChange(v)}
                          options={READ_STATUS_OPTIONS}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Inline Admin Metadata Editor */}
        {mode === 'edit' && book && (
          <form
            onSubmit={saveMeta}
            className="ef-anim-page mt-3 bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-3 max-h-[55dvh] md:max-h-none overflow-y-auto overscroll-contain"
          >
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
              <Field label="作品标题" value={editTitle} onChange={e => setEditTitle(e.target.value)} required />
              <Field label="作者名称" value={editAuthor} onChange={e => setEditAuthor(e.target.value)} />
              <Field
                label={book.kind === 'manga' ? '漫画类型' : '文书分类'}
                value={editCategory}
                onChange={e => setEditCategory(e.target.value)}
              />
              <Field label="出版发行" value={editPublisher} onChange={e => setEditPublisher(e.target.value)} />
              <Field label="出版日期" value={editPublishDate} onChange={e => setEditPublishDate(e.target.value)} />
              <Field label="标准书号" value={editIsbn} onChange={e => setEditIsbn(e.target.value)} />
              <div className="flex flex-col gap-1.5 min-w-0">
                <label className="text-[12.5px] font-bold text-[var(--text)]">语言标识</label>
                <Dropdown
                  value={editLang}
                  onChange={setEditLang}
                  options={[
                    { value: 'ZH', label: '中文 (ZH)' },
                    { value: 'JA', label: '日文 (JA)' },
                    { value: 'EN', label: '英文 (EN)' },
                  ]}
                />
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <label className="text-[12.5px] font-bold text-[var(--text)]">年龄分级</label>
                <Dropdown
                  value={editRating}
                  onChange={v => setEditRating(v as 'all' | 'r15' | 'r18')}
                  options={[
                    { value: 'all', label: '全年龄' },
                    { value: 'r15', label: 'R-15' },
                    { value: 'r18', label: 'R-18' },
                  ]}
                />
              </div>
            </div>
            <Field label="作品标签" value={editTags} onChange={e => setEditTags(e.target.value)} hint="多个标签使用逗号分隔。" />
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">作品简介</label>
              <textarea
                value={editDesc}
                onChange={e => setEditDesc(e.target.value)}
                rows={4}
                className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--border)]">
              <Button variant="outline" size="sm" onClick={() => setMode('view')}>
                取消
              </Button>
              <Button type="submit" variant="accent" size="sm" disabled={saving}>
                {saving ? '保存中...' : 'APPLY // 保存'}
              </Button>
            </div>
          </form>
        )}

        {/* Inline Online Scrape Matcher */}
        {mode === 'scrape' && book && (
          <div className="ef-anim-page mt-3 bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <form
                onSubmit={e => {
                  e.preventDefault();
                  void runSearchCandidates();
                }}
                className="flex flex-1 min-w-[220px] gap-2"
              >
                <input
                  type="text"
                  value={scrapeQ}
                  onChange={e => setScrapeQ(e.target.value)}
                  placeholder="输入书名、编号或 ISBN 检索..."
                  className="flex-1 min-w-0 px-3 py-1.5 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
                />
                <Button type="submit" size="sm" variant="outline" disabled={scraping}>
                  {scraping ? '检索中...' : '手动检索'}
                </Button>
              </form>
              <Button size="sm" variant="accent" disabled={scraping} onClick={() => void runAutoScrape()}>
                ▶ 智能自动匹配
              </Button>
              <Button size="sm" variant="outline" onClick={() => setMode('view')}>
                收起
              </Button>
            </div>
            <div className="ef-mono text-[10.5px] text-[var(--text-3)]">
              SOURCES // 豆瓣读书 · BANGUMI · DLSITE · OPENBD · ANILIST · OPEN LIBRARY
            </div>
            {candidates.length > 0 && (
              <div className="flex flex-col gap-2 max-h-[260px] overflow-y-auto pr-1">
                {candidates.map((c, idx) => (
                  <div
                    key={`${c.source}-${c.provider_id}-${idx}`}
                    className="p-2.5 bg-[var(--surface)] border border-[var(--border-strong)] flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                          {c.source.toUpperCase()}
                        </span>
                        <span className="text-[13px] font-extrabold text-[var(--text)]">{c.title}</span>
                        {c.rating_age && (
                          <span className="ef-mono text-[10px] font-bold px-1.5 py-0.5 border border-[var(--border-strong)] text-[var(--text-2)]">
                            {c.rating_age === 'r18' ? 'R-18' : c.rating_age === 'r15' ? 'R-15' : '全年龄'}
                          </span>
                        )}
                        {c.publish_date && (
                          <span className="ef-mono text-[11px] text-[var(--text-3)]">{c.publish_date}</span>
                        )}
                      </div>
                      {c.author && <div className="text-[12px] text-[var(--text-2)]">作者：{c.author}</div>}
                      {c.description && (
                        <div className="text-[12px] text-[var(--text-3)] line-clamp-2">{c.description}</div>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="accent"
                      disabled={applyingIdx !== null}
                      onClick={() => void applyCandidate(c, idx)}
                    >
                      {applyingIdx === idx ? '应用中...' : '应用'}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Independent Scrollable Chapters / Volumes Body */}
      <div
        ref={scrollRef}
        onScroll={handleBodyScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pt-3 pb-16 sm:px-5 sm:pt-4"
      >
        {loading && !book ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
            LOADING ARCHIVE METADATA...
          </div>
        ) : book ? (
          <div className="max-w-[1440px] mx-auto flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[var(--border)] pb-2">
              <span className="ef-mono text-[11.5px] font-extrabold tracking-[0.08em] text-[var(--text-2)]">
                CHAPTERS // 目录与分卷 ({chapters.length})
              </span>
              {book.progress && (
                <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">
                  上次读至：{book.progress.chapter_title || `第 ${book.progress.chapter_index + 1} 节`} · P
                  {book.progress.page_index + 1}
                </span>
              )}
            </div>

            {chapters.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                未检测到可阅读章节。
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {chapters.map((ch, idx) => {
                  const isLast =
                    book.progress &&
                    (book.progress.chapter_id === ch.id ||
                      ((book.format === 'epub' || book.format === 'txt') &&
                        !book.is_multi_volume &&
                        book.progress.chapter_index === idx));
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => startReading(idx, isLast ? book.progress?.page_index || 0 : 0)}
                      className={`ef-pressable flex items-center justify-between gap-2.5 px-3.5 py-2.5 border text-left cursor-pointer transition-colors ${
                        isLast
                          ? 'bg-[var(--accent-dim)] border-[var(--accent-ui)] text-[var(--text)]'
                          : 'bg-[var(--surface)] border-[var(--border)] text-[var(--text)] hover:border-[var(--accent-ui)] hover:bg-[var(--surface-2)]'
                      }`}
                    >
                      <span className="text-[13px] font-bold truncate">
                        <span className="ef-mono text-[11px] text-[var(--text-3)] mr-2">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        {ch.title}
                      </span>
                      <span className="ef-mono text-[11px] text-[var(--text-3)] shrink-0 tabular-nums">
                        {ch.format === 'epub' || ch.format === 'txt'
                          ? ch.page_count > 1
                            ? `${ch.page_count}P`
                            : ch.format.toUpperCase()
                          : `${ch.page_count}P${ch.is_solid ? ' · SOLID' : ''}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
