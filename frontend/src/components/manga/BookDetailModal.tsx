import { useEffect, useState } from 'react';
import {
  api,
  formatBytes,
  type BookItem,
  type ChapterItem,
  type ReaderSession,
  type ScrapeCandidate,
} from '../../api/client';
import { Button, Dropdown, Field, Modal, useToast } from '../endfield';

interface BookDetailModalProps {
  bookId: number | null;
  isAdmin: boolean;
  onClose: () => void;
  onOpenReader: (session: ReaderSession) => void;
  onChanged: () => void;
  onBookLoaded?: (title: string) => void;
}

export function BookDetailModal({
  bookId,
  isAdmin,
  onClose,
  onOpenReader,
  onChanged,
  onBookLoaded,
}: BookDetailModalProps) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(false);
  const [book, setBook] = useState<BookItem | null>(null);
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [mode, setMode] = useState<'view' | 'edit' | 'scrape'>('view');

  // Metadata edit form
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

  const load = async (id: number) => {
    setLoading(true);
    try {
      const res = await api.bookDetail(id);
      setBook(res.book);
      setChapters(res.chapters);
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
      onClose();
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (bookId) {
      setMode('view');
      setCandidates([]);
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
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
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

  const fmtBadge = book ? (book.format_badge || book.format.toUpperCase()) : 'ARCHIVE';

  return (
    <Modal
      open={bookId !== null}
      onClose={onClose}
      kicker={book ? `${book.kind === 'ebook' ? 'DOCUMENT' : 'MANGA'} // ${fmtBadge}` : 'DETAIL'}
      title={book?.title || '加载中...'}
      size="lg"
      dismissOnBackdrop={mode === 'view'}
      headRight={
        book && isAdmin ? (
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant={mode === 'scrape' ? 'accent' : 'outline'}
              disabled={scraping}
              onClick={() => {
                if (mode === 'scrape') {
                  setMode('view');
                } else {
                  setMode('scrape');
                  if (candidates.length === 0) void runSearchCandidates(book.title);
                }
              }}
            >
              在线刮削
            </Button>
            <Button
              size="sm"
              variant={mode === 'edit' ? 'accent' : 'outline'}
              onClick={() => setMode(m => (m === 'edit' ? 'view' : 'edit'))}
            >
              {mode === 'edit' ? '返回详情' : '编辑元数据'}
            </Button>
          </div>
        ) : undefined
      }
    >
      {loading || !book ? (
        <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">LOADING ARCHIVE METADATA...</div>
      ) : mode === 'edit' ? (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="作品标题" value={editTitle} onChange={e => setEditTitle(e.target.value)} />
            <Field label="作者" value={editAuthor} onChange={e => setEditAuthor(e.target.value)} />
            <Field
              label={book.kind === 'manga' ? '漫画类型' : '文书分类'}
              value={editCategory}
              onChange={e => setEditCategory(e.target.value)}
            />
            <Field label="出版社 / 发行方" value={editPublisher} onChange={e => setEditPublisher(e.target.value)} />
            <Field label="出版日期" value={editPublishDate} onChange={e => setEditPublishDate(e.target.value)} hint="格式 YYYY-MM-DD 或 YYYY。" />
            <Field label="ISBN" value={editIsbn} onChange={e => setEditIsbn(e.target.value)} />
            <div className="flex flex-col gap-1.5">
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
            <div className="flex flex-col gap-1.5">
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
          <Field label="标签（逗号分隔）" value={editTags} onChange={e => setEditTags(e.target.value)} />
          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-bold text-[var(--text)]">作品简介</label>
            <textarea
              value={editDesc}
              onChange={e => setEditDesc(e.target.value)}
              rows={5}
              className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--border)]">
            <Button variant="outline" onClick={() => setMode('view')}>
              取消
            </Button>
            <Button variant="accent" disabled={saving} onClick={saveMeta}>
              {saving ? '保存中...' : '保存元数据'}
            </Button>
          </div>
        </div>
      ) : mode === 'scrape' ? (
        <div className="flex flex-col gap-3.5">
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
                className="flex-1 min-w-0 px-3 py-1.5 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
              />
              <Button type="submit" size="sm" variant="outline" disabled={scraping}>
                {scraping ? '检索中...' : '手动检索'}
              </Button>
            </form>
            <Button size="sm" variant="accent" disabled={scraping} onClick={() => void runAutoScrape()}>
              ▶ 智能自动匹配
            </Button>
          </div>
          <div className="ef-mono text-[11px] text-[var(--text-3)]">
            SOURCES // 豆瓣读书 · BANGUMI · OPENBD · OPEN LIBRARY（按作品语种自动路由）
          </div>
          {candidates.length === 0 ? (
            <div className="py-10 text-center text-[13px] text-[var(--text-2)] bg-[var(--surface)] border border-dashed border-[var(--border-strong)]">
              {scraping ? '正在检索在线书目库...' : '输入书名或 ISBN 检索候选条目，选中后将自动拉取完整简介、出版社与标签。'}
            </div>
          ) : (
            <div className="flex flex-col gap-2 max-h-[380px] overflow-y-auto pr-1">
              {candidates.map((c, idx) => (
                <div
                  key={`${c.source}-${c.provider_id}-${idx}`}
                  className="p-3 bg-[var(--surface)] border border-[var(--border-strong)] flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 flex flex-col gap-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                        {c.source.toUpperCase()}
                      </span>
                      <span className="text-[13.5px] font-extrabold text-[var(--text)]">{c.title}</span>
                      {c.publish_date && (
                        <span className="ef-mono text-[11px] text-[var(--text-3)]">{c.publish_date}</span>
                      )}
                      {c.community_rating ? (
                        <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">★ {c.community_rating}</span>
                      ) : null}
                    </div>
                    {c.author && <div className="text-[12px] text-[var(--text-2)]">作者：{c.author}</div>}
                    {c.description && (
                      <div className="text-[12px] text-[var(--text-3)] line-clamp-2 leading-relaxed">
                        {c.description}
                      </div>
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
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="w-[144px] sm:w-[172px] shrink-0 aspect-[2/3] bg-[var(--surface-3)] border border-[var(--border-strong)] overflow-hidden self-center sm:self-start">
              <img src={book.cover_url} alt={book.title} className="w-full h-full object-cover" />
            </div>
            <div className="flex-1 min-w-0 flex flex-col gap-2.5">
              {/* Metadata badges */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="ef-mono text-[10.5px] font-extrabold px-2 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">
                  {fmtBadge}
                </span>
                <span className="ef-mono text-[10.5px] font-bold px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border-strong)] text-[var(--text)]">
                  {book.kind === 'ebook' ? '文书' : '漫画'}
                </span>
                {book.category && (
                  <span className="ef-mono text-[10.5px] font-bold px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text)]">
                    {book.category}
                  </span>
                )}
                {book.lang && (
                  <span className="ef-mono text-[10.5px] font-bold px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]">
                    {book.lang.toUpperCase()}
                  </span>
                )}
                <span
                  className={`ef-mono text-[10.5px] font-bold px-2 py-0.5 border ${
                    book.rating_age === 'r18'
                      ? 'bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                      : book.rating_age === 'r15'
                        ? 'bg-[rgba(255,184,0,0.16)] border-[var(--warn)] text-[var(--warn)]'
                        : 'bg-[var(--ok-bg)] border-[var(--ok)] text-[var(--ok)]'
                  }`}
                >
                  {book.rating_age === 'r18' ? 'R-18' : book.rating_age === 'r15' ? 'R-15' : '全年龄'}
                </span>
                {book.community_rating ? (
                  <span className="ef-mono text-[10.5px] font-bold px-2 py-0.5 bg-[var(--surface-2)] border border-[var(--ok)] text-[var(--ok)]">
                    SCORE {book.community_rating.toFixed(1)}
                  </span>
                ) : null}
                {book.metadata_source && (
                  <span className="ef-mono text-[10px] px-1.5 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)]">
                    SRC: {book.metadata_source.toUpperCase()}
                  </span>
                )}
              </div>

              {/* Structured KPI grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 ef-mono text-[11.5px] bg-[var(--surface)] border border-[var(--border)] p-2.5">
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">AUTHOR</div>
                  <div className="font-bold text-[var(--text)] truncate" title={book.author || ''}>
                    {book.author || '--'}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">DATE</div>
                  <div className="font-bold text-[var(--text)] truncate">{book.publish_date || '--'}</div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">PAGES / VOLS</div>
                  <div className="font-bold text-[var(--text)]">
                    {book.page_count}P · {book.chapter_count}
                  </div>
                </div>
                <div>
                  <div className="text-[var(--text-3)] text-[10px]">SIZE</div>
                  <div className="font-bold text-[var(--text)]">{formatBytes(book.size_bytes)}</div>
                </div>
                {(book.publisher || book.isbn) && (
                  <>
                    <div className="col-span-2">
                      <div className="text-[var(--text-3)] text-[10px]">PUBLISHER</div>
                      <div className="font-bold text-[var(--text)] truncate">{book.publisher || '--'}</div>
                    </div>
                    <div className="col-span-2">
                      <div className="text-[var(--text-3)] text-[10px]">ISBN</div>
                      <div className="font-bold text-[var(--text)] truncate">{book.isbn || '--'}</div>
                    </div>
                  </>
                )}
              </div>

              {book.tags && book.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {book.tags.map(t => (
                    <span
                      key={t}
                      className="ef-mono text-[10.5px] px-2 py-0.5 bg-[var(--surface)] border border-[var(--border)] text-[var(--text-2)]"
                    >
                      #{t}
                    </span>
                  ))}
                </div>
              )}

              {/* Synopsis */}
              <p className="m-0 text-[12.5px] text-[var(--text-2)] leading-relaxed whitespace-pre-wrap">
                {book.description || '暂无简介信息，管理员可点击右上角「在线刮削」或「编辑元数据」补全。'}
              </p>

              {/* Primary Action Buttons placed directly below Synopsis */}
              <div className="flex items-center gap-2.5 flex-wrap pt-1">
                <Button variant="accent" onClick={resumeReading}>
                  {book.progress ? '▶ 继续阅读' : '▶ 开始阅读'}
                </Button>
                <Button variant="outline" onClick={toggleShelf}>
                  {book.in_shelf ? '★ 已在书架' : '+ 加入书架'}
                </Button>
              </div>
            </div>
          </div>

          {/* Chapter / Volume List */}
          <div>
            <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
              <span className="ef-mono text-[11px] font-bold tracking-[0.08em] text-[var(--text-3)]">
                CHAPTERS // 目录与分卷 ({chapters.length})
              </span>
              {book.progress && (
                <span className="ef-mono text-[11px] font-bold text-[var(--ok)]">
                  上次读至：{book.progress.chapter_title || `第 ${book.progress.chapter_index + 1} 节`} · P{book.progress.page_index + 1}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[260px] overflow-y-auto pr-1">
              {chapters.map((ch, idx) => {
                const isLast =
                  book.progress &&
                  (book.progress.chapter_id === ch.id ||
                    ((book.format === 'epub' || book.format === 'txt') && !book.is_multi_volume && book.progress.chapter_index === idx));
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => startReading(idx, isLast ? book.progress?.page_index || 0 : 0)}
                    className={`ef-pressable flex items-center justify-between gap-2 px-3 py-2 border text-left cursor-pointer transition-colors ${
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
                    <span className="ef-mono text-[10.5px] text-[var(--text-3)] shrink-0 tabular-nums">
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
          </div>
        </div>
      )}
    </Modal>
  );
}
