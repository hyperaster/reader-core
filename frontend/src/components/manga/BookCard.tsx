import { useEffect, useState } from 'react';
import type { BookItem } from '../../api/client';

export function StarIcon({ filled, size = 12 }: { filled: boolean; size?: number }) {
  return filled ? (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" className="block">
      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 6.91-1.01L12 2z" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" className="block">
      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 6.91-1.01L12 2z" />
    </svg>
  );
}

interface BookCardProps {
  book: BookItem;
  onClick: () => void;
  onToggleFavorite?: (book: BookItem) => void;
}

export function BookCard({
  book,
  onClick,
  onToggleFavorite,
}: BookCardProps) {
  const [imgErr, setImgErr] = useState(false);
  useEffect(() => {
    setImgErr(false);
  }, [book.cover_url]);

  const fmtBadge = (book.format_badge || (book.format === 'dir' ? 'IMG' : book.format || 'IMG')).toUpperCase();
  const isEbook = book.kind === 'ebook';
  const prog = book.progress;
  const isSingleEbook = book.format === 'epub' || book.format === 'txt';
  const pct = prog
    ? prog.status === 'completed'
      ? 100
      : isSingleEbook && prog.total_pages > 1
        ? Math.min(
            100,
            Math.round(
              ((prog.chapter_index + (prog.scroll_pct || 0) / 100) / prog.total_pages) * 100,
            ),
          )
      : prog.total_pages > 0
        ? Math.min(99, Math.round(((prog.page_index + 1) / prog.total_pages) * 100))
        : Math.round(prog.scroll_pct || 0)
    : 0;

  const statusBadge =
    prog?.status === 'completed'
      ? { text: 'DONE', cls: 'bg-[rgba(18,22,28,0.88)] text-[#00ffa2] border-[rgba(0,255,162,0.5)]' }
      : prog?.status === 'reading'
        ? { text: 'READING', cls: 'bg-[rgba(18,22,28,0.88)] text-[#f3c704] border-[rgba(243,199,4,0.5)]' }
        : { text: 'UNREAD', cls: 'bg-[rgba(18,20,25,0.82)] text-white/75 border-white/20' };

  const pagesLabel = `${Math.max(1, book.page_count || 0)}P`;
  const langCode = (book.lang || '').toUpperCase();

  return (
    <article
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={e => e.key === 'Enter' && onClick()}
      className="mg-book-card"
    >
      <div className="mg-book-cover">
        {!imgErr && book.cover_url ? (
          <img src={book.cover_url} alt={book.title} loading="lazy" onError={() => setImgErr(true)} />
        ) : (
          <div className="w-full h-full grid place-items-center ef-mono text-[12px] font-bold text-[var(--text-3)] px-2 text-center">
            {fmtBadge}
          </div>
        )}

        {/* Top-left: Format English badge */}
        <span
          className={`absolute top-[6px] left-[6px] h-[22px] px-1.5 inline-flex items-center ef-mono text-[10px] leading-none font-extrabold border ${
            isEbook
              ? 'bg-[rgba(24,26,31,0.88)] text-[#00ffa2] border-[rgba(0,255,162,0.5)]'
              : 'bg-[rgba(24,26,31,0.88)] text-[#f3c704] border-[rgba(243,199,4,0.5)]'
          }`}
        >
          {fmtBadge}
        </span>

        {/* Top-right: Exact VOICE HUB 22x22 square Star Favorite button */}
        {onToggleFavorite && (
          <button
            type="button"
            title={book.in_shelf ? '移出书架收藏' : '加入书架收藏'}
            onClick={e => {
              e.stopPropagation();
              onToggleFavorite(book);
            }}
            className={`ef-pressable absolute top-[6px] right-[6px] w-[22px] h-[22px] grid place-items-center p-0 border cursor-pointer ${
              book.in_shelf
                ? 'bg-[#f3c704] border-[#f3c704] text-[#181a1f]'
                : 'bg-[rgba(24,26,31,0.8)] border-white/30 text-white/80 hover:border-[#f3c704] hover:text-[#f3c704]'
            }`}
          >
            <StarIcon filled={Boolean(book.in_shelf)} size={12} />
          </button>
        )}

        {/* Bottom-left: Read status English badge */}
        <span
          className={`absolute bottom-[6px] left-[6px] px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-extrabold border ${statusBadge.cls}`}
        >
          {statusBadge.text}
        </span>

        {/* Bottom-right: Page count English badge */}
        <span className="absolute bottom-[6px] right-[6px] px-1.5 py-[2px] ef-mono text-[9.5px] leading-none font-extrabold bg-[rgba(18,20,25,0.88)] text-white/95 border border-white/20 tabular-nums">
          {pagesLabel}
        </span>

        {/* Thin progress strip along bottom edge */}
        {pct > 0 && (
          <div className="absolute left-0 right-0 bottom-0 h-[3px] bg-[rgba(0,0,0,0.6)]">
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

        <div className="text-[11.5px] font-medium text-[var(--text-2)] truncate" title={book.author || ''}>
          {book.author || (isEbook ? '文书馆藏' : '漫画馆藏')}
        </div>

        <div className="mt-auto pt-1 flex flex-wrap items-center gap-1">
          <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--surface-3)] border border-[var(--border-strong)] text-[var(--text-2)]">
            {isEbook ? '文书' : '漫画'}
          </span>
          {book.category && (
            <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-2)] truncate max-w-[84px]">
              {book.category}
            </span>
          )}
          {langCode && (
            <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)]">
              {langCode}
            </span>
          )}
          {book.rating_age === 'r18' && (
            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-[1px] bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">
              R-18
            </span>
          )}
          {book.rating_age === 'r15' && (
            <span className="ef-mono text-[10px] font-extrabold px-1.5 py-[1px] bg-[rgba(255,184,0,0.14)] border border-[var(--warn)] text-[var(--warn)]">
              R-15
            </span>
          )}
          {book.is_multi_volume && book.chapter_count > 1 && (
            <span className="ef-mono text-[10px] px-1.5 py-[1px] bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)] tabular-nums">
              {book.chapter_count}V
            </span>
          )}
        </div>
      </div>
    </article>
  );
}
