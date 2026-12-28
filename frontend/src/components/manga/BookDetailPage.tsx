import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  formatBytes,
  type BookItem,
  type ChapterItem,
  type ReaderSession,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, Dropdown, Field, useToast } from '../endfield';
import { CollectModal } from './CollectModal';

interface BookDetailPageProps {
  bookId: number | null;
  isAdmin: boolean;
  hasOverlayAbove?: boolean;
  onClose: () => void;
  onOpenReader: (session: ReaderSession) => void;
  onChanged: () => void;
  onBookLoaded?: (title: string) => void;
}

const READ_STATUS_OPTIONS = [
  { value: 'unread', label: '状态：未读' },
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
  const [editing, setEditing] = useState(false);
  const [compact, setCompact] = useState(false);
  const [coverErr, setCoverErr] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [collectOpen, setCollectOpen] = useState(false);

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

  const scrollRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef(false);
  const compactLockRef = useRef(0);
  const compactRafRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const loadSeqRef = useRef(0);

  const setCompactState = useCallback((next: boolean) => {
    compactRef.current = next;
    setCompact(next);
  }, []);

  const load = useCallback(
    async (id: number) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await api.bookDetail(id);
        if (seq !== loadSeqRef.current) return;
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
        onBookLoaded?.(res.book.title);
      } catch (e) {
        if (seq !== loadSeqRef.current) return;
        toast(e instanceof Error ? e.message : String(e));
        onCloseRef.current();
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [toast, onBookLoaded],
  );

  useEffect(() => {
    if (bookId) {
      setEditing(false);
      setCollectOpen(false);
      setCompactState(false);
      lastScrollTopRef.current = 0;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      void load(bookId);
    } else {
      loadSeqRef.current += 1;
      setBook(null);
      setChapters([]);
    }
    return () => {
      loadSeqRef.current += 1;
    };
  }, [bookId, load, setCompactState]);

  // Escape key closes inline editor first, or returns to library
  useEffect(() => {
    if (!bookId || hasOverlayAbove || collectOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editing) setEditing(false);
      else onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bookId, hasOverlayAbove, editing, collectOpen]);

  const handleBodyScroll = () => {
    if (compactRafRef.current) return;
    compactRafRef.current = requestAnimationFrame(() => {
      compactRafRef.current = 0;
      const el = scrollRef.current;
      if (!el || window.innerWidth > 900 || editing) {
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

  const handleStatusChange = async (val: string) => {
    const nextStatus = (val === 'reading' || val === 'completed' ? val : 'unread') as 'unread' | 'reading' | 'completed';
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
      setEditing(false);
      await load(book.id);
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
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
      {/* Tactical Single-Line Topbar (aligned with VOICE HUB WorkDetailPage) */}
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
            <Button
              variant="topbar"
              onClick={() => {
                setCompactState(false);
                setEditing(v => !v);
              }}
              className="!px-2 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
            >
              {editing ? '关闭编辑' : '✎ 编辑元数据'}
            </Button>
          )}
        </div>
      </div>

      {/* Fixed Hero Header + Inline Editor */}
      <div className={`mg-detail-fixed-head ${editing ? 'editing' : ''} ${compact ? 'compact' : ''}`}>
        <div
          className="mg-detail-hero"
          onClick={e => {
            if (
              compactRef.current &&
              window.innerWidth <= 900 &&
              !(e.target as HTMLElement).closest('button, a')
            ) {
              setCompactState(false);
              compactLockRef.current = Date.now() + 360;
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

                    <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed whitespace-pre-wrap max-h-[96px] overflow-y-auto pr-1">
                      {book.description || '暂无简介信息，管理员可点击右上角「编辑元数据」手动补全。'}
                    </p>
                  </div>
                </div>

                {/* Primary Actions + Status Dropdown (bottom-aligned flush with cover bottom edge) */}
                <div className="mg-detail-ops-wrap">
                  <div className="mg-detail-ops-inner">
                    <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
                      <Button variant="accent" size="sm" onClick={resumeReading}>
                        {book.progress ? '▶ 继续阅读' : '▶ 开始阅读'}
                      </Button>
                      <Button
                        variant={book.in_shelf ? 'accent' : 'outline'}
                        size="sm"
                        onClick={() => setCollectOpen(true)}
                      >
                        {book.in_shelf ? '书架管理' : '+ 加入书架'}
                      </Button>
                      <Dropdown
                        size="sm"
                        options={READ_STATUS_OPTIONS}
                        value={curReadStatus}
                        onChange={v => void handleStatusChange(v)}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Inline Admin Metadata Editor */}
        {editing && book && (
          <form
            onSubmit={saveMeta}
            className="ef-anim-page mt-3 bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-3 max-h-[55dvh] md:max-h-none overflow-y-auto overscroll-contain"
          >
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
              <Field label="作品标题" value={editTitle} onChange={e => setEditTitle(e.target.value)} required />
              <Field label="作者名称" optional value={editAuthor} onChange={e => setEditAuthor(e.target.value)} />
              <Field
                label={book.kind === 'manga' ? '漫画类型' : '文书分类'}
                optional
                value={editCategory}
                onChange={e => setEditCategory(e.target.value)}
              />
              <Field label="出版发行" optional value={editPublisher} onChange={e => setEditPublisher(e.target.value)} />
              <Field label="出版日期" optional value={editPublishDate} onChange={e => setEditPublishDate(e.target.value)} />
              <Field label="标准书号" optional value={editIsbn} onChange={e => setEditIsbn(e.target.value)} />
              <div className="flex flex-col gap-1.5 min-w-0">
                <label className="text-[12.5px] font-bold text-[var(--text)] flex items-center gap-2 flex-wrap">
                  <span>语言标识</span>
                  <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">可选</span>
                </label>
                <Dropdown
                  value={editLang}
                  onChange={setEditLang}
                  options={[
                    ...(editLang === '' || ['ZH', 'JA', 'EN'].includes(editLang)
                      ? []
                      : [{ value: editLang, label: `${editLang} (当前值)` }]),
                    ...(editLang === '' ? [{ value: '', label: '未设置 / 其他' }] : []),
                    { value: 'ZH', label: '中文 (ZH)' },
                    { value: 'JA', label: '日文 (JA)' },
                    { value: 'EN', label: '英文 (EN)' },
                  ]}
                />
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <label className="text-[12.5px] font-bold text-[var(--text)] flex items-center gap-2 flex-wrap">
                  <span>年龄分级</span>
                  <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">可选</span>
                </label>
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
            <Field label="作品标签" optional value={editTags} onChange={e => setEditTags(e.target.value)} hint="多个标签使用逗号分隔。" />
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)] flex items-center gap-2 flex-wrap">
                <span>作品简介</span>
                <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">可选</span>
              </label>
              <textarea
                value={editDesc}
                onChange={e => setEditDesc(e.target.value)}
                rows={4}
                className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--border)]">
              <Button variant="outline" size="md" onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button type="submit" variant="accent" size="md" disabled={saving}>
                {saving ? '保存中...' : 'APPLY // 保存'}
              </Button>
            </div>
          </form>
        )}
      </div>

      {/* Independent Scrollable Chapters / Volumes Body (flush-left single-column list matching VOICE HUB TracksTab) */}
      <div
        ref={scrollRef}
        onScroll={handleBodyScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pt-3 pb-16 sm:px-[22px] sm:pt-4"
      >
        {loading && !book ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
            正在加载书籍档案...
          </div>
        ) : book ? (
          <div className="ef-anim-page w-full flex flex-col gap-2.5">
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
              <div className="flex flex-col gap-1.5">
                {chapters.map((ch, idx) => {
                  const isLast =
                    book.progress &&
                    (book.progress.chapter_id === ch.id ||
                      ((book.format === 'epub' || book.format === 'txt') &&
                        !book.is_multi_volume &&
                        book.progress.chapter_index === idx));
                  return (
                    <div
                      key={ch.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => startReading(idx, isLast ? book.progress?.page_index || 0 : 0)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          startReading(idx, isLast ? book.progress?.page_index || 0 : 0);
                        }
                      }}
                      className={`ef-pressable flex items-center gap-2.5 px-3 py-2 border cursor-pointer min-w-0 transition-colors ${
                        isLast
                          ? 'border-[var(--accent-ui)] border-l-[3px] bg-[var(--accent-dim)]'
                          : 'bg-[var(--surface)] border-[var(--border)] hover:border-[var(--accent-ui)] hover:bg-[var(--surface-2)]'
                      }`}
                    >
                      <span className="ef-mono text-[11.5px] text-[var(--text-3)] w-6 shrink-0">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span className="flex-1 min-w-0 text-[13px] font-semibold text-[var(--text)] break-words">
                        {ch.title}
                      </span>
                      {ch.is_solid && (
                        <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--warn-bg)] text-[var(--warn)] border border-[var(--warn)] shrink-0">
                          SOLID
                        </span>
                      )}
                      <span className="ef-mono text-[11px] text-[var(--text-2)] whitespace-nowrap shrink-0 tabular-nums">
                        {ch.format.toUpperCase()}
                        {ch.page_count > 1 || (ch.format !== 'epub' && ch.format !== 'txt')
                          ? ` · ${ch.page_count}P`
                          : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>

      <CollectModal
        book={collectOpen ? book : null}
        onClose={() => setCollectOpen(false)}
        onChanged={() => {
          if (bookId) void load(bookId);
          onChanged();
        }}
      />
    </div>,
    document.body,
  );
}
