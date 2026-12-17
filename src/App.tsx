import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Compass,
  Grid2x2,
  Hash,
  Home,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  Menu,
  Plug,
  Plus,
  Radio,
  Search,
  Send,
  Settings,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
  User,
  UserPlus,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { AppsView } from './components/AppsView.tsx';
import { FollowingView } from './components/FollowingView.tsx';
import { MessagesView } from './components/MessagesView.tsx';
import { NostrLogo } from './components/icons/NostrLogo.tsx';
import {
  AppLockScreen,
  AuthModal,
  ExploreFilterModal,
  PinUnlockPad,
  QrScannerModal,
  QrShareModal,
  ThreadModal,
  ZapModal,
  type AuthPanel,
} from './components/Modals.tsx';
import { NoteCard, splitNoteContent, type NoteCounts } from './components/NoteCard.tsx';
import { NotificationsView } from './components/NotificationsView.tsx';
import { ProfileView } from './components/ProfileView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { ToastContainer, type ToastMessage } from './components/Toast.tsx';
import {
  buildApexSearchUrl,
  buildApexTabUrl,
  buildBootstrapIdentityFromSsr,
  classifyIdentifier,
  clearResolverCaches,
  extractRouteTarget,
  getApexOriginFromLocation,
  getVerifiedIdentity,
  isSubdomainCosanostrHost,
  resolveIdentity,
  sanitizeExternalHttpUrl,
} from './lib/identity/resolver.ts';
import {
  ActiveSigner,
  decodeNip19Entity,
  generateKeyPair,
  hexToNpub,
  loadAppPinLock,
  loadDuressPin,
  npubToHex,
  saveAppPinLock,
  saveDuressPin,
  shortenNpub,
} from './lib/nostr/crypto.ts';
import { eventStore } from './lib/nostr/eventStore.ts';
import {
  EVENT_CACHE_KEY,
  cacheEvents,
  getCachedEvents,
  parseNip65Relays,
  relayPool,
} from './lib/nostr/relays.ts';
import { clearPersonalRelayStorage } from './lib/nostr/nip66.ts';
import {
  bootstrapCrossDomainSession,
  clearAuthSessionOnServer,
  restoreSignerFromSession,
  syncAuthSessionToServer,
} from './lib/authSession.ts';
import {
  copyText,
  downloadTextFile,
  isNativeAndroid,
  nativeGetNip55Signers,
  nativeStartRelayService,
  nativeStopRelayService,
  nativeSyncTheme,
  nativeVaultClear,
  nativeVaultLoad,
  nativeVaultSave,
} from './lib/native/androidBridge.ts';
import {
  EXPLORE_WATCH_KEYWORDS_KEY,
  loadExploreFilter,
  loadExploreWatchKeywords,
  matchesWatchKeywords,
  saveExploreWatchKeywords,
  shouldHideWithExploreConfig,
} from './lib/nostr/spam.ts';
import {
  DEFAULT_DM_POLICY,
  DM_DELETED_THREADS_KEY,
  DM_POLICY_KEY,
  loadDmPolicy,
  saveDmPolicy,
} from './lib/nostr/dmPolicy.ts';
import {
  clearAllWallets,
  getActiveWallet,
  loadWallets,
  WALLETS_STORAGE_KEY,
} from './lib/nostr/wallet.ts';
import {
  DEFAULT_SEO_SETTINGS,
  syncDocumentSeo,
} from './lib/seo.ts';
import type {
  DmPolicy,
  EncryptedKeyVault,
  FollowEntry,
  FollowVisibility,
  NavView,
  NostrEvent,
  PinHashRecord,
  ProfileMetadata,
  RelayRuntimeState,
  ResolvedIdentity,
  SpamFilterConfig,
  ThemePreference,
  WalletConnection,
} from './lib/types.ts';

const THEME_KEY = 'cosanostr-theme';
const VAULT_KEY = 'cosanostr-encrypted-key';
const NIP55_SESSION_KEY = 'cosanostr-nip55-session';
const FOLLOWING_KEY = 'cosanostr-following';
const MUTED_KEY = 'cosanostr-muted';
const BOOKMARKS_KEY = 'cosanostr-bookmarks';

function formatShortRelative(unixTs: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixTs);
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function loadInitialVault(): EncryptedKeyVault | null {
  const local = loadJson<EncryptedKeyVault | null>(VAULT_KEY, null);
  if (local) return local;
  const nativeVault = nativeVaultLoad();
  if (nativeVault) {
    try {
      localStorage.setItem(VAULT_KEY, JSON.stringify(nativeVault));
    } catch {
      // ignore
    }
  }
  return nativeVault;
}

