import { useCallback, useEffect, useState } from 'react';
import { api, type BookItem, type ShelfGroup, type ShelfItem } from '../../api/client';
import { Button, Modal, useToast } from '../endfield';

interface CollectModalProps {
  book: BookItem | null;
  onClose: () => void;
  onChanged: () => void;
}

export function CollectModal({ book, onClose, onChanged }: CollectModalProps) {
  const { toast } = useToast();
  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!book) return;
    try {
      const res = await api.shelves();
      setShelves(res.shelves || []);
      setItems(res.items || []);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [book, toast]);

  useEffect(() => {
    if (book) {
      void refresh();
    } else {
      setNewName('');
    }
  }, [book, refresh]);

  const currentItem = book
    ? items.find(it => it.item_type === 'local' && it.book_id === book.id) || null
    : null;

  const toggleShelf = async (shelf: ShelfGroup) => {
    if (!book || busy) return;
    setBusy(true);
    try {
      if (currentItem && currentItem.shelf_id === shelf.id) {
        await api.removeShelfItem(currentItem.id);
        toast('已移出书架');
      } else {
        await api.addShelfItem({ item_type: 'local', book_id: book.id, shelf_id: shelf.id });
        toast(`已加入「${shelf.name}」`);
      }
      await refresh();
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAndAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || !book || busy) return;
    setBusy(true);
    let createdShelf: ShelfGroup | null = null;
    try {
      const res = await api.createShelf(trimmed);
      createdShelf = res.shelf;
      await api.addShelfItem({ item_type: 'local', book_id: book.id, shelf_id: res.shelf.id });
      setNewName('');
      toast(`已创建并加入「${trimmed}」`);
      await refresh();
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err));
      if (createdShelf) {
        setNewName('');
        setShelves(prev =>
          prev.some(shelf => shelf.id === createdShelf!.id) ? prev : [...prev, createdShelf!],
        );
        await refresh();
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(book)}
      onClose={onClose}
      size="sm"
      kicker="BOOKSHELF COLLECTION"
      title="加入书架"
    >
      {book && (
        <div className="text-[13px] font-bold text-[var(--text-2)] break-words">{book.title}</div>
      )}
      <div className="flex flex-col gap-1.5 max-h-[260px] overflow-y-auto overscroll-contain">
        {shelves.length === 0 ? (
          <div className="p-6 text-center text-[var(--text-3)] border border-dashed border-[var(--border-strong)] text-[13px]">
            暂无书架，可在下方快速新建。
          </div>
        ) : (
          shelves.map(shelf => {
            const checked = currentItem?.shelf_id === shelf.id;
            return (
              <button
                key={shelf.id}
                type="button"
                disabled={busy}
                onClick={() => void toggleShelf(shelf)}
                className={`ef-pressable flex items-center justify-between gap-2.5 px-3 py-2.5 min-h-[42px] sm:min-h-0 border text-left cursor-pointer disabled:opacity-60 ${
                  checked
                    ? 'ef-active-accent border-[var(--accent-ui)] bg-[var(--accent-dim)] text-[var(--text)]'
                    : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)] hover:border-[var(--border-strong)]'
                }`}
              >
                <span className="text-[13px] font-bold truncate">{shelf.name}</span>
                <span className="ef-mono text-[12px] font-bold shrink-0">
                  {checked ? '移出' : '+ 加入'}
                </span>
              </button>
            );
          })
        )}
      </div>
      <form onSubmit={handleCreateAndAdd} className="flex gap-2 items-center">
        <input
          type="text"
          value={newName}
          onChange={e => setNewName(e.target.value)}
          placeholder="快速新建书架名称..."
          maxLength={40}
          required
          className="flex-1 min-w-0 h-[36px] min-h-[42px] sm:min-h-0 px-3 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
        />
        <Button type="submit" variant="accent" size="md" disabled={busy} className="min-h-[42px] sm:min-h-0">
          + 创建并加入
        </Button>
      </form>
    </Modal>
  );
}
