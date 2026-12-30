import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type SuwayomiExtension, type SuwayomiRepo } from '../../api/client';
import { Button, Dropdown, Field, OptionGroup, Panel, SearchBar, useDialog, useToast } from '../endfield';

export interface SuwayomiExtensionsPanelProps {
  onSourcesChanged: () => void;
}

const PAGE_SIZE = 60;
const LANG_PRIORITY = ['zh', 'all', 'en', 'ja'];
const STATUS_OPTIONS: { value: 'all' | 'installed' | 'updates' | 'available'; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'installed', label: '已安装' },
  { value: 'updates', label: '可更新' },
  { value: 'available', label: '未安装' },
];
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
function ExtensionIcon({ ext }: { ext: SuwayomiExtension }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [ext.icon_url]);
  const monogram = (ext.name || ext.pkg_name || 'EX').trim().slice(0, 2).toUpperCase() || 'EX';
  return (
    <div className="w-9 h-9 shrink-0 bg-[var(--surface-3)] border border-[var(--border-strong)] grid place-items-center overflow-hidden">
      {ext.icon_url && !failed ? (
        <img src={ext.icon_url} alt={ext.name} loading="lazy" referrerPolicy="no-referrer"
          className="w-full h-full object-cover" onError={() => setFailed(true)} />
      ) : (
        <span className="ef-mono text-[11px] font-extrabold text-[var(--text-2)]">{monogram}</span>
      )}
    </div>
  );
}

