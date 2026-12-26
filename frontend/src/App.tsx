import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type AppSettings, type ReaderSession, type User } from './api/client';
import {
  AccountMenu,
  AppShell,
  DialogProvider,
  ToastProvider,
  type NavItem,
} from './components/endfield';
import { AuthGate } from './components/manga/AuthGate';
import { BookDetailModal } from './components/manga/BookDetailModal';
import { EbookReaderModal } from './components/manga/EbookReaderModal';
import { ErrorBoundary } from './components/manga/ErrorBoundary';
import { MangaReaderModal } from './components/manga/MangaReaderModal';
import { useNavHistory } from './hooks/useNavHistory';
import { useTheme } from './hooks/useTheme';
import { HistoryPage } from './pages/HistoryPage';
import { LibraryPage } from './pages/LibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { ShelfPage } from './pages/ShelfPage';
import { SourcesPage } from './pages/SourcesPage';

const NAV_ITEMS: NavItem[] = [
  { id: 'library', idx: '01', cn: '本地书库', mobileCn: '书库', en: 'LIBRARY', crumb: '01 / 本地漫画与文书总书库' },
  { id: 'sources', idx: '02', cn: '云端书源', mobileCn: '书源', en: 'SOURCES', crumb: '02 / 云端扩展书源与聚合检索' },
  { id: 'shelf', idx: '03', cn: '订阅书架', mobileCn: '书架', en: 'BOOKSHELF', crumb: '03 / 统一书架与追更归档' },
  { id: 'history', idx: '04', cn: '阅读记录', mobileCn: '记录', en: 'HISTORY', crumb: '04 / 最近阅读与进度续读' },
  { id: 'settings', idx: '05', cn: '系统设置', mobileCn: '设置', en: 'SETTINGS', crumb: '05 / 系统配置与权限管理' },
];

const VALID_TABS = new Set(NAV_ITEMS.map(n => n.id));

