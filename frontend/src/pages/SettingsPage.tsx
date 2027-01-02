import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type CardDensity,
  type DictLanguageMeta,
  type DictPackRecord,
  type LibraryRootConfig,
  type ScanStatus,
  type ScrapeStatus,
  type SuwayomiKernelStatus,
  type TranscodeFormat,
  type TranscodeMode,
  type TranscodeQuality,
  type User,
} from '../api/client';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
  Modal,
  OptionGroup,
  Panel,
  PrefRow,
  Switch,
  useDialog,
  useToast,
} from '../components/endfield';

interface SettingsPageProps {
  currentUser: User;
  onSettingsUpdated: (next: Partial<AppSettings>) => void;
  onUserUpdated: (user: User) => void;
  onLibraryChanged: () => void;
}

const SCRAPER_ROWS: { key: keyof AppSettings; title: string; desc: string }[] = [
  { key: 'scrape_douban', title: '豆瓣读书', desc: '中文出版图书与轻小说的简介、作者、出版社及评分来源。' },
  { key: 'scrape_bangumi', title: 'BANGUMI 番组计划', desc: '日漫与轻小说条目元数据及 NSFW 年龄分级标识来源。' },
  { key: 'scrape_dlsite', title: 'DLSITE 作品库', desc: 'RJ/BJ/VJ 编号同人漫画、轻书与全年龄/R-15/R-18 分级来源。' },
  { key: 'scrape_openbd', title: 'OPENBD 日本书目', desc: '日本 9784 ISBN 图书官方 ONIX 书目简介与分级来源。' },
  { key: 'scrape_openlibrary', title: 'OPENLIBRARY / ANILIST', desc: '国际英文图书及漫画数据库简介、标签与成人分级来源。' },
];

const ADMIN_PANEL_KEYS: Record<string, (keyof AppSettings)[]> = {
  net: ['proxy_enabled', 'proxy_url', 'suwayomi_github_mirror'],
  cloud: [
    'cloud_enabled',
    'suwayomi_auto_download',
    'suwayomi_port',
    'suwayomi_external_url',
    'suwayomi_auth_user',
    'suwayomi_auth_pass',
    'cloud_poll_hours',
  ],
  library: [
    'library_roots',
    'library_root',
    'scan_depth',
    'auto_scan_hours',
    'thumb_cache_max_mb',
    'extract_cache_max_mb',
    'auto_scrape',
    'scrape_douban',
    'scrape_bangumi',
    'scrape_dlsite',
    'scrape_openbd',
    'scrape_openlibrary',
    'skip_exam_scrape',
  ],
  ntfy: [
    'ntfy_enabled',
    'notify_channel',
    'ntfy_host',
    'ntfy_base',
    'ntfy_topic',
    'ntfy_token',
    'mail_to',
    'mail_relay_host',
    'mail_from',
    'mail_security',
    'mail_username',
    'mail_password',
    'mail_subject_prefix',
  ],
};

type DiagnosticsSnapshot = {
  tools: Record<string, boolean | string>;
  disk: { total_mb: number; free_mb: number; used_pct: number };
  roots: Array<{ path: string; exists: boolean; readable: boolean }>;
  counts?: Record<string, number>;
  cache?: Record<string, number>;
};

const DIAGNOSTIC_TOOLS: Array<{ key: string; aliases: string[]; label: string }> = [
  { key: '7z', aliases: ['7z', '7zz', 'sevenzip'], label: '7Z' },
  { key: 'bsdtar', aliases: ['bsdtar', 'libarchive'], label: 'BSDTAR' },
  { key: 'pypdfium2', aliases: ['pypdfium2', 'pdfium'], label: 'PYPDFIUM2' },
  { key: 'avif', aliases: ['avif', 'pillow_avif'], label: 'AVIF' },
  { key: 'fts5', aliases: ['fts5', 'sqlite_fts5'], label: 'FTS5' },
  { key: 'java21', aliases: ['java21', 'java'], label: 'JAVA 21' },
  { key: 'suwayomi', aliases: ['suwayomi'], label: 'SUWAYOMI' },
];

function resolveDiagnosticTool(
  tools: Record<string, boolean | string>,
  aliases: string[],
): boolean | string | undefined {
  for (const key of aliases) {
    if (key in tools) return tools[key];
  }
  const normalizedAliases = aliases.map(alias => alias.toLowerCase().replace(/[^a-z0-9]/g, ''));
  for (const [name, value] of Object.entries(tools)) {
    const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normalizedAliases.some(alias => normalized === alias || (alias.length >= 3 && normalized.includes(alias)))) {
      return value;
    }
  }
  return undefined;
}

function formatDiagnosticTool(value?: boolean | string): { text: string; ok: boolean | null } {
  if (value === undefined) return { text: 'UNKNOWN', ok: null };
  if (typeof value === 'boolean') return { text: value ? 'READY' : 'MISSING', ok: value };
  const text = value.trim();
  if (!text) return { text: 'MISSING', ok: false };
  const unavailable =
    /^(false|0|no|off|none|missing|unavailable)$/i.test(text) ||
    /\b(not\s*found|not\s*installed|unavailable|missing)\b/i.test(text) ||
    /未检测|不可用|未安装|缺失/.test(text);
  return { text, ok: !unavailable };
}

function formatMegabytes(mb: number): string {
  const value = Number.isFinite(mb) ? Math.max(0, mb) : 0;
  return formatBytes(value * 1024 * 1024);
}

function formatSuwayomiStage(stage?: string): string {
  const text = String(stage || '').toLowerCase();
  if (text.includes('jre') || text.includes('java') || text.includes('temurin')) return '正在下载 JRE 21';
  return '正在下载 SUWAYOMI 内核';
}

function formatSuwayomiMb(bytes?: number): string {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  return mb.toFixed(mb >= 100 ? 0 : 1);
}

function formatDictBadge(pack?: DictPackRecord): { text: string; tone: string } {
  if (!pack) return { text: 'UNINSTALLED', tone: '' };
  if (pack.state === 'downloading') {
    const pct = Math.max(0, Math.min(100, Math.round(Number(pack.progress_pct) || 0)));
    return { text: `DOWNLOADING ${pct}%`, tone: 'warn' };
  }
  if (pack.state === 'building') return { text: 'BUILDING', tone: 'warn' };
  if (pack.state === 'error') return { text: 'ERROR', tone: 'danger' };
  if (pack.state === 'ready' || pack.installed) return { text: 'READY', tone: 'ok' };
  return { text: 'UNINSTALLED', tone: '' };
}

