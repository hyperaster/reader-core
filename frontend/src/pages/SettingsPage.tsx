import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type CardDensity,
  type EbookViewMode,
  type ImageReaderDir,
  type ImageReaderMode,
  type LibraryRootConfig,
  type ScanStatus,
  type ScrapeStatus,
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

function normalizeImageMode(raw?: string, fallback: ImageReaderMode = 'single'): ImageReaderMode {
  if (raw === 'spread' || raw === 'rtl_spread' || raw === 'ltr_spread') return 'spread';
  if (raw === 'webtoon' || raw === 'webtoon_gap' || raw === 'single') return raw;
  return fallback;
}

function normalizeReaderDir(rawDir?: string, rawMode?: string): ImageReaderDir {
  if (rawDir === 'ltr' || rawDir === 'rtl') return rawDir;
  if (rawMode === 'ltr' || rawMode === 'ltr_spread') return 'ltr';
  return 'rtl';
}

const IMAGE_MODE_OPTIONS = [
  { value: 'single', label: '单页翻阅' },
  { value: 'spread', label: '双页对开' },
  { value: 'webtoon', label: '纵向连续' },
  { value: 'webtoon_gap', label: '纵向留白' },
];

const EBOOK_MODE_OPTIONS = [
  { value: 'paginated', label: '分页翻阅' },
  { value: 'scroll', label: '连续滚动' },
];

const SCRAPER_ROWS: { key: keyof AppSettings; title: string; desc: string }[] = [
  { key: 'scrape_douban', title: '豆瓣读书', desc: '中文出版图书与轻小说的简介、作者、出版社及评分来源。' },
  { key: 'scrape_bangumi', title: 'BANGUMI 番组计划', desc: '日漫与轻小说条目元数据及 NSFW 年龄分级标识来源。' },
  { key: 'scrape_dlsite', title: 'DLSITE 作品库', desc: 'RJ/BJ/VJ 编号同人漫画、轻书与全年龄/R-15/R-18 分级来源。' },
  { key: 'scrape_openbd', title: 'OPENBD 日本书目', desc: '日本 9784 ISBN 图书官方 ONIX 书目简介与分级来源。' },
  { key: 'scrape_openlibrary', title: 'OPENLIBRARY / ANILIST', desc: '国际英文图书及漫画数据库简介、标签与成人分级来源。' },
];

