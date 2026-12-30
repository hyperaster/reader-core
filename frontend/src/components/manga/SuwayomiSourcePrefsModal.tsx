import { useCallback, useEffect, useState } from 'react';
import { api, type SourceItem, type SuwayomiSourcePref } from '../../api/client';
import { Button, Dropdown, Field, Modal, PrefRow, Switch, useToast } from '../endfield';

export interface SuwayomiSourcePrefsModalProps {
  source: SourceItem | null;
  onClose: () => void;
}

function multiValues(pref: SuwayomiSourcePref): string[] {
  const raw = pref.value ?? pref.default;
  if (Array.isArray(raw)) return raw.map(String);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return [];
  if (text.startsWith('[')) {
    try { const v: unknown = JSON.parse(text); if (Array.isArray(v)) return v.map(String); } catch { /* fall through */ }
  }
  return text.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
}

function prefBoolean(pref: SuwayomiSourcePref): boolean {
  const raw = pref.value ?? pref.default;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const text = String(raw ?? '').trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'on';
}

export function SuwayomiSourcePrefsModal({ source, onClose }: SuwayomiSourcePrefsModalProps) {
  const { toast } = useToast();
  const [prefs, setPrefs] = useState<SuwayomiSourcePref[]>([]);
  const [textDrafts, setTextDrafts] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(false);
  const [savingPos, setSavingPos] = useState<number | null>(null);

  useEffect(() => {
    if (!source) { setPrefs([]); setTextDrafts({}); setLoading(false); setSavingPos(null); return; }
    let alive = true;
    setPrefs([]); setTextDrafts({}); setLoading(true);
    api
      .suwayomiSourcePrefs(source.id)
      .then(res => {
        if (!alive) return;
        const items = res.items || [];
        const drafts: Record<number, string> = {};
        for (const pref of items) {
          if ((pref.type || '').includes('EditText')) {
            drafts[pref.position] = String(pref.value ?? pref.default ?? '');
          }
        }
        setPrefs(items);
        setTextDrafts(drafts);
      })
      .catch(err => {
        if (alive) toast(`加载书源设置失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [source, toast]);

  const savePref = useCallback(
    async (position: number, change: Record<string, unknown>) => {
      if (!source || savingPos !== null) return;
      setSavingPos(position);
      try {
        const res = await api.suwayomiUpdateSourcePref(source.id, position, change);
        const items = res.items || [];
        setPrefs(items);
        const updated = items.find(p => p.position === position);
        if (updated && (updated.type || '').includes('EditText')) {
          setTextDrafts(prev => ({ ...prev, [position]: String(updated.value ?? change.editTextState ?? '') }));
        }
        toast('设置已保存');
      } catch (err) {
        toast(`保存书源设置失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSavingPos(null);
      }
    },
    [savingPos, source, toast],
  );

  return (
    <Modal
      open={!!source}
      onClose={onClose}
      size="md"
      kicker="SOURCE PREFERENCES"
      title={source ? `SOURCE PREFS // ${source.display_name || source.name}` : 'SOURCE PREFS // 书源设置'}
    >
      {loading ? (
        <div className="px-4 py-8 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)] bg-[var(--surface-2)]">正在加载书源设置...</div>
      ) : prefs.length === 0 ? (
        <div className="px-4 py-8 text-center text-[13px] text-[var(--text-3)] border border-dashed border-[var(--border-strong)]">该书源暂无可配置项</div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {prefs.map(pref => {
            const type = pref.type || '';
            const title = pref.title || pref.key || '配置项';
            const saving = savingPos !== null;
            if (type.includes('CheckBox') || type.includes('Switch')) {
              const changeKey = type.includes('CheckBox') ? 'checkBoxState' : 'switchState';
              return (
                <PrefRow
                  key={pref.position}
                  title={title}
                  desc={pref.summary}
                  control={
                    <Switch
                      checked={prefBoolean(pref)}
                      disabled={saving}
                      onCheckedChange={v => void savePref(pref.position, { [changeKey]: v })}
                    />
                  }
                />
              );
            }
            if (type.includes('MultiSelect')) {
              const selected = multiValues(pref);
              return (
                <div
                  key={pref.position}
                  className="px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)] border-l-[3px] border-l-[var(--accent-ui)] flex flex-col gap-2"
                >
                  <div>
                    <div className="text-[13.5px] font-extrabold text-[var(--text)] break-words">{title}</div>
                    {pref.summary && (
                      <div className="text-[12px] text-[var(--text-2)] mt-0.5 leading-snug break-words">{pref.summary}</div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(pref.entries || []).map((entry, i) => {
                      const entryValue = pref.entry_values?.[i] ?? entry;
                      const active = selected.includes(entryValue);
                      return (
                        <button
                          key={`${pref.position}-${entryValue}`}
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            const nextList = active ? selected.filter(v => v !== entryValue) : [...selected, entryValue];
                            void savePref(pref.position, { multiSelectState: nextList });
                          }}
                          className={`ef-pressable inline-flex items-center justify-center h-[30px] px-2.5 text-[12px] font-bold border whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                            active
                              ? 'ef-active-accent bg-[var(--accent-ui)] border-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                              : 'bg-[var(--surface)] border-[var(--border-strong)] text-[var(--text-2)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'
                          }`}
                        >
                          {entry}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            }
            if (type.includes('List')) {
              const entryValues = pref.entry_values && pref.entry_values.length > 0
                ? pref.entry_values
                : pref.entries || [];
              return (
                <PrefRow
                  key={pref.position}
                  title={title}
                  desc={pref.summary}
                  control={
                    <Dropdown
                      size="sm"
                      className={saving ? 'pointer-events-none opacity-50' : ''}
                      value={String(pref.value ?? pref.default ?? '')}
                      options={entryValues.map((val, i) => ({
                        value: val,
                        label: pref.entries?.[i] || val,
                      }))}
                      onChange={v => void savePref(pref.position, { listState: v })}
                    />
                  }
                />
              );
            }
            if (type.includes('EditText')) {
              return (
                <div key={pref.position} className="flex flex-col gap-1.5 min-w-0">
                  <span className="text-[12.5px] font-bold text-[var(--text)] break-words">
                    {pref.title || pref.key || '文本配置'}
                  </span>
                  <div className="flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <Field
                        hint={pref.summary}
                        value={textDrafts[pref.position] ?? String(pref.value ?? '')}
                        disabled={saving}
                        aria-label={pref.title || pref.key || '文本配置'}
                        onChange={e => setTextDrafts(prev => ({ ...prev, [pref.position]: e.target.value }))}
                      />
                    </div>
                    <Button
                      size="md"
                      variant="accent"
                      disabled={saving}
                      className="shrink-0"
                      onClick={() => void savePref(pref.position, { editTextState: textDrafts[pref.position] ?? '' })}
                    >
                      APPLY // 保存
                    </Button>
                  </div>
                </div>
              );
            }
            return null;
          })}
        </div>
      )}
    </Modal>
  );
}