export default function App() {
  // Theme & Connectivity
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
    return 'system';
  });
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  // Auth & Signer + Optional PIN / Duress PIN
  const [vault, setVault] = useState<EncryptedKeyVault | null>(() => loadInitialVault());
  const [appPinLock, setAppPinLock] = useState<PinHashRecord | null>(() =>
    loadAppPinLock()
  );
  const [duressPin, setDuressPin] = useState<PinHashRecord | null>(() =>
    loadDuressPin()
  );
  const [appLocked, setAppLocked] = useState<boolean>(() =>
    Boolean(loadAppPinLock() || loadInitialVault())
  );
  const [signer, setSigner] = useState<ActiveSigner | null>(() => {
    if (loadAppPinLock() || loadInitialVault()) return null;
    try {
      const saved = loadJson<{ pubHex?: string; packageName?: string } | null>(
        NIP55_SESSION_KEY,
        null
      );
      if (saved?.pubHex && isNativeAndroid()) {
        return ActiveSigner.fromRestoredNip55(saved.pubHex, saved.packageName || '');
      }
    } catch {
      // ignore invalid stored NIP-55 session
    }
    return null;
  });
  const [resolvingAuthSession, setResolvingAuthSession] = useState<boolean>(
    () => !isNativeAndroid() && !loadAppPinLock()
  );
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authInitialPanel, setAuthInitialPanel] = useState<AuthPanel | undefined>(
    undefined
  );

  const openAuthModal = useCallback((initialPanel?: AuthPanel) => {
    setAuthInitialPanel(initialPanel);
    setAuthModalOpen(true);
  }, []);

  const initialRoute = useMemo(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return { bootstrapIdentity: null as ResolvedIdentity | null };
    }
    const metaTarget =
      document.querySelector('meta[name="cosanostr:route-target"]')?.getAttribute('content') || '';
    const metaNpub =
      document.querySelector('meta[name="cosanostr:route-npub"]')?.getAttribute('content') || '';
    const metaTxtRaw =
      document.querySelector('meta[name="cosanostr:route-txt"]')?.getAttribute('content') || '';

    const target = extractRouteTarget({
      hostname: window.location.hostname,
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
      metaTarget: metaTarget || undefined,
    });

    let txtRecords: string[] = [];
    if (metaTxtRaw) {
      try {
        const parsed = JSON.parse(metaTxtRaw);
        if (Array.isArray(parsed)) {
          txtRecords = parsed.filter((x): x is string => typeof x === 'string');
        }
      } catch {
        // ignore invalid serialized TXT meta
      }
    }

    const bootstrapIdentity =
      target.identifier && metaNpub
        ? buildBootstrapIdentityFromSsr({
            identifier: target.identifier,
            npub: metaNpub,
            txtRecords,
          })
        : null;

    return {
      identifier: target.identifier,
      view: target.view,
      tag: target.tag,
      bootstrapIdentity,
    };
  }, []);

  // Navigation & Search (deep-links / hnstld.cosanostr open directly on Profile without Home login flash)
  const [view, setView] = useState<NavView>(() =>
    initialRoute.identifier ? 'profile' : initialRoute.view || 'home'
  );
  const [searchInput, setSearchInput] = useState(() => initialRoute.identifier || '');
  const [resolvingSearch, setResolvingSearch] = useState(false);
  const [resolvingInitialRoute, setResolvingInitialRoute] = useState(() =>
    Boolean(initialRoute.identifier && !initialRoute.bootstrapIdentity)
  );
  const [activeProfile, setActiveProfile] = useState<ResolvedIdentity | null>(
    () => initialRoute.bootstrapIdentity
  );
  const [openProfileInEdit, setOpenProfileInEdit] = useState(false);
  const [composerModalOpen, setComposerModalOpen] = useState(false);
  const [dmTargetHex, setDmTargetHex] = useState<string | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const openSettingsSection = useCallback((sectionId: string) => {
    setView('settings');
    window.setTimeout(() => {
      document
        .getElementById(sectionId)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 90);
  }, []);

  // Relays
  const [relayStates, setRelayStates] = useState<RelayRuntimeState[]>(() =>
    relayPool.getStates()
  );
  const [relaysExpanded, setRelaysExpanded] = useState(false);

  // Feeds & Caches (never pre-populate user notes while account is locked)
  const [homeNotes, setHomeNotes] = useState<NostrEvent[]>(() =>
    loadAppPinLock() || loadInitialVault() ? [] : getCachedEvents('home')
  );
  const [privateFollowedNotes, setPrivateFollowedNotes] = useState<NostrEvent[]>(() =>
    loadAppPinLock() || loadInitialVault() ? [] : getCachedEvents('private-explore')
  );
  const [homeLoading, setHomeLoading] = useState(false);
  const [exploreLoading, setExploreLoading] = useState(false);
  const [exploreTab, setExploreTab] = useState<'latest' | 'tags' | 'media'>('latest');
  const [activeTag, setActiveTag] = useState<string>(() => initialRoute.tag || '');
  const [exploreFilter, setExploreFilter] = useState<SpamFilterConfig>(() =>
    loadExploreFilter()
  );
  const [exploreWatchKeywords, setExploreWatchKeywords] = useState<string[]>(() =>
    loadExploreWatchKeywords()
  );
  const [watchKeywordInput, setWatchKeywordInput] = useState('');
  const [filterModalOpen, setFilterModalOpen] = useState(false);

  // User Collections
  const [following, setFollowing] = useState<FollowEntry[]>(() =>
    loadJson<FollowEntry[]>(FOLLOWING_KEY, [])
  );
  const [mutedPubkeys, setMutedPubkeys] = useState<string[]>(() =>
    loadJson<string[]>(MUTED_KEY, [])
  );
  const [bookmarkedEvents, setBookmarkedEvents] = useState<NostrEvent[]>(() =>
    loadJson<NostrEvent[]>(BOOKMARKS_KEY, [])
  );
  const [dmPolicy, setDmPolicy] = useState<DmPolicy>(() => loadDmPolicy());
  const [wallets, setWallets] = useState<WalletConnection[]>(() => loadWallets());
  const activeWallet = useMemo(() => getActiveWallet(wallets), [wallets]);
  const handleUpdateDmPolicy = useCallback((next: DmPolicy) => {
    setDmPolicy(saveDmPolicy(next));
  }, []);

  // Profile & Counts Maps
  const profileCacheRef = useRef<Map<string, ProfileMetadata>>(new Map());
  const [, setMetaVersion] = useState(0);
  const [countsMap, setCountsMap] = useState<Map<string, NoteCounts>>(new Map());
  const hydratedIdsRef = useRef<Set<string>>(new Set());
  const hydratedAuthorsRef = useRef<Set<string>>(new Set());

  // Composer
  const [composerText, setComposerText] = useState('');
  const [composerImageUrl, setComposerImageUrl] = useState('');
  const [showImageInput, setShowImageInput] = useState(false);
  const [composerCw, setComposerCw] = useState('');
  const [showCwInput, setShowCwInput] = useState(false);
  const [publishingNote, setPublishingNote] = useState(false);

  // Modals
  const [threadNote, setThreadNote] = useState<NostrEvent | null>(null);
  const [quoteTarget, setQuoteTarget] = useState<NostrEvent | null>(null);
  const [quoteText, setQuoteText] = useState('');
  const [zapTarget, setZapTarget] = useState<{
    event: NostrEvent;
    meta?: ProfileMetadata;
  } | null>(null);
  const [qrShareData, setQrShareData] = useState<{
    name: string;
    picture?: string;
    npub: string;
    domain?: string | null;
    nip05?: string | null;
    ensName?: string | null;
    canonicalOrigin?: string;
    txtFields?: ResolvedIdentity['txtFields'];
  } | null>(null);
  const [qrScanOpen, setQrScanOpen] = useState(false);

  // Toasts
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const notify = useCallback((type: ToastMessage['type'], text: string) => {
    const id = Math.random().toString(36).slice(2, 9);
    setToasts((prev) => [...prev.slice(-3), { id, type, text }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const copyToClipboard = useCallback(
    (val: string) => {
      void copyText(val).then((ok) => {
        if (ok) notify('success', 'Copied to clipboard');
        else notify('error', 'Clipboard access denied');
      });
    },
    [notify]
  );

  // OS prefers-color-scheme listener + Theme application (including Android system bars)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedTheme: 'dark' | 'light' =
    themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    localStorage.setItem(THEME_KEY, themePref);
    nativeSyncTheme(resolvedTheme === 'dark');
  }, [resolvedTheme, themePref]);

  // Network online/offline listener
  useEffect(() => {
    const onUp = () => setOnline(true);
    const onDown = () => setOnline(false);
    window.addEventListener('online', onUp);
    window.addEventListener('offline', onDown);
    return () => {
      window.removeEventListener('online', onUp);
      window.removeEventListener('offline', onDown);
    };
  }, []);

  // Connect relay pool and hydrate persistent IndexedDB eventStore immediately (no blocking splash)
  useEffect(() => {
    const unsub = relayPool.onStatusChange((states) => {
      setRelayStates(states);
    });

    void eventStore.ensureHydrated().then(() => {
      if (loadAppPinLock() || loadInitialVault()) return;
      // Seed Home feed from IndexedDB if unlocked and localStorage cache was empty
      setHomeNotes((prev) => {
        if (prev.length) return prev;
        const authors = Array.from(
          new Set([
            ...following.map((f) => npubToHex(f.npub)).filter((x): x is string => Boolean(x)),
            ...(signer ? [signer.pubHex] : []),
          ])
        );
        return authors.length
          ? eventStore.queryLocalSync({ kinds: [1], authors, limit: 60 })
          : prev;
      });
    });

    void relayPool.connectAll();

    return () => {
      unsub();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Bind active signer for NIP-42 AUTH (auto-signs only when local key is active)
  useEffect(() => {
    relayPool.setAuthSigner(signer, false);
  }, [signer]);

  // Persist user collections
  useEffect(() => {
    localStorage.setItem(FOLLOWING_KEY, JSON.stringify(following));
  }, [following]);

  useEffect(() => {
    localStorage.setItem(MUTED_KEY, JSON.stringify(mutedPubkeys));
  }, [mutedPubkeys]);

  useEffect(() => {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarkedEvents));
  }, [bookmarkedEvents]);

  // Derived sets
  const followingNpubs = useMemo(
    () => new Set(following.map((f) => f.npub.toLowerCase())),
    [following]
  );
  const publicFollowingNpubs = useMemo(
    () =>
      new Set(
        following
          .filter((f) => f.visibility === 'public')
          .map((f) => f.npub.toLowerCase())
      ),
    [following]
  );
  const privateFollowHexes = useMemo(
    () =>
      Array.from(
        new Set(
          following
            .filter((f) => f.visibility !== 'public')
            .map((f) => npubToHex(f.npub))
            .filter((x): x is string => Boolean(x))
        )
      ),
    [following]
  );
  const mutedSet = useMemo(
    () => new Set(mutedPubkeys.map((m) => m.toLowerCase())),
    [mutedPubkeys]
  );
  const bookmarkedIds = useMemo(
    () => new Set(bookmarkedEvents.map((e) => e.id)),
    [bookmarkedEvents]
  );

  // Hydrate Kind 0 metadata + Kind 1/6/7/9735 interaction counts (cache-first + debounced batching)
  const hydrateEvents = useCallback(
    (events: NostrEvent[]) => {
      if (!events.length) return;
      let metaUpdatedFromStore = false;
      const neededAuthors: string[] = [];
      const neededIds: string[] = [];

      for (const e of events) {
        if (e.pubkey) {
          const cachedMeta = eventStore.getProfileMetaSync(e.pubkey);
          if (cachedMeta && !profileCacheRef.current.has(e.pubkey)) {
            profileCacheRef.current.set(e.pubkey, cachedMeta);
            metaUpdatedFromStore = true;
          }
          if (!hydratedAuthorsRef.current.has(e.pubkey)) {
            hydratedAuthorsRef.current.add(e.pubkey);
            neededAuthors.push(e.pubkey);
          }
        }
        if (e.id && !hydratedIdsRef.current.has(e.id)) {
          hydratedIdsRef.current.add(e.id);
          neededIds.push(e.id);
        }
      }
      if (metaUpdatedFromStore) setMetaVersion((v) => v + 1);

      if (neededAuthors.length) {
        void relayPool.hydrateAuthors(neededAuthors).then((metaMap) => {
          let changed = false;
          for (const [pub, parsed] of metaMap.entries()) {
            profileCacheRef.current.set(pub, parsed);
            changed = true;
          }
          if (changed) setMetaVersion((v) => v + 1);
        });
      }

      if (neededIds.length) {
        const cachedCounts = relayPool.getCachedNoteCounts(neededIds);
        if (Object.keys(cachedCounts).length) {
          setCountsMap((prev) => {
            const next = new Map(prev);
            for (const [id, c] of Object.entries(cachedCounts)) {
              const cur = next.get(id);
              next.set(id, {
                replies: Math.max(cur?.replies || 0, c.replies),
                reposts: Math.max(cur?.reposts || 0, c.reposts),
                likes: Math.max(cur?.likes || 0, c.likes),
                likedByMe: cur?.likedByMe,
                repostedByMe: cur?.repostedByMe,
              });
            }
            return next;
          });
        }
        void relayPool.hydrateNoteCounts(neededIds).then((countsById) => {
          const entries = Object.entries(countsById);
          if (!entries.length) return;
          setCountsMap((prev) => {
            const next = new Map(prev);
            for (const [id, c] of entries) {
              if (!neededIds.includes(id)) continue;
              const cur = next.get(id);
              next.set(id, {
                replies: Math.max(cur?.replies || 0, c.replies),
                reposts: Math.max(cur?.reposts || 0, c.reposts),
                likes: Math.max(cur?.likes || 0, c.likes),
                likedByMe: cur?.likedByMe,
                repostedByMe: cur?.repostedByMe,
              });
            }
            return next;
          });
        });
      }
    },
    []
  );

  const isAccountLocked = Boolean(appLocked || ((vault || appPinLock) && !signer));

  const lockAppSession = useCallback(() => {
    signer?.destroy();
    setSigner(null);
    setAppLocked(true);
    setHomeNotes([]);
    setPrivateFollowedNotes([]);
    setActiveProfile(null);
    void clearAuthSessionOnServer();
  }, [signer]);

  // Load Private Followed Feed (NIP-65 outbox routed + cache-first)
  const loadPrivateFollowFeed = useCallback(async () => {
    if (isAccountLocked) {
      setPrivateFollowedNotes([]);
      setExploreLoading(false);
      return;
    }
    if (!privateFollowHexes.length) {
      setPrivateFollowedNotes([]);
      setExploreLoading(false);
      return;
    }
    const allowedSet = new Set(privateFollowHexes.map((h) => h.toLowerCase()));
    await eventStore.ensureHydrated();
    const localExplore = eventStore.queryLocalSync({
      kinds: [1],
      authors: privateFollowHexes.slice(0, 100),
      limit: 120,
    });
    if (localExplore.length) {
      setPrivateFollowedNotes((prev) => {
        const byId = new Map<string, NostrEvent>();
        for (const ev of prev) if (allowedSet.has(ev.pubkey.toLowerCase())) byId.set(ev.id, ev);
        for (const ev of localExplore) if (allowedSet.has(ev.pubkey.toLowerCase())) byId.set(ev.id, ev);
        return Array.from(byId.values()).sort((a, b) => b.created_at - a.created_at).slice(0, 200);
      });
      hydrateEvents(localExplore.slice(0, 30));
    } else {
      setPrivateFollowedNotes((prev) =>
        prev.filter((ev) => allowedSet.has(ev.pubkey.toLowerCase()))
      );
    }

    setExploreLoading(true);
    try {
      const events = await relayPool.queryOutbox({
        authors: privateFollowHexes.slice(0, 100),
        kinds: [1],
        limitPerRelay: 40,
        timeoutMs: 4200,
        onEvent: (ev) => {
          if (!allowedSet.has(ev.pubkey.toLowerCase())) return;
          setPrivateFollowedNotes((prev) => {
            if (prev.some((p) => p.id === ev.id)) return prev;
            return [ev, ...prev]
              .sort((a, b) => b.created_at - a.created_at)
              .slice(0, 200);
          });
        },
      });
      if (events.length) {
        const filtered = events
          .filter((ev) => allowedSet.has(ev.pubkey.toLowerCase()))
          .sort((a, b) => b.created_at - a.created_at);
        cacheEvents('private-explore', filtered);
        hydrateEvents(filtered);
      }
    } finally {
      setExploreLoading(false);
    }
  }, [hydrateEvents, isAccountLocked, privateFollowHexes]);

  // Load Home Feed (Following + Self, NIP-65 outbox routed + cache-first)
  const loadHomeFeed = useCallback(async () => {
    if (isAccountLocked) {
      setHomeNotes([]);
      setHomeLoading(false);
      return;
    }
    const authors = Array.from(
      new Set([
        ...following.map((f) => npubToHex(f.npub)).filter((x): x is string => Boolean(x)),
        ...(signer ? [signer.pubHex] : []),
      ])
    );
    if (!authors.length) {
      setHomeNotes([]);
      return;
    }
    await eventStore.ensureHydrated();
    const localHome = eventStore.queryLocalSync({
      kinds: [1],
      authors: authors.slice(0, 100),
      limit: 60,
    });
    if (localHome.length) {
      setHomeNotes((prev) => {
        const byId = new Map<string, NostrEvent>();
        for (const p of prev) byId.set(p.id, p);
        for (const l of localHome) byId.set(l.id, l);
        return Array.from(byId.values()).sort((a, b) => b.created_at - a.created_at).slice(0, 120);
      });
      hydrateEvents(localHome.slice(0, 30));
    }

    setHomeLoading(true);
    try {
      const events = await relayPool.queryOutbox({
        authors: authors.slice(0, 100),
        kinds: [1],
        limitPerRelay: 35,
        timeoutMs: 4200,
        onEvent: (ev) => {
          setHomeNotes((prev) => {
            if (prev.some((p) => p.id === ev.id)) return prev;
            return [ev, ...prev]
              .sort((a, b) => b.created_at - a.created_at)
              .slice(0, 120);
          });
        },
      });
      if (events.length) {
        events.sort((a, b) => b.created_at - a.created_at);
        cacheEvents('home', events);
        hydrateEvents(events);
      }
    } finally {
      setHomeLoading(false);
    }
  }, [following, hydrateEvents, isAccountLocked, signer]);

  // Initial feed load & live refresh for Private Follows (Explore + What's happening)
  useEffect(() => {
    void loadPrivateFollowFeed();
  }, [loadPrivateFollowFeed]);

  useEffect(() => {
    if (view === 'home') {
      void loadHomeFeed();
    }
  }, [view, loadHomeFeed]);

  const hydrateAccountStateForSigner = useCallback((pubHex: string) => {
    // Pull Kind 0 + Kind 10002 (NIP-65) + Kind 3 + Kind 10003 + Kind 10050 (DM relays) for authenticated user
    void relayPool
      .query({ authors: [pubHex], kinds: [0, 3, 10002, 10003, 10050], limit: 12 }, 4200)
      .then((evs) => {
        eventStore.putEvents(evs);
        const byKind = new Map<number, NostrEvent>();
        for (const ev of evs) {
          const cur = byKind.get(ev.kind);
          if (!cur || ev.created_at > cur.created_at) byKind.set(ev.kind, ev);
        }

        const k0 = byKind.get(0);
        if (k0) {
          try {
            profileCacheRef.current.set(pubHex, JSON.parse(k0.content));
            setMetaVersion((v) => v + 1);
          } catch {
            // ignore
          }
        }

        const k10002 = byKind.get(10002);
        if (k10002) {
          const nip65 = parseNip65Relays(k10002);
          if (nip65.length) relayPool.setConfigs(nip65);
        }

        const k3 = byKind.get(3);
        if (k3) {
          const imported: FollowEntry[] = [];
          for (const tag of k3.tags) {
            if (tag[0] !== 'p' || !tag[1]) continue;
            const npub = hexToNpub(tag[1]);
            if (npub) {
              imported.push({
                npub,
                domain: null,
                nip05: null,
                type: 'npub',
                visibility: 'public',
                addedAt: Date.now(),
                relayHint: tag[2],
                petname: tag[3],
              });
            }
          }
          if (imported.length) {
            setFollowing((prev) => {
              const map = new Map<string, FollowEntry>();
              for (const existing of prev) {
                map.set(existing.npub.toLowerCase(), existing);
              }
              for (const imp of imported) {
                const key = imp.npub.toLowerCase();
                const cur = map.get(key);
                if (cur) {
                  map.set(key, {
                    ...cur,
                    visibility: 'public',
                    relayHint: cur.relayHint || imp.relayHint,
                    petname: cur.petname || imp.petname,
                  });
                } else {
                  map.set(key, imp);
                }
              }
              return Array.from(map.values());
            });
          }
        }

        const k10003 = byKind.get(10003);
        if (k10003) {
          const ids = k10003.tags
            .filter((t) => t[0] === 'e' && t[1])
            .map((t) => t[1]);
          if (ids.length) {
            void relayPool.query({ ids: ids.slice(0, 30), kinds: [1] }, 3800).then((bms) => {
              if (!bms.length) return;
              setBookmarkedEvents((prev) => {
                const seen = new Set(prev.map((x) => x.id));
                return [...prev, ...bms.filter((b) => !seen.has(b.id))];
              });
            });
          }
        }
      });
  }, []);

  // Restore active session across apex (https://cosanostr) & subdomains (https://<tld>.cosanostr)
  useEffect(() => {
    if (!resolvingAuthSession) return;
    let cancelled = false;
    void bootstrapCrossDomainSession()
      .then((res) => {
        if (cancelled) return;
        if (res.status === 'redirecting') return;
        if (res.status === 'authenticated') {
          const restored = restoreSignerFromSession(res.session);
          if (restored) {
            setSigner((prev) => {
              if (prev && prev.pubHex === restored.pubHex) {
                restored.destroy();
                return prev;
              }
              prev?.destroy();
              return restored;
            });
            setAppLocked(false);
            if (res.session.vault && !vault) {
              setVault(res.session.vault);
            }
            if (res.session.following?.length) {
              setFollowing((prev) => {
                if (prev.length > 0) return prev;
                return res.session.following || prev;
              });
            }
            hydrateAccountStateForSigner(restored.pubHex);
          }
        }
        setResolvingAuthSession(false);
      })
      .catch(() => {
        if (!cancelled) setResolvingAuthSession(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hydrateAccountStateForSigner, resolvingAuthSession, vault]);

  // Keep cross-domain follow list synced while signed in
  useEffect(() => {
    if (!signer || appLocked || resolvingAuthSession) return;
    const timer = window.setTimeout(() => {
      void syncAuthSessionToServer(signer, vault, following);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [appLocked, following, resolvingAuthSession, signer, vault]);

  // Route appropriately after login/account creation
  const handleAuthenticated = useCallback(
    async (
      newSigner: ActiveSigner,
      newVault?: EncryptedKeyVault,
      opts?: { isNewAccount?: boolean }
    ) => {
      signer?.destroy();
      setSigner(newSigner);
      setAppLocked(false);
      setResolvingAuthSession(false);
      if (newSigner.method === 'nip55') {
        try {
          localStorage.setItem(
            NIP55_SESSION_KEY,
            JSON.stringify({
              pubHex: newSigner.pubHex,
              packageName: newSigner.nip55Package || 'com.greenart7c3.nostrsigner',
            })
          );
        } catch {
          // ignore
        }
      } else {
        localStorage.removeItem(NIP55_SESSION_KEY);
      }
      if (newVault) {
        setVault(newVault);
        localStorage.setItem(VAULT_KEY, JSON.stringify(newVault));
        nativeVaultSave(newVault);
      }
      void syncAuthSessionToServer(newSigner, newVault ?? vault, following);
      if (isNativeAndroid() && localStorage.getItem('cosanostr-bg-alerts') !== '0') {
        nativeStartRelayService(newSigner.pubHex);
      }
      if (opts?.isNewAccount) {
        const freshProfile: ResolvedIdentity = {
          query: newSigner.npub,
          kind: 'npub',
          npub: newSigner.npub,
          hex: newSigner.pubHex,
          domain: null,
          nip05: null,
          verificationStatus: 'claimed_unverified',
          verificationDetail: 'Direct Nostr public key',
          relays: [],
          txtFields: { socials: [], wallets: [], rawRecords: [] },
          cachedAt: Date.now(),
        };
        setActiveProfile(freshProfile);
        setOpenProfileInEdit(true);
        setView('profile');
      } else if (view === 'messages' && dmTargetHex) {
        setView('messages');
      } else if (view === 'profile') {
        void resolveIdentity(newSigner.npub).then((id) => setActiveProfile(id));
      } else {
        setView('home');
      }

      hydrateAccountStateForSigner(newSigner.pubHex);
    },
    [dmTargetHex, following, hydrateAccountStateForSigner, signer, vault, view]
  );

  // Resolve any identifier (HNS TLD, HNS SLD, ICANN, ENS, NIP-05, npub, nprofile, nevent, note)
  const openIdentifier = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q) return;

      if (q.startsWith('#')) {
        const tag = q.slice(1).toLowerCase();
        setActiveTag(tag);
        setView('explore');
        setSearchInput('');
        return;
      }

      const classified = classifyIdentifier(q);
      if (classified.kind === 'note' || classified.kind === 'nevent') {
        const dec = decodeNip19Entity(classified.normalized);
        if (dec?.eventId) {
          const cachedEv = eventStore.queryLocalSync({ ids: [dec.eventId], limit: 1 })[0];
          if (cachedEv) {
            hydrateEvents([cachedEv]);
            setThreadNote(cachedEv);
            setSearchInput('');
            return;
          }
          setResolvingSearch(true);
          try {
            const evs = dec.relays?.length
              ? await relayPool.queryOnRelays(dec.relays, { ids: [dec.eventId], limit: 2 }, { timeoutMs: 3800, priority: 'high' })
              : await relayPool.query({ ids: [dec.eventId], limit: 2 }, 3800);
            if (evs.length) {
              hydrateEvents(evs);
              setThreadNote(evs[0]);
              setSearchInput('');
              return;
            }
            notify('info', 'Note not found on connected relays');
            return;
          } finally {
            setResolvingSearch(false);
            setResolvingInitialRoute(false);
          }
        }
      }

      setResolvingSearch(true);
      try {
        const resolved = await resolveIdentity(q);
        if (!resolved.npub && !resolved.hex) {
          // If it wasn't a domain/npub/hex match, offer keyword filter in Explore
          if (!q.includes('.') && !q.includes('@') && !q.startsWith('npub')) {
            notify('info', `No HNS/Nostr profile for "${q}"`);
          } else {
            notify('error', resolved.verificationDetail);
          }
          setActiveProfile(resolved);
          setView('profile');
          return;
        }
        setActiveProfile((prev) => {
          if (
            prev &&
            prev.hex &&
            resolved.hex &&
            prev.hex === resolved.hex &&
            resolved.txtFields.rawRecords.length === 0 &&
            prev.txtFields.rawRecords.length > 0
          ) {
            return { ...resolved, txtFields: prev.txtFields };
          }
          return resolved;
        });
        setView('profile');
        setSearchInput('');
      } finally {
        setResolvingSearch(false);
        setResolvingInitialRoute(false);
      }
    },
    [hydrateEvents, notify]
  );

  // Initial URL routing + Native Android deep link handler
  useEffect(() => {
    if (initialRoute.identifier) {
      setSearchInput(initialRoute.identifier);
      void openIdentifier(initialRoute.identifier);
    } else if (initialRoute.view) {
      if (initialRoute.view === 'explore' && initialRoute.tag) {
        setActiveTag(initialRoute.tag);
      }
      setView(initialRoute.view);
    }

    const onDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ uri?: string } | string>).detail;
      const rawUri =
        typeof detail === 'string'
          ? detail.trim()
          : detail?.uri?.trim();
      if (!rawUri) return;
      const clean = rawUri.replace(/^nostr:/i, '');
      setSearchInput(clean);
      void openIdentifier(clean);
    };
    window.addEventListener('cosanostr-deeplink', onDeepLink);
    return () => window.removeEventListener('cosanostr-deeplink', onDeepLink);
  }, [initialRoute, openIdentifier]);

  // Dynamic Document SEO & clean Web URL history sync
  const initialMountRef = useRef(true);
  useEffect(() => {
    const activeMeta = activeProfile?.hex
      ? profileCacheRef.current.get(activeProfile.hex)
      : undefined;
    syncDocumentSeo({
      seo: DEFAULT_SEO_SETTINGS,
      view,
      activeProfile,
      activeProfileMeta: activeMeta,
    });

    if (
      typeof window === 'undefined' ||
      isNativeAndroid() ||
      window.location.hostname === 'appassets.androidplatform.net'
    ) {
      return;
    }

    const host = window.location.hostname.toLowerCase();
    const isSubdomainTld = host.endsWith('.cosanostr') && host.length > '.cosanostr'.length;
    const subdomainTarget = isSubdomainTld ? host.slice(0, -'.cosanostr'.length) : '';

    if (view === 'profile' && activeProfile) {
      const slug =
        activeProfile.domain ||
        activeProfile.ensName ||
        activeProfile.nip05 ||
        activeProfile.npub ||
        activeProfile.query;
      if (isSubdomainTld && slug?.toLowerCase() === subdomainTarget) {
        if (window.location.pathname !== '/') {
          window.history.replaceState(null, '', '/');
        }
      } else if (slug) {
        const nextPath = `/${encodeURIComponent(slug)}`;
        if (window.location.pathname !== nextPath && !initialMountRef.current) {
          window.history.replaceState(null, '', nextPath);
        } else if (
          initialMountRef.current &&
          (window.location.pathname === '/sld.html' || window.location.pathname === '/tld.html')
        ) {
          window.history.replaceState(null, '', nextPath);
        }
      }
    } else if (!initialMountRef.current && !isSubdomainTld) {
      const nextPath = view === 'home' ? '/' : `/${view}`;
      if (window.location.pathname !== nextPath) {
        window.history.replaceState(null, '', nextPath);
      }
    }
    initialMountRef.current = false;
  }, [activeProfile, view]);

  // Open my own profile
  const openMyProfile = useCallback(() => {
    if (!signer) {
      setAuthModalOpen(true);
      return;
    }
    void openIdentifier(signer.npub);
  }, [openIdentifier, signer]);

  // Publish Kind 1 note
  const handlePublishNote = async () => {
    if (!signer) {
      setAuthModalOpen(true);
      return;
    }
    const body = composerText.trim();
    const imgUrl = composerImageUrl.trim()
      ? sanitizeExternalHttpUrl(composerImageUrl.trim())
      : '';
    if (!body && !imgUrl) return;

    const fullContent = [body, imgUrl].filter(Boolean).join('\n');
    const tags: string[][] = [];
    const tagMatches = fullContent.match(/#[a-zA-Z0-9_]{2,40}/g) || [];
    for (const t of tagMatches) {
      tags.push(['t', t.slice(1).toLowerCase()]);
    }
    if (composerCw.trim()) {
      tags.push(['content-warning', composerCw.trim()]);
    }

    setPublishingNote(true);
    try {
      const signed = await signer.signEvent({
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: fullContent,
      });
      const res = await relayPool.publish(signed);
      setComposerText('');
      setComposerImageUrl('');
      setComposerCw('');
      setShowImageInput(false);
      setShowCwInput(false);
      setComposerModalOpen(false);
      setHomeNotes((prev) => [signed, ...prev]);
      notify('success', `Published to ${res.acceptedRelays.length} relay(s)`);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Failed to publish note');
    } finally {
      setPublishingNote(false);
    }
  };

  const handleOpenComposer = useCallback(() => {
    if (!signer) {
      openAuthModal();
      return;
    }
    setComposerModalOpen(true);
  }, [openAuthModal, signer]);

  // NIP-25 Like
  const handleLike = async (ev: NostrEvent) => {
    if (!signer) {
      setAuthModalOpen(true);
      return;
    }
    try {
      const signed = await signer.signEvent({
        kind: 7,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['e', ev.id],
          ['p', ev.pubkey],
        ],
        content: '+',
      });
      setCountsMap((prev) => {
        const next = new Map(prev);
        const cur = next.get(ev.id) || { replies: 0, reposts: 0, likes: 0 };
        next.set(ev.id, {
          ...cur,
          likes: cur.likedByMe ? cur.likes : cur.likes + 1,
          likedByMe: true,
        });
        return next;
      });
      await relayPool.publish(signed);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Reaction failed');
    }
  };

  // NIP-18 Repost
  const handleRepost = async (ev: NostrEvent) => {
    if (!signer) {
      setAuthModalOpen(true);
      return;
    }
    try {
      const signed = await signer.signEvent({
        kind: 6,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['e', ev.id, ''],
          ['p', ev.pubkey],
        ],
        content: JSON.stringify(ev),
      });
      const res = await relayPool.publish(signed);
      setCountsMap((prev) => {
        const next = new Map(prev);
        const cur = next.get(ev.id) || { replies: 0, reposts: 0, likes: 0 };
        next.set(ev.id, {
          ...cur,
          reposts: cur.repostedByMe ? cur.reposts : cur.reposts + 1,
          repostedByMe: true,
        });
        return next;
      });
      notify('success', `Reposted to ${res.acceptedRelays.length} relay(s)`);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Repost failed');
    }
  };

  // Quote note submit
  const handlePublishQuote = async () => {
    if (!signer || !quoteTarget) return;
    const text = quoteText.trim();
    if (!text) return;
    setPublishingNote(true);
    try {
      const noteRef = nip19.noteEncode(quoteTarget.id);
      const signed = await signer.signEvent({
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['q', quoteTarget.id],
          ['p', quoteTarget.pubkey],
        ],
        content: `${text}\n\nnostr:${noteRef}`,
      });
      const res = await relayPool.publish(signed);
      setHomeNotes((prev) => [signed, ...prev]);
      setQuoteTarget(null);
      setQuoteText('');
      notify('success', `Quoted note on ${res.acceptedRelays.length} relay(s)`);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Quote failed');
    } finally {
      setPublishingNote(false);
    }
  };

  // Bookmark toggle (local + NIP-51 kind 10003 if signed in)
  const handleToggleBookmark = async (ev: NostrEvent) => {
    const exists = bookmarkedIds.has(ev.id);
    const nextList = exists
      ? bookmarkedEvents.filter((b) => b.id !== ev.id)
      : [ev, ...bookmarkedEvents];
    setBookmarkedEvents(nextList);
    notify('info', exists ? 'Removed bookmark' : 'Bookmarked');

    if (signer) {
      try {
        const signed = await signer.signEvent({
          kind: 10003,
          created_at: Math.floor(Date.now() / 1000),
          tags: nextList.map((b) => ['e', b.id]),
          content: '',
        });
        void relayPool.publish(signed);
      } catch {
        // local bookmark preserved
      }
    }
  };

  // Publish Kind-3 contact list (ONLY entries marked visibility === 'public')
  const publishKind3List = useCallback(
    async (list: FollowEntry[], activeSigner: ActiveSigner) => {
      const tags: string[][] = [];
      for (const f of list) {
        if (f.visibility !== 'public') continue;
        const hex = npubToHex(f.npub);
        if (hex) tags.push(['p', hex, f.relayHint || '', f.petname || f.domain || '']);
      }
      const signed = await activeSigner.signEvent({
        kind: 3,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: '',
      });
      const res = await relayPool.publish(signed);
      return { count: tags.length, relayCount: res.acceptedRelays.length };
    },
    []
  );

  // Private Local Follow / Unfollow (stored only in browser)
  const handleFollowToggle = (
    npub: string,
    domain: string | null,
    nip05: string | null
  ) => {
    const lower = npub.toLowerCase();
    const existing = following.find((f) => f.npub.toLowerCase() === lower);
    if (existing) {
      const next = following.filter((f) => f.npub.toLowerCase() !== lower);
      setFollowing(next);
      if (existing.visibility === 'public' && signer) {
        void publishKind3List(next, signer).catch(() => {});
      }
      notify('info', 'Removed follow');
    } else {
      const entry: FollowEntry = {
        npub,
        domain,
        nip05,
        type: domain ? 'domain' : nip05 ? 'nip05' : 'npub',
        visibility: 'private',
        addedAt: Date.now(),
      };
      setFollowing((prev) => [entry, ...prev]);
      notify('success', 'Followed privately (local device only)');
    }
  };

  // Public On-Nostr Protocol Follow / Unfollow (Kind 3) triggered from Chain icon
  const handlePublicFollowToggle = async (
    npub: string,
    domain: string | null,
    nip05: string | null
  ) => {
    if (!signer) {
      setAuthModalOpen(true);
      notify('info', 'Sign in to publish public Kind-3 follows on Nostr');
      return;
    }
    const lower = npub.toLowerCase();
    const existing = following.find((f) => f.npub.toLowerCase() === lower);
    let next: FollowEntry[];
    let actionLabel = '';

    if (existing?.visibility === 'public') {
      next = following.map((f) =>
        f.npub.toLowerCase() === lower ? { ...f, visibility: 'private' } : f
      );
      actionLabel = 'Removed from public Nostr Kind-3 list (kept private locally)';
    } else if (existing) {
      next = following.map((f) => {
        if (f.npub.toLowerCase() !== lower) return f;
        const nextDomain = domain ?? f.domain;
        const nextNip05 = nip05 ?? f.nip05;
        return {
          ...f,
          domain: nextDomain,
          nip05: nextNip05,
          type: nextDomain ? 'domain' : nextNip05 ? 'nip05' : 'npub',
          visibility: 'public',
        };
      });
      actionLabel = 'Promoted to public Nostr Kind-3 follow';
    } else {
      const entry: FollowEntry = {
        npub,
        domain,
        nip05,
        type: domain ? 'domain' : nip05 ? 'nip05' : 'npub',
        visibility: 'public',
        addedAt: Date.now(),
      };
      next = [entry, ...following];
      actionLabel = 'Followed publicly on Nostr (Kind 3)';
    }

    setFollowing(next);
    try {
      const res = await publishKind3List(next, signer);
      notify('success', `${actionLabel} · synced to ${res.relayCount} relay(s)`);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Kind-3 publish failed');
    }
  };

  const handleSetFollowVisibility = (
    npub: string,
    visibility: FollowVisibility
  ) => {
    const lower = npub.toLowerCase();
    const next = following.map((f) =>
      f.npub.toLowerCase() === lower ? { ...f, visibility } : f
    );
    setFollowing(next);
    if (signer) {
      void publishKind3List(next, signer)
        .then((res) =>
          notify(
            'success',
            `Updated Kind-3 public list (${res.count} follows on ${res.relayCount} relay(s))`
          )
        )
        .catch((e) =>
          notify('error', e instanceof Error ? e.message : 'Kind-3 sync failed')
        );
    } else {
      notify(
        'info',
        visibility === 'public'
          ? 'Marked public — sign in to sync Kind 3 to relays'
          : 'Moved to private local follow'
      );
    }
  };

  const handleSyncKind3 = async () => {
    if (!signer) return;
    try {
      const res = await publishKind3List(following, signer);
      notify(
        'success',
        `Synced ${res.count} public Kind-3 follow(s) to ${res.relayCount} relay(s)`
      );
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Kind-3 sync failed');
    }
  };

  const handleExportFollowing = async () => {
    const filename = `cosanostr-following-${new Date().toISOString().slice(0, 10)}.json`;
    const res = await downloadTextFile(
      filename,
      JSON.stringify(following, null, 2),
      'application/json;charset=utf-8'
    );
    if (res.ok) {
      notify('success', res.method === 'android' ? `Saved to Downloads/${filename}` : 'Exported following JSON');
    } else {
      notify('error', 'Failed to export following JSON');
    }
  };

  const handleImportFollowing = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result || '[]'));
        if (!Array.isArray(data)) throw new Error('Invalid JSON');
        const map = new Map<string, FollowEntry>();
        following.forEach((f) => map.set(f.npub.toLowerCase(), f));
        let added = 0;
        for (const item of data) {
          if (item?.npub && npubToHex(String(item.npub))) {
            const key = String(item.npub).toLowerCase();
            if (!map.has(key)) {
              map.set(key, {
                npub: String(item.npub),
                domain: item.domain || null,
                nip05: item.nip05 || null,
                type: item.type || 'npub',
                addedAt: item.addedAt || Date.now(),
              });
              added++;
            }
          }
        }
        setFollowing(Array.from(map.values()));
        notify('success', `Imported ${added} new followed account(s)`);
      } catch {
        notify('error', 'Failed to parse following JSON');
      }
    };
    reader.readAsText(file);
  };

  const handleMuteToggle = (pubHex: string) => {
    const h = pubHex.toLowerCase();
    setMutedPubkeys((prev) =>
      prev.includes(h) ? prev.filter((x) => x !== h) : [...prev, h]
    );
  };

  const handleOpenEventId = async (eventId: string) => {
    const local =
      homeNotes.find((e) => e.id === eventId) ||
      privateFollowedNotes.find((e) => e.id === eventId) ||
      eventStore.queryLocalSync({ ids: [eventId], limit: 1 })[0];
    if (local) {
      setThreadNote(local);
      return;
    }
    const evs = await relayPool.query({ ids: [eventId], limit: 2 }, 3800);
    if (evs.length) {
      hydrateEvents(evs);
      setThreadNote(evs[0]);
    } else {
      notify('info', 'Event not found on current relays');
    }
  };

  // Silent Duress PIN wipe handler -> clears sensitive local state and opens blank decoy key
  const handleDuressTriggered = useCallback(() => {
    signer?.destroy();
    const decoy = generateKeyPair();
    const decoySigner = ActiveSigner.fromPrivHex(decoy.privHex);
    [
      VAULT_KEY,
      FOLLOWING_KEY,
      MUTED_KEY,
      BOOKMARKS_KEY,
      EVENT_CACHE_KEY,
      EXPLORE_WATCH_KEYWORDS_KEY,
      DM_POLICY_KEY,
      DM_DELETED_THREADS_KEY,
      WALLETS_STORAGE_KEY,
      'cosanostr-dm-cache',
      'cosanostr-verified-ids',
      'cosanostr-pin-lock',
      'cosanostr-duress-pin',
      NIP55_SESSION_KEY,
    ].forEach((k) => {
      try {
        localStorage.removeItem(k);
      } catch {
        // ignore storage removal errors
      }
    });
    clearPersonalRelayStorage();
    void relayPool.clearPersonalCachingRelay({ resetPersonalUrl: true });
    void eventStore.clearAll();
    clearAllWallets();
    nativeVaultClear();
    nativeStopRelayService();
    void clearAuthSessionOnServer();
    clearResolverCaches();
    profileCacheRef.current.clear();
    hydratedIdsRef.current.clear();
    hydratedAuthorsRef.current.clear();
    setVault(null);
    setAppPinLock(null);
    setDuressPin(null);
    setAppLocked(false);
    setExploreWatchKeywords([]);
    setWatchKeywordInput('');
    setFollowing([]);
    setMutedPubkeys([]);
    setBookmarkedEvents([]);
    setDmPolicy({ ...DEFAULT_DM_POLICY });
    setWallets([]);
    setHomeNotes([]);
    setPrivateFollowedNotes([]);
    setCountsMap(new Map());
    setActiveProfile(null);
    setDmTargetHex(null);
    setThreadNote(null);
    setSigner(decoySigner);
    setView('home');
  }, [signer]);

  const handleAddWatchKeywords = () => {
    const tokens = watchKeywordInput
      .split(/[,\n]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!tokens.length) return;
    const next = Array.from(new Set([...exploreWatchKeywords, ...tokens]));
    setExploreWatchKeywords(next);
    saveExploreWatchKeywords(next);
    setWatchKeywordInput('');
  };

  const handleRemoveWatchKeyword = (kw: string) => {
    const next = exploreWatchKeywords.filter((k) => k !== kw);
    setExploreWatchKeywords(next);
    saveExploreWatchKeywords(next);
  };

  const handleClearWatchKeywords = () => {
    setExploreWatchKeywords([]);
    saveExploreWatchKeywords([]);
  };

  // Filtered Private Followed Notes (Explore tab shows private follows, optionally filtered by Watch Keywords)
  const visibleExploreNotes = useMemo(() => {
    const allowedSet = new Set(privateFollowHexes.map((h) => h.toLowerCase()));
    const normalizedTag = activeTag.trim().toLowerCase();
    return privateFollowedNotes.filter((ev) => {
      if (!allowedSet.has(ev.pubkey.toLowerCase())) return false;
      if (mutedSet.has(ev.pubkey.toLowerCase())) return false;
      if (
        exploreWatchKeywords.length > 0 &&
        !matchesWatchKeywords(ev.content, exploreWatchKeywords)
      ) {
        return false;
      }
      if (normalizedTag) {
        const hasTag = ev.tags.some(
          (t) => t[0] === 't' && t[1]?.toLowerCase() === normalizedTag
        );
        if (!hasTag && !ev.content.toLowerCase().includes(`#${normalizedTag}`)) {
          return false;
        }
      }
      if (shouldHideWithExploreConfig(ev, ev.content, exploreFilter)) return false;
      if (exploreTab === 'media') {
        const s = splitNoteContent(ev.content);
        if (!s.images.length && !s.videos.length && !s.youtube) return false;
      }
      return true;
    });
  }, [
    activeTag,
    exploreFilter,
    exploreTab,
    exploreWatchKeywords,
    mutedSet,
    privateFollowHexes,
    privateFollowedNotes,
  ]);

  const myIdentityHints = useMemo(() => {
    if (!signer) return { domains: [] as string[], nip05s: [] as string[] };
    const verified = getVerifiedIdentity(signer.npub);
    const meta = profileCacheRef.current.get(signer.pubHex);
    const domains = Array.from(
      new Set(
        [
          verified?.domain,
          verified?.ens,
          activeProfile?.hex === signer.pubHex ? activeProfile.domain : null,
          activeProfile?.hex === signer.pubHex ? activeProfile.ensName : null,
        ]
          .filter((v): v is string => Boolean(v && v.trim()))
          .map((v) => v.trim().toLowerCase())
      )
    );
    const nip05s = Array.from(
      new Set(
        [
          meta?.nip05,
          verified?.nip05,
          activeProfile?.hex === signer.pubHex ? activeProfile.nip05 : null,
        ]
          .filter((v): v is string => Boolean(v && v.trim()))
          .map((v) => v.trim().toLowerCase())
      )
    );
    return { domains, nip05s };
  }, [activeProfile, homeNotes, signer]);

  const myNoteIds = useMemo(
    () =>
      signer
        ? homeNotes.filter((ev) => ev.pubkey === signer.pubHex).map((ev) => ev.id)
        : [],
    [homeNotes, signer]
  );

  // 7 latest posts from private followed accounts ("What's happening" block)
  const whatsHappeningPosts = useMemo(() => {
    if (isAccountLocked) return [];
    const allowedSet = new Set(privateFollowHexes.map((h) => h.toLowerCase()));
    return privateFollowedNotes
      .filter(
        (ev) =>
          allowedSet.has(ev.pubkey.toLowerCase()) &&
          !mutedSet.has(ev.pubkey.toLowerCase())
      )
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 7);
  }, [isAccountLocked, mutedSet, privateFollowHexes, privateFollowedNotes]);

  const visibleHomeNotes = useMemo(
    () =>
      isAccountLocked
        ? []
        : homeNotes.filter((ev) => !mutedSet.has(ev.pubkey.toLowerCase())),
    [homeNotes, isAccountLocked, mutedSet]
  );

  // Trending hashtags from live Private Follow notes
  const trendingTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ev of privateFollowedNotes) {
      for (const tag of ev.tags) {
        if (tag[0] === 't' && tag[1]) {
          const clean = tag[1].toLowerCase().replace(/[^a-z0-9_]/g, '');
          if (clean.length >= 2) counts.set(clean, (counts.get(clean) || 0) + 1);
        }
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
  }, [privateFollowedNotes]);

  const onlineRelayCount = relayStates.filter((r) => r.status === 'online').length;

  const navItems: Array<{
    id: NavView;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'home', label: 'Home', icon: <Home className="w-5 h-5" /> },
    { id: 'explore', label: 'Explore', icon: <Compass className="w-5 h-5" /> },
    { id: 'notifications', label: 'Notifications', icon: <Bell className="w-5 h-5" /> },
    { id: 'messages', label: 'Messages', icon: <Mail className="w-5 h-5" /> },
    { id: 'following', label: 'Following', icon: <Users className="w-5 h-5" /> },
    { id: 'bookmarks', label: 'Bookmarks', icon: <Bookmark className="w-5 h-5" /> },
    { id: 'profile', label: 'Profile', icon: <User className="w-5 h-5" /> },
    { id: 'apps', label: 'Apps', icon: <Grid2x2 className="w-5 h-5" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-5 h-5" /> },
  ];

  const handleNavClick = (id: NavView) => {
    setMobileMoreOpen(false);
    if (
      !isNativeAndroid() &&
      typeof window !== 'undefined' &&
      isSubdomainCosanostrHost(window.location.hostname)
    ) {
      const apex = getApexOriginFromLocation(window.location);
      window.location.assign(buildApexTabUrl(id, apex));
      return;
    }
    if (id === 'profile') {
      if (signer) {
        void openIdentifier(signer.npub);
      } else {
        setActiveProfile(null);
        setView('profile');
      }
      return;
    }
    setView(id);
  };

  const pageTitle: Record<NavView, string> = {
    home: 'Home',
    explore: activeTag ? `Explore · #${activeTag}` : 'Explore',
    notifications: 'Notifications',
    messages: 'Messages',
    following: 'Following',
    bookmarks: 'Bookmarks',
    profile: activeProfile?.domain || shortenNpub(activeProfile?.npub || '') || 'Profile',
    apps: 'Nostr Apps',
    settings: 'Settings',
  };

  const renderCountsWithBookmark = (id: string): NoteCounts => {
    const base = countsMap.get(id) || { replies: 0, reposts: 0, likes: 0 };
    return { ...base, bookmarked: bookmarkedIds.has(id) };
  };

  const nativeAndroid = isNativeAndroid();

  // Hardware Android Back button navigation (closes modals/sheets before switching back/exiting)
  useEffect(() => {
    window.__cosanostrHandleBack = () => {
      if (composerModalOpen) {
        setComposerModalOpen(false);
        return true;
      }
      if (qrScanOpen) {
        setQrScanOpen(false);
        return true;
      }
      if (qrShareData) {
        setQrShareData(null);
        return true;
      }
      if (zapTarget) {
        setZapTarget(null);
        return true;
      }
      if (threadNote) {
        setThreadNote(null);
        return true;
      }
      if (quoteTarget) {
        setQuoteTarget(null);
        return true;
      }
      if (filterModalOpen) {
        setFilterModalOpen(false);
        return true;
      }
      if (authModalOpen) {
        setAuthModalOpen(false);
        return true;
      }
      if (mobileMoreOpen) {
        setMobileMoreOpen(false);
        return true;
      }
      if (view !== 'home') {
        setView('home');
        return true;
      }
      return false;
    };
    return () => {
      delete window.__cosanostrHandleBack;
    };
  }, [
    authModalOpen,
    composerModalOpen,
    filterModalOpen,
    mobileMoreOpen,
    qrScanOpen,
    qrShareData,
    quoteTarget,
    threadNote,
    view,
    zapTarget,
  ]);

  if (appLocked && vault && !appPinLock && resolvingAuthSession) {
    return (
      <div className="min-h-[100dvh] bg-[var(--bg)] text-[var(--text)] flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
      </div>
    );
  }

  if (appLocked && (appPinLock || vault)) {
    return (
      <>
        <AppLockScreen
          vault={vault}
          appPinLock={appPinLock}
          duressPin={duressPin}
          onAuthenticated={(s) => void handleAuthenticated(s)}
          onUnlocked={() => {
            setAppLocked(false);
            if (!signer && isNativeAndroid()) {
              try {
                const saved = loadJson<{ pubHex?: string; packageName?: string } | null>(
                  NIP55_SESSION_KEY,
                  null
                );
                if (saved?.pubHex) {
                  void handleAuthenticated(
                    ActiveSigner.fromRestoredNip55(saved.pubHex, saved.packageName || '')
                  );
                }
              } catch {
                // ignore invalid saved nip55 session
              }
            }
            notify('success', 'App unlocked');
          }}
          onDuressTriggered={handleDuressTriggered}
          onNotify={notify}
        />
        <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-[var(--bg)] text-[var(--text)]">
      <div className="max-w-[1360px] mx-auto flex min-h-[100dvh]">
        {/* Left Navigation Rail (Tablet + Desktop) */}
        <aside className="hidden md:flex flex-col w-[76px] lg:w-[236px] shrink-0 px-3 py-4 sticky top-0 h-screen justify-between">
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => handleNavClick('home')}
              className="flex items-center gap-2.5 px-3 py-2 mb-3 text-left cursor-pointer group"
            >
              <NostrLogo className="w-9 h-8 text-[var(--text)] shrink-0" />
              <div className="hidden lg:block leading-tight">
                <div className="font-extrabold tracking-tight text-base text-[var(--text)]">
                  COSA NOSTR
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Familia Nostr
                </div>
              </div>
            </button>

            <nav className="space-y-1">
              {navItems.map((item) => {
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavClick(item.id)}
                    className={`w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-full text-[15px] transition-colors cursor-pointer ${
                      active
                        ? 'font-bold bg-[var(--bg-secondary)] text-[var(--text)]'
                        : 'font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]'
                    }`}
                  >
                    {item.icon}
                    <span className="hidden lg:inline">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="pt-3 space-y-2">
            {signer ? (
              <button
                type="button"
                onClick={() => openMyProfile()}
                className="w-full p-2.5 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] flex items-center gap-2.5 cursor-pointer"
              >
                <div className="w-8 h-8 rounded-full bg-[var(--accent)]/15 text-[var(--accent)] flex items-center justify-center shrink-0 font-bold text-xs">
                  {signer.npub.slice(5, 7).toUpperCase()}
                </div>
                <div className="hidden lg:block text-left min-w-0 flex-1">
                  <div className="text-xs font-bold truncate">
                    {profileCacheRef.current.get(signer.pubHex)?.display_name ||
                      profileCacheRef.current.get(signer.pubHex)?.name ||
                      shortenNpub(signer.npub)}
                  </div>
                  <div className="text-[11px] font-mono-tabular text-[var(--text-secondary)] uppercase">
                    {signer.method}
                  </div>
                </div>
              </button>
            ) : resolvingAuthSession ? (
              <div className="w-full h-10 rounded-full bg-[var(--bg-secondary)] animate-pulse" />
            ) : (
              <button
                type="button"
                onClick={() => openAuthModal()}
                className="w-full py-2.5 px-3 rounded-full bg-[var(--accent)] text-white font-bold text-sm hover:bg-[var(--accent-hover)] flex items-center justify-center gap-2 cursor-pointer"
              >
                <Lock className="w-4 h-4" />
                <span className="hidden lg:inline">
                  {vault || appPinLock ? 'Unlock Key' : 'Sign In'}
                </span>
              </button>
            )}
            {(appPinLock || vault) && (
              <button
                type="button"
                onClick={lockAppSession}
                className="w-full py-2 px-3 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer"
                title="Lock App with PIN"
              >
                <Lock className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">Lock App</span>
              </button>
            )}
          </div>
        </aside>

        {/* Center Feed Column */}
        <main
          className={`flex-1 min-w-0 min-h-0 max-w-[680px] md:border-x border-[var(--border)] flex flex-col ${
            view === 'messages'
              ? 'h-[100dvh] overflow-hidden pb-[calc(3.5rem+env(safe-area-inset-bottom))] md:pb-0'
              : 'pb-[calc(4.75rem+env(safe-area-inset-bottom))] md:pb-6'
          }`}
        >
          {/* Sticky Header & Unified Search */}
          <header className="shrink-0 sticky top-0 z-30 backdrop-blur-md bg-[var(--bg)]/88 border-b border-[var(--border)] px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-lg font-extrabold tracking-tight truncate">
                  {pageTitle[view]}
                </h2>
                {!online && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-500">
                    <WifiOff className="w-3.5 h-3.5" /> Offline
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {activeTag && view === 'explore' && (
                  <button
                    type="button"
                    onClick={() => setActiveTag('')}
                    className="px-2.5 py-1 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    #{activeTag} <X className="w-3 h-3" />
                  </button>
                )}
                {(appPinLock || vault) && (
                  <button
                    type="button"
                    onClick={lockAppSession}
                    className="md:hidden p-1.5 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)] cursor-pointer"
                    title="Lock App"
                    aria-label="Lock App"
                  >
                    <Lock className="w-3.5 h-3.5" />
                  </button>
                )}
                {!signer && !resolvingAuthSession && (
                  <button
                    type="button"
                    onClick={() => openAuthModal(vault || appPinLock ? 'unlock' : undefined)}
                    className="md:hidden px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-bold cursor-pointer"
                  >
                    {vault || appPinLock ? 'Unlock' : 'Sign In'}
                  </button>
                )}
              </div>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const q = searchInput.trim();
                if (!q) return;
                if (
                  !nativeAndroid &&
                  typeof window !== 'undefined' &&
                  isSubdomainCosanostrHost(window.location.hostname)
                ) {
                  const apex = getApexOriginFromLocation(window.location);
                  window.location.assign(buildApexSearchUrl(q, apex));
                  return;
                }
                void openIdentifier(q);
              }}
              className="flex items-center gap-2"
            >
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Resolve npub, NIP-05, HNS domain, .eth, or #tag…"
                  className="w-full pl-9 pr-3 py-2 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] text-sm text-[var(--text)] focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <button
                type="submit"
                disabled={resolvingSearch || !searchInput.trim()}
                aria-label={resolvingSearch ? 'Resolving identity' : 'Search'}
                className="min-h-[38px] min-w-[46px] px-4 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] disabled:opacity-60 inline-flex items-center justify-center cursor-pointer shrink-0"
              >
                {resolvingSearch ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  'Go'
                )}
              </button>
              <button
                type="button"
                onClick={() => setQrScanOpen(true)}
                className="min-w-[38px] min-h-[38px] rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] flex items-center justify-center cursor-pointer shrink-0"
                title="Scan QR Code"
                aria-label="Scan QR Code"
              >
                <img
                  src="/img/qr.png"
                  alt="Scan QR"
                  className="w-4 h-4 object-contain invert opacity-60 dark:invert-0 dark:opacity-100"
                />
              </button>
            </form>
          </header>

          {/* HOME VIEW */}
          {view === 'home' && (
            <div>
              {/* Composer (visible only when signed in) */}
              {signer && (
                <div className="p-4 border-b border-[var(--border)] space-y-2.5">
                  <textarea
                    rows={3}
                    value={composerText}
                    onChange={(e) => setComposerText(e.target.value)}
                    placeholder="Broadcast a signed Nostr note…"
                    className="w-full p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm resize-none focus:outline-none focus:border-[var(--accent)]"
                  />

                  {showImageInput && (
                    <input
                      type="text"
                      value={composerImageUrl}
                      onChange={(e) => setComposerImageUrl(e.target.value)}
                      placeholder="Attach image or video HTTPS URL…"
                      className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                    />
                  )}
                  {showCwInput && (
                    <input
                      type="text"
                      value={composerCw}
                      onChange={(e) => setComposerCw(e.target.value)}
                      placeholder="NIP-36 Content Warning reason (optional)…"
                      className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                    />
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowImageInput((v) => !v)}
                        className={`p-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer ${
                          showImageInput
                            ? 'text-[var(--accent)]'
                            : 'text-[var(--text-secondary)]'
                        }`}
                        title="Attach media URL"
                      >
                        <ImageIcon className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowCwInput((v) => !v)}
                        className={`p-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer ${
                          showCwInput
                            ? 'text-[var(--zap)]'
                            : 'text-[var(--text-secondary)]'
                        }`}
                        title="Add NIP-36 content warning"
                      >
                        <ShieldAlert className="w-4 h-4" />
                      </button>
                      <span className="text-xs font-mono-tabular text-[var(--text-secondary)] ml-1">
                        {onlineRelayCount} relays live
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={
                        publishingNote || (!composerText.trim() && !composerImageUrl.trim())
                      }
                      onClick={() => void handlePublishNote()}
                      className="px-5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      {publishingNote ? 'Signing…' : 'Publish'}
                    </button>
                  </div>
                </div>
              )}

              {/* When account exists and is locked, show ONLY the numeric PIN unlock pad and no notes or create/import buttons */}
              {!signer && !resolvingAuthSession && (vault || appPinLock) ? (
                <div className="py-10 px-4">
                  <PinUnlockPad
                    vault={vault}
                    appPinLock={appPinLock}
                    duressPin={duressPin}
                    onAuthenticated={(s) => void handleAuthenticated(s)}
                    onUnlocked={() => {
                      setAppLocked(false);
                      notify('success', 'App unlocked');
                    }}
                    onDuressTriggered={handleDuressTriggered}
                    onNotify={notify}
                  />
                </div>
              ) : (
                <>
                  {/* Onboarding options on Home when no account is configured yet */}
                  {!signer && !resolvingInitialRoute && !resolvingAuthSession && (
                    <div className="py-8 px-6 max-w-md mx-auto text-center space-y-4 border-b border-[var(--border)]">
                      <div className="space-y-1.5">
                        <h3 className="text-base font-bold text-[var(--text)]">
                          Sign in to Cosa Nostr
                        </h3>
                        <p className="text-sm text-[var(--text-secondary)]">
                          Create a new Nostr identity, import your key, or connect an external signer.
                        </p>
                      </div>

                      <div className="space-y-2.5 text-left">
                        <button
                          type="button"
                          onClick={() => openAuthModal('create')}
                          className="w-full py-2.5 px-4 rounded-full bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <UserPlus className="w-4 h-4" />
                          Create New Account
                        </button>
                        <button
                          type="button"
                          onClick={() => openAuthModal('import')}
                          className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <KeyRound className="w-4 h-4" />
                          Import nsec (Encrypted Local)
                        </button>
                        {!nativeAndroid && (
                          <button
                            type="button"
                            onClick={() => {
                              void ActiveSigner.fromNip07()
                                .then((s) => {
                                  void handleAuthenticated(s);
                                  notify('success', 'Connected via NIP-07 browser extension');
                                })
                                .catch((e) => {
                                  notify(
                                    'error',
                                    e instanceof Error ? e.message : 'NIP-07 extension unavailable'
                                  );
                                });
                            }}
                            className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                          >
                            <Shield className="w-4 h-4" />
                            Browser Extension (NIP-07)
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            void ActiveSigner.fromNip55()
                              .then((s) => {
                                void handleAuthenticated(s);
                                notify('success', 'Connected via Android External Signer (NIP-55)');
                              })
                              .catch((e) => {
                                notify(
                                  'error',
                                  e instanceof Error ? e.message : 'Android NIP-55 signer unavailable'
                                );
                              });
                          }}
                          className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <Smartphone className="w-4 h-4" />
                          Android Signer / Amber (NIP-55)
                          {nativeGetNip55Signers().length > 0
                            ? ` · ${nativeGetNip55Signers()[0].label}`
                            : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => openAuthModal('bunker')}
                          className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <Plug className="w-4 h-4" />
                          Remote Signer / Amber (NIP-46)
                        </button>
                      </div>

                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => setView('explore')}
                          className="text-xs font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          Browse Explore Feed →
                        </button>
                      </div>
                    </div>
                  )}

                  {homeLoading && visibleHomeNotes.length === 0 ? (
                    <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
                      Loading notes from followed accounts…
                    </div>
                  ) : visibleHomeNotes.length === 0 ? (
                    signer ? (
                      <div className="py-10 px-6 max-w-md mx-auto text-center space-y-3">
                        <h3 className="text-base font-bold text-[var(--text)]">
                          {following.length === 0
                            ? 'No follows yet on your Home feed'
                            : 'No posts to show yet'}
                        </h3>
                        <p className="text-sm text-[var(--text-secondary)]">
                          Follow accounts via search above or Explore to build your Home feed.
                        </p>
                        <button
                          type="button"
                          onClick={() => setView('explore')}
                          className="text-xs font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          Browse Explore Feed →
                        </button>
                      </div>
                    ) : null
                  ) : (
                    visibleHomeNotes.map((ev) => (
                      <NoteCard
                        key={ev.id}
                        event={ev}
                        authorMeta={profileCacheRef.current.get(ev.pubkey)}
                        counts={renderCountsWithBookmark(ev.id)}
                        onSelectAuthor={(id) => void openIdentifier(id)}
                        onOpenThread={setThreadNote}
                        onReply={setThreadNote}
                        onRepost={(e) => void handleRepost(e)}
                        onQuote={(e) => {
                          setQuoteTarget(e);
                          setQuoteText('');
                        }}
                        onLike={(e) => void handleLike(e)}
                        onZap={(e) =>
                          setZapTarget({
                            event: e,
                            meta: profileCacheRef.current.get(e.pubkey),
                          })
                        }
                        onToggleBookmark={(e) => void handleToggleBookmark(e)}
                        onSearchTag={(t) => {
                          setActiveTag(t);
                          setView('explore');
                        }}
                      />
                    ))
                  )}
                </>
              )}
            </div>
          )}

          {/* EXPLORE VIEW */}
          {view === 'explore' && (
            <div>
              <div className="flex items-center justify-between border-b border-[var(--border)] px-2">
                <div className="flex flex-1 text-sm font-semibold">
                  {(
                    [
                      ['latest', 'Latest'],
                      ['tags', '#Tags'],
                      ['media', 'Media'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setExploreTab(id)}
                      className={`flex-1 py-3 border-b-2 transition-colors cursor-pointer ${
                        exploreTab === id
                          ? 'border-[var(--accent)] text-[var(--text)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setFilterModalOpen(true)}
                  className="px-3 py-1.5 mr-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer"
                  title="Spam & Language Filters"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Filter
                </button>
              </div>

              {/* Explore Keyword Filter Bar (matches posts from private follows) */}
              <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--bg-secondary)]/55 space-y-2">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddWatchKeywords();
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={watchKeywordInput}
                    onChange={(e) => setWatchKeywordInput(e.target.value)}
                    placeholder="Filter private follows by keywords (e.g. bitcoin, dnssec, nostr)…"
                    className="flex-1 min-w-0 px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs text-[var(--text)] focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="submit"
                    disabled={!watchKeywordInput.trim()}
                    className="px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    Add
                  </button>
                  {exploreWatchKeywords.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearWatchKeywords}
                      className="px-2.5 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                    >
                      Clear
                    </button>
                  )}
                </form>

                {exploreWatchKeywords.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-[var(--text-secondary)] mr-1">
                      Matching keywords:
                    </span>
                    {exploreWatchKeywords.map((kw) => (
                      <button
                        key={kw}
                        type="button"
                        onClick={() => handleRemoveWatchKeyword(kw)}
                        className="px-2.5 py-0.5 rounded-full border border-[var(--accent)]/40 bg-[var(--accent)]/12 text-[var(--accent)] text-[11px] font-semibold inline-flex items-center gap-1 hover:bg-[var(--accent)]/20 cursor-pointer"
                        title="Remove keyword"
                      >
                        {kw} <X className="w-3 h-3" />
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {exploreTab === 'tags' && trendingTags.length > 0 && (
                <div className="p-3 border-b border-[var(--border)] flex flex-wrap gap-2">
                  {trendingTags.map(([tag, count]) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setActiveTag(tag)}
                      className={`px-3 py-1.5 rounded-full border text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
                        activeTag === tag
                          ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                          : 'border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)]'
                      }`}
                    >
                      <Hash className="w-3 h-3" />
                      {tag}
                      <span className="font-mono-tabular opacity-75">· {count}</span>
                    </button>
                  ))}
                </div>
              )}

              {exploreLoading && visibleExploreNotes.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
                  Loading posts from private follows…
                </div>
              ) : privateFollowHexes.length === 0 ? (
                <div className="py-12 px-6 text-center space-y-2">
                  <div className="text-sm font-semibold text-[var(--text)]">
                    No private follows yet
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] max-w-sm mx-auto">
                    Explore displays posts from accounts you follow privately. Search a profile above and click Follow to populate this feed.
                  </p>
                </div>
              ) : visibleExploreNotes.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
                  No posts from your private follows match the active Explore filters.
                </div>
              ) : (
                visibleExploreNotes.map((ev) => (
                  <NoteCard
                    key={ev.id}
                    event={ev}
                    authorMeta={profileCacheRef.current.get(ev.pubkey)}
                    counts={renderCountsWithBookmark(ev.id)}
                    onSelectAuthor={(id) => void openIdentifier(id)}
                    onOpenThread={setThreadNote}
                    onReply={setThreadNote}
                    onRepost={(e) => void handleRepost(e)}
                    onQuote={(e) => {
                      setQuoteTarget(e);
                      setQuoteText('');
                    }}
                    onLike={(e) => void handleLike(e)}
                    onZap={(e) =>
                      setZapTarget({
                        event: e,
                        meta: profileCacheRef.current.get(e.pubkey),
                      })
                    }
                    onToggleBookmark={(e) => void handleToggleBookmark(e)}
                    onSearchTag={(t) => setActiveTag(t)}
                  />
                ))
              )}
            </div>
          )}

          {/* NOTIFICATIONS VIEW */}
          {view === 'notifications' && (
            <NotificationsView
              myPubHex={signer?.pubHex || null}
              myDomains={myIdentityHints.domains}
              myNip05s={myIdentityHints.nip05s}
              privateFollowedNotes={privateFollowedNotes}
              myNoteIds={myNoteIds}
              profileCache={profileCacheRef.current}
              onSelectAuthor={(id) => void openIdentifier(id)}
              onOpenEventId={(id) => void handleOpenEventId(id)}
              onOpenLogin={() => setAuthModalOpen(true)}
            />
          )}

          {/* MESSAGES VIEW */}
          {view === 'messages' && (
            <MessagesView
              signer={signer}
              profileCache={profileCacheRef.current}
              initialPeerHex={dmTargetHex}
              dmPolicy={dmPolicy}
              onUpdateDmPolicy={handleUpdateDmPolicy}
              onOpenLogin={() => setAuthModalOpen(true)}
              onNotify={notify}
            />
          )}

          {/* FOLLOWING VIEW */}
          {view === 'following' && (
            <FollowingView
              following={following}
              profileCache={profileCacheRef.current}
              signer={signer}
              onSelectProfile={(npub, domain, nip05) =>
                void openIdentifier(domain || nip05 || npub)
              }
              onUnfollow={(npub) => {
                const lower = npub.toLowerCase();
                const target = following.find((f) => f.npub.toLowerCase() === lower);
                const next = following.filter((f) => f.npub.toLowerCase() !== lower);
                setFollowing(next);
                if (target?.visibility === 'public' && signer) {
                  void publishKind3List(next, signer).catch(() => {});
                }
              }}
              onSetVisibility={handleSetFollowVisibility}
              onImportFollowing={handleImportFollowing}
              onExportFollowing={handleExportFollowing}
              onSyncKind3={handleSyncKind3}
            />
          )}

          {/* BOOKMARKS VIEW */}
          {view === 'bookmarks' && (
            <div>
              {bookmarkedEvents.length === 0 ? (
                <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                  No bookmarks saved yet. Tap the bookmark icon on any note to save it.
                </div>
              ) : (
                bookmarkedEvents.map((ev) => (
                  <NoteCard
                    key={ev.id}
                    event={ev}
                    authorMeta={profileCacheRef.current.get(ev.pubkey)}
                    counts={renderCountsWithBookmark(ev.id)}
                    onSelectAuthor={(id) => void openIdentifier(id)}
                    onOpenThread={setThreadNote}
                    onReply={setThreadNote}
                    onRepost={(e) => void handleRepost(e)}
                    onQuote={(e) => {
                      setQuoteTarget(e);
                      setQuoteText('');
                    }}
                    onLike={(e) => void handleLike(e)}
                    onZap={(e) =>
                      setZapTarget({
                        event: e,
                        meta: profileCacheRef.current.get(e.pubkey),
                      })
                    }
                    onToggleBookmark={(e) => void handleToggleBookmark(e)}
                    onSearchTag={(t) => {
                      setActiveTag(t);
                      setView('explore');
                    }}
                  />
                ))
              )}
            </div>
          )}

          {/* PROFILE VIEW */}
          {view === 'profile' &&
            (activeProfile ? (
              <ProfileView
                identity={activeProfile}
                canonicalOrigin={DEFAULT_SEO_SETTINGS.canonicalOrigin}
                signer={signer}
                profileCache={profileCacheRef.current}
                followingNpubs={followingNpubs}
                publicFollowingNpubs={publicFollowingNpubs}
                mutedPubkeys={mutedSet}
                countsMap={countsMap}
                autoOpenEdit={openProfileInEdit}
                onAutoOpenEditHandled={() => setOpenProfileInEdit(false)}
                onOpenComposer={handleOpenComposer}
                onFollowToggle={handleFollowToggle}
                onPublicFollowToggle={(npub, domain, nip05) =>
                  void handlePublicFollowToggle(npub, domain, nip05)
                }
                onMuteToggle={handleMuteToggle}
                onOpenDm={(hex) => {
                  setDmTargetHex(hex);
                  setView('messages');
                }}
                onOpenQr={(opts) => setQrShareData(opts)}
                onSelectAuthor={(id) => void openIdentifier(id)}
                onOpenThread={setThreadNote}
                onRepost={(e) => void handleRepost(e)}
                onQuote={(e) => {
                  setQuoteTarget(e);
                  setQuoteText('');
                }}
                onLike={(e) => void handleLike(e)}
                onZap={(e) => {
                  const cached = profileCacheRef.current.get(e.pubkey);
                  const txtLn =
                    activeProfile?.hex === e.pubkey ? activeProfile.txtFields.ln : undefined;
                  setZapTarget({
                    event: e,
                    meta: cached?.lud16 || !txtLn ? cached : { ...(cached || {}), lud16: txtLn },
                  });
                }}
                onToggleBookmark={(e) => void handleToggleBookmark(e)}
                onCopy={copyToClipboard}
                onNotify={notify}
                onIdentityUpdated={setActiveProfile}
              />
            ) : resolvingSearch || resolvingInitialRoute ? (
              <div className="py-14 px-6 max-w-md mx-auto text-center space-y-3">
                <Loader2 className="w-7 h-7 animate-spin text-[var(--accent)] mx-auto" />
                <p className="text-sm font-semibold text-[var(--text)]">
                  Resolving profile{searchInput ? ` for ${searchInput}` : ''}…
                </p>
                <p className="text-xs text-[var(--text-secondary)]">
                  Checking HNS / DNS / ENS records and fetching Nostr metadata.
                </p>
              </div>
            ) : !signer && (vault || appPinLock) ? (
              <div className="py-10 px-4">
                <PinUnlockPad
                  vault={vault}
                  appPinLock={appPinLock}
                  duressPin={duressPin}
                  onAuthenticated={(s) => void handleAuthenticated(s)}
                  onUnlocked={() => {
                    setAppLocked(false);
                    notify('success', 'App unlocked');
                  }}
                  onDuressTriggered={handleDuressTriggered}
                  onNotify={notify}
                />
              </div>
            ) : (
              <div className="py-10 px-6 max-w-md mx-auto text-center space-y-5">
                <div className="flex flex-col items-center gap-2">
                  <NostrLogo className="w-12 h-10 text-[var(--text)]" />
                  <h3 className="text-lg font-extrabold text-[var(--text)]">
                    Sign in to your Profile
                  </h3>
                  <p className="text-sm text-[var(--text-secondary)]">
                    Sign in or create a Nostr keypair to view your profile, edit NIP-05 metadata, attach a local HNS/DNS/ENS domain, and share your QR code.
                  </p>
                </div>

                <div className="space-y-2.5 text-left">
                  <button
                    type="button"
                    onClick={() => openAuthModal('create')}
                    className="w-full py-2.5 px-4 rounded-full bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <UserPlus className="w-4 h-4" />
                    Create New Account
                  </button>
                  <button
                    type="button"
                    onClick={() => openAuthModal('import')}
                    className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <KeyRound className="w-4 h-4" />
                    Import nsec (Encrypted Local)
                  </button>
                  {!nativeAndroid && (
                    <button
                      type="button"
                      onClick={() => {
                        void ActiveSigner.fromNip07()
                          .then((s) => {
                            void handleAuthenticated(s);
                            notify('success', 'Connected via NIP-07 browser extension');
                          })
                          .catch((e) => {
                            notify(
                              'error',
                              e instanceof Error ? e.message : 'NIP-07 extension unavailable'
                            );
                          });
                      }}
                      className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <Shield className="w-4 h-4" />
                      Browser Extension (NIP-07)
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      void ActiveSigner.fromNip55()
                        .then((s) => {
                          void handleAuthenticated(s);
                          notify('success', 'Connected via Android External Signer (NIP-55)');
                        })
                        .catch((e) => {
                          notify(
                            'error',
                            e instanceof Error ? e.message : 'Android NIP-55 signer unavailable'
                          );
                        });
                    }}
                    className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Smartphone className="w-4 h-4" />
                    Android Signer / Amber (NIP-55)
                  </button>
                  <button
                    type="button"
                    onClick={() => openAuthModal('bunker')}
                    className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Plug className="w-4 h-4" />
                    Remote Signer / Amber (NIP-46)
                  </button>
                </div>
              </div>
            ))}

          {/* APPS VIEW */}
          {view === 'apps' && (
            <AppsView
              wallets={wallets}
              onUpdateWallets={setWallets}
              onOpenWalletSettings={() => openSettingsSection('wallets-settings')}
            />
          )}

          {/* SETTINGS VIEW */}
          {view === 'settings' && (
            <SettingsView
              theme={themePref}
              onThemeChange={setThemePref}
              signer={signer}
              vault={vault}
              appPinLock={appPinLock}
              duressPin={duressPin}
              onUpdateVault={(nextVault) => {
                setVault(nextVault);
                if (nextVault) {
                  localStorage.setItem(VAULT_KEY, JSON.stringify(nextVault));
                  nativeVaultSave(nextVault);
                } else {
                  localStorage.removeItem(VAULT_KEY);
                  nativeVaultClear();
                }
              }}
              onUpdateAppPin={(nextPin) => {
                setAppPinLock(nextPin);
                saveAppPinLock(nextPin);
                if (!nextPin) setAppLocked(false);
              }}
              onUpdateDuressPin={(nextDuress) => {
                setDuressPin(nextDuress);
                saveDuressPin(nextDuress);
              }}
              onLockNow={lockAppSession}
              onDuressTriggered={handleDuressTriggered}
              onOpenLogin={() => openAuthModal()}
              onLogout={() => {
                if (signer && activeProfile?.hex === signer.pubHex) {
                  setActiveProfile(null);
                }
                signer?.destroy();
                setSigner(null);
                setHomeNotes([]);
                setPrivateFollowedNotes([]);
                if (vault || appPinLock) {
                  setAppLocked(true);
                }
                localStorage.removeItem(NIP55_SESSION_KEY);
                nativeStopRelayService();
                void clearAuthSessionOnServer();
                notify('info', 'Signed out of active session');
              }}
              mutedPubkeys={mutedPubkeys}
              onUnmute={handleMuteToggle}
              dmPolicy={dmPolicy}
              onUpdateDmPolicy={handleUpdateDmPolicy}
              wallets={wallets}
              onUpdateWallets={setWallets}
              onCopy={copyToClipboard}
              onNotify={notify}
            />
          )}
        </main>

        {/* Right Contextual Sidebar (Desktop lg+) */}
        <aside className="hidden lg:flex flex-col w-[310px] shrink-0 p-4 gap-4 sticky top-0 h-screen overflow-y-auto">
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] p-4">
            <h3 className="text-sm font-bold mb-2.5">What&apos;s happening</h3>
            {privateFollowHexes.length === 0 ? (
              <p className="text-xs text-[var(--text-secondary)]">
                Follow accounts privately to see their 7 latest posts here.
              </p>
            ) : whatsHappeningPosts.length === 0 ? (
              <p className="text-xs text-[var(--text-secondary)]">
                {exploreLoading
                  ? 'Gathering latest posts from private follows…'
                  : 'No recent posts from your private follows yet.'}
              </p>
            ) : (
              <div className="divide-y divide-[var(--border)]">
                {whatsHappeningPosts.map((ev) => {
                  const meta = profileCacheRef.current.get(ev.pubkey);
                  const followEntry = following.find(
                    (f) => npubToHex(f.npub)?.toLowerCase() === ev.pubkey.toLowerCase()
                  );
                  const authorLabel =
                    meta?.display_name ||
                    meta?.name ||
                    followEntry?.domain ||
                    followEntry?.nip05 ||
                    shortenNpub(hexToNpub(ev.pubkey) || ev.pubkey);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      onClick={() => setThreadNote(ev)}
                      className="w-full text-left py-2.5 first:pt-0 last:pb-0 hover:text-[var(--accent)] transition-colors cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-bold text-[var(--text)] truncate">
                          {authorLabel}
                        </span>
                        <span className="font-mono-tabular text-[var(--text-secondary)] shrink-0">
                          {formatShortRelative(ev.created_at)}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] line-clamp-2 break-words">
                        {ev.content || '(media note)'}
                      </p>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] p-4">
            <button
              type="button"
              onClick={() => setRelaysExpanded((v) => !v)}
              className="w-full flex items-center justify-between text-sm font-bold cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <Radio className="w-4 h-4 text-[var(--accent)]" />
                Relays ({onlineRelayCount}/{relayStates.length})
              </span>
              {relaysExpanded ? (
                <ChevronUp className="w-4 h-4 text-[var(--text-secondary)]" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[var(--text-secondary)]" />
              )}
            </button>

            {relaysExpanded && (
              <div className="mt-3 space-y-2">
                {relayStates.map((r) => {
                  const isRateLimited = Boolean(
                    r.rateLimitedUntil && r.rateLimitedUntil > Date.now()
                  );
                  return (
                    <div
                      key={r.url}
                      title={r.resolvedIp ? `${r.url} -> ${r.resolvedIp}` : r.lastError || r.url}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            isRateLimited
                              ? 'bg-amber-500'
                              : r.status === 'online'
                                ? 'bg-[var(--success)]'
                                : r.status === 'connecting'
                                  ? 'bg-amber-400'
                                  : 'bg-[var(--danger)]'
                          }`}
                        />
                        <span className="font-mono-tabular truncate text-[var(--text-secondary)]">
                          {r.url.replace(/^wss?:\/\//, '')}
                        </span>
                        {r.role === 'personal' && (
                          <span className="text-[9px] font-bold uppercase text-[var(--accent)] shrink-0">
                            local
                          </span>
                        )}
                        {r.role === 'outbox' && (
                          <span className="text-[9px] font-semibold uppercase text-[var(--text-secondary)] shrink-0">
                            outbox
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 font-mono-tabular">
                        {isRateLimited && (
                          <span className="text-amber-500" title={r.lastError || 'Rate limited'}>
                            {Math.max(1, Math.ceil((r.rateLimitedUntil! - Date.now()) / 1000))}s
                          </span>
                        )}
                        {!isRateLimited && (r.activeSubs || 0) > 0 && (
                          <span className="text-[var(--text-secondary)]" title="Active subscriptions">
                            {r.activeSubs}s
                          </span>
                        )}
                        {r.dnssecStatus && (
                          <span
                            className={
                              r.dnssecStatus === 'verified'
                                ? 'text-[var(--success)]'
                                : r.dnssecStatus === 'failed'
                                  ? 'text-[var(--danger)]'
                                  : 'text-[var(--text-secondary)]'
                            }
                            title={`DNSSEC: ${r.dnssecStatus}`}
                          >
                            {r.dnssecStatus === 'verified'
                              ? 'DNSSEC✓'
                              : r.dnssecStatus === 'failed'
                                ? 'DNSSEC✕'
                                : 'Unverified'}
                          </span>
                        )}
                        <span className="text-[var(--text-secondary)]">
                          {r.latencyMs != null ? `${r.latencyMs}ms` : r.status}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Mobile Compact Bottom Navigation (icons only, >= 44px touch targets + safe area) */}
      <nav
        className="md:hidden fixed bottom-0 inset-x-0 z-40 h-[calc(3.5rem+env(safe-area-inset-bottom))] pb-[env(safe-area-inset-bottom)] border-t border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur-md flex items-center justify-around px-1"
        aria-label="Mobile Navigation"
      >
        {(
          [
            ['home', Home, 'Home'],
            ['explore', Compass, 'Explore'],
            ['notifications', Bell, 'Alerts'],
            ['messages', Mail, 'DMs'],
          ] as const
        ).map(([id, IconComp, label]) => {
          const active = view === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleNavClick(id)}
              aria-label={label}
              title={label}
              className={`min-w-[48px] min-h-[44px] flex items-center justify-center cursor-pointer ${
                active ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              <IconComp className="w-5 h-5" />
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setMobileMoreOpen((v) => !v)}
          aria-label="More"
          title="More"
          className={`min-w-[48px] min-h-[44px] flex items-center justify-center cursor-pointer ${
            mobileMoreOpen ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'
          }`}
        >
          <Menu className="w-5 h-5" />
        </button>
      </nav>

      {/* Mobile More Drawer Sheet */}
      {mobileMoreOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-black/50"
          onClick={() => setMobileMoreOpen(false)}
        >
          <div
            className="absolute bottom-[calc(3.5rem+env(safe-area-inset-bottom))] inset-x-0 bg-[var(--bg)] border-t border-[var(--border)] rounded-t-2xl p-3 grid grid-cols-3 gap-2"
            onClick={(e) => e.stopPropagation()}
          >
            {(['following', 'bookmarks', 'profile', 'apps', 'settings'] as NavView[]).map(
              (id) => {
                const item = navItems.find((n) => n.id === id)!;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => handleNavClick(id)}
                    className="min-h-[56px] rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] flex flex-col items-center justify-center gap-1 text-xs font-medium cursor-pointer"
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                );
              }
            )}
            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                handleOpenComposer();
              }}
              className="min-h-[56px] rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] flex flex-col items-center justify-center gap-1 text-xs font-medium cursor-pointer"
            >
              <Plus className="w-5 h-5" />
              <span>Post</span>
            </button>
          </div>
        </div>
      )}

      {/* Quote Note Modal */}
      {quoteTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setQuoteTarget(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-5 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">Quote Note</h3>
              <button
                type="button"
                onClick={() => setQuoteTarget(null)}
                className="p-1 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs text-[var(--text-secondary)] line-clamp-3">
              {quoteTarget.content}
            </div>
            <textarea
              rows={3}
              value={quoteText}
              onChange={(e) => setQuoteText(e.target.value)}
              placeholder="Add your commentary…"
              className="w-full p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm resize-none"
            />
            <button
              type="button"
              disabled={publishingNote || !quoteText.trim()}
              onClick={() => void handlePublishQuote()}
              className="w-full py-2.5 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {publishingNote ? 'Publishing…' : 'Publish Quote Note'}
            </button>
          </div>
        </div>
      )}

      {/* Write a Post Modal (triggered from Profile FAB or Hamburger + button) */}
      {composerModalOpen && signer && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setComposerModalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-5 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">Write a Post</h3>
              <button
                type="button"
                onClick={() => setComposerModalOpen(false)}
                className="p-1 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                aria-label="Close post composer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              rows={4}
              autoFocus
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              placeholder="Broadcast a signed Nostr note…"
              className="w-full p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm resize-none focus:outline-none focus:border-[var(--accent)]"
            />
            {showImageInput && (
              <input
                type="text"
                value={composerImageUrl}
                onChange={(e) => setComposerImageUrl(e.target.value)}
                placeholder="Attach image or video HTTPS URL…"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
              />
            )}
            {showCwInput && (
              <input
                type="text"
                value={composerCw}
                onChange={(e) => setComposerCw(e.target.value)}
                placeholder="NIP-36 Content Warning reason (optional)…"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
              />
            )}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowImageInput((v) => !v)}
                  className={`p-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer ${
                    showImageInput
                      ? 'text-[var(--accent)]'
                      : 'text-[var(--text-secondary)]'
                  }`}
                  title="Attach media URL"
                >
                  <ImageIcon className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowCwInput((v) => !v)}
                  className={`p-2 rounded-full hover:bg-[var(--bg-hover)] cursor-pointer ${
                    showCwInput
                      ? 'text-[var(--zap)]'
                      : 'text-[var(--text-secondary)]'
                  }`}
                  title="Add NIP-36 content warning"
                >
                  <ShieldAlert className="w-4 h-4" />
                </button>
                <span className="text-xs font-mono-tabular text-[var(--text-secondary)] ml-1">
                  {onlineRelayCount} relays live
                </span>
              </div>
              <button
                type="button"
                disabled={
                  publishingNote || (!composerText.trim() && !composerImageUrl.trim())
                }
                onClick={() => void handlePublishNote()}
                className="px-5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {publishingNote ? 'Signing…' : 'Publish'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Core Modals */}
      <AuthModal
        open={authModalOpen}
        vault={vault}
        initialPanel={authInitialPanel}
        appPinLock={appPinLock}
        duressPin={duressPin}
        onClose={() => {
          setAuthModalOpen(false);
          setAuthInitialPanel(undefined);
        }}
        onAuthenticated={(s, v, opts) => void handleAuthenticated(s, v, opts)}
        onPinUnlocked={() => {
          if (!signer && isNativeAndroid()) {
            try {
              const saved = loadJson<{ pubHex?: string; packageName?: string } | null>(
                NIP55_SESSION_KEY,
                null
              );
              if (saved?.pubHex) {
                void handleAuthenticated(
                  ActiveSigner.fromRestoredNip55(saved.pubHex, saved.packageName || '')
                );
              }
            } catch {
              // ignore invalid saved nip55 session
            }
          }
          notify('success', 'Unlocked with PIN');
        }}
        onDuressTriggered={handleDuressTriggered}
        onForgetVault={() => {
          localStorage.removeItem(VAULT_KEY);
          nativeVaultClear();
          setVault(null);
          notify('info', 'Removed encrypted local vault');
        }}
        onNotify={notify}
      />

      <ExploreFilterModal
        open={filterModalOpen}
        onClose={() => setFilterModalOpen(false)}
        onApplied={(cfg) => {
          setExploreFilter(cfg);
          notify('success', 'Updated Explore filters');
        }}
      />

      <ThreadModal
        rootNote={threadNote}
        profileCache={profileCacheRef.current}
        signer={signer}
        onClose={() => setThreadNote(null)}
        onSelectAuthor={(id) => void openIdentifier(id)}
        onPublishedReply={() => {
          if (threadNote) {
            setCountsMap((prev) => {
              const next = new Map(prev);
              const cur = next.get(threadNote.id) || {
                replies: 0,
                reposts: 0,
                likes: 0,
              };
              next.set(threadNote.id, { ...cur, replies: cur.replies + 1 });
              return next;
            });
          }
        }}
        onNotify={notify}
      />

      <ZapModal
        target={zapTarget}
        signer={signer}
        activeWallet={activeWallet}
        onClose={() => setZapTarget(null)}
        onCopy={copyToClipboard}
        onNotify={notify}
        onOpenWalletSettings={() => openSettingsSection('wallets-settings')}
      />

      {qrShareData && (
        <QrShareModal
          open={Boolean(qrShareData)}
          onClose={() => setQrShareData(null)}
          canonicalOrigin={DEFAULT_SEO_SETTINGS.canonicalOrigin}
          {...qrShareData}
          onCopy={copyToClipboard}
        />
      )}

      <QrScannerModal
        open={qrScanOpen}
        onClose={() => setQrScanOpen(false)}
        onScanned={(val) => {
          const trimmed = val.trim();
          const clean = trimmed.replace(/^https?:\/\/[^/]+\//i, '').replace(/^nostr:/i, '');
          if (/^bunker:\/\//i.test(clean)) {
            notify('info', 'Connecting to scanned bunker:// remote signer…');
            void ActiveSigner.fromBunkerUri(clean)
              .then((s) => {
                void handleAuthenticated(s);
                notify('success', 'Connected via NIP-46 remote signer');
              })
              .catch((e) => {
                notify('error', e instanceof Error ? e.message : 'NIP-46 bunker connection failed');
              });
            return;
          }
          setSearchInput(clean);
          void openIdentifier(clean);
        }}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
