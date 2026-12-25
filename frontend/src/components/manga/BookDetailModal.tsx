import { useEffect, useState } from 'react';
import {
  api,
  formatBytes,
  type BookItem,
  type ChapterItem,
  type ReaderSession,
} from '../../api/client';
import { Button, Dropdown, Field, Modal, useDialog, useToast } from '../endfield';

interface BookDetailModalProps {
  bookId: number | null;
  isAdmin: boolean;
  onClose: () => void;
  onOpenReader: (session: ReaderSession) => void;
  onChanged: () => void;
}

export function BookDetailModal({
  bookId,
  isAdmin,
  onClose,
  onOpenReader,
  onChanged,
}: BookDetailModalProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [loading, setLoading] = useState(false);
  const [book, setBook] = useState<BookItem | null>(null);
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [editing, setEditing] = useState(false);

  // Metadata edit form
  const [editTitle, setEditTitle] = useState('');
  const [editAuthor, setEditAuthor] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editCollection, setEditCollection] = useState('');
  const [editRegion, setEditRegion] = useState('');
  const [editTags, setEditTags] = useState('');
  const [editRating, setEditRating] = useState<'all' | 'r15' | 'r18'>('all');
  const [editDesc, setEditDesc] = useState('');
  const [saving, setSaving] = useState(false);

  const load = async (id: number) => {
    setLoading(true);
    try {
      const res = await api.bookDetail(id);
      setBook(res.book);
      setChapters(res.chapters);
      setEditTitle(res.book.title);
      setEditAuthor(res.book.author || '');
      setEditCategory(res.book.category || '');
      setEditCollection(res.book.collection || '');
      setEditRegion(res.book.region || '');
      setEditTags((res.book.tags || []).join(', '));
      setEditRating(res.book.rating_age || 'all');
      setEditDesc(res.book.description || '');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      onClose();
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (bookId) {
      setEditing(false);
      void load(bookId);
    } else {
      setBook(null);
      setChapters([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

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

  const saveMeta = async () => {
    if (!book) return;
    setSaving(true);
    try {
      await api.updateBookMeta(book.id, {
        title: editTitle,
        author: editAuthor,
        category: editCategory,
        collection: editCollection,
        region: editRegion,
        tags: editTags,
        rating_age: editRating,
        description: editDesc,
      });
      toast('元数据已保存并锁定手动覆写');
      setEditing(false);
      await load(book.id);
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const removeBook = async () => {
    if (!book) return;
    const ok = await confirm({
      title: '移出本地书库索引',
      message: `确认从数据库索引中移除《${book.title}》？仅移除记录，不会删除磁盘源文件。`,
      confirmLabel: '确认移除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteBook(book.id);
      toast('已从书库索引移除');
      onChanged();
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Modal
      open={bookId !== null}
      onClose={onClose}
      kicker={book ? `${book.kind.toUpperCase()} // ${book.format.toUpperCase()} ARCHIVE` : 'BOOK DETAIL'}
      title={book?.title || '加载中...'}
      sub={book?.root_path}
      size="lg"
      footer={
        book ? (
          <div className="flex items-center justify-between gap-2 w-full flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <Button variant="accent" onClick={resumeReading}>
                {book.progress ? '继续阅读' : '开始阅读'}
              </Button>
              <Button variant="outline" onClick={toggleShelf}>
                {book.in_shelf ? '★ 已在书架' : '+ 加入书架'}
              </Button>
            </div>
            {isAdmin && (
              <div className="flex items-center gap-2">
                <Button variant="default" size="sm" onClick={() => setEditing(v => !v)}>
                  {editing ? '取消编辑' : '编辑元数据'}
                </Button>
                <Button variant="danger" size="sm" onClick={removeBook}>
                  移出索引
                </Button>
              </div>
            )}
          </div>
        ) : undefined
      }
    >
      {loading || !book ? (
        <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING ARCHIVE METADATA...</div>
      ) : editing ? (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="作品标题" value={editTitle} onChange={e => setEditTitle(e.target.value)} />
            <Field label="作者" value={editAuthor} onChange={e => setEditAuthor(e.target.value)} />
            <Field label="分类（如：政经文史 / 单行本 / 同人志）" value={editCategory} onChange={e => setEditCategory(e.target.value)} />
            <Field label="合集（如：KAKAO / #MISC）" value={editCollection} onChange={e => setEditCollection(e.target.value)} />
            <Field label="地区 / 出版方" value={editRegion} onChange={e => setEditRegion(e.target.value)} placeholder="日本 / 欧美 / 国漫 / 出版社" />
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">分级标签</label>
              <Dropdown
                value={editRating}
                onChange={v => setEditRating(v as 'all' | 'r15' | 'r18')}
                options={[
                  { value: 'all', label: '全年龄 (ALL)' },
                  { value: 'r15', label: 'R-15 分级' },
                  { value: 'r18', label: '成人分级 (R-18)' },
                ]}
              />
            </div>
          </div>
          <Field label="标签（逗号分隔）" value={editTags} onChange={e => setEditTags(e.target.value)} placeholder="科幻, 热血, 轻小说" />
          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-bold text-[var(--text)]">简介</label>
            <textarea
              value={editDesc}
              onChange={e => setEditDesc(e.target.value)}
              rows={4}
              className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setEditing(false)}>取消</Button>
            <Button variant="accent" disabled={saving} onClick={saveMeta}>
              {saving ? '保存中...' : '保存元数据'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="w-[140px] sm:w-[164px] shrink-0 aspect-[2/3] bg-[var(--surface-3)] border border-[var(--border-strong)] overflow-hidden self-center sm:self-start">
              <img src={book.cover_url} alt={book.title} className="w-full h-full object-cover" />
            </div>
            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="ef-mono text-[11px] font-extrabold px-2 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                  {book.format.toUpperCase()}
                </span>
                <span className="ef-mono text-[11px] font-bold px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text)]">
                  {book.kind === 'ebook' ? '电子书' : '漫画'}
                </span>
                <span
                  className={`ef-mono text-[11px] font-bold px-2 py-0.5 border ${
                    book.rating_age === 'r18'
                      ? 'bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                      : book.rating_age === 'r15'
                        ? 'bg-[rgba(255,184,0,0.16)] border-[var(--warn)] text-[var(--warn)]'
                        : 'bg-[var(--ok-bg)] border-[var(--ok)] text-[var(--ok)]'
                  }`}
                >
                  {book.rating_age === 'r18' ? 'R-18' : book.rating_age === 'r15' ? 'R-15' : '全年龄'}
                </span>
                {book.library_name && (
                  <span className="ef-mono text-[11px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]">
                    {book.library_name}
                  </span>
                )}
                {book.category && (
                  <span className="ef-mono text-[11px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text)] font-bold">
                    {book.category}
                  </span>
                )}
                {book.collection && (
                  <span className="ef-mono text-[11px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--accent-ui)] text-[var(--accent-ui)] font-bold">
                    合集：{book.collection}
                  </span>
                )}
                {book.publish_date && (
                  <span className="ef-mono text-[11px] px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)]">
                    {book.publish_date}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 ef-mono text-[11.5px] bg-[var(--surface)] border border-[var(--border)] p-2.5">
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">AUTHOR</div>
                  <div className="font-bold text-[var(--text)] truncate">{book.author || '未知'}</div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">CHAPTERS</div>
                  <div className="font-bold text-[var(--text)]">{book.chapter_count}</div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">PAGES</div>
                  <div className="font-bold text-[var(--text)]">{book.page_count}</div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">SIZE</div>
                  <div className="font-bold text-[var(--text)]">{formatBytes(book.size_bytes)}</div>
                </div>
              </div>
              {book.tags && book.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {book.tags.map(t => (
                    <span
                      key={t}
                      className="ef-mono text-[11px] px-2 py-0.5 bg-[var(--surface)] border border-[var(--border-strong)] text-[var(--text-2)]"
                    >
                      #{t}
                    </span>
                  ))}
                </div>
              )}
              <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed whitespace-pre-wrap">
                {book.description || '暂无简介，管理员可点击下方「编辑元数据」补充。'}
              </p>
            </div>
          </div>

          {/* Chapter / Volume List */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[var(--text-3)]">
                CHAPTERS // 目录列表 ({chapters.length})
              </span>
              {book.progress && (
                <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">
                  上次读至：{book.progress.chapter_title || `第 ${book.progress.chapter_index + 1} 节`} · 第 {book.progress.page_index + 1} 页
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[260px] overflow-y-auto pr-1">
              {chapters.map((ch, idx) => {
                const isLast =
                  book.progress &&
                  (book.progress.chapter_id === ch.id ||
                    ((book.format === 'epub' || book.format === 'txt') && book.progress.chapter_index === idx));
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => startReading(idx, isLast ? book.progress?.page_index || 0 : 0)}
                    className={`flex items-center justify-between gap-2 px-3 py-2 border text-left cursor-pointer transition-colors ${
                      isLast
                        ? 'bg-[var(--surface-2)] border-[var(--accent-ui)] text-[var(--text)]'
                        : 'bg-[var(--surface)] border-[var(--border)] text-[var(--text)] hover:border-[var(--accent-ui)] hover:bg-[var(--surface-2)]'
                    }`}
                  >
                    <span className="text-[12.5px] font-bold truncate">
                      <span className="ef-mono text-[11px] text-[var(--text-3)] mr-2">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      {ch.title}
                    </span>
                    <span className="ef-mono text-[10.5px] text-[var(--text-3)] shrink-0">
                      {ch.format === 'epub' || ch.format === 'txt'
                        ? ch.format.toUpperCase()
                        : `${ch.page_count}P${ch.is_solid ? ' · SOLID' : ''}`}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