const ADMIN_PANEL_KEYS: Record<string, (keyof AppSettings)[]> = {
  net: ['proxy_enabled', 'proxy_url', 'cloud_poll_hours'],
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
  ntfy: ['ntfy_enabled', 'ntfy_host', 'ntfy_base', 'ntfy_topic', 'ntfy_token'],
};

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
  const [users, setUsers] = useState<User[]>([]);
  const [savingPanel, setSavingPanel] = useState<string | null>(null);
  const [ntfyTest, setNtfyTest] = useState<{ kind: '' | 'ok' | 'err'; text: string } | null>(null);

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

  const load = useCallback(async () => {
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
        return merged;
      });
      if (res.cache) setCacheStats(res.cache);
      if (res.scan) setScanStatus(res.scan);
      if (res.scrape) setScrapeStatus(res.scrape);
      if (isAdmin) {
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

  const anyJobRunning = Boolean(scanStatus?.running || scrapeStatus?.running);
  useEffect(() => {
    if (!isAdmin || !anyJobRunning) {
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = window.setInterval(async () => {
      try {
        const [st, sc] = await Promise.all([api.scanStatus(), api.scrapeStatus()]);
        setScanStatus(st);
        setScrapeStatus(sc);
        if (!st.running && !sc.running) {
          onLibraryChanged();
          void load();
        }
      } catch {}
    }, 1500);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [isAdmin, anyJobRunning, load, onLibraryChanged]);

  const updatePersonalPref = async (patch: Partial<AppSettings>) => {
    try {
      const res = await api.updatePrefs(patch as Record<string, unknown>);
      setForm(prev => ({ ...prev, ...patch, ...(res.settings || {}) }));
      onSettingsUpdated(res.settings);
      toast('偏好设置已保存');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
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
        return next;
      });
      setDirtyPanel(prev => ({ ...prev, [panelKey]: false }));
      onSettingsUpdated(s);
      toast('配置已保存');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingPanel(null);
    }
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
  const localMangaMode = normalizeImageMode(form.default_local_manga_mode || form.default_reader_mode, 'single');
  const cloudMangaMode = normalizeImageMode(form.default_cloud_manga_mode || form.default_reader_mode, 'webtoon');
  const readerDir = normalizeReaderDir(form.default_reader_dir, form.default_reader_mode);
  const epubMode = (form.default_epub_mode || form.default_ebook_mode || 'paginated') as EbookViewMode;
  const txtMode = (form.default_txt_mode || form.default_ebook_mode || 'paginated') as EbookViewMode;
  const pdfMode = normalizeImageMode(form.default_pdf_mode, 'single');

  const tcQualityLabel: Record<TranscodeQuality, string> = {
    standard: '80% 省流',
    high: '90% 标准',
    lossless: '100% 无损',
  };

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 04 // SYSTEM CONTROL CENTER"
        title="SETTINGS // 系统控制台"
        desc="统一管理界面显示、阅读转码、网络代理、扫盘刮削、通知推送与账号权限。"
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
        <KpiCard
          label="PROXY // 网络代理"
          value={form.proxy_enabled ? 'ENABLED' : 'DIRECT'}
          sub={form.proxy_enabled ? '出站刮削与云端源走代理' : '当前使用直连网络出口'}
          tone={form.proxy_enabled ? 'ok' : 'default'}
        />
        <KpiCard
          label="ACCOUNTS // 账号权限"
          value={isAdmin ? users.length || 1 : 'USER'}
          sub={isAdmin ? '当前已注册账号总数' : '普通用户个人偏好独立隔离'}
          tone="default"
        />
        <KpiCard
          label="NOTIFY // 推送通知"
          value={form.stream_mode === 'NTFY' || form.ntfy_enabled ? 'ENABLED' : 'OFF'}
          sub="NTFY 追更推送状态"
          tone={form.stream_mode === 'NTFY' || form.ntfy_enabled ? 'ok' : 'default'}
        />
      </div>

      {/* 01-06 Settings Panels: single sequential column on half-screen, balanced shortest-column 2-col on fullscreen */}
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
                    <div>开启：外网刮削与勾选代理的云端扩展通过下方代理出口访问。</div>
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
                  label="追更轮询周期"
                  type="number"
                  min={0}
                  max={168}
                  value={String(form.cloud_poll_hours ?? 4)}
                  onChange={e => patchAdminField('net', 'cloud_poll_hours', Number(e.target.value) || 0)}
                  hint="单位为小时，填 0 停用自动追更。"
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
                  onClick={() => void saveAdminPanel('net', ['proxy_enabled', 'proxy_url', 'cloud_poll_hours'])}
                >
                  {savingPanel === 'net' ? '保存中...' : 'APPLY // 保存'}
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
            title="本地漫画模式"
            desc="打开本地图包及目录漫画时的默认排布方式。"
            control={
              <Dropdown
                size="sm"
                value={localMangaMode}
                onChange={v =>
                  void updatePersonalPref({
                    default_local_manga_mode: v as ImageReaderMode,
                    default_reader_mode: v as ImageReaderMode,
                  })
                }
                options={IMAGE_MODE_OPTIONS}
              />
            }
          />
          <PrefRow
            title="云端漫画模式"
            desc="打开云端扩展书源漫画时的默认排布方式。"
            control={
              <Dropdown
                size="sm"
                value={cloudMangaMode}
                onChange={v => void updatePersonalPref({ default_cloud_manga_mode: v as ImageReaderMode })}
                options={IMAGE_MODE_OPTIONS}
              />
            }
          />
          <PrefRow
            title="默认翻页方向"
            desc="适用于漫画（单页/双页）与文书（分页）通用的默认翻页方向。"
            control={
              <Dropdown
                size="sm"
                value={readerDir}
                onChange={v => void updatePersonalPref({ default_reader_dir: v as ImageReaderDir })}
                options={[
                  { value: 'rtl', label: '从右至左' },
                  { value: 'ltr', label: '从左至右' },
                ]}
              />
            }
          />
          <PrefRow
            title="EPUB 阅读模式"
            desc="打开 EPUB 电子书时的默认排版方式。"
            control={
              <Dropdown
                size="sm"
                value={epubMode}
                onChange={v =>
                  void updatePersonalPref({
                    default_epub_mode: v as EbookViewMode,
                    default_ebook_mode: v as EbookViewMode,
                  })
                }
                options={EBOOK_MODE_OPTIONS}
              />
            }
          />
          <PrefRow
            title="TXT 阅读模式"
            desc="打开 TXT 纯文本小说时的默认排版方式。"
            control={
              <Dropdown
                size="sm"
                value={txtMode}
                onChange={v => void updatePersonalPref({ default_txt_mode: v as EbookViewMode })}
                options={EBOOK_MODE_OPTIONS}
              />
            }
          />
          <PrefRow
            title="PDF 阅读模式"
            desc="打开 PDF 扫描文档时的默认排布方式。"
            control={
              <Dropdown
                size="sm"
                value={pdfMode}
                onChange={v => void updatePersonalPref({ default_pdf_mode: v as ImageReaderMode })}
                options={IMAGE_MODE_OPTIONS}
              />
            }
          />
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
        </Panel>
        );

        const panelScanner = isAdmin ? (
        <Panel
          idx="04"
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

          {/* Cache Telemetry + Compact Cache Limit Input directly to the left of 强制全量重扫 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)]">
            <div className="ef-mono text-[11.5px] text-[var(--text-2)]">
              CACHE // 缩略图与转码 {cacheStats.thumb_files} 项 ({formatBytes(cacheStats.thumb_bytes)}) · 解压缓存{' '}
              {cacheStats.extracted_files} 项 ({formatBytes(cacheStats.extracted_bytes)})
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <label
                title="解压与图像转码磁盘缓存容量上限（MB），超出后自动按最久未用淘汰"
                className="inline-flex items-center gap-1.5 h-[32px] px-2.5 bg-[var(--surface)] border border-[var(--border-strong)] focus-within:border-[var(--accent-ui)]"
              >
                <span className="text-[12px] font-bold text-[var(--text-2)] whitespace-nowrap">缓存容量上限</span>
                <input
                  type="number"
                  min={128}
                  max={65536}
                  step={64}
                  value={String(form.extract_cache_max_mb ?? 1024)}
                  onChange={e => patchAdminField('library', 'extract_cache_max_mb', Number(e.target.value) || 1024)}
                  className="w-[64px] bg-transparent border-0 text-right ef-mono text-[12px] font-bold text-[var(--text)] outline-none"
                />
                <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">MB</span>
              </label>
              <Button size="sm" variant="outline" disabled={anyJobRunning} onClick={() => void triggerScan(true, false)}>
                强制全量重扫
              </Button>
              <Button size="sm" variant="outline" onClick={() => void clearCaches(true, false)}>
                清理图像缓存
              </Button>
              <Button size="sm" variant="outline" onClick={() => void clearCaches(false, true)}>
                清理压缩缓存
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
            <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
              SCRAPERS // 在线元数据刮削接口 (5 SOURCES)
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

        const panelNtfy = isAdmin ? (
        <Panel
          idx="05"
          title="NTFY // 通知推送设置"
          tag={dirtyPanel.ntfy ? 'UNSAVED' : form.ntfy_enabled ? 'ENABLED' : 'OFF'}
          tagTone={dirtyPanel.ntfy ? 'warn' : form.ntfy_enabled ? 'ok' : ''}
          bodyClassName="p-4 flex flex-col gap-3.5"
        >
          <PrefRow
            title="启用通知推送"
            desc={
              <>
                <div>开启：触发云端追更等事件时自动向目标话题推送通知卡片。</div>
                <div>关闭：停用推送服务，仅在界面记录状态。</div>
              </>
            }
            control={
              <Switch
                checked={Boolean(form.ntfy_enabled)}
                onCheckedChange={v => patchAdminField('ntfy', 'ntfy_enabled', v)}
              />
            }
          />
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
                    const res = await api.testNtfy({
                      ntfy_host: form.ntfy_host,
                      ntfy_base: form.ntfy_base,
                      ntfy_topic: form.ntfy_topic,
                      ntfy_token: form.ntfy_token,
                    });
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
                onClick={() =>
                  void saveAdminPanel('ntfy', ['ntfy_enabled', 'ntfy_host', 'ntfy_base', 'ntfy_topic', 'ntfy_token'])
                }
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
          idx="06"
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
                  className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)]"
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-[13.5px] text-[var(--text)]">{u.username}</span>
                    <span className={`ef-tag ${u.is_admin ? 'accent' : ''}`}>{u.is_admin ? 'ADMIN' : 'USER'}</span>
                    {isMe && <span className="ef-tag">当前登录</span>}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <Switch
                      checked={u.is_admin}
                      title="切换管理员权限"
                      onCheckedChange={async checked => {
                        try {
                          const res = await api.updateUser(u.id, { is_admin: checked });
                          if (isMe) onUserUpdated(res.user);
                          toast('账号权限已更新');
                          await load();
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
    </section>
  );
}
