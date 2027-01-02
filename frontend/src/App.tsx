import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  setOnAuthRequired,
  type AppSettings,
  type CloudDetailTarget,
  type ReaderSession,
  type ShelfScope,
  type User,
} from './api/client';
import {
  AccountMenu,
  AppShell,
  DialogProvider,
  ToastProvider,
  type NavItem,
} from './components/endfield';
import { AuthGate } from './components/manga/AuthGate';
import { BookDetailPage } from './components/manga/BookDetailPage';
import { CloudBookDetailPage } from './components/manga/CloudBookDetailPage';
import { EbookReaderModal } from './components/manga/EbookReaderModal';
import { ErrorBoundary } from './components/manga/ErrorBoundary';
import { MangaReaderModal } from './components/manga/MangaReaderModal';
import { useNavHistory } from './hooks/useNavHistory';
import { useTheme } from './hooks/useTheme';
import { LibraryPage } from './pages/LibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { ShelfPage } from './pages/ShelfPage';
import { SourcesPage } from './pages/SourcesPage';

const ALL_NAV_ITEMS: NavItem[] = [
  { id: 'library', idx: '01', cn: '本地书库', mobileCn: '书库', en: 'LIBRARY', crumb: '01 // 本地书库 LIBRARY' },
  { id: 'sources', idx: '02', cn: '云端书源', mobileCn: '书源', en: 'SOURCES', crumb: '02 // 云端书源 SOURCES' },
  { id: 'shelf', idx: '03', cn: '订阅书架', mobileCn: '书架', en: 'BOOKSHELF', crumb: '03 // 订阅书架 BOOKSHELF' },
  { id: 'settings', idx: '04', cn: '系统设置', mobileCn: '设置', en: 'SETTINGS', crumb: '04 // 系统设置 SETTINGS' },
];

const VALID_TABS = new Set(ALL_NAV_ITEMS.map(n => n.id));

type SourceViewTab = 'sources' | 'extensions';

interface SourceViewState {
  viewTab: SourceViewTab;
  sourceId: string | null;
}

interface ParsedHashRoute {
  activeTab: string;
  selectedBookId: number | null;
  sourceViewState: SourceViewState;
  shelfScope: ShelfScope;
  cloudBook: CloudDetailTarget | null;
}

const SOURCE_VIEW_HOME: SourceViewState = { viewTab: 'sources', sourceId: null };
const DEFAULT_ROUTE: ParsedHashRoute = {
  activeTab: 'library',
  selectedBookId: null,
  sourceViewState: SOURCE_VIEW_HOME,
  shelfScope: 'local',
  cloudBook: null,
};

function decodeHashSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseHashRoute(hash: string): ParsedHashRoute | null {
  const path = hash.replace(/^#\/?/, '').replace(/\/+$/, '');
  if (!path) return null;
  const segments = path.split('/');
  const makeRoute = (overrides: Partial<ParsedHashRoute>): ParsedHashRoute => ({
    ...DEFAULT_ROUTE,
    ...overrides,
  });

  if (segments.length === 1) {
    const tab = segments[0];
    if (!VALID_TABS.has(tab)) return null;
    return makeRoute({
      activeTab: tab,
      shelfScope: tab === 'shelf' ? 'local' : DEFAULT_ROUTE.shelfScope,
    });
  }

  if (segments.length === 2 && segments[0] === 'book' && /^\d+$/.test(segments[1])) {
    return makeRoute({
      activeTab: 'library',
      selectedBookId: Number(segments[1]),
    });
  }

  if (segments.length === 2 && segments[0] === 'shelf' && segments[1] === 'cloud') {
    return makeRoute({ activeTab: 'shelf', shelfScope: 'cloud' });
  }

  if (segments[0] !== 'sources') return null;

  if (segments.length === 2 && segments[1] === 'extensions') {
    return makeRoute({
      activeTab: 'sources',
      sourceViewState: { viewTab: 'extensions', sourceId: null },
    });
  }

  if (segments.length === 3 && segments[1] === 's') {
    const sourceId = decodeHashSegment(segments[2]);
    if (!sourceId) return null;
    return makeRoute({
      activeTab: 'sources',
      sourceViewState: { viewTab: 'sources', sourceId },
    });
  }

  if (
    segments.length === 5 &&
    segments[1] === 's' &&
    segments[3] === 'book'
  ) {
    const sourceId = decodeHashSegment(segments[2]);
    const remoteId = decodeHashSegment(segments[4]);
    if (!sourceId || !remoteId) return null;
    return makeRoute({
      activeTab: 'sources',
      sourceViewState: { viewTab: 'sources', sourceId },
      cloudBook: { sourceId, remoteId },
    });
  }

  return null;
}

function ReaderHubApp() {
  const { pref, theme, cycleTheme } = useTheme('rdhub_theme_v1');

  const [booting, setBooting] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [version, setVersion] = useState('0.3.5');
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Partial<AppSettings>>({
    browse_layout: 'pagination',
    card_density: 'standard',
    page_size: 30,
    transcode_mode: 'always',
    transcode_format: 'webp',
    transcode_quality: 'standard',
    webp_transcode: true,
    stream_mode: 'NONE',
    cloud_enabled: false,
    reader_category_prefs: {},
  });
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  const [initialRoute] = useState<ParsedHashRoute>(
    () => parseHashRoute(window.location.hash) || DEFAULT_ROUTE,
  );
  const [activeTab, setActiveTab] = useState<string>(initialRoute.activeTab);
  const [selectedBookId, setSelectedBookId] = useState<number | null>(initialRoute.selectedBookId);
  const [selectedBookTitle, setSelectedBookTitle] = useState<string>('');
  const [sourceViewState, setSourceViewState] = useState<SourceViewState>(
    initialRoute.sourceViewState,
  );
  const [shelfScope, setShelfScope] = useState<ShelfScope>(initialRoute.shelfScope);
  const [selectedCloudBook, setSelectedCloudBook] = useState<CloudDetailTarget | null>(
    initialRoute.cloudBook,
  );
  const [selectedCloudTitle, setSelectedCloudTitle] = useState<string>('');
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const readerDirtyRef = useRef(false);

  const navItems = useMemo<NavItem[]>(() => {
    if (Boolean(settings.cloud_enabled)) return ALL_NAV_ITEMS;
    return [
      ALL_NAV_ITEMS[0],
      { ...ALL_NAV_ITEMS[2], idx: '02', crumb: '02 // 订阅书架 BOOKSHELF' },
      { ...ALL_NAV_ITEMS[3], idx: '03', crumb: '03 // 系统设置 SETTINGS' },
    ];
  }, [settings.cloud_enabled]);

  const bumpRefresh = useCallback(() => setRefreshTick(t => t + 1), []);

  const handleSelectTab = useCallback((id: string) => {
    setActiveTab(id);
    setSelectedBookId(null);
    setSelectedBookTitle('');
    setSelectedCloudBook(null);
    setSelectedCloudTitle('');
    if (id === 'sources') {
      setSourceViewState({ viewTab: 'sources', sourceId: null });
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const fetchSession = useCallback(async () => {
    try {
      const res = await api.me();
      setVersion(res.version || '0.3.5');
      setSetupRequired(res.setup_required);
      if (res.authenticated && res.user) {
        setUser(res.user);
        try {
          const sRes = await api.getSettings();
          setSettings(sRes.settings);
          setSettingsLoaded(true);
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

  useEffect(() => {
    setOnAuthRequired(() => {
      setUser(null);
      setSettingsLoaded(false);
      setSelectedBookId(null);
      setSelectedBookTitle('');
      setSelectedCloudBook(null);
      setSelectedCloudTitle('');
      setReaderSession(null);
      readerDirtyRef.current = false;
    });
    return () => setOnAuthRequired(null);
  }, []);

  useEffect(() => {
    if (settingsLoaded && !settings.cloud_enabled && activeTab === 'sources') {
      setActiveTab('library');
      setSourceViewState({ viewTab: 'sources', sourceId: null });
      setSelectedCloudBook(null);
      setSelectedCloudTitle('');
    }
  }, [activeTab, settings.cloud_enabled, settingsLoaded]);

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
    if (selectedCloudBook) {
      document.title = `${selectedCloudTitle || selectedCloudBook.title || '云端作品'} · READER HUB`;
      return;
    }
    const nav = navItems.find(n => n.id === activeTab);
    document.title = nav ? `${nav.cn} · READER HUB` : 'READER HUB';
  }, [
    activeTab,
    navItems,
    selectedBookId,
    selectedBookTitle,
    selectedCloudBook,
    selectedCloudTitle,
    readerSession,
  ]);

  const handleLogout = useCallback(async () => {
    await api.logout();
    setUser(null);
    setSettingsLoaded(false);
    setSelectedBookId(null);
    setSelectedBookTitle('');
    setSelectedCloudBook(null);
    setSelectedCloudTitle('');
    setReaderSession(null);
    readerDirtyRef.current = false;
  }, []);

  const handleReaderClose = useCallback(() => {
    if (readerDirtyRef.current) {
      readerDirtyRef.current = false;
      bumpRefresh();
    }
    setReaderSession(null);
  }, [bumpRefresh]);

  const routeHash = useMemo(() => {
    if (selectedBookId !== null) return `#/book/${selectedBookId}`;
    if (selectedCloudBook !== null) {
      return `#/sources/s/${encodeURIComponent(selectedCloudBook.sourceId)}/book/${encodeURIComponent(selectedCloudBook.remoteId)}`;
    }
    if (activeTab === 'sources') {
      if (sourceViewState.viewTab === 'extensions') return '#/sources/extensions';
      if (sourceViewState.sourceId) {
        return `#/sources/s/${encodeURIComponent(sourceViewState.sourceId)}`;
      }
      return '#/sources';
    }
    if (activeTab === 'shelf') return shelfScope === 'cloud' ? '#/shelf/cloud' : '#/shelf';
    return `#/${activeTab}`;
  }, [activeTab, selectedBookId, selectedCloudBook, shelfScope, sourceViewState]);

  const handleExternalHash = useCallback((hash: string) => {
    const route = parseHashRoute(hash);
    if (!route) return;
    setActiveTab(route.activeTab);
    setSelectedBookId(route.selectedBookId);
    setSelectedBookTitle('');
    setSourceViewState(route.sourceViewState);
    setShelfScope(route.shelfScope);
    setSelectedCloudBook(route.cloudBook);
    setSelectedCloudTitle('');
  }, []);

  const readerKey = readerSession
    ? `${readerSession.mode}-${readerSession.sourceType}-${readerSession.bookId || readerSession.cloudRemoteId || ''}-${readerSession.volumeChapterId || 0}-${readerSession.chapterIndex || 0}`
    : 'none';

  useNavHistory(
    [
      {
        id: 'source-sub',
        active:
          activeTab === 'sources' &&
          (sourceViewState.viewTab === 'extensions' || Boolean(sourceViewState.sourceId)),
        onBack: () => setSourceViewState({ viewTab: 'sources', sourceId: null }),
      },
      {
        id: 'detail',
        active: selectedBookId !== null,
        onBack: () => {
          setSelectedBookId(null);
          setSelectedBookTitle('');
        },
      },
      {
        id: 'cloud-detail',
        active: selectedCloudBook !== null,
        onBack: () => {
          setSelectedCloudBook(null);
          setSelectedCloudTitle('');
        },
      },
      { id: 'reader', active: readerSession !== null, onBack: handleReaderClose },
    ],
    routeHash,
    handleExternalHash,
  );

  if (booting) {
    return (
      <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] grid place-items-center ef-mono text-[12px]">
        正在初始化系统...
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
          setSetupRequired(false);
          void api
            .getSettings()
            .then(r => {
              setSettings(r.settings);
              setSettingsLoaded(true);
              setUser(u);
            })
            .catch(() => setUser(u));
        }}
      />
    );
  }

  return (
    <>
      <AppShell
        brandTitle="READER HUB"
        brandVersion={`V${version}`}
        brandSub="ENDFIELD // UNIFIED READER TERMINAL"
        brandIconLight={`/icons/icon-light-256.png?v=${version}`}
        brandIconDark={`/icons/icon-dark-256.png?v=${version}`}
        navItems={navItems}
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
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
          user.is_admin
            ? {
                label: 'STREAM',
                value:
                  settings.stream_mode ||
                  (settings.ntfy_enabled
                    ? settings.notify_channel === 'email'
                      ? 'EMAIL'
                      : 'NTFY'
                    : 'NONE'),
              }
            : { label: 'ROLE', value: 'USER' },
        ]}
      >
        {activeTab === 'library' && (
          <LibraryPage
            userId={user.id}
            settings={settings}
            refreshTick={refreshTick}
            hasOverlayAbove={selectedBookId !== null || readerSession !== null}
            onSelectBook={id => {
              setSelectedBookTitle('');
              setSelectedBookId(id);
            }}
          />
        )}
        {activeTab === 'sources' && (
          <SourcesPage
            userId={user.id}
            isAdmin={user.is_admin}
            initialViewTab={sourceViewState.viewTab}
            initialSourceId={sourceViewState.sourceId}
            onViewStateChange={setSourceViewState}
            onSelectCloudBook={target => {
              setSelectedCloudTitle(target.title || '');
              setSelectedCloudBook(target);
            }}
            onOpenReader={setReaderSession}
            onShelfChanged={bumpRefresh}
            onNavigateSettings={() => setActiveTab('settings')}
          />
        )}
        {activeTab === 'shelf' && (
          <ShelfPage
            userId={user.id}
            settings={settings}
            cloudEnabled={Boolean(settings.cloud_enabled)}
            refreshTick={refreshTick}
            initialScope={shelfScope}
            onScopeChange={setShelfScope}
            onSelectLocalBook={id => {
              setSelectedBookTitle('');
              setSelectedBookId(id);
            }}
            onSelectCloudBook={target => {
              setSelectedCloudTitle(target.title || '');
              setSelectedCloudBook(target);
            }}
            onOpenReader={setReaderSession}
          />
        )}
        {activeTab === 'settings' && (
          <SettingsPage
            currentUser={user}
            onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
            onUserUpdated={setUser}
            onLibraryChanged={bumpRefresh}
          />
        )}
      </AppShell>

      <BookDetailPage
        bookId={selectedBookId}
        isAdmin={user.is_admin}
        refreshTick={refreshTick}
        hasOverlayAbove={readerSession !== null}
        onClose={() => {
          setSelectedBookId(null);
          setSelectedBookTitle('');
        }}
        onOpenReader={setReaderSession}
        onChanged={bumpRefresh}
        onBookLoaded={setSelectedBookTitle}
      />

      <CloudBookDetailPage
        target={selectedCloudBook}
        refreshTick={refreshTick}
        hasOverlayAbove={readerSession !== null}
        onClose={() => {
          setSelectedCloudBook(null);
          setSelectedCloudTitle('');
        }}
        onOpenReader={setReaderSession}
        onChanged={bumpRefresh}
        onBookLoaded={setSelectedCloudTitle}
      />

      {readerSession?.mode === 'image' && (
        <MangaReaderModal
          key={readerKey}
          session={readerSession}
          userId={user.id}
          settings={settings}
          onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
          onClose={handleReaderClose}
          onProgressSaved={() => {
            readerDirtyRef.current = true;
          }}
        />
      )}

      {readerSession?.mode === 'ebook' && (
        <EbookReaderModal
          key={readerKey}
          session={readerSession}
          userId={user.id}
          settings={settings}
          onSettingsUpdated={next => setSettings(prev => ({ ...prev, ...next }))}
          onNavigateSettings={() => {
            handleReaderClose();
            setSelectedBookId(null);
            setSelectedBookTitle('');
            setActiveTab('settings');
          }}
          onClose={handleReaderClose}
          onProgressSaved={() => {
            readerDirtyRef.current = true;
          }}
        />
      )}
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
