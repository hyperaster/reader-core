import type { BookItem } from '../../api/client';

interface BookCardProps {
  book: BookItem;
  onClick: () => void;
}

export function BookCard({ book, onClick }: BookCardProps) {
  const fmtBadge = (book.format || 'DIR').toUpperCase();
  const isEbook = book.kind === 'ebook';
  const prog = book.progress;
  const pct = prog
    ? prog.status === 'completed'
      ? 100
      : prog.total_pages > 0
        ? Math.min(99, Math.round(((prog.page_index + 1) / prog.total_pages) * 100))
        : Math.round(prog.scroll_pct || 0)
    : 0;

  return (
    <div role="button" tabIndex={0} onClick={onClick} onKeyDown={e => e.key === 'Enter' && onClick()} className="mg-book-card">
      <div className="mg-book-cover">
        <img src={book.cover_url} alt={book.title} loading="lazy" />

        {/* Top-left format & kind badge */}
        <div className="absolute top-2 left-2 flex items-center gap-1">
          <span
            className={`ef-mono text-[10px] font-extrabold px-1.5 py-0.5 border ${
              isEbook
                ? 'bg-[rgba(18,22,28,0.88)] text-[#00ffa2] border-[rgba(0,255,162,0.55)]'
                : 'bg-[rgba(18,22,28,0.88)] text-[#f3c704] border-[rgba(243,199,4,0.55)]'
            }`}
          >
            {fmtBadge}
          </span>
          {book.rating_age === 'r18' && (
            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(255,71,105,0.9)] text-white border border-[#ff4769]">
              R-18
            </span>
          )}
          {book.rating_age === 'r15' && (
            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(255,184,0,0.92)] text-[#181a1f] border border-[#ffb800]">
              R-15
            </span>
          )}
        </div>

        {/* Top-right chapter / volume / page count */}
        <div className="absolute top-2 right-2 ef-mono text-[10px] font-bold px-1.5 py-0.5 bg-[rgba(18,20,25,0.86)] text-white/90 border border-white/15">
          {isEbook
            ? book.is_multi_volume
              ? `${book.chapter_count} 卷`
              : book.format === 'pdf'
                ? `${book.page_count} 页`
                : `${book.chapter_count} 章`
            : book.chapter_count > 1
              ? `${book.chapter_count} 话`
              : `${book.page_count} 页`}
        </div>

        {/* Bottom reading progress bar */}
        {pct > 0 && (
          <div className="absolute left-0 right-0 bottom-0 h-[4px] bg-[rgba(0,0,0,0.65)]">
            <div
              className={`h-full ${pct >= 100 ? 'bg-[var(--ok)]' : 'bg-[var(--accent-ui)]'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
      </div>

      <div className="p-2.5 flex flex-col gap-1 flex-1 min-w-0">
        <div className="text-[13px] font-extrabold text-[var(--text)] leading-snug line-clamp-2" title={book.title}>
          {book.title}
        </div>
        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-2)] min-w-0">
          <span className="truncate">{book.author || (isEbook ? '电子书' : '本地漫画')}</span>
          {prog && (
            <span className="ef-mono text-[10px] font-bold text-[var(--ok)] shrink-0">
              {prog.status === 'completed' ? '已读完' : `${pct}%`}
            </span>
          )}
        </div>
        {(book.category || book.collection || book.region || (book.tags && book.tags.length > 0)) && (
          <div className="flex flex-wrap gap-1 mt-0.5">
            {book.category && (
              <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)] truncate max-w-[90px]">
                {book.category}
              </span>
            )}
            {book.collection && (
              <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--accent-ui)] truncate max-w-[90px]">
                {book.collection}
              </span>
            )}
            {!book.category && book.region && (
              <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)]">
                {book.region}
              </span>
            )}
            {(book.tags || [])
              .filter(t => t !== book.category && t !== book.collection)
              .slice(0, 2)
              .map(tag => (
                <span
                  key={tag}
                  className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)] truncate max-w-[84px]"
                >
                  {tag}
                </span>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}