export function SettingsPage({
  currentUser,
  onSettingsUpdated,
  onUserUpdated,
  onLibraryChanged,
}: SettingsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const isAdmin = currentUser.is_admin;

  const [form, setForm] = useState<Partial<AppSettings>>({});
  const [dirtyPanel, setDirtyPanel] = useState<Record<string, boolean>>({});
  const [cacheStats, setCacheStats] = useState({
    thumb_bytes: 0,
    thumb_files: 0,
    extracted_bytes: 0,
    extracted_files: 0,
  });
  const [scanStatus, setScanStatus] = useState<ScanStatus | null>(null);
  const [scrapeStatus, setScrapeStatus] = useState<ScrapeStatus | null>(null);
  const [suwayomiStatus, setSuwayomiStatus] = useState<SuwayomiKernelStatus | null>(null);
  const [suwayomiBusy, setSuwayomiBusy] = useState<string | null>(null);
  const [suwayomiTestMsg, setSuwayomiTestMsg] = useState<{ kind: '' | 'ok' | 'err'; text: string } | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [savingPanel, setSavingPanel] = useState<string | null>(null);
  const [ntfyTest, setNtfyTest] = useState<{ kind: '' | 'ok' | 'err'; text: string } | null>(null);
  const [showAdvancedSmtp, setShowAdvancedSmtp] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshot | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [resettingScrape, setResettingScrape] = useState(false);
  const [dictLanguages, setDictLanguages] = useState<DictLanguageMeta[]>([]);
  const [dictPacks, setDictPacks] = useState<DictPackRecord[]>([]);
  const [dictAction, setDictAction] = useState<string | null>(null);
  const [dictRefreshing, setDictRefreshing] = useState(false);
  const [dictImportOpen, setDictImportOpen] = useState(false);
  const [dictImportFile, setDictImportFile] = useState<File | null>(null);
  const [dictImportSourceLang, setDictImportSourceLang] = useState('');
  const [dictImportTargetLangs, setDictImportTargetLangs] = useState('');
  const [dictImportName, setDictImportName] = useState('');
  const [dictImportErr, setDictImportErr] = useState('');
  const [dictImporting, setDictImporting] = useState(false);

  // Admin create / edit user state
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'user' | 'admin'>('user');
  const [editTarget, setEditTarget] = useState<{ mode: 'username' | 'password'; target: User } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editErr, setEditErr] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  const [isXl, setIsXl] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1280px)').matches : true,
  );
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1280px)');
    const onChange = (e: MediaQueryListEvent) => setIsXl(e.matches);
    setIsXl(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const pollRef = useRef<number | null>(null);
  const pollingRef = useRef(false);
  const suwayomiPollRef = useRef<number | null>(null);
  const suwayomiPollingRef = useRef(false);
  const dictPollingRef = useRef(false);
  const prefSeqRef = useRef(0);
  const prefDraftRef = useRef<Partial<AppSettings>>({});
  const dirtyPanelRef = useRef<Record<string, boolean>>(dirtyPanel);
  dirtyPanelRef.current = dirtyPanel;
  const hasDirty = Object.values(dirtyPanel).some(Boolean);

  useEffect(() => {
    if (!hasDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasDirty]);

  const load = useCallback(async (skipUsers = false) => {
    try {
      const res = await api.getSettings();
      const s = res.settings;
      const roots: LibraryRootConfig[] =
        Array.isArray(s.library_roots) && s.library_roots.length > 0
          ? s.library_roots.map(r => ({
              path: r.path || '',
              kind_hint: r.kind_hint || 'auto',
              structure: r.structure || 'auto',
            }))
          : s.library_root
            ? [{ path: s.library_root, kind_hint: 'auto', structure: 'auto' }]
            : [];
      setForm(prev => {
        const merged: Partial<AppSettings> = { ...s, library_roots: roots };
        for (const [panelKey, isDirty] of Object.entries(dirtyPanelRef.current)) {
          if (!isDirty) continue;
          for (const key of ADMIN_PANEL_KEYS[panelKey] || []) {
            if (key in prev) {
              (merged as unknown as Record<string, unknown>)[key] = (prev as unknown as Record<string, unknown>)[key];
            }
          }
        }
        if (Object.keys(prefDraftRef.current).length > 0) {
          Object.assign(merged, prefDraftRef.current);
        }
        return merged;
      });
      if (res.cache) setCacheStats(res.cache);
      if (res.scan) setScanStatus(res.scan);
      if (res.scrape) setScrapeStatus(res.scrape);
      if (res.suwayomi) setSuwayomiStatus(res.suwayomi);
      if (isAdmin && !skipUsers) {
        const uRes = await api.listUsers();
        setUsers(uRes.items);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [isAdmin, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const applyDictRegistry = useCallback(
    (res: { languages?: DictLanguageMeta[]; dicts?: DictPackRecord[] }) => {
      if (Array.isArray(res.languages)) setDictLanguages(res.languages);
      if (Array.isArray(res.dicts)) setDictPacks(res.dicts);
    },
    [],
  );

  const loadDictStatus = useCallback(
    async (notifyError = false) => {
      try {
        const res = await api.adminDictRegistry();
        applyDictRegistry(res);
      } catch (e) {
        if (notifyError) toast(e instanceof Error ? e.message : String(e));
      }
    },
    [applyDictRegistry, toast],
  );

  useEffect(() => {
    if (!isAdmin) return;
    void loadDictStatus(true);
  }, [isAdmin, loadDictStatus]);

  const anyDictBusy = dictPacks.some(
    pack => pack.state === 'downloading' || pack.state === 'building',
  );
  const builtinDictPacks = dictPacks.filter(pack => pack.origin === 'builtin');
  const allBuiltinDictsReady =
    builtinDictPacks.length > 0 &&
    builtinDictPacks.every(pack => Boolean(pack.installed || pack.state === 'ready'));

  useEffect(() => {
    if (!isAdmin || !anyDictBusy) return;
    const timer = window.setInterval(async () => {
      if (dictPollingRef.current) return;
      dictPollingRef.current = true;
      try {
        const res = await api.adminDictRegistry();
        applyDictRegistry(res);
      } catch {
      } finally {
        dictPollingRef.current = false;
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [isAdmin, anyDictBusy, applyDictRegistry]);

  const suwayomiLive =
    suwayomiStatus?.state === 'downloading' || suwayomiStatus?.state === 'starting';
  useEffect(() => {
    if (!isAdmin || !suwayomiStatus || !suwayomiLive) {
      if (suwayomiPollRef.current) window.clearInterval(suwayomiPollRef.current);
      suwayomiPollRef.current = null;
      return;
    }
    suwayomiPollRef.current = window.setInterval(async () => {
      if (suwayomiPollingRef.current) return;
      suwayomiPollingRef.current = true;
      try {
        const res = await api.suwayomiStatus();
        if (res.status) setSuwayomiStatus(res.status);
      } catch {
      } finally {
        suwayomiPollingRef.current = false;
      }
    }, 1500);
    return () => {
      if (suwayomiPollRef.current) {
        window.clearInterval(suwayomiPollRef.current);
        suwayomiPollRef.current = null;
      }
    };
  }, [isAdmin, suwayomiLive]);

  const anyJobRunning = Boolean(scanStatus?.running || scrapeStatus?.running);
  useEffect(() => {
    if (!isAdmin || !anyJobRunning) {
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = window.setInterval(async () => {
      if (pollingRef.current) return;
      pollingRef.current = true;
      try {
        const [st, sc] = await Promise.all([api.scanStatus(), api.scrapeStatus()]);
        setScanStatus(st);
        setScrapeStatus(sc);
        if (!st.running && !sc.running) {
          onLibraryChanged();
          void load();
        }
      } catch {
      } finally {
        pollingRef.current = false;
      }
    }, 3000);
    return () => {
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [isAdmin, anyJobRunning, load, onLibraryChanged]);

  const updatePersonalPref = async (patch: Partial<AppSettings>) => {
    const seq = ++prefSeqRef.current;
    prefDraftRef.current = { ...prefDraftRef.current, ...patch };
    setForm(prev => ({ ...prev, ...patch }));
    try {
      const res = await api.updatePrefs(patch as Record<string, unknown>);
      if (seq !== prefSeqRef.current) return;
      const latestDraft = prefDraftRef.current;
      const mergedSettings = { ...(res.settings || {}), ...latestDraft };
      prefDraftRef.current = {};
      setForm(prev => ({ ...prev, ...mergedSettings }));
      onSettingsUpdated(mergedSettings);
      toast('偏好设置已保存');
    } catch (e) {
      if (seq !== prefSeqRef.current) return;
      prefDraftRef.current = {};
      toast(e instanceof Error ? e.message : String(e));
      void load();
    }
  };

  const handleResetScrape = async () => {
    const ok = await confirm({
      title: '重置刮削状态',
      message: '将清空全部作品的刮削完成标记与元数据状态，下次刮削会重新处理所有作品，确认继续？',
      confirmLabel: '确认重置',
      danger: true,
    });
    if (!ok) return;
    setResettingScrape(true);
    try {
      const res = await api.resetScrape();
      toast(`刮削状态已重置：${res.reset} 条记录`);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setResettingScrape(false);
    }
  };

  const handleDiagnostics = async () => {
    setDiagLoading(true);
    try {
      const res = await api.getDiagnostics();
      setDiagnostics(res);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDiagLoading(false);
    }
  };

  const handleDictRefreshCatalog = async () => {
    if (dictRefreshing || dictAction !== null) return;
    setDictRefreshing(true);
    try {
      const res = await api.adminDictRefreshCatalog();
      applyDictRegistry(res);
      toast('词典目录已刷新');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictRefreshing(false);
    }
  };

  const handleDictScanImports = async () => {
    if (dictAction !== null) return;
    setDictAction('scan-imports');
    try {
      const res = await api.adminDictScanImports();
      applyDictRegistry(res);
      const importedCount = res.imported?.length ?? 0;
      const skippedCount = res.skipped?.length ?? 0;
      const errCount = res.errors?.length ?? 0;
      if (errCount > 0 && importedCount === 0) {
        toast(`扫描完成：${errCount} 项导入失败（${res.errors?.[0] || ''}）`);
      } else {
        toast(
          `导入目录扫描完成：新增 ${importedCount} 本${skippedCount > 0 ? `，跳过 ${skippedCount} 项` : ''}`,
        );
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictAction(null);
    }
  };

  const handleDictInstall = async (target: { dictId?: string; label?: string; all?: boolean }) => {
    if (dictAction !== null) return;
    const actionKey = target.all ? 'all' : `install:${target.dictId || ''}`;
    setDictAction(actionKey);
    try {
      const res = await api.adminDictInstall(
        target.all ? { all: true } : { dict_id: target.dictId },
      );
      applyDictRegistry(res);
      toast(
        target.all
          ? '已开始安装全部官方开放词典包'
          : `「${target.label || target.dictId}」安装任务已启动`,
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictAction(null);
    }
  };

  const handleDictToggleEnabled = async (pack: DictPackRecord, enabled: boolean) => {
    if (dictAction !== null) return;
    setDictAction(`toggle:${pack.id}`);
    try {
      const res = await api.adminDictPatch(pack.id, { enabled });
      applyDictRegistry(res);
      toast(enabled ? `已启用「${pack.name}」` : `已停用「${pack.name}」`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictAction(null);
    }
  };

  const handleDictMovePriority = async (
    group: DictPackRecord[],
    index: number,
    direction: -1 | 1,
  ) => {
    if (dictAction !== null) return;
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= group.length) return;
    const current = group[index];
    const neighbor = group[targetIndex];
    setDictAction(`move:${current.id}`);
    try {
      let nextCurrentPri = neighbor.priority;
      let nextNeighborPri = current.priority;
      if (nextCurrentPri === nextNeighborPri) {
        const minPri = Math.min(current.priority, neighbor.priority);
        if (direction < 0) {
          nextCurrentPri = minPri;
          nextNeighborPri = minPri + 1;
        } else {
          nextNeighborPri = minPri;
          nextCurrentPri = minPri + 1;
        }
      }
      await api.adminDictPatch(current.id, { priority: nextCurrentPri });
      const res = await api.adminDictPatch(neighbor.id, { priority: nextNeighborPri });
      applyDictRegistry(res);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictAction(null);
    }
  };

  const handleDictDelete = async (pack: DictPackRecord) => {
    if (dictAction !== null) return;
    const ok = await confirm({
      title: pack.origin === 'imported' ? '删除本地词典' : '卸载离线词典',
      message: `确认${pack.origin === 'imported' ? '删除' : '卸载'}「${pack.name}」？将从服务端数据目录移除对应词典文件，可随时重新安装或导入。`,
      confirmLabel: pack.origin === 'imported' ? '确认删除' : '确认卸载',
      danger: true,
    });
    if (!ok) return;
    setDictAction(`delete:${pack.id}`);
    try {
      const res = await api.adminDictDeleteById(pack.id);
      applyDictRegistry(res);
      toast(pack.origin === 'imported' ? '本地词典已删除' : '离线词典已卸载');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setDictAction(null);
    }
  };

  const handleDictImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dictImportFile) {
      setDictImportErr('请先选择本地词典文件（.mdx / .zip / .tar.gz / .ifo）。');
      return;
    }
    setDictImportErr('');
    setDictImporting(true);
    try {
      const targetLangs = dictImportTargetLangs
        .split(/[,，\s]+/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
      const res = await api.adminDictImport(dictImportFile, {
        source_lang: dictImportSourceLang.trim().toLowerCase() || undefined,
        target_langs: targetLangs.length > 0 ? targetLangs : undefined,
        custom_name: dictImportName.trim() || undefined,
      });
      applyDictRegistry(res);
      toast(`已导入本地词典「${res.dict?.name || dictImportFile.name}」`);
      setDictImportOpen(false);
      setDictImportFile(null);
      setDictImportSourceLang('');
      setDictImportTargetLangs('');
      setDictImportName('');
    } catch (err) {
      setDictImportErr(err instanceof Error ? err.message : String(err));
    } finally {
      setDictImporting(false);
    }
  };

  const patchAdminField = <K extends keyof AppSettings>(panelKey: string, key: K, val: AppSettings[K]) => {
    setForm(prev => ({ ...prev, [key]: val }));
    setDirtyPanel(prev => ({ ...prev, [panelKey]: true }));
  };

  const saveAdminPanel = async (panelKey: string, keys: (keyof AppSettings)[]) => {
    setSavingPanel(panelKey);
    try {
      const payload: Partial<AppSettings> = {};
      keys.forEach(k => {
        if (form[k] !== undefined) {
          (payload as Record<string, unknown>)[k] = form[k];
        }
      });
      if (keys.includes('library_roots')) {
        const cleanRoots = (form.library_roots || [])
          .filter(r => r.path.trim() !== '')
          .map(r => ({ path: r.path.trim(), kind_hint: r.kind_hint || 'auto', structure: r.structure || 'auto' }));
        payload.library_roots = cleanRoots;
        if (cleanRoots[0]?.path) {
          payload.library_root = cleanRoots[0].path;
        }
      }
      if (
        panelKey === 'cloud' &&
        !String(form.suwayomi_auth_pass || '').trim() &&
        form.suwayomi_has_auth_pass
      ) {
        payload.suwayomi_auth_pass = '__KEEP__';
      }
      if (
        panelKey === 'ntfy' &&
        !String(form.mail_password || '').trim() &&
        form.mail_has_password
      ) {
        payload.mail_password = '__KEEP__';
      }
      const res = await api.saveSettings(payload);
      const s = res.settings;
      const roots: LibraryRootConfig[] =
        Array.isArray(s.library_roots) && s.library_roots.length > 0
          ? s.library_roots.map(r => ({
              path: r.path || '',
              kind_hint: r.kind_hint || 'auto',
              structure: r.structure || 'auto',
            }))
          : s.library_root
            ? [{ path: s.library_root, kind_hint: 'auto', structure: 'auto' }]
            : [];
      setForm(prev => {
        const next: Partial<AppSettings> = { ...prev };
        for (const key of keys) {
          if (key in s) {
            (next as unknown as Record<string, unknown>)[key] = (s as unknown as Record<string, unknown>)[key];
          }
        }
        if (keys.includes('library_roots')) {
          next.library_roots = roots;
          next.library_root = roots[0]?.path || s.library_root;
        }
        if ('suwayomi_has_auth_pass' in s) {
          next.suwayomi_has_auth_pass = s.suwayomi_has_auth_pass;
        }
        if ('mail_has_password' in s) {
          next.mail_has_password = s.mail_has_password;
        }
        if ('mail_relay_env_configured' in s) {
          next.mail_relay_env_configured = s.mail_relay_env_configured;
        }
        if ('mail_from_env_configured' in s) {
          next.mail_from_env_configured = s.mail_from_env_configured;
        }
        return next;
      });
      setDirtyPanel(prev => ({ ...prev, [panelKey]: false }));
      onSettingsUpdated(s);
      if (panelKey === 'cloud') {
        try {
          const statusRes = await api.suwayomiStatus();
          if (statusRes.status) setSuwayomiStatus(statusRes.status);
        } catch {
        }
      }
      toast('配置已保存');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingPanel(null);
    }
  };

  const runSuwayomiAction = async (
    action: string,
    fn: () => Promise<{ ok: boolean; status: SuwayomiKernelStatus }>,
    successMsg?: string,
  ) => {
    if (suwayomiBusy !== null) return;
    setSuwayomiBusy(action);
    try {
      const res = await fn();
      if (res.status) setSuwayomiStatus(res.status);
      if (successMsg) toast(successMsg);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSuwayomiBusy(null);
    }
  };

  const handleSuwayomiTest = async (payload?: { url?: string; auth_user?: string; auth_pass?: string }) => {
    if (suwayomiBusy !== null) return;
    setSuwayomiBusy('test');
    setSuwayomiTestMsg({ kind: '', text: '正在测试 SUWAYOMI 连接...' });
    try {
      const res = await api.suwayomiTest(payload);
      const detail = [
        res.version ? `版本 ${res.version}` : '',
        typeof res.latency_ms === 'number' ? `${res.latency_ms}ms` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const base = res.message || (res.ok ? '连接正常' : '连接失败');
      setSuwayomiTestMsg({
        kind: res.ok ? 'ok' : 'err',
        text: detail ? `${base} · ${detail}` : base,
      });
    } catch (e) {
      setSuwayomiTestMsg({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSuwayomiBusy(null);
    }
  };

  const handleSuwayomiUninstall = async () => {
    if (suwayomiBusy !== null) return;
    const ok = await confirm({
      title: '卸载 SUWAYOMI 内核',
      message: '确认卸载内置 SUWAYOMI 内核与 JRE 21 运行时？云端书库收藏与阅读进度将保留。',
      confirmLabel: '确认卸载',
      danger: true,
    });
    if (!ok) return;
    await runSuwayomiAction('uninstall', () => api.suwayomiUninstall(false), 'SUWAYOMI 内核已卸载');
  };

  const triggerScan = async (force: boolean, scrape = false) => {
    try {
      const res = await api.triggerScan(force, scrape);
      setScanStatus(res.scan);
      toast(scrape ? '已启动扫描并自动刮削' : force ? '已启动强制全量重扫' : '已启动全库增量扫描');
      if (!res.scan.running) {
        onLibraryChanged();
        await load();
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const triggerScrapeMissing = async () => {
    try {
      const res = await api.triggerScrapeMissing(300);
      setScrapeStatus(res.scrape);
      toast('已启动元数据与分级补全');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const clearCaches = async (thumbs: boolean, extracted: boolean) => {
    const ok = await confirm({
      title: '清理本地缓存',
      message: '清理后将在下次访问封面或压缩包时按需重新生成，确认继续？',
      confirmLabel: '确认清理',
    });
    if (!ok) return;
    try {
      const res = await api.clearCache(thumbs, extracted);
      toast(`清理完成：缩略图 ${res.thumbs_cleared} 项，解压缓存 ${res.extracted_cleared} 项`);
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAdminUserEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    const { mode, target } = editTarget;
    setEditErr('');
    if (mode === 'username') {
      const next = editValue.trim();
      if (!next || /\s/.test(next) || next.length > 48) {
        setEditErr('账号名不能为空、不可包含空格且不超过 48 个字符。');
        return;
      }
      setEditSaving(true);
      try {
        const res = await api.updateUser(target.id, { username: next });
        if (target.id === currentUser.id) onUserUpdated(res.user);
        toast('账号名称已更新');
        setEditTarget(null);
        await load();
      } catch (err) {
        setEditErr(err instanceof Error ? err.message : String(err));
      } finally {
        setEditSaving(false);
      }
    } else {
      if (editValue.length < 6) {
        setEditErr('密码长度不少于 6 位。');
        return;
      }
      setEditSaving(true);
      try {
        await api.updateUser(target.id, { password: editValue });
        toast('密码已重置，旧会话已失效');
        setEditTarget(null);
      } catch (err) {
        setEditErr(err instanceof Error ? err.message : String(err));
      } finally {
        setEditSaving(false);
      }
    }
  };

  const telemetry = (() => {
    if (scanStatus?.running) {
      return {
        cls: '',
        text: `SCANNING // 已扫描 ${scanStatus.scanned} · 新增 ${scanStatus.added} · 更新 ${scanStatus.updated}`,
      };
    }
    if (scrapeStatus?.running) {
      return {
        cls: '',
        text: `SCRAPING // ${scrapeStatus.processed}/${scrapeStatus.total} · 成功 ${scrapeStatus.scraped} · 当前 ${scrapeStatus.current_item || '-'}`,
      };
    }
    if (scanStatus?.errors && scanStatus.errors.length > 0) {
      return { cls: 'err', text: `ERROR // ${scanStatus.errors[0]}` };
    }
    if (scrapeStatus?.finished_at && (!scanStatus?.finished_at || scrapeStatus.finished_at >= scanStatus.finished_at)) {
      return {
        cls: 'ok',
        text: `SCRAPE DONE // 处理 ${scrapeStatus.processed} · 补全 ${scrapeStatus.scraped} · 跳过 ${scrapeStatus.failed}`,
      };
    }
    if (scanStatus?.finished_at) {
      return {
        cls: 'ok',
        text: `SCAN DONE // 扫描 ${scanStatus.scanned} · 新增 ${scanStatus.added} · 更新 ${scanStatus.updated} · 移除 ${scanStatus.removed}`,
      };
    }
    return { cls: '', text: 'IDLE // 扫盘索引与在线元数据刮削就绪' };
  })();

  const tcMode = (form.transcode_mode || (form.webp_transcode === false ? 'off' : 'always')) as TranscodeMode;
  const tcFmt = (form.transcode_format || 'webp') as TranscodeFormat;
  const rawQuality = String(form.transcode_quality || 'standard');
  const tcQuality: TranscodeQuality =
    rawQuality === 'high' || rawQuality === 'lossless' ? rawQuality : 'standard';

  const tcQualityLabel: Record<TranscodeQuality, string> = {
    standard: '80% 省流',
    high: '90% 标准',
    lossless: '100% 无损',
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM CONTROL CENTER"
        title="SETTINGS // 系统设置"
        desc={
          isAdmin
            ? '统一管理界面显示、阅读转码、网络代理、扫盘刮削、通知推送与账号权限。'
            : '管理个人界面显示、图像转码与阅读器偏好设置，配置跟随账号自动保存。'
        }
      />

      {/* 4-Card KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="TRANSCODE // 图像转码"
          value={tcMode === 'off' ? 'OFF' : tcFmt.toUpperCase()}
          sub={
            tcMode === 'off'
              ? '直出原始图像文件'
              : `${tcQualityLabel[tcQuality]} · ${tcMode === 'cellular' ? '仅移动流量' : '默认启用'}`
          }
          tone={tcMode !== 'off' ? 'ok' : 'default'}
        />
        {isAdmin ? (
          <>
            <KpiCard
              label="PROXY // 网络代理"
              value={form.proxy_enabled ? 'ENABLED' : 'DIRECT'}
              sub={form.proxy_enabled ? '出站刮削与云端源走代理' : '当前使用直连网络出口'}
              tone={form.proxy_enabled ? 'ok' : 'default'}
            />
            <KpiCard
              label="ACCOUNTS // 账号权限"
              value={users.length || 1}
              sub="当前已注册账号总数"
              tone="default"
            />
            <KpiCard
              label="NOTIFY // 推送通知"
              value={
                (form.stream_mode && form.stream_mode !== 'NONE') || form.ntfy_enabled
                  ? 'ENABLED'
                  : 'OFF'
              }
              sub={
                form.ntfy_enabled
                  ? form.notify_channel === 'email'
                    ? '邮件转发追更通知'
                    : 'NTFY 追更推送'
                  : '追更推送与邮件通知状态'
              }
              tone={
                (form.stream_mode && form.stream_mode !== 'NONE') || form.ntfy_enabled
                  ? 'ok'
                  : 'default'
              }
            />
          </>
        ) : (
          <>
            <KpiCard
              label="LAYOUT // 浏览布局"
              value={form.browse_layout === 'waterfall' ? '瀑布流' : '分页模式'}
              sub={`每页加载 ${Number(form.page_size) || 30} 部`}
              tone="default"
            />
            <KpiCard
              label="DENSITY // 卡片密度"
              value={
                form.card_density === 'comfortable'
                  ? '舒适'
                  : form.card_density === 'compact'
                    ? '紧凑'
                    : '标准'
              }
              sub="当前列表封面尺寸预设"
              tone="default"
            />
            <KpiCard
              label="ACCOUNTS // 账号权限"
              value="USER"
              sub="个人偏好跟随账号保存"
              tone="default"
            />
          </>
        )}
      </div>

      {/* 01-07 Settings Panels: single sequential column on half-screen, balanced shortest-column 2-col on fullscreen */}
      {(() => {
        const panelDisplay = (
          <Panel
            idx="01"
            title="DISPLAY // 界面显示设置"
            tag={`${Number(form.page_size) || 30} / PAGE`}
            bodyClassName="p-4 flex flex-col gap-3"
          >
            <PrefRow
              title="浏览布局模式"
              desc="选择列表的翻页或瀑布流自动追加方式。"
              control={
                <OptionGroup<'pagination' | 'waterfall'>
                  value={(form.browse_layout as 'pagination' | 'waterfall') || 'pagination'}
                  onChange={v => void updatePersonalPref({ browse_layout: v })}
                  options={[
                    { value: 'pagination', label: '分页模式' },
                    { value: 'waterfall', label: '瀑布流' },
                  ]}
                />
              }
            />
            <PrefRow
              title="卡片显示密度"
              desc="调整列表单行展示的封面尺寸与列数。"
              control={
                <OptionGroup<CardDensity>
                  value={(form.card_density as CardDensity) || 'standard'}
                  onChange={v => void updatePersonalPref({ card_density: v })}
                  options={[
                    { value: 'comfortable', label: '舒适' },
                    { value: 'standard', label: '标准' },
                    { value: 'compact', label: '紧凑' },
                  ]}
                />
              }
            />
            <PrefRow
              title="每页加载数量"
              desc="控制分页模式的单页数量或瀑布流的单次追加数量。"
              control={
                <OptionGroup<number>
                  value={Number(form.page_size) || 30}
                  onChange={v => void updatePersonalPref({ page_size: v })}
                  options={[
                    { value: 30, label: '30' },
                    { value: 50, label: '50' },
                    { value: 80, label: '80' },
                    { value: 100, label: '100' },
                  ]}
                />
              }
            />
          </Panel>
        );

        const panelProxy = isAdmin ? (
            <Panel
              idx="03"
              title="PROXY // 网络代理设置"
              tag={dirtyPanel.net ? 'UNSAVED' : form.proxy_enabled ? 'ENABLED' : 'DIRECT'}
              tagTone={dirtyPanel.net ? 'warn' : form.proxy_enabled ? 'ok' : ''}
              bodyClassName="p-4 flex flex-col gap-3"
            >
              <PrefRow
                title="启用网络代理"
                desc={
                  <>
                    <div>开启：外网刮削、云端书源与离线词典下载通过下方代理出口访问。</div>
                    <div>关闭：全部外网请求走容器直连网络。</div>
                  </>
                }
                control={
                  <Switch
                    checked={Boolean(form.proxy_enabled)}
                    onCheckedChange={v => patchAdminField('net', 'proxy_enabled', v)}
                  />
                }
              />
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Field
                  label="代理服务地址"
                  optional
                  value={form.proxy_url || ''}
                  onChange={e => patchAdminField('net', 'proxy_url', e.target.value)}
                  hint="支持 HTTP、HTTPS、SOCKS5 或 SOCKS5H 地址。"
                />
                <Field
                  label="GITHUB 镜像加速前缀"
                  optional
                  value={form.suwayomi_github_mirror || ''}
                  onChange={e => patchAdminField('net', 'suwayomi_github_mirror', e.target.value)}
                  hint="用于加速云端内核与离线词典的 GITHUB 资源拉取，留空走直连或上方代理。"
                />
              </div>
              <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
                {dirtyPanel.net ? (
                  <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
                ) : (
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
                )}
                <Button
                  variant="accent"
                  disabled={savingPanel === 'net' || !dirtyPanel.net}
                  onClick={() => void saveAdminPanel('net', ADMIN_PANEL_KEYS.net)}
                >
                  {savingPanel === 'net' ? '保存中...' : 'APPLY // 保存'}
                </Button>
              </div>
            </Panel>
        ) : null;

        const panelCloud = isAdmin ? (
          <Panel
            idx="04"
            title="CLOUD // 云端书库设置"
            tag={
              dirtyPanel.cloud
                ? 'UNSAVED'
                : form.cloud_enabled
                  ? suwayomiStatus?.state === 'running'
                    ? 'RUNNING'
                    : suwayomiStatus?.state === 'downloading'
                      ? 'DOWNLOADING'
                      : suwayomiStatus?.state === 'external'
                        ? 'EXTERNAL'
                        : 'ENABLED'
                  : 'OFF'
            }
            tagTone={
              dirtyPanel.cloud
                ? 'warn'
                : form.cloud_enabled &&
                    (suwayomiStatus?.state === 'running' ||
                      suwayomiStatus?.state === 'downloading' ||
                      suwayomiStatus?.state === 'external')
                  ? 'ok'
                  : ''
            }
            bodyClassName="p-4 flex flex-col gap-3.5"
          >
            <PrefRow
              title="开启云端书库功能"
              desc={
                <>
                  <div>开启：启用 SUWAYOMI 云端书库内核、扩展仓库与云端追更功能，顶部显示「云端书源」入口。</div>
                  <div>关闭：停用云端书库并自动停止内置 SUWAYOMI 内核进程，仅保留本地书库。</div>
                </>
              }
              control={
                <Switch
                  checked={Boolean(form.cloud_enabled)}
                  onCheckedChange={v => patchAdminField('cloud', 'cloud_enabled', v)}
                />
              }
            />

            {Boolean(form.cloud_enabled) && (
              <>
                <PrefRow
                  title="托管云端内核"
                  desc={
                    <>
                      <div>开启：自动拉取最新 SUWAYOMI-Server 内核（缺失 Java 21 时一并拉取 Temurin JRE 21）并在本容器内自动托管运行。</div>
                      <div>关闭：不下载内置内核，直接连接已部署的外部 SUWAYOMI 服务。</div>
                    </>
                  }
                  control={
                    <Switch
                      checked={form.suwayomi_auto_download !== false}
                      onCheckedChange={v => patchAdminField('cloud', 'suwayomi_auto_download', v)}
                    />
                  }
                />

                {form.suwayomi_auto_download !== false ? (
                  <>
                    {suwayomiStatus?.state === 'downloading' ? (
                      (() => {
                        const pct = Math.max(
                          0,
                          Math.min(100, Math.round(Number(suwayomiStatus.progress_pct) || 0)),
                        );
                        return (
                          <div className="ef-telemetry flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap ef-mono text-[11.5px] font-bold">
                              <span>{formatSuwayomiStage(suwayomiStatus.stage)}</span>
                              <span className="tabular-nums">
                                {pct}% · {formatSuwayomiMb(suwayomiStatus.downloaded_bytes)} /{' '}
                                {formatSuwayomiMb(suwayomiStatus.total_bytes)} MB
                              </span>
                            </div>
                            <div className="h-1.5 bg-[var(--surface-3)] overflow-hidden">
                              <div
                                className="h-full bg-[var(--accent-ui)] transition-all"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })()
                    ) : suwayomiStatus?.state === 'running' ? (
                      <div className="ef-telemetry ok">
                        {`SUWAYOMI RUNNING · ${suwayomiStatus.version || 'READY'} · JAVA ${
                          suwayomiStatus.java_version || '21'
                        } · PID ${suwayomiStatus.pid ?? '-'}`}
                      </div>
                    ) : suwayomiStatus?.state === 'starting' ? (
                      <div className="ef-telemetry run">SUWAYOMI STARTING · 正在启动内核并加载扩展...</div>
                    ) : suwayomiStatus?.state === 'not_installed' ? (
                      <div className="ef-telemetry">
                        未安装内核 · 点击「APPLY // 保存」或「立即下载内核」自动拉取。
                      </div>
                    ) : suwayomiStatus?.state === 'error' ? (
                      <div className="ef-telemetry err">
                        {`异常：${suwayomiStatus.error || '未知错误'}`}
                      </div>
                    ) : suwayomiStatus?.state === 'stopped' ? (
                      <div className="ef-telemetry">
                        {`内核已停止 (${suwayomiStatus.version || '已安装'})`}
                      </div>
                    ) : suwayomiStatus?.state === 'external' ? (
                      <div className="ef-telemetry ok">
                        {`EXTERNAL · ${suwayomiStatus.endpoint || '外部 SUWAYOMI 服务'}`}
                      </div>
                    ) : suwayomiStatus?.state === 'disabled' ? (
                      <div className="ef-telemetry">内核已停用 · 开启云端书库后自动启用。</div>
                    ) : (
                      <div className="ef-telemetry">正在读取 SUWAYOMI 内核状态...</div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <Field
                        label="内置监听端口"
                        type="number"
                        min={1024}
                        max={65535}
                        value={String(form.suwayomi_port ?? 14567)}
                        onChange={e =>
                          patchAdminField('cloud', 'suwayomi_port', Number(e.target.value) || 14567)
                        }
                        hint="仅监听 127.0.0.1 回环地址，默认 14567。"
                      />
                      <Field
                        label="追更轮询周期"
                        type="number"
                        min={0}
                        max={168}
                        value={String(form.cloud_poll_hours ?? 4)}
                        onChange={e =>
                          patchAdminField('cloud', 'cloud_poll_hours', Number(e.target.value) || 0)
                        }
                        hint="单位小时，填 0 停用自动追更。"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={suwayomiBusy !== null}
                        onClick={() =>
                          void runSuwayomiAction(
                            'download',
                            () => api.suwayomiDownload(),
                            '已开始下载 SUWAYOMI 内核',
                          )
                        }
                      >
                        {suwayomiBusy === 'download' ? '下载中...' : '立即下载 / 更新内核'}
                      </Button>
                      {suwayomiStatus?.installed &&
                        (suwayomiStatus.state === 'running' || suwayomiStatus.state === 'starting' ? (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={suwayomiBusy !== null}
                              onClick={() =>
                                void runSuwayomiAction(
                                  'restart',
                                  () => api.suwayomiRestart(),
                                  '正在重启 SUWAYOMI 内核',
                                )
                              }
                            >
                              {suwayomiBusy === 'restart' ? '重启中...' : '重启'}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={suwayomiBusy !== null}
                              onClick={() =>
                                void runSuwayomiAction(
                                  'stop',
                                  () => api.suwayomiStop(),
                                  'SUWAYOMI 内核已停止',
                                )
                              }
                            >
                              {suwayomiBusy === 'stop' ? '停止中...' : '停止'}
                            </Button>
                          </>
                        ) : suwayomiStatus.state === 'stopped' || suwayomiStatus.state === 'error' ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={suwayomiBusy !== null}
                            onClick={() =>
                              void runSuwayomiAction(
                                'start',
                                () => api.suwayomiStart(),
                                '正在启动 SUWAYOMI 内核',
                              )
                            }
                          >
                            {suwayomiBusy === 'start' ? '启动中...' : '启动'}
                          </Button>
                        ) : null)}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={suwayomiBusy !== null}
                        onClick={() => void handleSuwayomiTest()}
                      >
                        {suwayomiBusy === 'test' ? '测试中...' : '▶ 测试连接'}
                      </Button>
                      {suwayomiStatus?.installed && (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={suwayomiBusy !== null}
                          onClick={() => void handleSuwayomiUninstall()}
                        >
                          {suwayomiBusy === 'uninstall' ? '卸载中...' : '卸载内核'}
                        </Button>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="md:col-span-2">
                        <Field
                          label="外部服务地址"
                          value={form.suwayomi_external_url || ''}
                          onChange={e =>
                            patchAdminField('cloud', 'suwayomi_external_url', e.target.value)
                          }
                          hint="填写外部 SUWAYOMI 服务根地址。"
                        />
                      </div>
                      <Field
                        label="认证用户名"
                        optional
                        value={form.suwayomi_auth_user || ''}
                        onChange={e =>
                          patchAdminField('cloud', 'suwayomi_auth_user', e.target.value)
                        }
                      />
                      <Field
                        label="认证密码"
                        optional
                        passwordToggle
                        value={form.suwayomi_auth_pass || ''}
                        placeholder={
                          form.suwayomi_has_auth_pass
                            ? '已保存密码，留空保持不变'
                            : '未启用认证可留空'
                        }
                        onChange={e =>
                          patchAdminField('cloud', 'suwayomi_auth_pass', e.target.value)
                        }
                      />
                      <Field
                        label="追更轮询周期"
                        type="number"
                        min={0}
                        max={168}
                        value={String(form.cloud_poll_hours ?? 4)}
                        onChange={e =>
                          patchAdminField('cloud', 'cloud_poll_hours', Number(e.target.value) || 0)
                        }
                        hint="单位小时，填 0 停用自动追更。"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={suwayomiBusy !== null}
                        onClick={() =>
                          void handleSuwayomiTest({
                            url: form.suwayomi_external_url,
                            auth_user: form.suwayomi_auth_user,
                            auth_pass:
                              form.suwayomi_auth_pass ||
                              (form.suwayomi_has_auth_pass ? '__KEEP__' : ''),
                          })
                        }
                      >
                        {suwayomiBusy === 'test' ? '测试中...' : '▶ 测试连接'}
                      </Button>
                    </div>
                  </>
                )}
              </>
            )}

            {suwayomiTestMsg && (
              <div className={`ef-telemetry ${suwayomiTestMsg.kind}`}>{suwayomiTestMsg.text}</div>
            )}

            <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
              {dirtyPanel.cloud ? (
                <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
              ) : (
                <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
              )}
              <Button
                variant="accent"
                disabled={savingPanel === 'cloud' || !dirtyPanel.cloud}
                onClick={() => void saveAdminPanel('cloud', ADMIN_PANEL_KEYS.cloud)}
              >
                {savingPanel === 'cloud' ? '保存中...' : 'APPLY // 保存'}
              </Button>
            </div>
          </Panel>
        ) : null;

        const panelReader = (
        <Panel
          idx="02"
          title="READER // 阅读转码设置"
          tag={tcMode === 'off' ? 'ORIGINAL' : `${tcFmt.toUpperCase()} · ${tcQuality.toUpperCase()}`}
          bodyClassName="p-4 flex flex-col gap-3"
        >
          <PrefRow
            title="图像转码策略"
            desc="控制加载漫画与 PDF 页面时的实时压缩策略，阅读器内可随时切换原图。"
            control={
              <OptionGroup<TranscodeMode>
                value={tcMode}
                onChange={v =>
                  void updatePersonalPref({
                    transcode_mode: v,
                    webp_transcode: v !== 'off',
                  })
                }
                options={[
                  { value: 'always', label: '默认转码' },
                  { value: 'cellular', label: '仅移动流量' },
                  { value: 'off', label: '默认原图' },
                ]}
              />
            }
          />
          <PrefRow
            title="转码输出格式"
            desc="WEBP 均衡快速，AVIF 压缩率最高，JPEG 兼容性最佳。"
            control={
              <OptionGroup<TranscodeFormat>
                value={tcFmt}
                onChange={v => void updatePersonalPref({ transcode_format: v })}
                options={[
                  { value: 'webp', label: 'WEBP' },
                  { value: 'avif', label: 'AVIF' },
                  { value: 'jpeg', label: 'JPEG' },
                ]}
              />
            }
          />
          <PrefRow
            title="转码目标画质"
            desc="控制压缩质量与最大输出分辨率，100% 无损保留原始尺寸。"
            control={
              <OptionGroup<TranscodeQuality>
                value={tcQuality}
                onChange={v => void updatePersonalPref({ transcode_quality: v })}
                options={[
                  { value: 'standard', label: '80% 省流' },
                  { value: 'high', label: '90% 标准' },
                  { value: 'lossless', label: '100% 无损' },
                ]}
              />
            }
          />
          {isAdmin && (
            <div className="pt-3 border-t border-[var(--border)] flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div className="flex flex-col gap-1 min-w-0">
                  <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                    DICT // 动态词典注册表 ({dictPacks.length})
                  </span>
                  <span className="text-[11.5px] text-[var(--text-2)]">
                    支持官方开放词典包自动拉取与本地权威词库（MDX / StarDict / Yomitan）合规导入，同语种内按优先级顺序查词。
                  </span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap ml-auto">
                  {!allBuiltinDictsReady ? (
                    <Button
                      size="sm"
                      variant="accent"
                      disabled={dictAction !== null || anyDictBusy || builtinDictPacks.length === 0}
                      onClick={() => void handleDictInstall({ all: true })}
                    >
                      {dictAction === 'all' ? '安装中...' : '+ 一键安装全部官方包'}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={dictAction !== null || anyDictBusy}
                      onClick={() => void handleDictInstall({ all: true })}
                    >
                      {dictAction === 'all' ? '更新中...' : '↻ 更新全部官方包'}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={dictRefreshing || dictAction !== null}
                    onClick={() => void handleDictRefreshCatalog()}
                  >
                    {dictRefreshing ? '刷新中...' : '↻ 刷新目录'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={dictAction !== null}
                    onClick={() => void handleDictScanImports()}
                  >
                    {dictAction === 'scan-imports' ? '扫描中...' : '扫描导入目录'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={dictAction !== null}
                    onClick={() => {
                      setDictImportErr('');
                      setDictImportOpen(true);
                    }}
                  >
                    + 导入本地词典
                  </Button>
                </div>
              </div>

              {(() => {
                const grouped = new Map<string, { meta: DictLanguageMeta; items: DictPackRecord[] }>();
                for (const langMeta of dictLanguages) {
                  grouped.set(langMeta.code, { meta: langMeta, items: [] });
                }
                for (const pack of dictPacks) {
                  const code = pack.source_lang || 'und';
                  if (!grouped.has(code)) {
                    grouped.set(code, {
                      meta: {
                        code,
                        label: pack.source_lang_label || code.toUpperCase(),
                        short_label: code.toUpperCase(),
                      },
                      items: [],
                    });
                  }
                  grouped.get(code)!.items.push(pack);
                }
                const groups = Array.from(grouped.values())
                  .map(g => ({
                    meta: g.meta,
                    items: [...g.items].sort(
                      (a, b) => a.priority - b.priority || a.name.localeCompare(b.name),
                    ),
                  }))
                  .filter(g => g.items.length > 0);

                if (groups.length === 0) {
                  return (
                    <div className="p-3 bg-[var(--surface-2)] border border-[var(--border)] text-[12px] text-[var(--text-2)]">
                      暂无词典目录数据，可点击「刷新目录」拉取官方开放词典或「导入本地词典」。
                    </div>
                  );
                }

                return (
                  <div className="flex flex-col gap-3">
                    {groups.map(({ meta, items }) => (
                      <div
                        key={meta.code}
                        className="flex flex-col bg-[var(--surface-2)] border border-[var(--border)]"
                      >
                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-[var(--surface-3)] border-b border-[var(--border)]">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="ef-mono text-[10.5px] font-bold px-1.5 py-0.5 bg-[var(--surface)] border border-[var(--border-strong)] text-[var(--text)]">
                              {meta.short_label || meta.code.toUpperCase()}
                            </span>
                            <span className="text-[12.5px] font-extrabold text-[var(--text)] truncate">
                              {meta.label || meta.code.toUpperCase()}
                            </span>
                          </div>
                          <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)] shrink-0">
                            {items.filter(i => i.installed || i.state === 'ready').length} / {items.length} READY
                          </span>
                        </div>

                        {items.map((pack, idx) => {
                          const badge = formatDictBadge(pack);
                          const packBusy = pack.state === 'downloading' || pack.state === 'building';
                          const packQueued = Boolean(pack.stage?.includes('排队'));
                          const installed = Boolean(pack.installed || pack.state === 'ready');
                          const pctText = Math.round(Number(pack.progress_pct) || 0);
                          const dlBytes = Number(pack.downloaded_bytes) || 0;
                          const totBytes = Number(pack.total_bytes) || 0;
                          const progressPct = packQueued
                            ? 0
                            : Math.max(4, Math.min(100, Number(pack.progress_pct) || 0));
                          const dirTargets =
                            pack.target_langs && pack.target_langs.length > 0
                              ? pack.target_langs.map(t => t.toUpperCase()).join(' / ')
                              : pack.source_lang.toUpperCase();
                          const directionLabel = `${pack.source_lang.toUpperCase()} → ${dirTargets}`;
                          const isImported = pack.origin === 'imported';

                          return (
                            <div
                              key={pack.id}
                              className={`flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 min-w-0 ${
                                idx > 0 ? 'border-t border-[var(--border)]' : ''
                              }`}
                            >
                              <div className="flex flex-col gap-1 min-w-0 flex-1 basis-[260px]">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[12.5px] font-bold text-[var(--text)]">
                                    {pack.name}
                                  </span>
                                  <span className={`ef-tag ${isImported ? 'accent' : ''}`}>
                                    {isImported
                                      ? `本地导入 · ${(pack.format || 'LOCAL').toUpperCase()}`
                                      : '官方开放包'}
                                  </span>
                                  <span className="ef-tag">{directionLabel}</span>
                                  <span className={`ef-tag ${badge.tone}`}>{badge.text}</span>
                                </div>
                                {(pack.coverage_desc || pack.sources) && (
                                  <span className="text-[11px] text-[var(--text-2)] break-words">
                                    {pack.coverage_desc || pack.sources}
                                  </span>
                                )}
                                {packBusy && (
                                  <div className="flex flex-col gap-1 w-full max-w-[360px] pt-0.5">
                                    <div className="flex items-center justify-between gap-2 ef-mono text-[10.5px] font-bold text-[var(--text-2)]">
                                      <span className="break-words">
                                        {pack.stage || (pack.state === 'building' ? '构建中' : '下载中')}
                                      </span>
                                      <span className="tabular-nums shrink-0">
                                        {packQueued
                                          ? '排队中'
                                          : pack.state === 'downloading' && totBytes > 0
                                            ? `${pctText}% · ${formatSuwayomiMb(dlBytes)} / ${formatSuwayomiMb(totBytes)} MB`
                                            : pack.state === 'downloading' && dlBytes > 0
                                              ? `${pctText}% · ${formatSuwayomiMb(dlBytes)} MB`
                                              : `${pctText}%`}
                                      </span>
                                    </div>
                                    <div className="h-1.5 bg-[var(--surface-3)] overflow-hidden">
                                      <div
                                        className="h-full bg-[var(--accent-ui)] transition-all"
                                        style={{ width: `${progressPct}%` }}
                                      />
                                    </div>
                                  </div>
                                )}
                                {(installed || badge.text === 'READY') && (
                                  <span className="ef-mono text-[10.5px] text-[var(--text-3)]">
                                    {(Number(pack.entry_count) || 0).toLocaleString('zh-CN')} 条 ·{' '}
                                    {formatBytes(Number(pack.size_bytes) || 0)} · 优先级 #{idx + 1}
                                  </span>
                                )}
                                {badge.text === 'READY' &&
                                  Array.isArray(pack.warnings) &&
                                  pack.warnings.length > 0 && (
                                    <span className="text-[11px] font-semibold text-[var(--warn)] break-words">
                                      {pack.warnings.join('；')}（可稍后点击「↻ 更新」补齐）
                                    </span>
                                  )}
                                {pack.state === 'error' && pack.error && (
                                  <span className="text-[11px] font-bold text-[var(--danger)] break-words">
                                    {pack.error}
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0 ml-auto flex-wrap">
                                {installed && (
                                  <Switch
                                    checked={pack.enabled !== false}
                                    disabled={dictAction !== null}
                                    title={pack.enabled !== false ? '已启用查词' : '已停用查词'}
                                    onCheckedChange={checked =>
                                      void handleDictToggleEnabled(pack, checked)
                                    }
                                  />
                                )}
                                {items.length > 1 && (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={dictAction !== null || idx === 0}
                                      title="上移优先级"
                                      onClick={() => void handleDictMovePriority(items, idx, -1)}
                                    >
                                      ↑
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={dictAction !== null || idx === items.length - 1}
                                      title="下移优先级"
                                      onClick={() => void handleDictMovePriority(items, idx, 1)}
                                    >
                                      ↓
                                    </Button>
                                  </>
                                )}
                                {packBusy ? (
                                  <Button size="sm" variant="outline" disabled>
                                    {packQueued
                                      ? '排队中...'
                                      : pack.state === 'building'
                                        ? '构建中...'
                                        : `下载中 ${pctText}%`}
                                  </Button>
                                ) : pack.state === 'error' ? (
                                  <>
                                    {!isImported && (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={dictAction !== null}
                                        onClick={() =>
                                          void handleDictInstall({
                                            dictId: pack.id,
                                            label: pack.name,
                                          })
                                        }
                                      >
                                        ↻ 重试
                                      </Button>
                                    )}
                                    {(installed || isImported) && (
                                      <Button
                                        size="sm"
                                        variant="danger"
                                        disabled={dictAction !== null}
                                        onClick={() => void handleDictDelete(pack)}
                                      >
                                        {dictAction === `delete:${pack.id}`
                                          ? '处理中...'
                                          : isImported
                                            ? '删除'
                                            : '卸载'}
                                      </Button>
                                    )}
                                  </>
                                ) : installed ? (
                                  <>
                                    {!isImported && (
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={dictAction !== null}
                                        onClick={() =>
                                          void handleDictInstall({
                                            dictId: pack.id,
                                            label: pack.name,
                                          })
                                        }
                                      >
                                        ↻ 更新
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="danger"
                                      disabled={dictAction !== null}
                                      onClick={() => void handleDictDelete(pack)}
                                    >
                                      {dictAction === `delete:${pack.id}`
                                        ? '处理中...'
                                        : isImported
                                          ? '删除'
                                          : '卸载'}
                                    </Button>
                                  </>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={dictAction !== null}
                                    onClick={() =>
                                      void handleDictInstall({
                                        dictId: pack.id,
                                        label: pack.name,
                                      })
                                    }
                                  >
                                    + 安装
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          )}
        </Panel>
        );

        const panelScanner = isAdmin ? (
        <Panel
          idx="05"
          title="SCANNER // 扫盘刮削设置"
          tag={dirtyPanel.library ? 'UNSAVED' : `${(form.library_roots || []).length} ROOTS`}
          tagTone={dirtyPanel.library ? 'warn' : ''}
          bodyClassName="p-4 flex flex-col gap-4"
        >
          <div className={`ef-telemetry ${telemetry.cls}`}>{telemetry.text}</div>

          {/* 3 Standard Action Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScan(false, false)}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.01 // INCREMENTAL INDEX
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">扫描全库</span>
              <span className="text-[12px] text-[var(--text-2)]">
                跳过未变更目录，快速检索新增漫画、多卷系列与文书文件。
              </span>
            </button>

            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScrapeMissing()}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.02 // METADATA BACKFILL
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">刮削数据</span>
              <span className="text-[12px] text-[var(--text-2)]">
                按作品语种自动匹配公开书目接口，补全缺失简介、标签与年龄分级。
              </span>
            </button>

            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScan(false, true)}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.03 // FULL SYNC
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">扫描并刮削</span>
              <span className="text-[12px] text-[var(--text-2)]">
                完成书库扫描入库后自动启动在线元数据与年龄分级补全任务。
              </span>
            </button>
          </div>

          {/* Cache Telemetry + Cache Limits + Maintenance Actions */}
          <div className="flex flex-col gap-2.5 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)] min-w-0 max-w-full">
            <div className="ef-mono text-[11.5px] text-[var(--text-2)] break-words">
              CACHE // 缩略图与转码 {cacheStats.thumb_files} 项 ({formatBytes(cacheStats.thumb_bytes)}) · 解压缓存{' '}
              {cacheStats.extracted_files} 项 ({formatBytes(cacheStats.extracted_bytes)})
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field
                label="解压缓存上限"
                type="number"
                min={32}
                max={131072}
                step={64}
                value={String(form.extract_cache_max_mb ?? 1024)}
                onChange={e => patchAdminField('library', 'extract_cache_max_mb', Number(e.target.value) || 1024)}
                hint="单位 MB，超出上限后自动按最久未用淘汰。"
              />
              <Field
                label="转码缓存上限"
                type="number"
                min={32}
                max={65536}
                step={64}
                value={String(form.thumb_cache_max_mb ?? 512)}
                onChange={e => patchAdminField('library', 'thumb_cache_max_mb', Number(e.target.value) || 512)}
                hint="单位 MB，超出上限后自动按最久未用淘汰。"
              />
            </div>
            <div className="flex items-center gap-2 flex-wrap min-w-0 max-w-full">
              <Button size="sm" variant="outline" disabled={anyJobRunning} onClick={() => void triggerScan(true, false)}>
                ↻ 强制全量重扫
              </Button>
              <Button size="sm" variant="outline" onClick={() => void clearCaches(true, false)}>
                清理图像缓存
              </Button>
              <Button size="sm" variant="outline" onClick={() => void clearCaches(false, true)}>
                清理压缩缓存
              </Button>
              <Button size="sm" variant="outline" disabled={diagLoading} onClick={() => void handleDiagnostics()}>
                {diagLoading ? '诊断中...' : '系统诊断'}
              </Button>
            </div>
          </div>

          {/* Unified Library Roots List (aligned with VOICE HUB, no custom library naming) */}
          <div className="flex flex-col gap-2.5 p-3 bg-[var(--surface-2)] border border-[var(--border)]">
            <div className="flex items-center justify-between gap-2">
              <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                LIBRARIES // 书库目录列表 ({(form.library_roots || []).length})
              </span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const next: LibraryRootConfig[] = [
                    ...(form.library_roots || []),
                    { path: '/LIBRARY', kind_hint: 'auto', structure: 'auto' },
                  ];
                  patchAdminField('library', 'library_roots', next);
                }}
              >
                + 添加目录
              </Button>
            </div>
            {(form.library_roots || []).length === 0 ? (
              <div className="text-[12px] text-[var(--text-2)]">
                请添加一个或多个容器内挂载目录，自动模式可兼容单根目录与多分类子目录结构。
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {(form.library_roots || []).map((lr, idx) => (
                  <div key={idx} className="p-3 bg-[var(--surface)] border border-[var(--border-strong)] flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="ef-mono text-[10.5px] font-bold px-1.5 py-0.5 bg-[var(--surface-2)] border border-[var(--border)] text-[var(--text-3)] shrink-0">
                          #{String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className="text-[12.5px] font-bold text-[var(--text)] truncate">
                          书库目录 {String(idx + 1).padStart(2, '0')}
                        </span>
                      </div>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={(form.library_roots || []).length <= 1}
                        onClick={() => {
                          const next = (form.library_roots || []).filter((_, i) => i !== idx);
                          patchAdminField('library', 'library_roots', next);
                        }}
                      >
                        移除
                      </Button>
                    </div>
                    <Field
                      label="目录挂载路径"
                      value={lr.path}
                      onChange={e => {
                        const next = [...(form.library_roots || [])];
                        next[idx] = { ...lr, path: e.target.value };
                        patchAdminField('library', 'library_roots', next);
                      }}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Dropdown
                        size="sm"
                        value={lr.kind_hint}
                        onChange={v => {
                          const next = [...(form.library_roots || [])];
                          next[idx] = { ...lr, kind_hint: v as LibraryRootConfig['kind_hint'] };
                          patchAdminField('library', 'library_roots', next);
                        }}
                        options={[
                          { value: 'auto', label: '类型：自动识别' },
                          { value: 'ebook', label: '类型：文书书库' },
                          { value: 'manga', label: '类型：漫画书库' },
                        ]}
                      />
                      <Dropdown
                        size="sm"
                        value={lr.structure}
                        onChange={v => {
                          const next = [...(form.library_roots || [])];
                          next[idx] = { ...lr, structure: v as LibraryRootConfig['structure'] };
                          patchAdminField('library', 'library_roots', next);
                        }}
                        options={[
                          { value: 'auto', label: '结构：自动兼容' },
                          { value: 'categorized', label: '结构：分类目录+多卷系列' },
                          { value: 'collections', label: '结构：作者合集/单本两级' },
                          { value: 'flat', label: '结构：平铺单本' },
                        ]}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="text-[11.5px] text-[var(--text-2)]">
              支持配置多个容器内挂载目录，自动模式可兼容单根目录与多分类子目录结构。
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <PrefRow
              title="目录扫描深度"
              desc="设置从根目录向下检索作品目录的最大层级。"
              control={
                <OptionGroup<number>
                  value={Number(form.scan_depth ?? 4)}
                  onChange={v => patchAdminField('library', 'scan_depth', v)}
                  options={[
                    { value: 1, label: '1 层' },
                    { value: 2, label: '2 层' },
                    { value: 3, label: '3 层' },
                    { value: 4, label: '4 层' },
                    { value: 5, label: '5 层' },
                  ]}
                />
              }
            />

            <PrefRow
              title="定时扫描周期"
              desc="按设定周期自动检索新增目录并执行增量入库。"
              control={
                <OptionGroup<number>
                  value={Number(form.auto_scan_hours ?? 6)}
                  onChange={v => patchAdminField('library', 'auto_scan_hours', v)}
                  options={[
                    { value: 0, label: '关闭' },
                    { value: 1, label: '1 小时' },
                    { value: 6, label: '6 小时' },
                    { value: 12, label: '12 小时' },
                    { value: 24, label: '24 小时' },
                  ]}
                />
              }
            />

            <PrefRow
              title="入库自动刮削"
              desc="发现新增作品时自动拉取简介、标签与年龄分级。"
              control={
                <Switch
                  checked={Boolean(form.auto_scrape)}
                  onCheckedChange={v => patchAdminField('library', 'auto_scrape', v)}
                />
              }
            />

            <PrefRow
              title="跳过教材刮削"
              desc="自动跳过归类为教材与学习资料的文档，避免误匹配。"
              control={
                <Switch
                  checked={Boolean(form.skip_exam_scrape ?? true)}
                  onCheckedChange={v => patchAdminField('library', 'skip_exam_scrape', v)}
                />
              }
            />
          </div>

          {/* 5 Distinct Online Scraper Source Rows */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                SCRAPERS // 在线元数据刮削接口 (5 SOURCES)
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={anyJobRunning || resettingScrape}
                onClick={() => void handleResetScrape()}
              >
                {resettingScrape ? '重置中...' : '↻ 重置刮削状态'}
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {SCRAPER_ROWS.map(row => (
                <PrefRow
                  key={row.key}
                  title={row.title}
                  desc={row.desc}
                  control={
                    <Switch
                      checked={Boolean(form[row.key] ?? true)}
                      onCheckedChange={v => patchAdminField('library', row.key, v as never)}
                    />
                  }
                />
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
            {dirtyPanel.library ? (
              <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
            ) : (
              <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
            )}
            <Button
              variant="accent"
              disabled={savingPanel === 'library' || !dirtyPanel.library}
              onClick={() =>
                void saveAdminPanel('library', [
                  'library_roots',
                  'scan_depth',
                  'auto_scan_hours',
                  'thumb_cache_max_mb',
                  'extract_cache_max_mb',
                  'auto_scrape',
                  'scrape_douban',
                  'scrape_bangumi',
                  'scrape_dlsite',
                  'scrape_openbd',
                  'scrape_openlibrary',
                  'skip_exam_scrape',
                ])
              }
            >
              {savingPanel === 'library' ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </div>
        </Panel>
        ) : null;

        const activeNotifyChannel: 'ntfy' | 'email' =
          form.notify_channel === 'email' ? 'email' : 'ntfy';

        const panelNtfy = isAdmin ? (
        <Panel
          idx="06"
          title="NOTIFY // 通知推送设置"
          tag={
            dirtyPanel.ntfy
              ? 'UNSAVED'
              : form.ntfy_enabled
                ? activeNotifyChannel === 'email'
                  ? 'EMAIL'
                  : 'NTFY'
                : 'OFF'
          }
          tagTone={dirtyPanel.ntfy ? 'warn' : form.ntfy_enabled ? 'ok' : ''}
          bodyClassName="p-4 flex flex-col gap-3.5"
        >
          <PrefRow
            title="启用通知推送"
            desc="开启后在触发云端追更等事件时通过所选渠道推送通知。"
            control={
              <Switch
                checked={Boolean(form.ntfy_enabled)}
                onCheckedChange={v => patchAdminField('ntfy', 'ntfy_enabled', v)}
              />
            }
          />
          <PrefRow
            title="通知渠道"
            desc="单选使用 NTFY 推送或邮件转发通知。"
            control={
              <OptionGroup<'ntfy' | 'email'>
                value={activeNotifyChannel}
                onChange={v => patchAdminField('ntfy', 'notify_channel', v)}
                options={[
                  { value: 'ntfy', label: 'NTFY 推送' },
                  { value: 'email', label: '邮件转发' },
                ]}
              />
            }
          />

          {activeNotifyChannel === 'ntfy' ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <Field
                label="内网直连地址"
                value={form.ntfy_host || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_host', e.target.value)}
                hint="同网络环境下优先使用的推送服务地址。"
              />
              <Field
                label="公网备用地址"
                optional
                value={form.ntfy_base || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_base', e.target.value)}
                hint="内网不可达时自动回退的外部推送地址。"
              />
              <Field
                label="推送目标话题"
                value={form.ntfy_topic || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_topic', e.target.value)}
                hint="不含空格的订阅主题名称。"
              />
              <Field
                label="访问鉴权令牌"
                optional
                passwordToggle
                value={form.ntfy_token || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_token', e.target.value)}
                hint="服务端启用访问控制时填写。"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {form.mail_relay_env_configured && (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="ef-tag ok">RELAY READY // 已接入内网邮件中继</span>
                </div>
              )}
              <div
                className={`grid grid-cols-1 ${
                  form.mail_relay_env_configured ? '' : 'md:grid-cols-2'
                } gap-3.5`}
              >
                <Field
                  label="通知接收邮箱"
                  type="email"
                  required
                  value={form.mail_to || ''}
                  onChange={e => patchAdminField('ntfy', 'mail_to', e.target.value)}
                  hint="接收通知的目标邮箱地址，多个地址用英文逗号分隔。"
                />
                {!form.mail_relay_env_configured && (
                  <Field
                    label="中继服务地址"
                    value={form.mail_relay_host || ''}
                    onChange={e => patchAdminField('ntfy', 'mail_relay_host', e.target.value)}
                    hint="填写内网邮件中继或外部 SMTP 服务器地址与端口。"
                  />
                )}
              </div>

              <div className="border border-[var(--border)] bg-[var(--surface-2)]">
                <button
                  type="button"
                  onClick={() => setShowAdvancedSmtp(v => !v)}
                  className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--surface-3)]"
                >
                  <span className="text-[12px] font-bold text-[var(--text-2)]">
                    高级 SMTP 选项
                  </span>
                  <span className="ef-mono text-[11px] text-[var(--text-3)]">
                    {showAdvancedSmtp ? '▲ 收起' : '▼ 展开'}
                  </span>
                </button>
                {showAdvancedSmtp && (
                  <div className="p-3 border-t border-[var(--border)] flex flex-col gap-3">
                    <PrefRow
                      title="加密模式"
                      desc="内网邮件中继通常选择无加密，外部 SMTP 按服务商要求选择。"
                      control={
                        <OptionGroup<'none' | 'starttls' | 'ssl'>
                          value={form.mail_security || 'none'}
                          onChange={v => patchAdminField('ntfy', 'mail_security', v)}
                          options={[
                            { value: 'none', label: '无加密（内网中继）' },
                            { value: 'starttls', label: 'STARTTLS' },
                            { value: 'ssl', label: 'SSL/TLS' },
                          ]}
                        />
                      }
                    />

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {form.mail_relay_env_configured && (
                        <Field
                          label="中继地址覆盖"
                          optional
                          value={form.mail_relay_host || ''}
                          onChange={e => patchAdminField('ntfy', 'mail_relay_host', e.target.value)}
                          hint="留空沿用环境变量配置的内网邮件中继。"
                        />
                      )}
                      <Field
                        label="自定义发件人"
                        optional
                        value={form.mail_from || ''}
                        onChange={e => patchAdminField('ntfy', 'mail_from', e.target.value)}
                        hint={
                          form.mail_from_env_configured
                            ? '已配置默认发件人环境变量，留空沿用默认值。'
                            : '通知邮件显示的发件人邮箱地址。'
                        }
                      />
                      <Field
                        label="主题前缀"
                        optional
                        value={form.mail_subject_prefix || ''}
                        onChange={e =>
                          patchAdminField('ntfy', 'mail_subject_prefix', e.target.value)
                        }
                        hint="附加在通知邮件标题最前方的标识前缀。"
                      />
                      <Field
                        label="SMTP 账号"
                        optional
                        value={form.mail_username || ''}
                        onChange={e => patchAdminField('ntfy', 'mail_username', e.target.value)}
                        hint="仅外部 SMTP 服务器需要鉴权时填写。"
                      />
                      <Field
                        label="SMTP 密码"
                        optional
                        passwordToggle
                        value={form.mail_password || ''}
                        onChange={e => patchAdminField('ntfy', 'mail_password', e.target.value)}
                        hint={
                          form.mail_has_password
                            ? '已保存密码，留空保持不变。'
                            : '对应 SMTP 登录密码或授权码。'
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
            {dirtyPanel.ntfy ? (
              <span className="ef-mono text-[11px] font-bold text-[var(--warn)]">存在未保存修改</span>
            ) : (
              <span className="ef-mono text-[11px] text-[var(--text-3)]">配置已同步</span>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                onClick={async () => {
                  setNtfyTest({ kind: '', text: '正在发送测试通知...' });
                  try {
                    const draft: Partial<AppSettings> = {
                      ntfy_enabled: form.ntfy_enabled,
                      notify_channel: activeNotifyChannel,
                      ntfy_host: form.ntfy_host,
                      ntfy_base: form.ntfy_base,
                      ntfy_topic: form.ntfy_topic,
                      ntfy_token: form.ntfy_token,
                      mail_to: form.mail_to,
                      mail_relay_host: form.mail_relay_host,
                      mail_from: form.mail_from,
                      mail_security: form.mail_security || 'none',
                      mail_username: form.mail_username,
                      mail_password:
                        !String(form.mail_password || '').trim() && form.mail_has_password
                          ? '__KEEP__'
                          : form.mail_password,
                      mail_subject_prefix: form.mail_subject_prefix,
                    };
                    const res = await api.testNtfy(draft);
                    setNtfyTest({ kind: res.ok ? 'ok' : 'err', text: res.message || '推送成功' });
                  } catch (e) {
                    setNtfyTest({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
                  }
                }}
              >
                发送测试通知
              </Button>
              <Button
                variant="accent"
                disabled={savingPanel === 'ntfy' || !dirtyPanel.ntfy}
                onClick={() => void saveAdminPanel('ntfy', ADMIN_PANEL_KEYS.ntfy)}
              >
                {savingPanel === 'ntfy' ? '保存中...' : 'APPLY // 保存'}
              </Button>
            </div>
          </div>
          {ntfyTest && <div className={`ef-telemetry ${ntfyTest.kind}`}>{ntfyTest.text}</div>}
        </Panel>
        ) : null;

        const panelAccount = isAdmin ? (
        <Panel
          idx="07"
          title="ACCOUNT // 账号权限管理"
          tag={`${users.length} USERS`}
          bodyClassName="p-4 flex flex-col gap-3"
        >
          <form
            onSubmit={async e => {
              e.preventDefault();
              try {
                await api.createUser(newUsername.trim(), newPassword, newRole === 'admin');
                setNewUsername('');
                setNewPassword('');
                setNewRole('user');
                toast('新账号已创建');
                await load();
              } catch (err) {
                toast(err instanceof Error ? err.message : String(err));
              }
            }}
            className="flex flex-col gap-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field
                label="新账号名"
                value={newUsername}
                onChange={e => setNewUsername(e.target.value)}
                hint="不含空格的登录用户名。"
                required
              />
              <Field
                label="初始密码"
                passwordToggle
                minLength={6}
                value={newPassword}
                onChange={e => setNewPassword(e.target.value)}
                hint="密码长度不少于 6 位。"
                required
              />
            </div>
            <div className="flex items-end justify-between gap-3 flex-wrap">
              <div className="flex flex-col gap-1.5">
                <label className="text-[12.5px] font-bold text-[var(--text)]">账号角色</label>
                <OptionGroup<'user' | 'admin'>
                  size="md"
                  value={newRole}
                  onChange={setNewRole}
                  options={[
                    { value: 'user', label: '普通用户' },
                    { value: 'admin', label: '管理员' },
                  ]}
                />
              </div>
              <Button type="submit" variant="accent">
                + 创建账号
              </Button>
            </div>
          </form>

          <div className="flex flex-col gap-2 mt-1">
            {users.map(u => {
              const isMe = u.id === currentUser.id;
              return (
                <div
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)] min-w-0 max-w-full"
                >
                  <div className="flex items-center gap-2 flex-wrap min-w-0">
                    <span className="font-extrabold text-[13.5px] text-[var(--text)] break-all">{u.username}</span>
                    <span className={`ef-tag ${u.is_admin ? 'accent' : ''}`}>{u.is_admin ? 'ADMIN' : 'USER'}</span>
                    {isMe && <span className="ef-tag">当前登录</span>}
                  </div>
                  <div className="flex items-center gap-2.5 flex-wrap max-w-full">
                    <Switch
                      checked={u.is_admin}
                      title="切换管理员权限"
                      onCheckedChange={async checked => {
                        try {
                          const res = await api.updateUser(u.id, { is_admin: checked });
                          const selfDemoted = isMe && !res.user.is_admin;
                          if (isMe) onUserUpdated(res.user);
                          toast('账号权限已更新');
                          await load(selfDemoted);
                        } catch (err) {
                          toast(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEditTarget({ mode: 'username', target: u });
                        setEditValue(u.username);
                        setEditErr('');
                      }}
                    >
                      修改账号
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEditTarget({ mode: 'password', target: u });
                        setEditValue('');
                        setEditErr('');
                      }}
                    >
                      重置密码
                    </Button>
                    {!isMe && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          const ok = await confirm({
                            title: '删除用户账号',
                            message: `确认永久删除账号「${u.username}」及其独立书架、书签与阅读进度？`,
                            confirmLabel: '确认删除',
                            danger: true,
                          });
                          if (!ok) return;
                          try {
                            await api.deleteUser(u.id);
                            toast('账号已删除');
                            await load();
                          } catch (err) {
                            toast(err instanceof Error ? err.message : String(err));
                          }
                        }}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
        ) : null;

        if (!isXl) {
          return (
            <div className="flex flex-col gap-4">
              {panelDisplay}
              {panelReader}
              {panelProxy}
              {panelCloud}
              {panelScanner}
              {panelNtfy}
              {panelAccount}
            </div>
          );
        }

        return (
          <div className="grid grid-cols-2 gap-4 items-start">
            <div className="flex flex-col gap-4 min-w-0">
              {panelDisplay}
              {panelProxy}
              {panelCloud}
              {panelScanner}
            </div>
            <div className="flex flex-col gap-4 min-w-0">
              {panelReader}
              {panelNtfy}
              {panelAccount}
            </div>
          </div>
        );
      })()}

      <Modal
        open={dictImportOpen}
        onClose={() => !dictImporting && setDictImportOpen(false)}
        title="DICT // 导入本地权威词典"
        size="sm"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button
              variant="outline"
              disabled={dictImporting}
              onClick={() => setDictImportOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="accent"
              disabled={dictImporting || !dictImportFile}
              type="submit"
              form="rd-dict-import-form"
            >
              {dictImporting ? '导入中...' : 'IMPORT // 开始导入'}
            </Button>
          </>
        }
      >
        <form
          id="rd-dict-import-form"
          onSubmit={handleDictImportSubmit}
          className="flex flex-col gap-3"
        >
          <div className="p-2.5 bg-[var(--surface-2)] border border-[var(--border)] text-[11.5px] text-[var(--text-2)] leading-relaxed">
            支持 <span className="font-bold text-[var(--text)]">MDX</span>（.mdx）、
            <span className="font-bold text-[var(--text)]">StarDict</span>（.ifo / .zip / .tar.gz）、
            <span className="font-bold text-[var(--text)]">Yomitan</span>（.zip）格式，合规兼容用户自备的《现代汉语词典》、大辞林、牛津等权威词库。
          </div>

          <div className="flex flex-col gap-1.5">
            <label className="text-[12.5px] font-bold text-[var(--text)]">
              选择词典文件 <span className="text-[var(--danger)]">*</span>
            </label>
            <input
              type="file"
              accept=".mdx,.zip,.tar.gz,.tgz,.ifo"
              onChange={e => {
                const file = e.target.files?.[0] || null;
                setDictImportFile(file);
                if (dictImportErr) setDictImportErr('');
              }}
              className="w-full text-[12px] text-[var(--text)] file:mr-3 file:py-1.5 file:px-3 file:border file:border-[var(--border-strong)] file:bg-[var(--surface-2)] file:text-[var(--text)] file:font-bold file:cursor-pointer"
            />
            {dictImportFile && (
              <span className="ef-mono text-[11px] text-[var(--text-3)]">
                {dictImportFile.name} · {formatBytes(dictImportFile.size)}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field
              label="源语言代码"
              optional
              value={dictImportSourceLang}
              onChange={e => setDictImportSourceLang(e.target.value)}
              hint="填写标准 ISO 语种代码，留空由系统自动识别。"
            />
            <Field
              label="目标语种"
              optional
              value={dictImportTargetLangs}
              onChange={e => setDictImportTargetLangs(e.target.value)}
              hint="多个目标语种代码请使用英文逗号分隔。"
            />
          </div>

          <Field
            label="自定义词典名称"
            optional
            value={dictImportName}
            onChange={e => setDictImportName(e.target.value)}
            hint="留空则自动使用词典元数据或文件名。"
          />

          {dictImportErr && (
            <div className="text-[12px] font-bold text-[var(--danger)]">{dictImportErr}</div>
          )}
        </form>
      </Modal>

      <Modal
        open={editTarget !== null}
        onClose={() => !editSaving && setEditTarget(null)}
        title={editTarget?.mode === 'username' ? 'ACCOUNT // 修改账号' : 'SECURITY // 重置密码'}
        size="sm"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={editSaving} onClick={() => setEditTarget(null)}>
              取消
            </Button>
            <Button variant="accent" disabled={editSaving} type="submit" form="rd-admin-user-edit">
              {editSaving ? '保存中...' : 'APPLY // 保存'}
            </Button>
          </>
        }
      >
        <form id="rd-admin-user-edit" onSubmit={handleAdminUserEdit} className="flex flex-col gap-3">
          {editTarget && (
            <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
              TARGET // {editTarget.target.username}
            </div>
          )}
          {editTarget?.mode === 'username' ? (
            <Field
              label="新账号名"
              value={editValue}
              onChange={e => {
                setEditValue(e.target.value);
                if (editErr) setEditErr('');
              }}
              hint="不含空格的登录用户名。"
              autoFocus
              required
            />
          ) : (
            <Field
              label="新登录密码"
              passwordToggle
              minLength={6}
              value={editValue}
              onChange={e => {
                setEditValue(e.target.value);
                if (editErr) setEditErr('');
              }}
              hint="密码长度不少于 6 位，重置后旧会话将自动失效。"
              autoFocus
              required
            />
          )}
          {editErr && <div className="text-[12px] font-bold text-[var(--danger)]">{editErr}</div>}
        </form>
      </Modal>

      <Modal
        open={diagnostics !== null}
        onClose={() => setDiagnostics(null)}
        title="DIAGNOSTICS // 系统诊断"
        size="md"
        footer={
          <Button variant="outline" onClick={() => setDiagnostics(null)}>
            关闭
          </Button>
        }
      >
        {diagnostics && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 bg-[var(--surface-2)] border border-[var(--border)] flex flex-col gap-2">
                <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">TOOLS // 运行环境</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {DIAGNOSTIC_TOOLS.map(tool => {
                    const status = formatDiagnosticTool(
                      resolveDiagnosticTool(diagnostics.tools || {}, tool.aliases),
                    );
                    return (
                      <div key={tool.key} className="flex items-center justify-between gap-2 min-w-0 text-[12px]">
                        <span className="font-bold text-[var(--text-2)] shrink-0">{tool.label}</span>
                        <span
                          title={status.text}
                          className={`ef-mono font-bold truncate ${
                            status.ok === false
                              ? 'text-[var(--danger)]'
                              : status.ok
                                ? 'text-[var(--ok)]'
                                : 'text-[var(--text-3)]'
                          }`}
                        >
                          {status.text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="p-3 bg-[var(--surface-2)] border border-[var(--border)] flex flex-col gap-2">
                <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">DISK // 磁盘空间</div>
                <div className="ef-mono text-[18px] font-extrabold text-[var(--text)] leading-tight">
                  {formatMegabytes(Number(diagnostics.disk.free_mb) || 0)} FREE
                </div>
                <div className="h-1.5 bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
                  <div
                    className="h-full bg-[var(--accent-ui)]"
                    style={{ width: `${Math.max(0, Math.min(100, Number(diagnostics.disk.used_pct) || 0))}%` }}
                  />
                </div>
                <div className="text-[11.5px] text-[var(--text-2)]">
                  已用 {Number(diagnostics.disk.used_pct || 0).toFixed(1)}% · 总量{' '}
                  {formatMegabytes(Number(diagnostics.disk.total_mb) || 0)}
                </div>
              </div>
            </div>

            <div className="p-3 bg-[var(--surface-2)] border border-[var(--border)] flex flex-col gap-2">
              <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                ROOTS // 书库挂载健康 ({(diagnostics.roots || []).length})
              </div>
              {(diagnostics.roots || []).length === 0 ? (
                <div className="text-[12px] text-[var(--text-2)]">尚未配置书库挂载目录。</div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {(diagnostics.roots || []).map(root => {
                    const healthy = root.exists && root.readable;
                    return (
                      <div
                        key={root.path}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[var(--surface)] border border-[var(--border)]"
                      >
                        <span className="ef-mono text-[11.5px] text-[var(--text)] truncate">{root.path}</span>
                        <span
                          className={`ef-mono text-[10.5px] font-bold shrink-0 ${
                            healthy ? 'text-[var(--ok)]' : 'text-[var(--danger)]'
                          }`}
                        >
                          {root.exists ? (root.readable ? 'READABLE' : 'NO ACCESS') : 'MISSING'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </Modal>
    </section>
  );
}
