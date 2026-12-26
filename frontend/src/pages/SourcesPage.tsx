import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type CloudBookItem,
  type CloudChapterItem,
  type ReaderSession,
  type SourceItem,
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
  Switch,
  useDialog,
  useToast,
} from '../components/endfield';

interface SourcesPageProps {
  isAdmin: boolean;
  onOpenReader: (session: ReaderSession) => void;
  onShelfChanged: () => void;
}

export function SourcesPage({ isAdmin, onOpenReader, onShelfChanged }: SourcesPageProps) {
  const { toast } = useToast();
  const { confirm } = useDialog();

  const [subView, setSubView] = useState<'manage' | 'browse'>('manage');
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [testingAll, setTestingAll] = useState(false);
  const [reloading, setReloading] = useState(false);

  // Plugin Config Modal
  const [cfgTarget, setCfgTarget] = useState<SourceItem | null>(null);
  const [formBaseUrl, setFormBaseUrl] = useState('');
  const [formUseProxy, setFormUseProxy] = useState(false);
  const [formEnabled, setFormEnabled] = useState(true);
  const [formConfig, setFormConfig] = useState<Record<string, string>>({});
  const [savedSecrets, setSavedSecrets] = useState<Record<string, boolean>>({});
  const [savingSrc, setSavingSrc] = useState(false);

  // Browse / Aggregate Search
  const [selectedSourceId, setSelectedSourceId] = useState('__all__');
  const [browseTab, setBrowseTab] = useState<'popular' | 'latest'>('popular');
  const [searchQ, setSearchQ] = useState('');
  const [cloudItems, setCloudItems] = useState<CloudBookItem[]>([]);
  const [browsing, setBrowsing] = useState(false);

  // Cloud Detail Modal
  const [cloudTarget, setCloudTarget] = useState<CloudBookItem | null>(null);
  const [cloudDetail, setCloudDetail] = useState<CloudBookItem | null>(null);
  const [cloudChapters, setCloudChapters] = useState<CloudChapterItem[]>([]);
  const [loadingCloudDetail, setLoadingCloudDetail] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadAll = useCallback(async () => {
    try {
      const sRes = await api.listSources();
      setSources(sRes.items);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openConfigModal = (src: SourceItem) => {
    setCfgTarget(src);
    setFormBaseUrl(src.base_url || '');
    setFormUseProxy(src.use_proxy);
    setFormEnabled(src.enabled);
    const nextCfg: Record<string, string> = {};
    const secrets: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(src.config || {})) {
      if (v === '__KEEP__') {
        secrets[k] = true;
        nextCfg[k] = '';
      } else {
        nextCfg[k] = v;
      }
    }
    setSavedSecrets(secrets);
    setFormConfig(nextCfg);
  };

  const submitConfig = async () => {
    if (!cfgTarget) return;
    setSavingSrc(true);
    try {
      const payloadConfig: Record<string, string> = { ...formConfig };
      for (const field of cfgTarget.config_schema || []) {
        if (field.type === 'password' && savedSecrets[field.key] && !payloadConfig[field.key]) {
          payloadConfig[field.key] = '__KEEP__';
        }
      }
      await api.updateSource(cfgTarget.id, {
        name: cfgTarget.name,
        adapter_type: cfgTarget.adapter_type,
        base_url: formBaseUrl.trim(),
        use_proxy: formUseProxy,
        enabled: formEnabled,
        config: payloadConfig,
      });
      toast(`插件「${cfgTarget.name}」配置已保存`);
      setCfgTarget(null);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSrc(false);
    }
  };

  const removeSource = async (src: SourceItem) => {
    const ok = await confirm({
      title: '卸载云端插件',
      message: `确认卸载插件「${src.name}」(${src.id})？`,
      confirmLabel: '确认卸载',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSource(src.id);
      toast('插件已卸载');
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const testSingle = async (src: SourceItem) => {
    try {
      const res = await api.testSource(src.id);
      toast(`${src.name}：${res.message} (${res.latency_ms}MS)`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
      await loadAll();
    }
  };

  const testAll = async () => {
    setTestingAll(true);
    try {
      const res = await api.testAllSources();
      const okCnt = res.results.filter(r => r.ok).length;
      toast(`批量测速完成：${okCnt} / ${res.results.length} 可用`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingAll(false);
    }
  };

  const reloadDir = async () => {
    setReloading(true);
    try {
      const res = await api.reloadSources();
      setSources(res.items);
      toast(`已重载插件目录：装载 ${res.loaded} 个${res.errors.length ? `，异常 ${res.errors.length}` : ''}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setReloading(false);
    }
  };

  const handlePluginUpload = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const b64 = btoa(bin);
      const res = await api.uploadPluginZip(b64);
      toast(`书源插件「${res.item.name}」安装成功`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const runBrowse = async () => {
    if (selectedSourceId === '__all__') {
      if (!searchQ.trim()) {
        toast('跨源聚合检索请输入关键词，或选择单个插件浏览榜单');
        return;
      }
      setBrowsing(true);
      try {
        const res = await api.aggregateSearch(searchQ.trim());
        setCloudItems(res.items);
        if (res.errors.length > 0) {
          toast(`部分插件返回异常 (${res.errors.length} 个)`);
        }
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e));
      } finally {
        setBrowsing(false);
      }
      return;
    }

    setBrowsing(true);
    try {
      const tab = searchQ.trim() ? 'search' : browseTab;
      const res = await api.sourceBrowse(selectedSourceId, tab, 1, searchQ.trim());
      setCloudItems(res.items);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBrowsing(false);
    }
  };

  const openCloudDetail = async (item: CloudBookItem) => {
    setCloudTarget(item);
    setCloudDetail(item);
    setCloudChapters([]);
    setLoadingCloudDetail(true);
    try {
      const [dRes, cRes] = await Promise.all([
        api.sourceDetail(item.source_id, item.remote_id),
        api.sourceChapters(item.source_id, item.remote_id),
      ]);
      setCloudDetail({ ...item, ...dRes.detail });
      setCloudChapters(cRes.chapters);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingCloudDetail(false);
    }
  };

  const addCloudToShelf = async () => {
    if (!cloudDetail) return;
    try {
      await api.addShelfItem({
        item_type: 'cloud',
        cloud_source_id: cloudDetail.source_id,
        cloud_remote_id: cloudDetail.remote_id,
        title: cloudDetail.title,
        author: cloudDetail.author || '',
        cover_url: cloudDetail.cover_url || '',
        track_updates: true,
        latest_chapter: cloudChapters[cloudChapters.length - 1]?.title || '',
        known_chapter_count: cloudChapters.length,
      });
      toast('已加入云端追更书架');
      onShelfChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const archiveChapterCbz = async (ch: CloudChapterItem) => {
    if (!cloudDetail) return;
    try {
      await api.enqueueDownload({
        source_id: cloudDetail.source_id,
        remote_book_id: cloudDetail.remote_id,
        remote_chapter_id: ch.remote_chapter_id,
        book_title: cloudDetail.title,
        chapter_title: ch.title,
      });
      toast(`已加入 CBZ 归档队列：${ch.title}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const enabledCount = sources.filter(s => s.enabled).length;
  const onlineCount = sources.filter(s => s.enabled && s.last_status === 'ok').length;

  return (
    <section className="ef-anim-page w-full flex flex-col gap-4">
      <HeroBanner
        kicker="SECTOR 02 // EXTENSIBLE CLOUD SOURCE PLUGINS"
        title="SOURCES // 云端书源"
        desc="纯框架插件调度台（零内置第三方站点），通过上传 .ZIP 书源插件包接入云端浏览、追更与 CBZ 归档。"
        actions={
          isAdmin ? (
            <>
              <Button variant="accent" onClick={() => fileInputRef.current?.click()}>
                + 上传插件包 (.ZIP)
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip"
                className="hidden"
                onChange={e => {
                  const f = e.target.files?.[0];
                  if (f) void handlePluginUpload(f);
                  e.target.value = '';
                }}
              />
            </>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="PLUGINS // 已装插件" value={sources.length} sub="独立目录持久化装载" />
        <KpiCard label="ONLINE // 健康可用" value={onlineCount} sub="最近一次测速通过" accentGreen />
        <KpiCard label="ACTIVE // 已启用" value={enabledCount} sub="参与聚合检索与追更" />
        <KpiCard label="DISABLED // 已禁用" value={Math.max(0, sources.length - enabledCount)} sub="已停用的云端扩展插件" accentGreen />
      </div>

      {/* Sub-view switcher & plugin action toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <OptionGroup<'manage' | 'browse'>
          value={subView}
          onChange={setSubView}
          options={[
            { value: 'manage', label: '插件管理' },
            { value: 'browse', label: '在线浏览与检索' },
          ]}
        />
        {isAdmin && subView === 'manage' && (
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="outline" disabled={reloading} onClick={() => void reloadDir()}>
              {reloading ? '重载中...' : '↻ 重载插件目录'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={testingAll || sources.length === 0}
              onClick={() => void testAll()}
            >
              {testingAll ? '测速中...' : '▶ 批量测速'}
            </Button>
          </div>
        )}
      </div>

      {subView === 'manage' ? (
        <Panel idx="01" title="PLUGINS // 已装载书源插件" tag={`${sources.length} EXT`}>
          {sources.length === 0 ? (
            <div className="py-10 text-center flex flex-col items-center gap-3">
              <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">
                NO PLUGINS // 尚未装载任何云端书源插件
              </div>
              <div className="text-[13px] text-[var(--text-2)] max-w-[540px]">
                READER HUB 镜像零内置第三方漫画站点，请点击右上角「+ 上传插件包 (.ZIP)」安装书源插件。
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {sources.map(src => (
                <div
                  key={src.id}
                  className="bg-[var(--surface-2)] border border-[var(--border-strong)] p-3.5 flex flex-col gap-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--accent-ui)] text-[var(--accent-ui-ink)] uppercase">
                          {src.lang.toUpperCase()}
                        </span>
                        {src.nsfw && (
                          <span className="ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[var(--danger-bg)] border border-[var(--danger)] text-[var(--danger)]">
                            R-18
                          </span>
                        )}
                        <span className="text-[14px] font-extrabold text-[var(--text)] truncate">{src.name}</span>
                      </div>
                      <div className="ef-mono text-[11px] text-[var(--text-3)] truncate mt-0.5">
                        {src.id} · V{src.version} {src.use_proxy ? '· PROXY' : '· DIRECT'}
                      </div>
                    </div>
                    <span
                      className={`ef-mono text-[10.5px] font-bold px-2 py-0.5 border shrink-0 ${
                        src.last_status === 'ok'
                          ? 'bg-[var(--ok-bg)] border-[var(--ok)] text-[var(--ok)]'
                          : src.last_status === 'error'
                            ? 'bg-[var(--danger-bg)] border-[var(--danger)] text-[var(--danger)]'
                            : 'bg-[var(--surface)] border-[var(--border)] text-[var(--text-3)]'
                      }`}
                    >
                      {src.last_status === 'ok'
                        ? `${src.last_latency_ms}MS`
                        : src.last_status === 'error'
                          ? 'ERR'
                          : 'IDLE'}
                    </span>
                  </div>
                  {src.description && (
                    <div className="text-[12px] text-[var(--text-2)] line-clamp-2">{src.description}</div>
                  )}
                  <div className="ef-mono text-[11px] text-[var(--text-3)] truncate">{src.base_url || '自定义入口'}</div>
                  {src.last_error && (
                    <div className="text-[11px] text-[var(--danger)] bg-[var(--danger-bg)] px-2 py-1 truncate" title={src.last_error}>
                      {src.last_error}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 pt-1.5 mt-auto border-t border-[var(--border)] flex-wrap">
                    <Button
                      size="sm"
                      variant="accent"
                      onClick={() => {
                        setSelectedSourceId(src.id);
                        setSubView('browse');
                      }}
                    >
                      ▶ 浏览
                    </Button>
                    {isAdmin && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => void testSingle(src)}>
                          ▶ 测速
                        </Button>
                        <Button size="sm" variant="default" onClick={() => openConfigModal(src)}>
                          ⚙ 参数配置
                        </Button>
                        <Button size="sm" variant="danger" onClick={() => void removeSource(src)}>
                          卸载
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>
      ) : (
        <Panel idx="02" title="BROWSE // 在线浏览与跨源聚合检索" tag={`${cloudItems.length} ITEMS`}>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Dropdown
                size="sm"
                value={selectedSourceId}
                onChange={setSelectedSourceId}
                options={[
                  { value: '__all__', label: '全部启用插件（聚合检索）' },
                  ...sources.filter(s => s.enabled).map(s => ({ value: s.id, label: `${s.name} (${s.lang.toUpperCase()})` })),
                ]}
              />
              {selectedSourceId !== '__all__' && (
                <OptionGroup<'popular' | 'latest'>
                  value={browseTab}
                  onChange={setBrowseTab}
                  options={[
                    { value: 'popular', label: '热门榜单' },
                    { value: 'latest', label: '最新更新' },
                  ]}
                />
              )}
              <form
                onSubmit={e => {
                  e.preventDefault();
                  void runBrowse();
                }}
                className="flex flex-1 min-w-[220px] gap-1.5"
              >
                <div className="flex-1 min-w-0 flex items-center gap-2 px-3 bg-[var(--surface-2)] border border-[var(--border-strong)] focus-within:border-[var(--accent-ui)]">
                  <input
                    type="text"
                    value={searchQ}
                    onChange={e => setSearchQ(e.target.value)}
                    placeholder="输入漫画关键词检索，留空则拉取单源榜单..."
                    className="flex-1 min-w-0 border-0 bg-transparent text-[var(--text)] py-1.5 text-[13px] outline-none"
                  />
                  {searchQ && (
                    <button
                      type="button"
                      onClick={() => setSearchQ('')}
                      className="border-0 bg-transparent text-[var(--text-3)] hover:text-[var(--text)] text-[12px] font-bold cursor-pointer"
                    >
                      ✕
                    </button>
                  )}
                </div>
                <Button type="submit" variant="accent" size="sm" disabled={browsing}>
                  {browsing ? '拉取中...' : '▶ 执行'}
                </Button>
              </form>
            </div>

            {cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
                选择书源插件并点击「执行」拉取榜单，或输入关键词发起跨源聚合检索。
              </div>
            ) : (
              <div className="mg-poster-grid">
                {cloudItems.map((it, idx) => {
                  const coverSrc = it.proxied_cover_url || '';
                  return (
                    <article
                      key={`${it.source_id}-${it.remote_id}-${idx}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => void openCloudDetail(it)}
                      onKeyDown={e => e.key === 'Enter' && void openCloudDetail(it)}
                      className="mg-book-card"
                    >
                      <div className="mg-book-cover">
                        {coverSrc ? (
                          <img src={coverSrc} alt={it.title} loading="lazy" />
                        ) : (
                          <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">
                            CLOUD
                          </div>
                        )}
                        <span className="absolute top-[6px] left-[6px] ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(24,26,31,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.5)]">
                          {(it.source_name || it.source_id).toUpperCase()}
                        </span>
                      </div>
                      <div className="p-2.5 flex flex-col gap-1">
                        <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2">{it.title}</div>
                        <div className="text-[11.5px] text-[var(--text-2)] truncate">{it.author || '云端作品'}</div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </Panel>
      )}

      {/* Plugin Configuration Modal */}
      <Modal
        open={cfgTarget !== null}
        onClose={() => !savingSrc && setCfgTarget(null)}
        kicker={`PLUGIN CONFIG // ${cfgTarget?.id.toUpperCase() || ''}`}
        title={cfgTarget ? `配置：${cfgTarget.name}` : '插件参数配置'}
        size="md"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={savingSrc} onClick={() => setCfgTarget(null)}>
              取消
            </Button>
            <Button variant="accent" disabled={savingSrc} onClick={() => void submitConfig()}>
              {savingSrc ? '保存中...' : '保存配置'}
            </Button>
          </>
        }
      >
        {cfgTarget && (
          <div className="flex flex-col gap-3.5">
            <div className="flex flex-wrap items-center gap-6">
              <label className="flex items-center gap-2 text-[12.5px] font-bold">
                <span>启用插件</span>
                <Switch checked={formEnabled} onCheckedChange={setFormEnabled} />
              </label>
              <label className="flex items-center gap-2 text-[12.5px] font-bold">
                <span>走代理通道</span>
                <Switch checked={formUseProxy} onCheckedChange={setFormUseProxy} />
              </label>
            </div>

            <Field
              label="站点镜像地址 (BASE URL)"
              value={formBaseUrl}
              onChange={e => setFormBaseUrl(e.target.value)}
              hint="留空或保持默认则使用插件内置主域名。"
            />

            {(cfgTarget.config_schema || []).map(field => (
              <div key={field.key} className="flex flex-col gap-1.5">
                {field.type === 'select' && field.options ? (
                  <>
                    <label className="text-[12.5px] font-bold text-[var(--text)]">{field.label}</label>
                    <Dropdown
                      value={formConfig[field.key] ?? ''}
                      onChange={v => setFormConfig(prev => ({ ...prev, [field.key]: v }))}
                      options={field.options}
                    />
                    {field.hint && <span className="ef-hint">{field.hint}</span>}
                  </>
                ) : (
                  <Field
                    label={field.label}
                    passwordToggle={field.type === 'password'}
                    placeholder={field.type === 'password' && savedSecrets[field.key] ? '已保存，留空保持不变' : undefined}
                    value={formConfig[field.key] ?? ''}
                    onChange={e => setFormConfig(prev => ({ ...prev, [field.key]: e.target.value }))}
                    hint={field.hint}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Cloud Manga Detail Modal */}
      <Modal
        open={cloudTarget !== null}
        onClose={() => setCloudTarget(null)}
        kicker={`CLOUD SOURCE // ${(cloudTarget?.source_name || cloudTarget?.source_id || '').toUpperCase()}`}
        title={cloudDetail?.title || cloudTarget?.title || ''}
        size="lg"
      >
        {loadingCloudDetail ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">FETCHING REMOTE CHAPTERS...</div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="m-0 text-[13px] text-[var(--text-2)] leading-relaxed">
              {cloudDetail?.description || '暂无简介信息'}
            </p>
            {cloudDetail && (
              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  variant="accent"
                  disabled={cloudChapters.length === 0}
                  onClick={() => {
                    onOpenReader({
                      mode: 'image',
                      sourceType: 'cloud',
                      title: cloudDetail.title,
                      coverUrl: cloudDetail.cover_url || '',
                      format: 'CLOUD',
                      cloudSourceId: cloudDetail.source_id,
                      cloudRemoteId: cloudDetail.remote_id,
                      cloudChapters,
                      chapterIndex: 0,
                    });
                  }}
                >
                  ▶ 在线阅读
                </Button>
                <Button variant="outline" onClick={() => void addCloudToShelf()}>
                  + 加入云端追更
                </Button>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[300px] overflow-y-auto">
              {cloudChapters.map((ch, idx) => (
                <div
                  key={`${ch.remote_chapter_id}-${idx}`}
                  className="flex items-center justify-between gap-2 px-3 py-2 bg-[var(--surface)] border border-[var(--border)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (!cloudDetail) return;
                      onOpenReader({
                        mode: 'image',
                        sourceType: 'cloud',
                        title: cloudDetail.title,
                        coverUrl: cloudDetail.cover_url || '',
                        format: 'CLOUD',
                        cloudSourceId: cloudDetail.source_id,
                        cloudRemoteId: cloudDetail.remote_id,
                        cloudChapters,
                        chapterIndex: idx,
                      });
                    }}
                    className="flex-1 min-w-0 text-left bg-transparent border-0 p-0 text-[12.5px] font-bold text-[var(--text)] hover:text-[var(--accent-ui)] truncate cursor-pointer"
                  >
                    {String(idx + 1).padStart(2, '0')} · {ch.title}
                  </button>
                  <Button size="sm" variant="outline" onClick={() => void archiveChapterCbz(ch)}>
                    归档 CBZ
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
