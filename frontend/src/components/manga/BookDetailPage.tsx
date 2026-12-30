import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  formatBytes,
  type BookItem,
  type ChapterItem,
  type ReaderSession,
} from '../../api/client';
import { useScrollLock } from '../../hooks/useScrollLock';
import { Button, Dropdown, Field, SearchBar, useDialog, useToast } from '../endfield';
import { CollectModal } from './CollectModal';

interface BookDetailPageProps {
  bookId: number | null;
  isAdmin: boolean;
  hasOverlayAbove?: boolean;
  refreshTick?: number;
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

const MAX_COVER_BYTES = 10 * 1024 * 1024;

export function BookDetailPage({
  bookId,
  isAdmin,
  hasOverlayAbove = false,
  refreshTick = 0,
  onClose,
  onOpenReader,
  onChanged,
  onBookLoaded,
}: BookDetailPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  useScrollLock(bookId !== null);

  const [loading, setLoading] = useState(false);
  const [book, setBook] = useState<BookItem | null>(null);
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [tocItems, setTocItems] = useState<{ index: number; title: string }[]>([]);
  const [tocLoading, setTocLoading] = useState(false);
  const [tocOrder, setTocOrder] = useState<'asc' | 'desc'>('asc');
  const [tocQuery, setTocQuery] = useState('');
  const [editing, setEditing] = useState(false);
  const [compact, setCompact] = useState(false);
  const [activeSectionTab, setActiveSectionTab] = useState<'main' | 'bonus'>('main');
  const [tabAnim, setTabAnim] = useState<'' | 'ef-anim-slide-right' | 'ef-anim-slide-left'>('');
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
  const [coverUploading, setCoverUploading] = useState(false);
  const [coverActionError, setCoverActionError] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const compactRef = useRef(false);
  const compactLockRef = useRef(0);
  const compactRafRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const keepCompactAtTopRef = useRef(false);
  const swipeRef = useRef({ x: 0, y: 0, valid: false });
  const initialTabAppliedForBookRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const loadSeqRef = useRef(0);
  const tocSeqRef = useRef(0);
  const lastDetailRefreshRef = useRef(refreshTick);
  const pendingDetailRefreshRef = useRef(false);
  const editBaselineRef = useRef('');

  const editSnapshot = (v: {
    title: string;
    author: string;
    category: string;
    publisher: string;
    isbn: string;
    publishDate: string;
    lang: string;
    tags: string;
    rating: 'all' | 'r15' | 'r18';
    desc: string;
  }) =>
    JSON.stringify([
      v.title,
      v.author,
      v.category,
      v.publisher,
      v.isbn,
      v.publishDate,
      v.lang,
      v.tags,
      v.rating,
      v.desc,
    ]);

  const currentEditSnapshot = editSnapshot({
    title: editTitle,
    author: editAuthor,
    category: editCategory,
    publisher: editPublisher,
    isbn: editIsbn,
    publishDate: editPublishDate,
    lang: editLang,
    tags: editTags,
    rating: editRating,
    desc: editDesc,
  });

  const confirmDiscardEditing = useCallback(
    async (action: () => void) => {
      if (!editing) {
        action();
        return;
      }
      if (currentEditSnapshot !== editBaselineRef.current) {
        const ok = await confirm({
          title: '放弃未保存修改？',
          message: '当前元数据编辑有尚未保存的修改，关闭后将丢失。',
          confirmLabel: '放弃并关闭',
          cancelLabel: '继续编辑',
          danger: true,
        });
        if (!ok) return;
      }
      action();
    },
    [confirm, currentEditSnapshot, editing],
  );

  const setCompactState = useCallback((next: boolean) => {
    compactRef.current = next;
    setCompact(next);
  }, []);

  const hydrateEditForm = useCallback((b: BookItem) => {
    const next = {
      title: b.title,
      author: b.author || '',
      category: b.category || '',
      publisher: b.publisher || '',
      isbn: b.isbn || '',
      publishDate: b.publish_date || '',
      lang: b.lang || '',
      tags: (b.tags || []).join(', '),
      rating: b.rating_age || 'all',
      desc: b.description || '',
    };
    setEditTitle(next.title);
    setEditAuthor(next.author);
    setEditCategory(next.category);
    setEditPublisher(next.publisher);
    setEditIsbn(next.isbn);
    setEditPublishDate(next.publishDate);
    setEditLang(next.lang);
    setEditTags(next.tags);
    setEditRating(next.rating);
    setEditDesc(next.desc);
    editBaselineRef.current = editSnapshot(next);
  }, []);

  const load = useCallback(
    async (id: number, silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.bookDetail(id);
        if (seq !== loadSeqRef.current) return;
        const resMainChapters = res.chapters.filter(c => c.section !== 'bonus');
        const resBonusChapters = res.chapters.filter(c => c.section === 'bonus');
        const resHasBonusTabs = Boolean(
          res.book &&
            res.book.format === 'epub' &&
            res.book.is_multi_volume &&
            resMainChapters.length > 0 &&
            resBonusChapters.length > 0,
        );
        if (initialTabAppliedForBookRef.current !== res.book.id) {
          initialTabAppliedForBookRef.current = res.book.id;
          const lastReadId = res.book.progress?.chapter_id;
          setActiveSectionTab(
            resHasBonusTabs && lastReadId != null && resBonusChapters.some(c => c.id === lastReadId)
              ? 'bonus'
              : 'main',
          );
          setTabAnim('');
          keepCompactAtTopRef.current = false;
        }
        setBook(res.book);
        setChapters(res.chapters);
        setCoverErr(false);
        hydrateEditForm(res.book);
        onBookLoaded?.(res.book.title);
      } catch (e) {
        if (seq !== loadSeqRef.current) return;
        toast(e instanceof Error ? e.message : String(e));
        if (!silent) onCloseRef.current();
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [toast, onBookLoaded, hydrateEditForm],
  );

  useEffect(() => {
    if (bookId) {
      setEditing(false);
      setCollectOpen(false);
      setTocItems([]);
      setTocQuery('');
      setTocOrder('asc');
      setCompactState(false);
      setActiveSectionTab('main');
      setTabAnim('');
      keepCompactAtTopRef.current = false;
      initialTabAppliedForBookRef.current = null;
      setCoverActionError('');
      setCoverUploading(false);
      lastScrollTopRef.current = 0;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      void load(bookId);
    } else {
      loadSeqRef.current += 1;
      tocSeqRef.current += 1;
      setBook(null);
      setChapters([]);
      setTocItems([]);
      setActiveSectionTab('main');
      setTabAnim('');
      keepCompactAtTopRef.current = false;
      initialTabAppliedForBookRef.current = null;
    }
    return () => {
      loadSeqRef.current += 1;
    };
  }, [bookId, load, setCompactState]);

  // Silent refresh when progress/status changes while returning from reader.
  useEffect(() => {
    if (lastDetailRefreshRef.current === refreshTick) return;
    lastDetailRefreshRef.current = refreshTick;
    if (!bookId) return;
    if (hasOverlayAbove) {
      pendingDetailRefreshRef.current = true;
      return;
    }
    pendingDetailRefreshRef.current = false;
    void load(bookId, true);
  }, [bookId, refreshTick, hasOverlayAbove, load]);

  useEffect(() => {
    if (hasOverlayAbove || !pendingDetailRefreshRef.current || !bookId) return;
    pendingDetailRefreshRef.current = false;
    void load(bookId, true);
  }, [bookId, hasOverlayAbove, load]);

  // Load embedded TOC for single-file EPUB/TXT books.
  useEffect(() => {
    const seq = ++tocSeqRef.current;
    setTocItems([]);
    setTocQuery('');
    if (!book || bookId !== book.id) return;
    if ((book.format !== 'epub' && book.format !== 'txt') || chapters.length !== 1) return;
    let cancelled = false;
    setTocLoading(true);
    void api
      .ebookToc(book.id)
      .then(res => {
        if (cancelled || seq !== tocSeqRef.current) return;
        const next = res.toc || [];
        setTocItems(Array.isArray(next) ? next : []);
      })
      .catch(() => {
        if (cancelled || seq !== tocSeqRef.current) return;
        setTocItems([]);
      })
      .finally(() => {
        if (seq === tocSeqRef.current) setTocLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [book, bookId, chapters.length]);

  // Escape key closes inline editor first, or returns to library
  useEffect(() => {
    if (!bookId || hasOverlayAbove || collectOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editing) {
        void confirmDiscardEditing(() => setEditing(false));
      }
      else onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bookId, hasOverlayAbove, editing, collectOpen, confirmDiscardEditing]);

  const handleBodyScroll = () => {
    if (compactRafRef.current) return;
    compactRafRef.current = requestAnimationFrame(() => {
      compactRafRef.current = 0;
      const el = scrollRef.current;
      if (!el || window.innerWidth > 900 || editing) {
        if (compactRef.current) setCompactState(false);
        keepCompactAtTopRef.current = false;
        return;
      }
      const y = el.scrollTop;
      const prevY = lastScrollTopRef.current;
      lastScrollTopRef.current = y;

      // Once user genuinely scrolls down into the switched tab, re-enable scroll-to-top expand
      if (y > 28 && keepCompactAtTopRef.current) {
        keepCompactAtTopRef.current = false;
      }

      const now = Date.now();
      if (now < compactLockRef.current) return;
      const hasOverflow = el.scrollHeight - el.clientHeight > 72;
      if (y > 32 && hasOverflow && !compactRef.current) {
        setCompactState(true);
        compactLockRef.current = now + 360;
      } else if (y <= 2 && compactRef.current && !keepCompactAtTopRef.current && y < prevY) {
        setCompactState(false);
        compactLockRef.current = now + 360;
      }
    });
  };

  const selectSectionTab = useCallback(
    (next: 'main' | 'bonus', dir: -1 | 0 | 1 = 0) => {
      if (next === activeSectionTab) return;
      compactLockRef.current = Date.now() + 450;
      keepCompactAtTopRef.current = compactRef.current;
      lastScrollTopRef.current = 0;
      setActiveSectionTab(next);
      setTabAnim(dir > 0 ? 'ef-anim-slide-right' : dir < 0 ? 'ef-anim-slide-left' : '');
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    },
    [activeSectionTab],
  );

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

  const startReadingByChapter = (ch: ChapterItem, pageIdx = 0) => {
    const idx = chapters.findIndex(item => item.id === ch.id);
    startReading(idx >= 0 ? idx : 0, pageIdx);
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

  const mainChapters = useMemo(
    () => chapters.filter(c => c.section !== 'bonus'),
    [chapters],
  );
  const bonusChapters = useMemo(
    () => chapters.filter(c => c.section === 'bonus'),
    [chapters],
  );
  const hasBonusTabs = Boolean(
    book &&
      book.format === 'epub' &&
      book.is_multi_volume &&
      mainChapters.length > 0 &&
      bonusChapters.length > 0,
  );
  const activeSectionChapters = hasBonusTabs
    ? activeSectionTab === 'bonus'
      ? bonusChapters
      : mainChapters
    : chapters;

  const isSingleFileEbook =
    Boolean(book) &&
    (book?.format === 'epub' || book?.format === 'txt') &&
    chapters.length === 1;
  const useEmbeddedToc = isSingleFileEbook && tocItems.length > 0;
  const longTocCount = useEmbeddedToc ? tocItems.length : activeSectionChapters.length;
  const showTocTools = longTocCount > 12;
  const tocFilter = tocQuery.trim().toLowerCase();
  const isMultiVolume = Boolean(book?.is_multi_volume);
  const lastReadVolumeId = book?.progress?.chapter_id ?? -1;
  const lastReadVolume =
    isMultiVolume && lastReadVolumeId >= 0 ? chapters.find(c => c.id === lastReadVolumeId) : null;
  const lastReadTab: 'main' | 'bonus' =
    hasBonusTabs && lastReadVolume?.section === 'bonus' ? 'bonus' : 'main';
  const lastReadTabChapters = hasBonusTabs
    ? lastReadTab === 'bonus'
      ? bonusChapters
      : mainChapters
    : chapters;
  const lastReadChapterIndex = useEmbeddedToc
    ? book?.progress?.chapter_index ?? -1
    : isMultiVolume
      ? lastReadTabChapters.findIndex(c => c.id === lastReadVolumeId)
      : book?.progress?.chapter_index ?? -1;

  const chapterList = useMemo(() => {
    if (useEmbeddedToc) {
      const rows = tocItems.map(item => ({ index: item.index, title: item.title }));
      const filtered = tocFilter
        ? rows.filter(
            item =>
              String(item.index + 1).includes(tocFilter) ||
              (item.title || '').toLowerCase().includes(tocFilter),
          )
        : rows;
      return tocOrder === 'desc' ? filtered.slice().reverse() : filtered;
    }
    const rows = activeSectionChapters.map((ch, idx) => ({
      index: idx,
      title: ch.title,
      chapter: ch,
    }));
    const filtered = tocFilter
      ? rows.filter(
          row =>
            String(row.index + 1).includes(tocFilter) ||
            (row.title || '').toLowerCase().includes(tocFilter),
        )
      : rows;
    return tocOrder === 'desc' ? filtered.slice().reverse() : filtered;
  }, [useEmbeddedToc, tocItems, activeSectionChapters, tocFilter, tocOrder]);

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

  const refreshBookCover = async (current: BookItem) => {
    const res = await api.bookDetail(current.id);
    setBook(prev => {
      if (!prev || prev.id !== res.book.id) return prev;
      return {
        ...prev,
        cover_url: res.book.cover_url,
        updated_at: res.book.updated_at,
      };
    });
    setCoverErr(false);
    onChanged();
  };

  const handleCoverFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    e.target.value = '';
    if (!file || !book || coverUploading) return;
    setCoverActionError('');
    const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    if (!allowedTypes.has(file.type)) {
      setCoverActionError('仅支持 JPG、PNG、WebP 或 GIF 图片。');
      return;
    }
    if (file.size <= 0 || file.size > MAX_COVER_BYTES) {
      setCoverActionError('封面图片不能超过 10 MB。');
      return;
    }
    setCoverUploading(true);
    try {
      await api.uploadBookCover(book.id, file);
      await refreshBookCover(book);
      toast('封面已更新');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCoverActionError(message);
      toast(message);
    } finally {
      setCoverUploading(false);
    }
  };

  const handleResetCover = async () => {
    if (!book || coverUploading) return;
    const ok = await confirm({
      title: '恢复默认封面？',
      message: '当前自定义封面将被移除，并恢复为自动提取的默认封面。',
      confirmLabel: '恢复默认',
      cancelLabel: '取消',
      danger: true,
    });
    if (!ok) return;
    setCoverActionError('');
    setCoverUploading(true);
    try {
      await api.resetBookCover(book.id);
      await refreshBookCover(book);
      toast('已恢复默认封面');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCoverActionError(message);
      toast(message);
    } finally {
      setCoverUploading(false);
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

  const toggleEditMode = async () => {
    if (editing) {
      void confirmDiscardEditing(() => setEditing(false));
      return;
    }
    if (book) hydrateEditForm(book);
    setCompactState(false);
    setEditing(true);
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="ef-anim-page fixed inset-0 z-[150] w-screen h-[100dvh] bg-[var(--bg)] flex flex-col overflow-hidden"
    >
      {/* Tactical Single-Line Topbar (aligned with VOICE HUB WorkDetailPage) */}
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-2 sm:px-4 sm:py-2.5 bg-[var(--panel-head-bg)] text-[var(--panel-head-fg)] border-b border-[var(--panel-head-border)] border-t-[3px] border-t-[#f3c704] flex-nowrap"
        style={{ paddingTop: 'calc(8px + env(safe-area-inset-top))' }}
      >
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 overflow-hidden flex-nowrap">
          <Button
            variant="topbar"
            onClick={() => {
              if (editing) {
                void confirmDiscardEditing(() => {
                  setEditing(false);
                  onClose();
                });
              } else {
                onClose();
              }
            }}
            className="!px-2.5 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
          >
            ← 返回<span className="hidden sm:inline">馆藏</span>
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
              onClick={() => void toggleEditMode()}
              className="!px-2 sm:!px-3 !py-1 !text-[11.5px] sm:!text-[12px]"
            >
              {editing ? '关闭编辑' : '✎ 编辑信息'}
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
              keepCompactAtTopRef.current = false;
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
                      {book.description || '暂无简介信息，管理员可点击右上角「编辑信息」手动补全。'}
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
                      {book.format !== 'dir' && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            window.location.href = `/api/library/books/${book.id}/download`;
                          }}
                        >
                          下载
                        </Button>
                      )}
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
                    { value: '', label: '未指定 / 清空' },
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
            <div className="flex flex-col gap-1.5 min-w-0">
              <label className="text-[11px] font-bold text-[var(--text-2)] flex items-center gap-2 flex-wrap">
                <span>作品简介</span>
                <span className="px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-bold bg-[var(--surface-3)] text-[var(--text-3)] border border-[var(--border-strong)]">可选</span>
              </label>
              <textarea
                value={editDesc}
                onChange={e => setEditDesc(e.target.value)}
                rows={4}
                className="w-full min-w-0 px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] leading-relaxed outline-none transition-colors resize-y focus:border-[var(--accent-ui)] focus:bg-[var(--surface)]"
              />
            </div>
            <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border)]">
              <label className="text-[12.5px] font-bold text-[var(--text)]">封面管理</label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={coverInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  className="hidden"
                  disabled={coverUploading}
                  onChange={e => void handleCoverFile(e)}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={coverUploading}
                  onClick={() => coverInputRef.current?.click()}
                  className="min-h-[42px] sm:min-h-0"
                >
                  {coverUploading ? '处理中...' : '上传封面'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={coverUploading}
                  onClick={() => void handleResetCover()}
                  className="min-h-[42px] sm:min-h-0"
                >
                  恢复默认封面
                </Button>
                <span className="ef-mono text-[10.5px] text-[var(--text-3)]">
                  JPG / PNG / WebP / GIF · 最大 10 MB
                </span>
              </div>
              {coverActionError && (
                <div role="alert" className="text-[11.5px] text-[var(--danger)] break-words">
                  {coverActionError}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--border)]">
              <Button
                variant="outline"
                size="md"
                onClick={() => {
                  void confirmDiscardEditing(() => setEditing(false));
                }}
              >
                取消
              </Button>
              <Button type="submit" variant="accent" size="md" disabled={saving}>
                {saving ? '保存中...' : 'APPLY // 保存'}
              </Button>
            </div>
          </form>
        )}

        {hasBonusTabs && (
          <div className="ef-hide-sb flex gap-1 overflow-x-auto border-t border-[var(--border)] pt-1 mt-2">
            {(
              [
                { id: 'main' as const, label: '正篇', count: mainChapters.length },
                { id: 'bonus' as const, label: '特典', count: bonusChapters.length },
              ] as const
            ).map(t => {
              const active = activeSectionTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => selectSectionTab(t.id, 0)}
                  className={`ef-pressable px-4 py-2 text-[13px] font-extrabold bg-transparent border-0 border-b-[3px] whitespace-nowrap cursor-pointer ${
                    active
                      ? 'text-[var(--text)] border-b-[var(--accent-ui)]'
                      : 'text-[var(--text-2)] border-b-transparent hover:text-[var(--text)]'
                  }`}
                >
                  {t.label}{' '}
                  <span
                    className={`ef-mono text-[11px] ml-1 px-1.5 py-[1px] ${
                      active
                        ? 'ef-active-accent bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                        : 'bg-[var(--surface-2)] text-[var(--text-2)]'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Independent Scrollable Chapters / Volumes Body (flush-left single-column list matching VOICE HUB TracksTab) */}
      <div
        ref={scrollRef}
        onScroll={handleBodyScroll}
        onTouchStart={e => {
          if (e.touches.length !== 1) {
            swipeRef.current.valid = false;
            return;
          }
          const x = e.touches[0].clientX;
          // Ignore 28px screen edge zones so OS swipe-back is never affected
          if (x < 28 || x > window.innerWidth - 28) {
            swipeRef.current.valid = false;
            return;
          }
          swipeRef.current = { x, y: e.touches[0].clientY, valid: true };
        }}
        onTouchEnd={e => {
          if (!swipeRef.current.valid || e.changedTouches.length !== 1) return;
          swipeRef.current.valid = false;
          const dx = e.changedTouches[0].clientX - swipeRef.current.x;
          const dyRaw = e.changedTouches[0].clientY - swipeRef.current.y;
          const dy = Math.abs(dyRaw);
          if (hasBonusTabs && Math.abs(dx) >= 58 && Math.abs(dx) >= dy * 1.5) {
            if (dx < 0 && activeSectionTab === 'main') {
              selectSectionTab('bonus', 1);
            } else if (dx > 0 && activeSectionTab === 'bonus') {
              selectSectionTab('main', -1);
            }
            return;
          }
          // Allow downward pull at top of a short tab to expand a compacted mobile header
          if (
            window.innerWidth <= 900 &&
            compactRef.current &&
            (scrollRef.current?.scrollTop ?? 0) <= 2 &&
            dyRaw > 44 &&
            dyRaw > Math.abs(dx) * 1.4
          ) {
            keepCompactAtTopRef.current = false;
            setCompactState(false);
            compactLockRef.current = Date.now() + 360;
          }
        }}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3 pt-3 pb-[calc(64px+env(safe-area-inset-bottom))] sm:px-[22px] sm:pt-4"
      >
        {loading && !book ? (
          <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
            正在加载书籍档案...
          </div>
        ) : book ? (
          <div
            key={hasBonusTabs ? activeSectionTab : 'all'}
            className={`${tabAnim || 'ef-anim-page'} w-full flex flex-col gap-2.5`}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap border-b border-[var(--border)] pb-2">
              <span className="ef-mono text-[11.5px] font-extrabold tracking-[0.08em] text-[var(--text-2)]">
                {hasBonusTabs
                  ? activeSectionTab === 'bonus'
                    ? `BONUS // 特典收录 (${bonusChapters.length})`
                    : `MAIN // 正篇分卷 (${mainChapters.length})`
                  : `CHAPTERS // 目录与分卷 (${useEmbeddedToc ? tocItems.length : chapters.length})`}
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                {book.progress && (
                  <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">
                    上次读至：{book.progress.chapter_title || `第 ${book.progress.chapter_index + 1} 节`}
                    {(book.progress.page_index || 0) > 0 ? ` · P${book.progress.page_index + 1}` : ''}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setTocOrder(prev => (prev === 'asc' ? 'desc' : 'asc'))}
                >
                  {tocOrder === 'asc' ? '正序' : '倒序'}
                </Button>
              </div>
            </div>

            {showTocTools && (
              <div className="flex items-center gap-2 flex-wrap">
                <SearchBar
                  value={tocQuery}
                  onChange={setTocQuery}
                  onClear={() => setTocQuery('')}
                  placeholder="过滤章节标题或序号..."
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={lastReadChapterIndex < 0}
                  onClick={() => {
                    setTocQuery('');
                    setTocOrder('asc');
                    if (hasBonusTabs && lastReadTab !== activeSectionTab) {
                      selectSectionTab(lastReadTab, 0);
                    }
                    window.setTimeout(() => {
                      const container = scrollRef.current;
                      const el = document.getElementById(`detail-chapter-${lastReadChapterIndex}`);
                      if (container && el) {
                        const cRect = container.getBoundingClientRect();
                        const eRect = el.getBoundingClientRect();
                        const target =
                          container.scrollTop +
                          (eRect.top - cRect.top) -
                          (container.clientHeight - eRect.height) / 2;
                        container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
                      }
                    }, 0);
                  }}
                >
                  定位上次阅读
                </Button>
              </div>
            )}

            {activeSectionChapters.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                未检测到可阅读章节。
              </div>
            ) : isSingleFileEbook && tocLoading && !useEmbeddedToc ? (
              <div className="py-10 text-center ef-mono text-[11.5px] text-[var(--text-3)]">
                正在解析书内目录...
              </div>
            ) : chapterList.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">
                没有匹配的章节。
              </div>
            ) : useEmbeddedToc ? (
              <div className="flex flex-col gap-1.5">
                {chapterList.map(row => {
                  const item = row as { index: number; title: string };
                  const isLast = lastReadChapterIndex === item.index;
                  return (
                    <div
                      key={`toc-${item.index}`}
                      id={`detail-chapter-${item.index}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => startReading(item.index, 0)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          startReading(item.index, 0);
                        }
                      }}
                      className={`ef-pressable flex items-center gap-2.5 px-3 py-2 min-h-[42px] sm:min-h-0 border cursor-pointer min-w-0 transition-colors ${
                        isLast
                          ? 'border-[var(--accent-ui)] border-l-[3px] bg-[var(--accent-dim)]'
                          : 'bg-[var(--surface)] border-[var(--border)] hover:border-[var(--accent-ui)] hover:bg-[var(--surface-2)]'
                      }`}
                    >
                      <span className="ef-mono text-[11.5px] text-[var(--text-3)] w-6 shrink-0">
                        {String(item.index + 1).padStart(2, '0')}
                      </span>
                      <span className="flex-1 min-w-0 text-[13px] font-semibold text-[var(--text)] break-words">
                        {item.title || `章节 ${item.index + 1}`}
                      </span>
                      {isLast && (
                        <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] shrink-0">
                          上次读
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {chapterList.map(row => {
                  const item = row as { index: number; title: string; chapter: ChapterItem };
                  const ch = item.chapter;
                  const idx = item.index;
                  const isLast =
                    book.progress &&
                    (book.progress.chapter_id === ch.id ||
                      ((book.format === 'epub' || book.format === 'txt') &&
                        !book.is_multi_volume &&
                        book.progress.chapter_index === idx));
                  return (
                    <div
                      key={ch.id}
                      id={`detail-chapter-${idx}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (isSingleFileEbook) resumeReading();
                        else startReadingByChapter(ch, isLast ? book.progress?.page_index || 0 : 0);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (isSingleFileEbook) resumeReading();
                          else startReadingByChapter(ch, isLast ? book.progress?.page_index || 0 : 0);
                        }
                      }}
                      className={`ef-pressable flex items-center gap-2.5 px-3 py-2 min-h-[42px] sm:min-h-0 border cursor-pointer min-w-0 transition-colors ${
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
                      {isLast && (
                        <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] shrink-0">
                          上次读
                        </span>
                      )}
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
