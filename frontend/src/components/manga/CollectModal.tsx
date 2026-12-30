import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type BookItem,
  type ShelfGroup,
  type ShelfItem,
  type ShelfScope,
} from '../../api/client';
import { Button, Field, Modal, useToast } from '../endfield';

export interface CloudCollectTarget {
  sourceId: string;
  remoteId: string;
  title: string;
  author?: string;
  coverUrl?: string;
  latestChapter?: string;
  knownChapterCount?: number;
}

interface CollectModalProps {
  book?: BookItem | null;
  cloudItem?: CloudCollectTarget | null;
  onClose: () => void;
  onChanged: () => void;
}

export function CollectModal({ book, cloudItem, onClose, onChanged }: CollectModalProps) {
  const { toast } = useToast();
  const [shelves, setShelves] = useState<ShelfGroup[]>([]);
  const [items, setItems] = useState<ShelfItem[]>([]);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const scope: ShelfScope = cloudItem ? 'cloud' : 'local';
  const isOpen = Boolean(book || cloudItem);

  const refresh = useCallback(async () => {
    if (!book && !cloudItem) return;
    try {
      const res = await api.listShelves();
      setShelves(res.shelves || []);
      setItems(res.items || []);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [book, cloudItem, toast]);

  useEffect(() => {
    if (book || cloudItem) {
      void refresh();
    } else {
      setNewName('');
    }
  }, [book, cloudItem, refresh]);

  const scopedShelves = shelves.filter(shelf => (shelf.scope || 'local') === scope);

  const currentItem = cloudItem
    ? items.find(
        it =>
          it.item_type === 'cloud' &&
          it.cloud_source_id === cloudItem.sourceId &&
          it.cloud_remote_id === cloudItem.remoteId,
      ) || null
    : book
      ? items.find(it => it.item_type === 'local' && it.book_id === book.id) || null
      : null;

  const addToShelf = (shelfId: number) => {
    if (cloudItem) {
      return api.addShelfItem({
        item_type: 'cloud',
        shelf_id: shelfId,
        cloud_source_id: cloudItem.sourceId,
        cloud_remote_id: cloudItem.remoteId,
        title: cloudItem.title,
        author: cloudItem.author || '',
        cover_url: cloudItem.coverUrl || '',
        latest_chapter: cloudItem.latestChapter || '',
        known_chapter_count: cloudItem.knownChapterCount || 0,
        track_updates: true,
      });
    }
    if (!book) return Promise.reject(new Error('未指定书架作品'));
    return api.addShelfItem({ item_type: 'local', book_id: book.id, shelf_id: shelfId });
  };

  const toggleShelf = async (shelf: ShelfGroup) => {
    if (!book && !cloudItem) return;
    if (busy) return;
    setBusy(true);
    try {
      if (currentItem && currentItem.shelf_id === shelf.id) {
        await api.removeShelfItem(currentItem.id);
        toast('已移出书架');
      } else {
        await addToShelf(shelf.id);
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
    if (!trimmed || (!book && !cloudItem) || busy) return;
    setBusy(true);
    let createdShelf: ShelfGroup | null = null;
    try {
      const res = await api.createShelf(trimmed, scope);
      createdShelf = res.shelf;
      await addToShelf(res.shelf.id);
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
      open={isOpen}
      onClose={onClose}
      size="sm"
      kicker="BOOKSHELF COLLECTION"
      title={cloudItem ? 'SHELF // 加入云端书架' : 'SHELF // 加入书架'}
    >
      {(book || cloudItem) && (
        <div className="text-[13px] font-bold text-[var(--text-2)] break-words">
          {book ? book.title : cloudItem?.title}
        </div>
      )}
      <div className="flex flex-col gap-1.5 max-h-[260px] overflow-y-auto overscroll-contain">
        {scopedShelves.length === 0 ? (
          <div className="p-6 text-center text-[var(--text-3)] border border-dashed border-[var(--border-strong)] text-[13px]">
            暂无{scope === 'cloud' ? '云端' : '本地'}书架，可在下方快速新建。
          </div>
        ) : (
          scopedShelves.map(shelf => {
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
        <div className="flex-1 min-w-0">
          <Field
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder="快速新建书架名称..."
            maxLength={40}
            required
            className="min-h-[42px] sm:min-h-0"
          />
        </div>
        <Button type="submit" variant="accent" size="md" disabled={busy} className="min-h-[42px] sm:min-h-0">
          + 创建并加入
        </Button>
      </form>
    </Modal>
  );
}
