import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type CloudBookItem,
  type CloudChapterItem,
  type ReaderSession,
  type RepoItem,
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
  const [repos, setRepos] = useState<RepoItem[]>([]);
  const [yamlSpec, setYamlSpec] = useState('');
  const [testingAll, setTestingAll] = useState(false);

  // Source Editor Modal
  const [editOpen, setEditOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formType, setFormType] = useState<'yaml' | 'suwayomi' | 'opds'>('yaml');
  const [formId, setFormId] = useState('');
  const [formName, setFormName] = useState('');
  const [formBaseUrl, setFormBaseUrl] = useState('');
  const [formYaml, setFormYaml] = useState('');
  const [formUseProxy, setFormUseProxy] = useState(false);
  const [formEnabled, setFormEnabled] = useState(true);
  const [formSuwayomiSrcId, setFormSuwayomiSrcId] = useState('');
  const [formAuthUser, setFormAuthUser] = useState('');
  const [formAuthPass, setFormAuthPass] = useState('');
  const [savingSrc, setSavingSrc] = useState(false);
  const [specModalOpen, setSpecModalOpen] = useState(false);

  // Repo Subscription Modal
  const [repoOpen, setRepoOpen] = useState(false);
  const [newRepoUrl, setNewRepoUrl] = useState('');
  const [newRepoName, setNewRepoName] = useState('');
  const [repoCatalogItems, setRepoCatalogItems] = useState<Record<string, unknown>[]>([]);
  const [activeRepoUrl, setActiveRepoUrl] = useState('');
  const [loadingCatalog, setLoadingCatalog] = useState(false);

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
      const [sRes, spRes] = await Promise.all([api.listSources(), api.yamlSpec()]);
      setSources(sRes.items);
      setYamlSpec(spRes.spec);
      if (isAdmin) {
        const rRes = await api.listRepos();
        setRepos(rRes.items);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  }, [isAdmin, toast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openCreateModal = (type: 'yaml' | 'suwayomi' | 'opds' = 'yaml') => {
    setEditingId(null);
    setFormType(type);
    setFormId('');
    setFormName('');
    setFormBaseUrl('');
    setFormYaml(type === 'yaml' ? yamlSpec : '');
    setFormUseProxy(false);
    setFormEnabled(true);
    setFormSuwayomiSrcId('');
    setFormAuthUser('');
    setFormAuthPass('');
    setEditOpen(true);
  };

  const openEditModal = (src: SourceItem) => {
    setEditingId(src.id);
    setFormType(src.adapter_type === 'plugin' ? 'yaml' : src.adapter_type);
    setFormId(src.id);
    setFormName(src.name);
    setFormBaseUrl(src.base_url);
    setFormYaml(src.yaml_content || '');
    setFormUseProxy(src.use_proxy);
    setFormEnabled(src.enabled);
    setFormSuwayomiSrcId(src.config?.suwayomi_source_id || '');
    setFormAuthUser(src.config?.username || '');
    setFormAuthPass(src.config?.password || '');
    setEditOpen(true);
  };

  const submitSource = async () => {
    setSavingSrc(true);
    try {
      const payload: Record<string, unknown> = {
        id: formId.trim(),
        name: formName.trim(),
        adapter_type: formType,
        base_url: formBaseUrl.trim(),
        yaml_content: formYaml,
        use_proxy: formUseProxy,
        enabled: formEnabled,
        config: {
          suwayomi_source_id: formSuwayomiSrcId.trim(),
          username: formAuthUser.trim(),
          password: formAuthPass,
        },
      };
      if (editingId) {
        await api.updateSource(editingId, payload);
        toast('书源已更新');
      } else {
        await api.createSource(payload);
        toast('书源已添加');
      }
      setEditOpen(false);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSrc(false);
    }
  };

  const removeSource = async (src: SourceItem) => {
    const ok = await confirm({
      title: '删除云端书源',
      message: `确认删除书源「${src.name}」(${src.id})？`,
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSource(src.id);
      toast('书源已删除');
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const testSingle = async (src: SourceItem) => {
    try {
      const res = await api.testSource(src.id);
      toast(`${src.name}：${res.message} (${res.latency_ms}ms)`);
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

  const handlePluginUpload = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const b64 = btoa(bin);
      const res = await api.uploadPluginZip(b64);
      toast(`Python 插件源「${res.item.name}」安装成功`);
      await loadAll();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const runBrowse = async () => {
    if (selectedSourceId === '__all__') {
      if (!searchQ.trim()) {
        toast('跨源聚合检索请输入关键词，或选择一个具体书源浏览热门/最新');
        return;
      }
      setBrowsing(true);
      try {
        const res = await api.aggregateSearch(searchQ.trim());
        setCloudItems(res.items);
        if (res.errors.length > 0) {
          toast(`部分书源返回异常 (${res.errors.length} 个)`);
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
        cover_url: cloudDetail.cover_url
          ? `/api/sources/${encodeURIComponent(cloudDetail.source_id)}/image?url=${encodeURIComponent(cloudDetail.cover_url)}`
          : '',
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

  const onlineCount = sources.filter(s => s.enabled && s.last_status === 'ok').length;

  return (
    <div className="flex flex-col gap-5">
      <HeroBanner
        kicker="SECTOR 02 // EXTENSIBLE CLOUD SOURCE FRAMEWORK"
        title="云端书源与聚合检索"
        desc="纯中立扩展引擎（零内置第三方站点），支持声明式 YAML 规则、远程 index.json 仓库订阅、Python 插件与 Suwayomi / OPDS 桥接。"
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <OptionGroup<'manage' | 'browse'>
              value={subView}
              onChange={setSubView}
              options={[
                { value: 'manage', label: '书源管理' },
                { value: 'browse', label: '在线浏览 / 检索' },
              ]}
            />
            {isAdmin && (
              <>
                <Button variant="accent" size="sm" onClick={() => openCreateModal('yaml')}>
                  + 添加书源
                </Button>
                <Button variant="outline" size="sm" onClick={() => setRepoOpen(true)}>
                  仓库订阅 ({repos.length})
                </Button>
                <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
                  上传插件 ZIP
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
            )}
          </div>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <KpiCard label="SOURCES // 已装书源" value={sources.length} sub="支持 YAML / Plugin / 桥接" />
        <KpiCard label="ONLINE // 健康可用" value={onlineCount} sub="最近一次测速通过" accentGreen />
        <KpiCard label="REPOS // 订阅仓库" value={repos.length} sub="远程 index.json 源目录" />
        <KpiCard label="RESULTS // 当前检索" value={cloudItems.length} sub="支持一键追更与 CBZ 归档" accentGreen />
      </div>

      {subView === 'manage' ? (
        <Panel
          idx="01"
          title="已安装书源列表"
          tag={`${sources.length} SOURCES`}
          headRight={
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setSpecModalOpen(true)}>
                YAML 规范
              </Button>
              {isAdmin && (
                <Button size="sm" variant="accent" disabled={testingAll || sources.length === 0} onClick={() => void testAll()}>
                  {testingAll ? '测速中...' : '批量测速'}
                </Button>
              )}
            </div>
          }
        >
          {sources.length === 0 ? (
            <div className="py-10 text-center flex flex-col items-center gap-3">
              <div className="ef-mono text-[12px] font-bold text-[var(--text-3)]">NO SOURCES INSTALLED // 尚未安装任何书源</div>
              <div className="text-[13px] text-[var(--text-2)] max-w-[560px]">
                MANGA HUB 不预置任何第三方漫画站点。你可以编写 YAML 规则、连接已有的 Suwayomi / OPDS 服务，或添加自定义远程 index.json 仓库。
              </div>
              {isAdmin && (
                <div className="flex gap-2 flex-wrap justify-center mt-1">
                  <Button variant="accent" size="sm" onClick={() => openCreateModal('yaml')}>
                    新建 YAML 书源
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openCreateModal('suwayomi')}>
                    桥接 Suwayomi
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openCreateModal('opds')}>
                    桥接 OPDS 目录
                  </Button>
                </div>
              )}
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
                          {src.adapter_type}
                        </span>
                        <span className="text-[14px] font-extrabold text-[var(--text)] truncate">{src.name}</span>
                      </div>
                      <div className="ef-mono text-[11px] text-[var(--text-3)] truncate mt-0.5">
                        {src.id} · v{src.version} {src.use_proxy ? '· PROXY' : ''}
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
                        ? `${src.last_latency_ms}ms`
                        : src.last_status === 'error'
                          ? '异常'
                          : '未测速'}
                    </span>
                  </div>
                  <div className="ef-mono text-[11px] text-[var(--text-2)] truncate">{src.base_url || '自定义入口'}</div>
                  {src.last_error && (
                    <div className="text-[11px] text-[var(--danger)] bg-[var(--danger-bg)] px-2 py-1 truncate" title={src.last_error}>
                      {src.last_error}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 pt-1 border-t border-[var(--border)] flex-wrap">
                    <Button
                      size="sm"
                      variant="accent"
                      onClick={() => {
                        setSelectedSourceId(src.id);
                        setSubView('browse');
                      }}
                    >
                      浏览
                    </Button>
                    {isAdmin && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => void testSingle(src)}>
                          测速
                        </Button>
                        {src.adapter_type !== 'plugin' && (
                          <Button size="sm" variant="default" onClick={() => openEditModal(src)}>
                            编辑
                          </Button>
                        )}
                        <Button size="sm" variant="danger" onClick={() => void removeSource(src)}>
                          删除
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
        <Panel idx="02" title="在线浏览与跨源聚合检索" tag={`${cloudItems.length} ITEMS`}>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Dropdown
                size="sm"
                value={selectedSourceId}
                onChange={setSelectedSourceId}
                options={[
                  { value: '__all__', label: '全部启用书源（聚合检索）' },
                  ...sources.filter(s => s.enabled).map(s => ({ value: s.id, label: `${s.name} (${s.adapter_type.toUpperCase()})` })),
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
                <input
                  type="text"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                  placeholder="输入漫画关键词检索（留空则拉取单源榜单）..."
                  className="flex-1 min-w-0 px-3 py-1.5 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[13px] outline-none focus:border-[var(--accent-ui)]"
                />
                <Button type="submit" variant="accent" size="sm" disabled={browsing}>
                  {browsing ? '拉取中...' : '执行'}
                </Button>
              </form>
            </div>

            {cloudItems.length === 0 ? (
              <div className="py-12 text-center ef-mono text-[12px] text-[var(--text-3)]">
                选择书源并点击「执行」浏览热门榜单，或输入关键词发起跨源聚合检索。
              </div>
            ) : (
              <div className="mg-poster-grid">
                {cloudItems.map((it, idx) => {
                  const proxiedCover = it.cover_url
                    ? `/api/sources/${encodeURIComponent(it.source_id)}/image?url=${encodeURIComponent(it.cover_url)}`
                    : '';
                  return (
                    <div
                      key={`${it.source_id}-${it.remote_id}-${idx}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => void openCloudDetail(it)}
                      onKeyDown={e => e.key === 'Enter' && void openCloudDetail(it)}
                      className="mg-book-card"
                    >
                      <div className="mg-book-cover">
                        {proxiedCover ? (
                          <img src={proxiedCover} alt={it.title} loading="lazy" />
                        ) : (
                          <div className="w-full h-full grid place-items-center ef-mono text-[11px] text-[var(--text-3)]">
                            NO COVER
                          </div>
                        )}
                        <span className="absolute top-2 left-2 ef-mono text-[10px] font-extrabold px-1.5 py-0.5 bg-[rgba(18,20,25,0.88)] text-[#f3c704] border border-[rgba(243,199,4,0.5)]">
                          {it.source_name || it.source_id}
                        </span>
                      </div>
                      <div className="p-2.5 flex flex-col gap-1">
                        <div className="text-[13px] font-extrabold text-[var(--text)] line-clamp-2">{it.title}</div>
                        <div className="text-[11px] text-[var(--text-2)] truncate">{it.author || '云端作品'}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Panel>
      )}

      {/* Add / Edit Source Modal */}
      <Modal
        open={editOpen}
        onClose={() => !savingSrc && setEditOpen(false)}
        kicker="SOURCE ENGINE // 书源配置"
        title={editingId ? `编辑书源：${editingId}` : '新增云端书源'}
        size="lg"
        dismissOnBackdrop={false}
        footer={
          <>
            <Button variant="outline" disabled={savingSrc} onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button variant="accent" disabled={savingSrc} onClick={() => void submitSource()}>
              {savingSrc ? '保存中...' : '保存书源'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <OptionGroup<'yaml' | 'suwayomi' | 'opds'>
              value={formType}
              onChange={v => {
                setFormType(v);
                if (v === 'yaml' && !formYaml.trim()) setFormYaml(yamlSpec);
              }}
              options={[
                { value: 'yaml', label: 'YAML 规则源' },
                { value: 'suwayomi', label: 'Suwayomi 桥接' },
                { value: 'opds', label: 'OPDS Atom 桥接' },
              ]}
            />
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-[12px] font-bold">
                <span>走代理通道</span>
                <Switch checked={formUseProxy} onCheckedChange={setFormUseProxy} />
              </label>
              <label className="flex items-center gap-2 text-[12px] font-bold">
                <span>启用</span>
                <Switch checked={formEnabled} onCheckedChange={setFormEnabled} />
              </label>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="书源 ID（小写字母/数字/连字符）" value={formId} onChange={e => setFormId(e.target.value)} disabled={Boolean(editingId)} placeholder="my-source" />
            <Field label="书源名称" value={formName} onChange={e => setFormName(e.target.value)} placeholder="示例书源" />
          </div>

          {formType !== 'yaml' ? (
            <div className="flex flex-col gap-3">
              <Field
                label={formType === 'suwayomi' ? 'Suwayomi 服务地址 (URL)' : 'OPDS Feed 入口地址 (URL)'}
                value={formBaseUrl}
                onChange={e => setFormBaseUrl(e.target.value)}
                placeholder={formType === 'suwayomi' ? 'http://suwayomi:4567' : 'http://komga:25600/opds/v1.2/catalog'}
              />
              {formType === 'suwayomi' && (
                <Field
                  label="Suwayomi Source ID（留空自动取首个）"
                  value={formSuwayomiSrcId}
                  onChange={e => setFormSuwayomiSrcId(e.target.value)}
                />
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Basic Auth 用户名（可选）" value={formAuthUser} onChange={e => setFormAuthUser(e.target.value)} />
                <Field label="Basic Auth 密码（可选）" passwordToggle value={formAuthPass} onChange={e => setFormAuthPass(e.target.value)} />
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label className="text-[12.5px] font-bold text-[var(--text)]">YAML 声明式规则内容</label>
              <textarea
                value={formYaml}
                onChange={e => setFormYaml(e.target.value)}
                rows={14}
                spellCheck={false}
                className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] ef-mono text-[12px] leading-relaxed outline-none focus:border-[var(--accent-ui)]"
              />
            </div>
          )}
        </div>
      </Modal>

      {/* YAML Spec Modal */}
      <Modal open={specModalOpen} onClose={() => setSpecModalOpen(false)} title="YAML 书源规范参考" size="lg">
        <pre className="m-0 p-3.5 bg-[var(--surface-2)] border border-[var(--border)] ef-mono text-[12px] overflow-x-auto leading-relaxed">
          {yamlSpec}
        </pre>
      </Modal>

      {/* Remote Repo Subscription Modal */}
      <Modal open={repoOpen} onClose={() => setRepoOpen(false)} kicker="SOURCE REPOSITORIES" title="远程书源仓库订阅 (index.json)" size="lg">
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <Field label="仓库名称（可选）" value={newRepoName} onChange={e => setNewRepoName(e.target.value)} placeholder="自建仓库" />
            <div className="sm:col-span-2 flex items-end gap-2">
              <div className="flex-1">
                <Field label="index.json 地址" value={newRepoUrl} onChange={e => setNewRepoUrl(e.target.value)} placeholder="https://example.org/manga-sources/index.json" />
              </div>
              <Button
                variant="accent"
                onClick={async () => {
                  try {
                    await api.addRepo(newRepoUrl, newRepoName);
                    setNewRepoUrl('');
                    setNewRepoName('');
                    toast('仓库已添加');
                    await loadAll();
                  } catch (e) {
                    toast(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                添加仓库
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            {repos.map(r => (
              <div key={r.id} className="flex items-center justify-between gap-2 p-3 bg-[var(--surface)] border border-[var(--border)] flex-wrap">
                <div className="min-w-0">
                  <div className="text-[13px] font-bold">{r.name}</div>
                  <div className="ef-mono text-[11px] text-[var(--text-3)] break-all">{r.url}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    size="sm"
                    variant="accent"
                    disabled={loadingCatalog}
                    onClick={async () => {
                      setLoadingCatalog(true);
                      try {
                        const res = await api.repoCatalog(r.id, false);
                        setRepoCatalogItems(res.items);
                        setActiveRepoUrl(r.url);
                        toast(`拉取成功：共 ${res.items.length} 个书源`);
                        await loadAll();
                      } catch (e) {
                        toast(e instanceof Error ? e.message : String(e));
                      } finally {
                        setLoadingCatalog(false);
                      }
                    }}
                  >
                    拉取目录
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      await api.deleteRepo(r.id);
                      await loadAll();
                    }}
                  >
                    移除
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {repoCatalogItems.length > 0 && (
            <div className="flex flex-col gap-2 pt-2 border-t border-[var(--border)]">
              <div className="ef-mono text-[11px] font-bold text-[var(--text-3)]">CATALOG // 可安装书源 ({repoCatalogItems.length})</div>
              {repoCatalogItems.map((it, idx) => (
                <div key={idx} className="flex items-center justify-between gap-2 p-2.5 bg-[var(--surface-2)] border border-[var(--border)]">
                  <div className="min-w-0">
                    <div className="text-[13px] font-bold truncate">{String(it.name || it.id || '未命名')}</div>
                    <div className="ef-mono text-[11px] text-[var(--text-3)] truncate">
                      {String(it.id || '')} · v{String(it.version || '1.0.0')}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="accent"
                    onClick={async () => {
                      try {
                        await api.installFromRepo({ ...it, repo_url: activeRepoUrl });
                        toast(`已安装书源：${String(it.name || it.id)}`);
                        await loadAll();
                      } catch (e) {
                        toast(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    一键安装
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Cloud Manga Detail Modal */}
      <Modal
        open={cloudTarget !== null}
        onClose={() => setCloudTarget(null)}
        kicker={`CLOUD SOURCE // ${cloudTarget?.source_name || cloudTarget?.source_id || ''}`}
        title={cloudDetail?.title || cloudTarget?.title || ''}
        size="lg"
        footer={
          cloudDetail ? (
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                variant="accent"
                disabled={cloudChapters.length === 0}
                onClick={() => {
                  onOpenReader({
                    mode: 'image',
                    sourceType: 'cloud',
                    title: cloudDetail.title,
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
          ) : undefined
        }
      >
        {loadingCloudDetail ? (
          <div className="py-10 text-center ef-mono text-[12px] text-[var(--text-3)]">FETCHING REMOTE CHAPTERS...</div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="m-0 text-[13px] text-[var(--text-2)] leading-relaxed">
              {cloudDetail?.description || '暂无简介'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[300px] overflow-y-auto">
              {cloudChapters.map((ch, idx) => (
                <div
                  key={ch.remote_chapter_id}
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
                        format: 'CLOUD',
                        cloudSourceId: cloudDetail.source_id,
                        cloudRemoteId: cloudDetail.remote_id,
                        cloudChapters,
                        chapterIndex: idx,
                      });
                    }}
                    className="flex-1 min-w-0 text-left bg-transparent border-0 text-[12.5px] font-bold text-[var(--text)] hover:text-[var(--accent-ui)] truncate cursor-pointer"
                  >
                    {ch.title}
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
    </div>
  );
}
