import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, setOnAuthRequired, type AppSettings, type ReaderSession, type User } from './api/client';
import {
  AccountMenu,
  AppShell,
  DialogProvider,
  ToastProvider,
  type NavItem,
} from './components/endfield';
import { AuthGate } from './components/manga/AuthGate';
import { BookDetailPage } from './components/manga/BookDetailPage';
import { EbookReaderModal } from './components/manga/EbookReaderModal';
import { ErrorBoundary } from './components/manga/ErrorBoundary';
import { MangaReaderModal } from './components/manga/MangaReaderModal';
import { useNavHistory } from './hooks/useNavHistory';
import { useTheme } from './hooks/useTheme';
import { LibraryPage } from './pages/LibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { ShelfPage } from './pages/ShelfPage';
import { SourcesPage } from './pages/SourcesPage';

const NAV_ITEMS: NavItem[] = [
  { id: 'library', idx: '01', cn: '本地书库', mobileCn: '书库', en: 'LIBRARY', crumb: '01 / 本地漫画与文书总书库' },
  { id: 'sources', idx: '02', cn: '云端书源', mobileCn: '书源', en: 'SOURCES', crumb: '02 / 云端扩展书源与在线浏览' },
  { id: 'shelf', idx: '03', cn: '订阅书架', mobileCn: '书架', en: 'BOOKSHELF', crumb: '03 / 个人订阅架与追更管理' },
  { id: 'settings', idx: '04', cn: '系统设置', mobileCn: '设置', en: 'SETTINGS', crumb: '04 / 系统配置与权限管理' },
];

const VALID_TABS = new Set(NAV_ITEMS.map(n => n.id));
const BOOK_HASH_RE = /^#?\/?book\/(\d+)(?:\/)?$/;

function parseHashTab(hash: string): string | null {
  const h = hash.replace(/^#\/?/, '').split('/')[0];
  return VALID_TABS.has(h) ? h : null;
}

function parseHashBookId(hash: string): number | null {
  const m = hash.match(BOOK_HASH_RE);
  return m ? Number(m[1]) : null;
}

function parseInitialTab(): string {
  return parseHashTab(window.location.hash) || 'library';
}

function parseInitialBookId(): number | null {
  return parseHashBookId(window.location.hash);
}

function ReaderHubApp() {
  const { pref, theme, cycleTheme } = useTheme('rdhub_theme_v1');

  const [booting, setBooting] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [version, setVersion] = useState('0.2.5');
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Partial<AppSettings>>({
    browse_layout: 'pagination',
    card_density: 'standard',
    page_size: 30,
    default_reader_mode: 'single',
    default_local_manga_mode: 'single',
    default_cloud_manga_mode: 'webtoon',
    default_reader_dir: 'rtl',
    default_ebook_mode: 'paginated',
    default_epub_mode: 'paginated',
    default_txt_mode: 'paginated',
    default_pdf_mode: 'single',
    webtoon_gap_px: 12,
    transcode_mode: 'always',
    transcode_format: 'webp',
    transcode_quality: 'standard',
    webp_transcode: true,
    stream_mode: 'NONE',
  });

  const [activeTab, setActiveTab] = useState<string>(parseInitialTab);
  const [selectedBookId, setSelectedBookId] = useState<number | null>(parseInitialBookId);
  const [selectedBookTitle, setSelectedBookTitle] = useState<string>('');
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const readerDirtyRef = useRef(false);

  const bumpRefresh = useCallback(() => setRefreshTick(t => t + 1), []);

  const fetchSession = useCallback(async () => {
    try {
      const res = await api.me();
      setVersion(res.version || '0.2.5');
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

  useEffect(() => {
    setOnAuthRequired(() => {
      setUser(null);
      setSelectedBookId(null);
      setSelectedBookTitle('');
      setReaderSession(null);
      readerDirtyRef.current = false;
    });
    return () => setOnAuthRequired(null);
  }, []);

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
    setSelectedBookTitle('');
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

  const routeHash = useMemo(
    () => (selectedBookId !== null ? `#/book/${selectedBookId}` : `#/${activeTab}`),
    [activeTab, selectedBookId],
  );
  const handleExternalHash = useCallback((hash: string) => {
    const bookId = parseHashBookId(hash);
    if (bookId !== null) {
      setSelectedBookTitle('');
      setSelectedBookId(bookId);
      return;
    }
    const clean = parseHashTab(hash);
    if (clean) {
      setSelectedBookId(null);
      setSelectedBookTitle('');
      setActiveTab(clean);
    }
  }, []);

  const readerKey = readerSession
    ? `${readerSession.mode}-${readerSession.sourceType}-${readerSession.bookId || readerSession.cloudRemoteId || ''}-${readerSession.volumeChapterId || 0}-${readerSession.chapterIndex || 0}`
    : 'none';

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
            onOpenReader={setReaderSession}
            onShelfChanged={bumpRefresh}
          />
        )}
        {activeTab === 'shelf' && (
          <ShelfPage
            userId={user.id}
            settings={settings}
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