function parseInitialTab(): string {
  const h = window.location.hash.replace(/^#\/?/, '').split('/')[0];
  return VALID_TABS.has(h) ? h : 'library';
}

function ReaderHubApp() {
  const { pref, theme, cycleTheme } = useTheme('rdhub_theme_v1');

  const [booting, setBooting] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [version, setVersion] = useState('0.1.5');
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Partial<AppSettings>>({
    browse_layout: 'pagination',
    card_density: 'standard',
    page_size: 30,
    default_reader_mode: 'single',
    default_reader_dir: 'rtl',
    default_ebook_mode: 'paginated',
    transcode_mode: 'always',
    transcode_format: 'webp',
    transcode_quality: 'standard',
    webp_transcode: true,
    stream_mode: 'NONE',
  });

  const [activeTab, setActiveTab] = useState<string>(parseInitialTab);
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [selectedBookTitle, setSelectedBookTitle] = useState<string>('');
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const bumpRefresh = useCallback(() => setRefreshTick(t => t + 1), []);

  const fetchSession = useCallback(async () => {
    try {
      const res = await api.me();
      setVersion(res.version || '0.1.4');
      setSetupRequired(res.setup_required);
      if (res.authenticated && res.user) {
        setUser(res.user);
        try {
          const sRes = await api.getSettings();
          setSettings(sRes.settings);
        } catch {}
      } else {
        setUser(null);
      }
    } catch {
      setUser(null);
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void fetchSession();
  }, [fetchSession]);

  // Dynamic browser document.title synced with active tab / open book / reader
  useEffect(() => {
    if (readerSession) {
      document.title = `${readerSession.title} · READER HUB`;
      return;
    }
    if (selectedBookId && selectedBookTitle) {
      document.title = `${selectedBookTitle} · READER HUB`;
      return;
    }
    const nav = NAV_ITEMS.find(n => n.id === activeTab);
    document.title = nav ? `${nav.cn} · READER HUB` : 'READER HUB';
  }, [activeTab, selectedBookId, selectedBookTitle, readerSession]);

  const handleLogout = useCallback(async () => {
    await api.logout();
    setUser(null);
    setSelectedBookId(null);
    setReaderSession(null);
  }, []);

  const routeHash = useMemo(() => `#/${activeTab}`, [activeTab]);
  const handleExternalHash = useCallback((hash: string) => {
    const clean = hash.replace(/^#\/?/, '').split('/')[0];
    if (VALID_TABS.has(clean)) setActiveTab(clean);
  }, []);

  useNavHistory(
    [
      {
        id: 'detail',
        active: selectedBookId !== null,
        onBack: () => {
          setSelectedBookId(null);
          setSelectedBookTitle('');
        },
      },
      { id: 'reader', active: readerSession !== null, onBack: () => setReaderSession(null) },
    ],
    routeHash,
    handleExternalHash,
  );

  if (booting) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] grid place-items-center ef-mono text-[12px]">
        INITIALIZING READER HUB...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        setupRequired={setupRequired}
        version={version}
        theme={theme}
        onSuccess={u => {
          setUser(u);
          setSetupRequired(false);
          void api
            .getSettings()
            .then(r => setSettings(r.settings))
            .catch(() => {});
        }}
      />
    );
  }

  return (
    <>
      <AppShell
        brandTitle="READER HUB"
        brandVersion={`V${version}`}
        brandSub="UNIFIED MANGA & DOCUMENT READER"
        brandIconLight={`/icons/icon-light-256.png?v=${version}`}
        brandIconDark={`/icons/icon-dark-256.png?v=${version}`}
        navItems={NAV_ITEMS}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        theme={theme}
        themePref={pref}
        onToggleTheme={cycleTheme}
        topbarRight={
          <AccountMenu
            username={user.username}
            statusTone="ok"
            onChangeUsername={async nextName => {
              const res = await api.updateUsername(nextName);
              setUser(res.user);
            }}
            onChangePassword={async (curPw, newPw) => {
              const res = await api.updatePassword(curPw, newPw);
              setUser(res.user);
            }}
            onLogout={handleLogout}
          />
        }
        sysMeta={[
          { label: 'ENGINE', value: 'PYTHON 3.12' },
          { label: 'UI', value: 'REACT 19' },
          { label: 'STREAM', value: settings.stream_mode || (settings.ntfy_enabled ? 'NTFY' : 'NONE') },
        ]}
      >
        {activeTab === 'library' && (
          <LibraryPage
            settings={settings}
            refreshTick={refreshTick}
            onSelectBook={id => {
              setSelectedBookTitle('');
              setSelectedBookId(id);
            }}
            onShelfChanged={bumpRefresh}
          />
        )}
        {activeTab === 'sources' && (
          <SourcesPage
            isAdmin={user.is_admin}
            onOpenReader={setReaderSession}
            onShelfChanged={bumpRefresh}
          />
        )}
        {activeTab === 'shelf' && (
          <ShelfPage
            refreshTick={refreshTick}
            onSelectLocalBook={id => {
              setSelectedBookTitle('');
              setSelectedBookId(id);
            }}
            onOpenReader={setReaderSession}
          />
        )}
        {activeTab === 'history' && (
          <HistoryPage
            refreshTick={refreshTick}
            onSelectLocalBook={id => {
              setSelectedBookTitle('');
              setSelectedBookId(id);
            }}
            onOpenReader={setReaderSession}
          />
        )}
        {activeTab === 'settings' && (
          <SettingsPage
            currentUser={user}
            onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
            onUserUpdated={setUser}
            onLogout={handleLogout}
            onLibraryChanged={bumpRefresh}
          />
        )}
      </AppShell>

      <BookDetailModal
        bookId={selectedBookId}
        isAdmin={user.is_admin}
        onClose={() => {
          setSelectedBookId(null);
          setSelectedBookTitle('');
        }}
        onOpenReader={setReaderSession}
        onChanged={bumpRefresh}
        onBookLoaded={setSelectedBookTitle}
      />

      <MangaReaderModal
        session={readerSession}
        settings={settings}
        onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
        onClose={() => setReaderSession(null)}
        onProgressSaved={bumpRefresh}
      />

      <EbookReaderModal
        session={readerSession}
        settings={settings}
        onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
        onClose={() => setReaderSession(null)}
        onProgressSaved={bumpRefresh}
      />
    </>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ToastProvider position="top-center">
        <DialogProvider>
          <ReaderHubApp />
        </DialogProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}