export function SuwayomiExtensionsPanel({ onSourcesChanged }: SuwayomiExtensionsPanelProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const apkInputId = useRef(`suwayomi-apk-upload-${Math.random().toString(36).slice(2)}`);
  const [repos, setRepos] = useState<SuwayomiRepo[]>([]);
  const [repoUrl, setRepoUrl] = useState('');
  const [addingRepo, setAddingRepo] = useState(false);
  const [removingRepo, setRemovingRepo] = useState<string | null>(null);
  const [extensions, setExtensions] = useState<SuwayomiExtension[]>([]);
  const [loadingExt, setLoadingExt] = useState(false);
  const [refreshingExt, setRefreshingExt] = useState(false);
  const [uploadingApk, setUploadingApk] = useState(false);
  const [busyPkg, setBusyPkg] = useState<Record<string, boolean>>({});
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'installed' | 'updates' | 'available'>('all');
  const [langFilter, setLangFilter] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const loadInitial = useCallback(async () => {
    setLoadingExt(true);
    const [reposRes, extRes] = await Promise.allSettled([
      api.suwayomiRepos(),
      api.suwayomiExtensions(false),
    ]);
    if (reposRes.status === 'fulfilled') setRepos(reposRes.value.repos || []);
    else toast(errText(reposRes.reason));
    if (extRes.status === 'fulfilled') setExtensions(extRes.value.items || []);
    else toast(errText(extRes.reason));
    setLoadingExt(false);
  }, [toast]);

  useEffect(() => { void loadInitial(); }, [loadInitial]);

  const langOptions = useMemo(() => {
    const langs = Array.from(new Set(extensions.map(e => (e.lang || '').trim().toLowerCase()).filter(Boolean)));
    const rank = (lang: string) => {
      const idx = LANG_PRIORITY.indexOf(lang);
      return idx === -1 ? LANG_PRIORITY.length : idx;
    };
    langs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    return [{ value: '', label: '全部语言 (ALL)' }, ...langs.map(lang => ({
      value: lang, label: lang === 'all' ? 'ALL' : lang.toUpperCase(),
    }))];
  }, [extensions]);

  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [q, statusFilter, langFilter]);

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return extensions.filter(ext => {
      const name = (ext.name || '').toLowerCase();
      const pkg = (ext.pkg_name || '').toLowerCase();
      if (kw && !name.includes(kw) && !pkg.includes(kw)) return false;
      if (langFilter && (ext.lang || '').trim().toLowerCase() !== langFilter) return false;
      if (statusFilter === 'installed') return ext.is_installed;
      if (statusFilter === 'updates') return ext.is_installed && ext.has_update;
      if (statusFilter === 'available') return !ext.is_installed;
      return true;
    });
  }, [extensions, q, statusFilter, langFilter]);

  async function handleAddRepo() {
    const url = repoUrl.trim();
    if (!url || addingRepo) return;
    setAddingRepo(true);
    try {
      const res = await api.suwayomiAddRepo(url);
      setRepos(res.repos || []);
      setRepoUrl('');
      toast('扩展仓库已添加');
    } catch (err) { toast(errText(err)); } finally { setAddingRepo(false); }
  }

  async function handleRemoveRepo(repo: SuwayomiRepo) {
    const ok = await confirm({
      title: '移除扩展仓库', message: `确认移除「${repo.name || repo.indexUrl}」？`,
      confirmLabel: '移除', danger: true,
    });
    if (!ok) return;
    setRemovingRepo(repo.indexUrl);
    try {
      const res = await api.suwayomiRemoveRepo(repo.indexUrl);
      setRepos(res.repos || []);
      toast('扩展仓库已移除');
    } catch (err) { toast(errText(err)); } finally { setRemovingRepo(null); }
  }

  async function handleRefreshExtensions() {
    setRefreshingExt(true);
    try {
      const res = await api.suwayomiExtensions(true);
      setExtensions(res.items || []);
      toast(`扩展索引已刷新 (${(res.items || []).length})`);
    } catch (err) { toast(errText(err)); } finally { setRefreshingExt(false); }
  }

  async function handleUploadApk(file: File) {
    setUploadingApk(true);
    try {
      await api.suwayomiUploadApk(file);
      const res = await api.suwayomiExtensions(false);
      setExtensions(res.items || []);
      toast(`已上传扩展：${file.name}`);
      onSourcesChanged();
    } catch (err) { toast(errText(err)); } finally { setUploadingApk(false); }
  }

  async function runExtensionAction(ext: SuwayomiExtension, action: 'install' | 'update' | 'uninstall') {
    const pkg = ext.pkg_name;
    if (action === 'uninstall') {
      const ok = await confirm({
        title: '卸载扩展包', message: `确认卸载「${ext.name}」？关联书源将立即移除。`,
        confirmLabel: '卸载', danger: true,
      });
      if (!ok) return;
    }
    setBusyPkg(prev => ({ ...prev, [pkg]: true }));
    try {
      const res = await api.suwayomiExtensionAction(pkg, action);
      if (res.extension) {
        const statusPatch = action === 'uninstall'
          ? { is_installed: false, has_update: false }
          : { is_installed: true, has_update: false };
        setExtensions(prev => prev.map(item => (item.pkg_name === pkg ? { ...item, ...res.extension, ...statusPatch } : item)));
      } else {
        const list = await api.suwayomiExtensions(false);
        setExtensions(list.items || []);
      }
      toast(action === 'install' ? '扩展已安装' : action === 'update' ? '扩展已更新' : '扩展已卸载');
      onSourcesChanged();
    } catch (err) { toast(errText(err)); } finally {
      setBusyPkg(prev => { const next = { ...prev }; delete next[pkg]; return next; });
    }
  }

  function resetFilters() {
    setQ('');
    setStatusFilter('all');
    setLangFilter('');
  }

  return (
    <div className="flex flex-col gap-4 min-w-0">
      <Panel idx="01" title="REPOS // 扩展仓库源" tag={`${repos.length} REPO`} bodyClassName="p-4 flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-start gap-2">
          <div className="flex-1 min-w-0">
            <Field
              label="扩展仓库地址"
              hint="填写兼容的扩展仓库索引地址，或直接上传本地 .APK 扩展包。"
              value={repoUrl}
              onChange={e => setRepoUrl(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void handleAddRepo(); }}
              aria-label="扩展仓库地址"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:pt-[24px]">
            <Button variant="accent" disabled={addingRepo || !repoUrl.trim()} onClick={() => void handleAddRepo()}>
              {addingRepo ? '添加中...' : '+ 添加仓库'}
            </Button>
            <Button variant="outline" disabled={refreshingExt} onClick={() => void handleRefreshExtensions()}>
              {refreshingExt ? '刷新中...' : '↻ 刷新扩展'}
            </Button>
            <Button
              variant="outline"
              disabled={uploadingApk}
              onClick={() => document.getElementById(apkInputId.current)?.click()}
            >
              {uploadingApk ? '上传中...' : '+ 上传扩展'}
            </Button>
            <div className="hidden">
              <Field
                id={apkInputId.current}
                type="file"
                accept=".APK,application/vnd.android.package-archive"
                className="hidden"
                disabled={uploadingApk}
                onChange={e => {
                  const file = e.target.files?.[0];
                  if (file) void handleUploadApk(file);
                  e.target.value = '';
                }}
              />
            </div>
          </div>
        </div>

        {repos.length === 0 ? (
          <div className="py-8 px-4 text-center text-[12.5px] leading-relaxed text-[var(--text-2)] border border-dashed border-[var(--border-strong)] bg-[var(--surface-2)]">
            尚未添加扩展仓库。支持标准 SUWAYOMI / MIHON / TACHIYOMI 仓库 INDEX.MIN.JSON，或直接上传本地 .APK 扩展包。
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {repos.map(repo => (
              <div key={repo.indexUrl} className="bg-[var(--surface-2)] border border-[var(--border-strong)] border-l-[3px] border-l-[var(--accent-ui)] px-3 py-2.5 flex items-start justify-between gap-3 min-w-0">
                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <div className="text-[13.5px] font-extrabold text-[var(--text)] break-words">
                    {repo.name || repo.indexUrl}
                  </div>
                  <div className="ef-mono text-[11px] text-[var(--text-3)] break-all">{repo.indexUrl}</div>
                </div>
                <Button size="sm" variant="danger" disabled={removingRepo !== null} onClick={() => void handleRemoveRepo(repo)}>
                  {removingRepo === repo.indexUrl ? '移除中...' : '移除'}
                </Button>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel idx="02" title="EXTENSIONS // 扩展包列表" tag={`${filtered.length} / ${extensions.length} EXT`} bodyClassName="p-4 flex flex-col gap-3">
        <div className="bg-[var(--surface-2)] border border-[var(--border-strong)] p-3 flex flex-col gap-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <SearchBar value={q} onChange={setQ} placeholder="搜索扩展名称或包名..." />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <OptionGroup<'all' | 'installed' | 'updates' | 'available'> size="md" value={statusFilter} onChange={setStatusFilter} options={STATUS_OPTIONS} />
            <div className="w-full sm:w-[156px] sm:shrink-0">
              <Dropdown value={langFilter} active={Boolean(langFilter)} onChange={setLangFilter} options={langOptions} />
            </div>
            <Button size="md" variant="outline" className="sm:ml-auto" onClick={resetFilters}>
              重置筛选
            </Button>
          </div>
        </div>

        {loadingExt ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">正在加载扩展包列表...</div>
        ) : extensions.length === 0 ? (
          <div className="py-10 px-4 text-center border border-dashed border-[var(--border-strong)] bg-[var(--surface-2)] text-[12.5px] text-[var(--text-2)]">尚未获取到扩展包。请先添加扩展仓库并点击「↻ 刷新扩展」，或直接上传本地 .APK 扩展包。</div>
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center border border-dashed border-[var(--border-strong)] bg-[var(--surface-2)] ef-mono text-[12px] text-[var(--text-3)]">
            当前筛选条件下未找到扩展包
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              {filtered.slice(0, visibleCount).map(ext => {
                const busy = Boolean(busyPkg[ext.pkg_name]);
                return (
                  <div key={ext.pkg_name} className="bg-[var(--surface-2)] border border-[var(--border-strong)] border-l-[3px] border-l-[var(--accent-ui)] px-3 py-2.5 flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 min-w-0">
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <ExtensionIcon ext={ext} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[13.5px] font-extrabold text-[var(--text)] break-words">{ext.name || ext.pkg_name}</span>
                          <span className="ef-mono text-[10px] font-extrabold px-1.5 py-[1px] bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]">{ext.lang ? ext.lang.toUpperCase() : 'ALL'}</span>
                          <span className="ef-mono text-[10px] font-bold px-1.5 py-[1px] bg-[var(--surface-3)] border border-[var(--border)] text-[var(--text-2)]">V{ext.version_name || '-'}</span>
                          {ext.is_nsfw && <span className="ef-mono text-[10px] font-extrabold px-1.5 py-[1px] bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">NSFW</span>}
                          {ext.is_obsolete && <span className="ef-mono text-[10px] font-extrabold px-1.5 py-[1px] bg-[var(--warn-bg)] border border-[var(--warn)] text-[var(--warn)]">OBSOLETE</span>}
                        </div>
                        <div className="ef-mono text-[11px] text-[var(--text-3)] truncate mt-0.5" title={ext.pkg_name}>{ext.pkg_name}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end pl-0">
                      {!ext.is_installed ? (
                        <Button size="sm" variant="accent" disabled={busy} onClick={() => void runExtensionAction(ext, 'install')}>安装</Button>
                      ) : (
                        <>
                          {ext.has_update && <Button size="sm" variant="accent" disabled={busy} onClick={() => void runExtensionAction(ext, 'update')}>更新</Button>}
                          <Button size="sm" variant="danger" disabled={busy} onClick={() => void runExtensionAction(ext, 'uninstall')}>卸载</Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {filtered.length > visibleCount && (
              <div className="flex justify-center pt-1">
                <Button size="sm" variant="outline" onClick={() => setVisibleCount(prev => prev + PAGE_SIZE)}>
                  {`加载更多 (${visibleCount} / ${filtered.length})`}
                </Button>
              </div>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}
