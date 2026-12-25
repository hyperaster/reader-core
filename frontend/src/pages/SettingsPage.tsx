import { useCallback, useEffect, useState } from 'react';
import { api, formatBytes, type AppSettings, type LibraryRootConfig, type User } from '../api/client';
import {
  Button,
  Dropdown,
  Field,
  HeroBanner,
  KpiCard,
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
}

export function SettingsPage({ currentUser, onSettingsUpdated }: SettingsPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const isAdmin = currentUser.is_admin;

  const [form, setForm] = useState<Partial<AppSettings>>({});
  const [dirtyPanel, setDirtyPanel] = useState<Record<string, boolean>>({});
  const [cacheStats, setCacheStats] = useState<{
    thumb_bytes: number;
    thumb_files: number;
    extracted_bytes: number;
    extracted_files: number;
  }>({ thumb_bytes: 0, thumb_files: 0, extracted_bytes: 0, extracted_files: 0 });
  const [users, setUsers] = useState<User[]>([]);
  const [saving, setSaving] = useState(false);

  // New user form
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newIsAdmin, setNewIsAdmin] = useState(false);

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

  const patchField = <K extends keyof AppSettings>(panelKey: string, key: K, val: AppSettings[K]) => {
    setForm(prev => ({ ...prev, [key]: val }));
    setDirtyPanel(prev => ({ ...prev, [panelKey]: true }));
  };

  const savePanel = async (panelKey: string, keys: (keyof AppSettings)[]) => {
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

  return (
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 05 // SYSTEM CONFIGURATION & RBAC"
        title="系统设置"
        desc="管理统一书库路径、固实压缩包智能缓存、阅读默认偏好、代理与 NTFY 追更告警及多用户角色权限。"
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard
          label="THUMBS // 缩略图缓存"
          value={formatBytes(cacheStats.thumb_bytes)}
          sub={`${cacheStats.thumb_files} 个 WebP 封面`}
        />
        <KpiCard
          label="SOLID CACHE // 固实包缓存"
          value={formatBytes(cacheStats.extracted_bytes)}
          sub={`${cacheStats.extracted_files} 个解压缓存文件`}
          accentGreen
        />
        <KpiCard
          label="BROWSE // 列表模式"
          value={form.browse_layout === 'waterfall' ? '瀑布流' : '经典翻页'}
          sub={`每页 ${form.page_size || 30} 部`}
        />
        <KpiCard
          label="ROLE // 当前权限"
          value={isAdmin ? 'ADMIN' : 'READER'}
          sub={isAdmin ? `已注册 ${users.length} 个账号` : '个人阅读权限（只读系统配置）'}
          accentGreen
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        {/* Panel 01: Display & Reader Preferences */}
        <Panel idx="01" title="浏览与阅读默认偏好" tag={dirtyPanel.display ? '未保存' : 'SYNC'} tagTone={dirtyPanel.display ? 'warn' : 'ok'}>
          <div className="flex flex-col gap-3">
            <PrefRow
              title="书库列表加载方式"
              desc="选择「经典翻页」或「瀑布流滚动追加」。"
              control={
                <OptionGroup<'pagination' | 'waterfall'>
                  value={(form.browse_layout as 'pagination' | 'waterfall') || 'pagination'}
                  onChange={v => patchField('display', 'browse_layout', v)}
                  options={[
                    { value: 'pagination', label: '经典翻页' },
                    { value: 'waterfall', label: '瀑布流' },
                  ]}
                />
              }
            />
            <PrefRow
              title="每页显示条数"
              desc="支持 30 / 50 / 80 / 100 档位。"
              control={
                <Dropdown
                  size="sm"
                  value={String(form.page_size || 30)}
                  onChange={v => patchField('display', 'page_size', Number(v))}
                  options={[
                    { value: '30', label: '30 部 / 页' },
                    { value: '50', label: '50 部 / 页' },
                    { value: '80', label: '80 部 / 页' },
                    { value: '100', label: '100 部 / 页' },
                  ]}
                />
              }
            />
            <PrefRow
              title="默认图像阅读模式"
              desc="打开本地漫画、PDF 或云端漫画时的默认翻页布局。"
              control={
                <Dropdown
                  size="sm"
                  value={String(form.default_reader_mode || 'webtoon')}
                  onChange={v => patchField('display', 'default_reader_mode', v as AppSettings['default_reader_mode'])}
                  options={[
                    { value: 'webtoon', label: '条漫纵向滚动' },
                    { value: 'rtl', label: 'RTL 日漫翻页' },
                    { value: 'ltr', label: 'LTR 单页翻页' },
                    { value: 'spread', label: '双页自动跨页' },
                  ]}
                />
              }
            />
            <PrefRow
              title="默认启用 WebP 省流转码"
              desc="阅读本地漫画时按需转码为 WebP 降低公网流量，阅读器内可随时切回原图。"
              control={
                <Switch
                  checked={Boolean(form.webp_transcode ?? true)}
                  onCheckedChange={v => patchField('display', 'webp_transcode', v)}
                />
              }
            />
            {isAdmin && (
              <div className="flex justify-end pt-2 border-t border-[var(--border)]">
                <Button
                  variant="accent"
                  disabled={saving || !dirtyPanel.display}
                  onClick={() =>
                    void savePanel('display', ['browse_layout', 'page_size', 'default_reader_mode', 'webp_transcode'])
                  }
                >
                  保存偏好配置
                </Button>
              </div>
            )}
          </div>
        </Panel>

        {/* Panel 02: Library & Smart Cache (Admin) */}
        {isAdmin && (
          <Panel idx="02" title="多书库路径与智能缓存" tag={dirtyPanel.library ? '未保存' : 'STORAGE'} tagTone={dirtyPanel.library ? 'warn' : ''}>
            <div className="flex flex-col gap-3">
              <Field
                label="默认书库根目录（当下方多书库列表为空时生效）"
                value={form.library_root || ''}
                onChange={e => patchField('library', 'library_root', e.target.value)}
              />

              {/* Multi-Root Libraries Editor */}
              <div className="flex flex-col gap-2 p-3 bg-[var(--surface-2)] border border-[var(--border)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="ef-mono text-[11px] font-bold text-[var(--text-3)]">
                    LIBRARIES // 多书库分库配置 ({(form.library_roots || []).length})
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const next: LibraryRootConfig[] = [
                        ...(form.library_roots || []),
                        { name: '新书库', path: '/LIBRARY', kind_hint: 'auto', structure: 'auto' },
                      ];
                      patchField('library', 'library_roots', next);
                    }}
                  >
                    + 添加分库
                  </Button>
                </div>
                {(form.library_roots || []).length === 0 ? (
                  <div className="text-[12px] text-[var(--text-2)]">
                    未配置多分库时将扫描上方默认根目录；可添加多个独立分库（如电子书分类库、漫画合集库）以避免误扫同级无关目录。
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {(form.library_roots || []).map((lr, idx) => (
                      <div key={idx} className="p-2.5 bg-[var(--surface)] border border-[var(--border-strong)] flex flex-col gap-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <Field
                            label="分库名称"
                            value={lr.name}
                            onChange={e => {
                              const next = [...(form.library_roots || [])];
                              next[idx] = { ...lr, name: e.target.value };
                              patchField('library', 'library_roots', next);
                            }}
                            placeholder="电子书库 / 漫画书库"
                          />
                          <Field
                            label="容器内目录路径"
                            value={lr.path}
                            onChange={e => {
                              const next = [...(form.library_roots || [])];
                              next[idx] = { ...lr, path: e.target.value };
                              patchField('library', 'library_roots', next);
                            }}
                            placeholder="/LIBRARY/BOOKS"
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
                                patchField('library', 'library_roots', next);
                              }}
                              options={[
                                { value: 'auto', label: '类型：自动识别' },
                                { value: 'ebook', label: '类型：电子书库' },
                                { value: 'manga', label: '类型：漫画书库' },
                              ]}
                            />
                            <Dropdown
                              size="sm"
                              value={lr.structure}
                              onChange={v => {
                                const next = [...(form.library_roots || [])];
                                next[idx] = { ...lr, structure: v as LibraryRootConfig['structure'] };
                                patchField('library', 'library_roots', next);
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
                              patchField('library', 'library_roots', next);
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

              <Field
                label="云端 CBZ 归档目录（留空则直接写入默认书库根目录）"
                value={form.download_dir || ''}
                onChange={e => patchField('library', 'download_dir', e.target.value)}
                placeholder="/LIBRARY"
              />
              <div className="grid grid-cols-2 gap-3">
                <Field
                  label="最大递归扫描深度"
                  type="number"
                  min={1}
                  max={8}
                  value={String(form.scan_depth ?? 4)}
                  onChange={e => patchField('library', 'scan_depth', Number(e.target.value) || 4)}
                />
                <Field
                  label="定时增量扫描间隔（小时，0 关闭）"
                  type="number"
                  min={0}
                  max={168}
                  value={String(form.auto_scan_hours ?? 6)}
                  onChange={e => patchField('library', 'auto_scan_hours', Number(e.target.value) || 0)}
                />
                <Field
                  label="缩略图 LRU 上限 (MB)"
                  type="number"
                  min={64}
                  value={String(form.thumb_cache_max_mb ?? 512)}
                  onChange={e => patchField('library', 'thumb_cache_max_mb', Number(e.target.value) || 512)}
                />
                <Field
                  label="固实包智能解压缓存上限 (MB)"
                  type="number"
                  min={128}
                  value={String(form.extract_cache_max_mb ?? 1024)}
                  onChange={e => patchField('library', 'extract_cache_max_mb', Number(e.target.value) || 1024)}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border)]">
                <div className="flex gap-2 flex-wrap">
                  <Button size="sm" variant="outline" onClick={() => void clearCaches(true, false)}>
                    清缩略图
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void clearCaches(false, true)}>
                    清固实包缓存
                  </Button>
                </div>
                <Button
                  variant="accent"
                  disabled={saving || !dirtyPanel.library}
                  onClick={() =>
                    void savePanel('library', [
                      'library_root',
                      'library_roots',
                      'download_dir',
                      'scan_depth',
                      'auto_scan_hours',
                      'thumb_cache_max_mb',
                      'extract_cache_max_mb',
                    ])
                  }
                >
                  保存书库配置
                </Button>
              </div>
            </div>
          </Panel>
        )}

        {/* Panel 03: Proxy & NTFY Notifications (Admin) */}
        {isAdmin && (
          <Panel idx="03" title="代理路由与 NTFY 通知" tag={dirtyPanel.net ? '未保存' : 'NETWORK'} tagTone={dirtyPanel.net ? 'warn' : ''}>
            <div className="flex flex-col gap-3">
              <PrefRow
                title="启用 HTTP/HTTPS 出站代理"
                desc="仅对勾选了「走代理通道」的云端书源与仓库拉取生效。"
                control={
                  <Switch
                    checked={Boolean(form.proxy_enabled)}
                    onCheckedChange={v => patchField('net', 'proxy_enabled', v)}
                  />
                }
              />
              <Field
                label="代理服务地址"
                value={form.proxy_url || ''}
                onChange={e => patchField('net', 'proxy_url', e.target.value)}
                placeholder="http://proxy-host:7890"
              />
              <Field
                label="云端书架追更轮询间隔（小时，0 关闭）"
                type="number"
                min={0}
                max={168}
                value={String(form.cloud_poll_hours ?? 4)}
                onChange={e => patchField('net', 'cloud_poll_hours', Number(e.target.value) || 0)}
              />
              <PrefRow
                title="启用 NTFY 追更与归档通知"
                desc="云端追更发现新话或 CBZ 归档完成时自动推送消息。"
                control={
                  <Switch
                    checked={Boolean(form.ntfy_enabled)}
                    onCheckedChange={v => patchField('net', 'ntfy_enabled', v)}
                  />
                }
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field
                  label="NTFY 服务地址"
                  value={form.ntfy_url || ''}
                  onChange={e => patchField('net', 'ntfy_url', e.target.value)}
                  placeholder="https://ntfy.sh"
                />
                <Field
                  label="NTFY Topic"
                  value={form.ntfy_topic || ''}
                  onChange={e => patchField('net', 'ntfy_topic', e.target.value)}
                  placeholder="manga-hub-alerts"
                />
              </div>
              <Field
                label="NTFY Access Token（可选）"
                passwordToggle
                value={form.ntfy_token || ''}
                onChange={e => patchField('net', 'ntfy_token', e.target.value)}
              />
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border)]">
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
                  测试 NTFY 推送
                </Button>
                <Button
                  variant="accent"
                  disabled={saving || !dirtyPanel.net}
                  onClick={() =>
                    void savePanel('net', [
                      'proxy_enabled',
                      'proxy_url',
                      'cloud_poll_hours',
                      'ntfy_enabled',
                      'ntfy_url',
                      'ntfy_topic',
                      'ntfy_token',
                    ])
                  }
                >
                  保存网络配置
                </Button>
              </div>
            </div>
          </Panel>
        )}

        {/* Panel 04: Multi-User RBAC Management (Admin) */}
        {isAdmin && (
          <Panel idx="04" title="多用户 RBAC 权限管理" tag={`${users.length} USERS`}>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                {users.map(u => (
                  <div
                    key={u.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 bg-[var(--surface-2)] border border-[var(--border)]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`ef-mono text-[10px] font-extrabold px-1.5 py-0.5 ${
                          u.is_admin
                            ? 'bg-[var(--accent-ui)] text-[var(--accent-ui-ink)]'
                            : 'bg-[var(--surface)] border border-[var(--border-strong)] text-[var(--text-2)]'
                        }`}
                      >
                        {u.is_admin ? 'ADMIN' : 'READER'}
                      </span>
                      <span className="text-[13px] font-bold truncate">{u.username}</span>
                    </div>
                    {u.id !== currentUser.id && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          const ok = await confirm({
                            title: '删除用户账号',
                            message: `确认删除用户「${u.username}」？该用户的独立书架与阅读进度将一并清除。`,
                            confirmLabel: '确认删除',
                            danger: true,
                          });
                          if (!ok) return;
                          try {
                            await api.deleteUser(u.id);
                            toast('用户已删除');
                            await load();
                          } catch (e) {
                            toast(e instanceof Error ? e.message : String(e));
                          }
                        }}
                      >
                        删除
                      </Button>
                    )}
                  </div>
                ))}
              </div>

              <div className="pt-2 border-t border-[var(--border)] flex flex-col gap-2.5">
                <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">CREATE USER // 新增账号</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <Field label="账号名" value={newUsername} onChange={e => setNewUsername(e.target.value)} placeholder="reader01" />
                  <Field label="初始密码（≥6位）" passwordToggle value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-[12.5px] font-bold">
                    <span>授予管理员权限</span>
                    <Switch checked={newIsAdmin} onCheckedChange={setNewIsAdmin} />
                  </label>
                  <Button
                    variant="accent"
                    size="sm"
                    onClick={async () => {
                      try {
                        await api.createUser(newUsername, newPassword, newIsAdmin);
                        setNewUsername('');
                        setNewPassword('');
                        setNewIsAdmin(false);
                        toast('新用户已创建');
                        await load();
                      } catch (e) {
                        toast(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    创建用户
                  </Button>
                </div>
              </div>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
