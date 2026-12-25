import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatBytes,
  type AppSettings,
  type EbookViewMode,
  type ImageReaderMode,
  type LibraryRootConfig,
  type ScanStatus,
  type ScrapeStatus,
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
  onLogout: () => Promise<void>;
  onLibraryChanged: () => void;
}

export function SettingsPage({
  currentUser,
  onSettingsUpdated,
  onUserUpdated,
  onLogout,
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
  const [saving, setSaving] = useState(false);

  // Admin create / edit user state
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'reader' | 'admin'>('reader');
  const [editTarget, setEditTarget] = useState<{ mode: 'username' | 'password'; target: User } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editErr, setEditErr] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  const pollRef = useRef<number | null>(null);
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
      setForm(res.settings);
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

  // Dynamic polling while scan or scrape is active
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

  // Personal display & reader preferences save immediately for ALL users (admin + reader)
  const updatePersonalPref = async (patch: Partial<AppSettings>) => {
    setForm(prev => ({ ...prev, ...patch }));
    try {
      const res = await api.updatePrefs(patch as Record<string, unknown>);
      onSettingsUpdated(res.settings);
      toast('个人偏好已保存');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const patchAdminField = <K extends keyof AppSettings>(panelKey: string, key: K, val: AppSettings[K]) => {
    setForm(prev => ({ ...prev, [key]: val }));
    setDirtyPanel(prev => ({ ...prev, [panelKey]: true }));
  };

  const saveAdminPanel = async (panelKey: string, keys: (keyof AppSettings)[]) => {
    setSaving(true);
    try {
      const payload: Partial<AppSettings> = {};
      keys.forEach(k => {
        if (form[k] !== undefined) {
          (payload as Record<string, unknown>)[k] = form[k];
        }
      });
      const res = await api.saveSettings(payload);
      setForm(res.settings);
      setDirtyPanel(prev => ({ ...prev, [panelKey]: false }));
      onSettingsUpdated(res.settings);
      toast('配置已保存');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const triggerScan = async (force: boolean) => {
    try {
      const res = await api.triggerScan(force);
      setScanStatus(res.scan);
      toast(force ? '已启动强制全量重扫' : '已启动增量扫描书库');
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
      toast('已启动后台元数据与简介补全');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const clearCaches = async (thumbs: boolean, extracted: boolean) => {
    const ok = await confirm({
      title: '清理本地缓存',
      message: '清理后将在下次访问封面或固实压缩包时按需重新生成，确认继续？',
      confirmLabel: '确认清理',
    });
    if (!ok) return;
    try {
      const res = await api.clearCache(thumbs, extracted);
      toast(`清理完成：缩略图 ${res.thumbs_cleared} 项，固实解压缓存 ${res.extracted_cleared} 项`);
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
        setEditErr('账号名不能为空、不能包含空格且不超过 48 个字符。');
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
        setEditErr('新密码长度至少为 6 位。');
        return;
      }
      setEditSaving(true);
      try {
        await api.updateUser(target.id, { password: editValue });
        toast('密码已重置，旧会话已自动失效');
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

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 05 // SYSTEM CONFIGURATION & RBAC"
        title="SETTINGS // 系统设置"
        desc="分模块管理个人浏览与阅读偏好、本地多书库扫盘刮削、网络代理、NTFY 推送与多用户角色权限。"
        actions={
          <Button
            variant="danger"
            onClick={async () => {
              const ok = await confirm({
                title: '退出当前登录',
                message: '退出后需重新输入账号密码才能继续使用。',
                confirmLabel: '确认退出',
                danger: true,
              });
              if (ok) await onLogout();
            }}
          >
            退出当前登录
          </Button>
        }
      />

      {/* 4-Card Alternating KPI Strip (Strictly Numbers & Uppercase English) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="BROWSE // 浏览模式"
          value={form.browse_layout === 'waterfall' ? 'WATERFALL' : 'PAGINATION'}
          sub={`每页 ${form.page_size || 30} 部`}
        />
        <KpiCard
          label="SCANNER // 扫盘状态"
          value={scanStatus?.running ? 'SCANNING' : scrapeStatus?.running ? 'SCRAPING' : 'IDLE'}
          sub={isAdmin ? `缓存 ${formatBytes(cacheStats.thumb_bytes + cacheStats.extracted_bytes)}` : '个人阅读终端就绪'}
          accentGreen
        />
        <KpiCard
          label="ROLE // 当前权限"
          value={isAdmin ? 'ADMIN' : 'READER'}
          sub={isAdmin ? `已注册 ${users.length} 个账号` : '个人偏好独立隔离'}
        />
        <KpiCard
          label="NOTIFY // 推送通道"
          value={form.stream_mode === 'NTFY' || form.ntfy_enabled ? 'NTFY' : 'OFF'}
          sub={form.proxy_enabled ? '出站代理已启用' : '直连网络通道'}
          accentGreen
        />
      </div>

      {/* Row 1: Equal-height 2-Column Personal Preferences (Available to ALL users, instant save) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel idx="01" title="DISPLAY // 浏览与显示偏好" tag="PERSONAL" bodyClassName="p-4 flex flex-col gap-3">
          <PrefRow
            title="浏览布局模式"
            desc="选择本地书库列表的翻页或瀑布流自动追加方式。"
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
            title="每页显示数量"
            desc="控制单页展示或瀑布流单批加载的作品数量。"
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
          <PrefRow
            title="卡片角标与底部元信息"
            desc="分别控制封面四角英文标识与底部作者标签区显隐。"
            control={
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="inline-flex items-center gap-2">
                  <span className="text-[12px] text-[var(--text-2)] font-semibold">封面角标</span>
                  <Switch
                    checked={Boolean(form.show_card_badges ?? true)}
                    onCheckedChange={v => void updatePersonalPref({ show_card_badges: v })}
                  />
                </span>
                <span className="inline-flex items-center gap-2">
                  <span className="text-[12px] text-[var(--text-2)] font-semibold">底部标签</span>
                  <Switch
                    checked={Boolean(form.show_card_meta ?? true)}
                    onCheckedChange={v => void updatePersonalPref({ show_card_meta: v })}
                  />
                </span>
              </div>
            }
          />
        </Panel>

        <Panel idx="02" title="READER // 默认阅读偏好" tag="MEMORY" bodyClassName="p-4 flex flex-col gap-3">
          <PrefRow
            title="漫画默认阅读方式"
            desc="首次打开某部漫画时的初始模式，后续切换将按作品自动记忆。"
            control={
              <Dropdown
                size="sm"
                value={String(form.default_reader_mode || 'rtl')}
                onChange={v => void updatePersonalPref({ default_reader_mode: v as ImageReaderMode })}
                options={[
                  { value: 'rtl', label: 'RTL 日漫单页' },
                  { value: 'ltr', label: 'LTR 常规单页' },
                  { value: 'rtl_spread', label: 'RTL 日漫双页' },
                  { value: 'ltr_spread', label: 'LTR 常规双页' },
                  { value: 'webtoon', label: '条漫无缝长图' },
                  { value: 'webtoon_gap', label: '带间距条漫' },
                ]}
              />
            }
          />
          <PrefRow
            title="文书默认阅读方式"
            desc="首次打开 EPUB 或 TXT 电子书时的初始排版方式，支持单书独立记忆。"
            control={
              <OptionGroup<EbookViewMode>
                value={(form.default_ebook_mode as EbookViewMode) || 'paginated'}
                onChange={v => void updatePersonalPref({ default_ebook_mode: v })}
                options={[
                  { value: 'paginated', label: '分页翻页' },
                  { value: 'scroll', label: '连续滚动' },
                ]}
              />
            }
          />
          <PrefRow
            title="默认启用 WEBP 省流转码"
            desc={
              <>
                <div>开启：加载本地漫画页时按需转码为 WEBP 节省带宽。</div>
                <div>关闭：直接加载原始高清图片，阅读器内随时可切换。</div>
              </>
            }
            control={
              <Switch
                checked={Boolean(form.webp_transcode ?? true)}
                onCheckedChange={v => void updatePersonalPref({ webp_transcode: v })}
              />
            }
          />
        </Panel>
      </div>

      {/* Row 2: Full-width Library Scanner, Multi-Roots & Metadata Scraper (Admin Only, aligned with VOICE HUB) */}
      {isAdmin && (
        <Panel
          idx="03"
          title="SCANNER // 本地书库、扫盘与元数据刮削"
          tag={dirtyPanel.library ? '未保存' : 'STORAGE'}
          tagTone={dirtyPanel.library ? 'warn' : ''}
          bodyClassName="p-4 flex flex-col gap-4"
        >
          <div className={`ef-telemetry ${telemetry.cls}`}>{telemetry.text}</div>

          {/* 3 Tactical Action Cards (moved out of Library HeroBanner, aligned with VOICE HUB) */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScan(false)}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.01 // INCREMENTAL INDEX
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">增量扫描书库</span>
              <span className="text-[12px] text-[var(--text-2)]">
                跳过未变更目录，快速检索新增漫画、多卷系列与文书文件。
              </span>
            </button>

            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScan(true)}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.02 // FULL REINDEX
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">强制全量重扫</span>
              <span className="text-[12px] text-[var(--text-2)]">
                全量重建目录分类、多卷聚合与语言索引，同时保留既有阅读进度。
              </span>
            </button>

            <button
              type="button"
              disabled={anyJobRunning}
              onClick={() => void triggerScrapeMissing()}
              className="ef-pressable p-3.5 text-left bg-[var(--surface-2)] border border-[var(--border-strong)] hover:border-[var(--accent-ui)] cursor-pointer flex flex-col gap-1 disabled:opacity-50"
            >
              <span className="ef-mono text-[10.5px] font-bold text-[var(--text-3)]">
                OP.03 // METADATA BACKFILL
              </span>
              <span className="text-[14px] font-extrabold text-[var(--text)]">补全缺失元数据与简介</span>
              <span className="text-[12px] text-[var(--text-2)]">
                按语种智能路由豆瓣读书、BANGUMI、OPENBD 与 OPEN LIBRARY 补全简介与标签。
              </span>
            </button>
          </div>

          {/* Cache Telemetry & Cleanup Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-[var(--surface-2)] border border-[var(--border)]">
            <div className="ef-mono text-[11.5px] text-[var(--text-2)]">
              CACHE // 缩略图 {cacheStats.thumb_files} 项 ({formatBytes(cacheStats.thumb_bytes)}) · 固实解压缓存{' '}
              {cacheStats.extracted_files} 项 ({formatBytes(cacheStats.extracted_bytes)})
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <Button size="sm" variant="outline" onClick={() => void clearCaches(true, false)}>
                清理缩略图缓存
              </Button>
              <Button size="sm" variant="outline" onClick={() => void clearCaches(false, true)}>
                清理固实包缓存
              </Button>
            </div>
          </div>

          {/* Multi-Root Libraries Editor */}
          <div className="flex flex-col gap-2.5 p-3 bg-[var(--surface-2)] border border-[var(--border)]">
            <div className="flex items-center justify-between gap-2">
              <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                LIBRARIES // 多书库分库目录 ({(form.library_roots || []).length})
              </span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const next: LibraryRootConfig[] = [
                    ...(form.library_roots || []),
                    { name: '新分库', path: '/LIBRARY', kind_hint: 'auto', structure: 'auto' },
                  ];
                  patchAdminField('library', 'library_roots', next);
                }}
              >
                + 添加分库
              </Button>
            </div>
            {(form.library_roots || []).length === 0 ? (
              <div className="text-[12px] text-[var(--text-2)]">
                未配置分库列表时将扫描默认书库根目录；添加独立分库可精准区分文书分类库与漫画合集库。
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                {(form.library_roots || []).map((lr, idx) => (
                  <div key={idx} className="p-3 bg-[var(--surface)] border border-[var(--border-strong)] flex flex-col gap-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <Field
                        label="分库名称"
                        value={lr.name}
                        onChange={e => {
                          const next = [...(form.library_roots || [])];
                          next[idx] = { ...lr, name: e.target.value };
                          patchAdminField('library', 'library_roots', next);
                        }}
                      />
                      <Field
                        label="容器内挂载路径"
                        value={lr.path}
                        onChange={e => {
                          const next = [...(form.library_roots || [])];
                          next[idx] = { ...lr, path: e.target.value };
                          patchAdminField('library', 'library_roots', next);
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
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
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => {
                          const next = (form.library_roots || []).filter((_, i) => i !== idx);
                          patchAdminField('library', 'library_roots', next);
                        }}
                      >
                        移除
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <Field
              label="默认根目录"
              value={form.library_root || ''}
              onChange={e => patchAdminField('library', 'library_root', e.target.value)}
              hint="分库列表为空时生效。"
            />
            <Field
              label="最大递归深度"
              type="number"
              min={1}
              max={8}
              value={String(form.scan_depth ?? 4)}
              onChange={e => patchAdminField('library', 'scan_depth', Number(e.target.value) || 4)}
              hint="建议保持 3 至 5 层。"
            />
            <Field
              label="定时扫描间隔（小时）"
              type="number"
              min={0}
              max={168}
              value={String(form.auto_scan_hours ?? 6)}
              onChange={e => patchAdminField('library', 'auto_scan_hours', Number(e.target.value) || 0)}
              hint="填 0 关闭自动定时巡检。"
            />
            <Field
              label="固实缓存上限 (MB)"
              type="number"
              min={128}
              value={String(form.extract_cache_max_mb ?? 1024)}
              onChange={e => patchAdminField('library', 'extract_cache_max_mb', Number(e.target.value) || 1024)}
              hint="缩略图 LRU 上限同步生效。"
            />
          </div>

          {/* Scraper Toggles */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <PrefRow
              title="扫盘入库后自动在线刮削"
              desc={
                <>
                  <div>开启：发现新增作品时自动后台拉取简介、标签与出版信息。</div>
                  <div>关闭：仅保留本地文件名与内嵌元数据，需手动触发补全。</div>
                </>
              }
              control={
                <Switch
                  checked={Boolean(form.auto_scrape)}
                  onCheckedChange={v => patchAdminField('library', 'auto_scrape', v)}
                />
              }
            />
            <PrefRow
              title="在线刮削源开关"
              desc="按作品语言自动排序调用已启用的公开书目接口。"
              control={
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  {(
                    [
                      ['scrape_douban', '豆瓣'],
                      ['scrape_bangumi', 'BANGUMI'],
                      ['scrape_openbd', 'OPENBD'],
                      ['scrape_openlibrary', 'OPENLIB'],
                      ['skip_exam_scrape', '跳过教材'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <span key={k} className="inline-flex items-center gap-1.5">
                      <span className="text-[11.5px] font-bold text-[var(--text-2)]">{lbl}</span>
                      <Switch
                        checked={Boolean(form[k] ?? true)}
                        onCheckedChange={v => patchAdminField('library', k, v)}
                      />
                    </span>
                  ))}
                </div>
              }
            />
          </div>

          <div className="pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
            <span className="ef-mono text-[11px] text-[var(--text-3)]">
              {dirtyPanel.library ? 'UNSAVED CHANGES // 存在未保存的书库配置' : 'SYNCED // 配置已同步'}
            </span>
            <Button
              variant="accent"
              disabled={saving || !dirtyPanel.library}
              onClick={() =>
                void saveAdminPanel('library', [
                  'library_root',
                  'library_roots',
                  'scan_depth',
                  'auto_scan_hours',
                  'thumb_cache_max_mb',
                  'extract_cache_max_mb',
                  'auto_scrape',
                  'scrape_douban',
                  'scrape_bangumi',
                  'scrape_openbd',
                  'scrape_openlibrary',
                  'skip_exam_scrape',
                ])
              }
            >
              保存书库与刮削配置
            </Button>
          </div>
        </Panel>
      )}

      {/* Row 3: Equal-height 2-Column Network & NTFY Panels (Admin Only) */}
      {isAdmin && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <Panel
            idx="04"
            title="NETWORK // 代理路由与云端策略"
            tag={dirtyPanel.net ? '未保存' : 'NETWORK'}
            tagTone={dirtyPanel.net ? 'warn' : ''}
            bodyClassName="p-4 flex flex-col gap-3"
          >
            <PrefRow
              title="启用 HTTP/HTTPS 出站代理"
              desc={
                <>
                  <div>开启：在线刮削与勾选代理的云端扩展将通过下方代理出口访问。</div>
                  <div>关闭：全部外网请求均走容器直连网络。</div>
                </>
              }
              control={
                <Switch
                  checked={Boolean(form.proxy_enabled)}
                  onCheckedChange={v => patchAdminField('net', 'proxy_enabled', v)}
                />
              }
            />
            <Field
              label="代理服务地址"
              value={form.proxy_url || ''}
              onChange={e => patchAdminField('net', 'proxy_url', e.target.value)}
              hint="支持标准 HTTP 或 HTTPS 代理出口地址。"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field
                label="云端追更轮询间隔（小时）"
                type="number"
                min={0}
                max={168}
                value={String(form.cloud_poll_hours ?? 4)}
                onChange={e => patchAdminField('net', 'cloud_poll_hours', Number(e.target.value) || 0)}
                hint="填 0 关闭自动轮询。"
              />
              <Field
                label="云端 CBZ 归档落盘目录"
                value={form.download_dir || ''}
                onChange={e => patchAdminField('net', 'download_dir', e.target.value)}
                hint="留空则写入默认根目录。"
              />
            </div>
            <div className="mt-auto pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2">
              <span className="ef-mono text-[11px] text-[var(--text-3)]">
                {dirtyPanel.net ? 'UNSAVED // 待保存' : 'SYNCED'}
              </span>
              <Button
                variant="accent"
                disabled={saving || !dirtyPanel.net}
                onClick={() =>
                  void saveAdminPanel('net', ['proxy_enabled', 'proxy_url', 'cloud_poll_hours', 'download_dir'])
                }
              >
                保存网络配置
              </Button>
            </div>
          </Panel>

          <Panel
            idx="05"
            title="NOTIFY // NTFY 通知推送"
            tag={dirtyPanel.ntfy ? '未保存' : 'STREAM'}
            tagTone={dirtyPanel.ntfy ? 'warn' : ''}
            bodyClassName="p-4 flex flex-col gap-3"
          >
            <PrefRow
              title="启用 NTFY 消息推送"
              desc={
                <>
                  <div>开启：云端追更发现新章节或 CBZ 归档完成时自动推送提醒。</div>
                  <div>关闭：仅在界面记录状态，不外发推送消息。</div>
                </>
              }
              control={
                <Switch
                  checked={Boolean(form.ntfy_enabled)}
                  onCheckedChange={v => patchAdminField('ntfy', 'ntfy_enabled', v)}
                />
              }
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field
                label="NTFY 服务地址"
                value={form.ntfy_url || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_url', e.target.value)}
                hint="自建或公共 NTFY 根地址。"
              />
              <Field
                label="NTFY TOPIC"
                value={form.ntfy_topic || ''}
                onChange={e => patchAdminField('ntfy', 'ntfy_topic', e.target.value)}
                hint="订阅推送的目标话题名称。"
              />
            </div>
            <Field
              label="ACCESS TOKEN（可选）"
              passwordToggle
              value={form.ntfy_token || ''}
              onChange={e => patchAdminField('ntfy', 'ntfy_token', e.target.value)}
              hint="服务端开启鉴权时填写 Bearer Token。"
            />
            <div className="mt-auto pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2 flex-wrap">
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    const res = await api.testNtfy({
                      ntfy_url: form.ntfy_url,
                      ntfy_topic: form.ntfy_topic,
                      ntfy_token: form.ntfy_token,
                    });
                    toast(res.message);
                  } catch (e) {
                    toast(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                发送测试通知
              </Button>
              <Button
                variant="accent"
                disabled={saving || !dirtyPanel.ntfy}
                onClick={() => void saveAdminPanel('ntfy', ['ntfy_enabled', 'ntfy_url', 'ntfy_topic', 'ntfy_token'])}
              >
                保存通知配置
              </Button>
            </div>
          </Panel>
        </div>
      )}

      {/* Row 4: Full-width Multi-User RBAC Management (Admin Only, aligned with VOICE HUB) */}
      {isAdmin && (
        <Panel idx="06" title="ACCOUNT // 多用户账号与角色管理" tag={`${users.length} USERS`} bodyClassName="p-4 flex flex-col gap-3">
          <form
            onSubmit={async e => {
              e.preventDefault();
              try {
                await api.createUser(newUsername.trim(), newPassword, newRole === 'admin');
                setNewUsername('');
                setNewPassword('');
                setNewRole('reader');
                toast('新账号已创建');
                await load();
              } catch (err) {
                toast(err instanceof Error ? err.message : String(err));
              }
            }}
            className="grid grid-cols-1 md:grid-cols-4 gap-3 items-start"
          >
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
              hint="密码长度至少 6 位。"
              required
            />
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">账号角色</label>
              <OptionGroup<'reader' | 'admin'>
                value={newRole}
                onChange={setNewRole}
                options={[
                  { value: 'reader', label: '普通读者' },
                  { value: 'admin', label: '管理员' },
                ]}
              />
            </div>
            <div className="md:pt-[26px]">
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
                    <span className={`ef-tag ${u.is_admin ? 'accent' : ''}`}>{u.is_admin ? 'ADMIN' : 'READER'}</span>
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
                            message: `确认永久删除账号「${u.username}」及其独立书架、书签与阅读记录？`,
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
      )}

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
            <Button variant="accent" disabled={editSaving} type="submit" form="rdhub-admin-user-edit">
              {editSaving ? '保存中...' : '保存'}
            </Button>
          </>
        }
      >
        <form id="rdhub-admin-user-edit" onSubmit={handleAdminUserEdit} className="flex flex-col gap-3">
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
              label="新密码（至少 6 位）"
              passwordToggle
              autoComplete="new-password"
              minLength={6}
              value={editValue}
              onChange={e => {
                setEditValue(e.target.value);
                if (editErr) setEditErr('');
              }}
              hint="重置后该账号的旧登录会话将自动失效。"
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
