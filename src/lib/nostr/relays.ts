import {
  classifyIdentifier,
  getActiveDnsServers,
  getResolverSettings,
} from '../identity/resolver.ts';
import { verifyNostrEvent, type ActiveSigner } from './crypto.ts';
import {
  eventStore,
  isWalletRelayUrl,
  normalizeRelayUrl,
  parseNip65Tags,
} from './eventStore.ts';
import {
  applyNip66Events,
  loadNip66Enabled,
  loadPersonalRelayConfig,
  saveNip66Enabled,
  savePersonalRelayConfig,
} from './nip66.ts';
import { isNativeAndroid, nativeApiFetch } from '../native/androidBridge.ts';
import type {
  DnssecStatus,
  Nip11Info,
  NostrEvent,
  PersonalRelayConfig,
  ProfileMetadata,
  PublishResult,
  RelayConfig,
  RelayRole,
  RelayRuntimeState,
} from '../types.ts';

export const DEFAULT_RELAYS: RelayConfig[] = [
  { url: 'wss://relay.damus.io', read: true, write: true },
  { url: 'wss://nos.lol', read: true, write: true },
  { url: 'wss://relay.primal.net', read: true, write: true },
  { url: 'wss://nostr.wine', read: true, write: true },
  { url: 'wss://nostr.mom', read: true, write: true },
  { url: 'wss://offchain.pub', read: true, write: true },
  { url: 'wss://relay.snort.social', read: true, write: true },
  { url: 'wss://purplepag.es', read: true, write: false },
];

export const INDEXER_RELAYS: string[] = [
  'wss://purplepag.es',
  'wss://indexer.coracle.social',
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
];

export const RELIABLE_NOTE_RELAYS: string[] = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://nostr.wine',
  'wss://nostr.mom',
  'wss://offchain.pub',
  'wss://eden.nostr.land',
  'wss://relay.primal.net',
  'wss://relay.snort.social',
];

const DEAD_RELAY_URLS = new Set([
  'wss://relay.nostr.bg',
  'wss://relay.nostr.band',
]);

export const RELAYS_STORAGE_KEY = 'cosanostr-relays';
export const EVENT_CACHE_KEY = 'cosanostr-event-cache';
const EVENT_CACHE_MAX = 200;

// Client-side rate limiting & connection budget constants
const DEFAULT_REQS_PER_SEC = 6;
const DEFAULT_BURST_TOKENS = 8;
const DEFAULT_MAX_SUBS_PER_RELAY = 12;
const MAX_CONCURRENT_LOGICAL_SUBS = 20;
const MAX_TOTAL_SOCKETS = 24;
const DYNAMIC_IDLE_DISCONNECT_MS = 45_000;
const NIP11_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const AUTHOR_HYDRATE_TTL_MS = 5 * 60 * 1000;
const NOTE_COUNTS_TTL_MS = 45 * 1000;
const NIP66_SYNC_TTL_MS = 15 * 60 * 1000;

const INDEXER_HOST_HINTS = new Set([
  'purplepag.es',
  'indexer.coracle.social',
  'user.kindpag.es',
]);
const METADATA_ONLY_KINDS = new Set([0, 3, 10002, 10050, 30166]);

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  '#e'?: string[];
  '#p'?: string[];
  '#q'?: string[];
  '#t'?: string[];
  '#d'?: string[];
  '#n'?: string[];
  since?: number;
  until?: number;
  limit?: number;
}

export type QueryPriority = 'high' | 'normal' | 'low';

export interface SubscribeOptions {
  relays?: string[];
  persistent?: boolean;
  priority?: QueryPriority;
  skipStore?: boolean;
  onRelayDone?: (relayUrl: string, reason: 'eose' | 'closed', message?: string) => void;
}

export interface RelayQueryOptions {
  timeoutMs?: number;
  earlyCount?: number;
  relays?: string[];
  priority?: QueryPriority;
  skipStore?: boolean;
  forceConnect?: boolean;
}

export interface OutboxQueryOptions {
  authors: string[];
  kinds?: number[];
  limitPerRelay?: number;
  since?: number;
  until?: number;
  timeoutMs?: number;
  discoverNip65?: boolean;
  extraRelays?: string[];
  onEvent?: (ev: NostrEvent) => void;
}

export interface ProfileBundleResult {
  metaEvent: NostrEvent | null;
  contactEvent: NostrEvent | null;
  nip65Event: NostrEvent | null;
  noteEvents: NostrEvent[];
  usedRelays: string[];
}

export interface NoteCounts {
  replies: number;
  reposts: number;
  likes: number;
  zaps: number;
}

interface ActiveSubscription {
  id: string;
  filters: NostrFilter[];
  targetRelays: Set<string>;
  persistent: boolean;
  priority: QueryPriority;
  skipStore?: boolean;
  createdAt: number;
  onEvent: (ev: NostrEvent, relayUrl: string) => void;
  onEose?: (relayUrl: string) => void;
  onRelayDone?: (relayUrl: string, reason: 'eose' | 'closed', message?: string) => void;
}

interface QueuedReq {
  subId: string;
  filters: NostrFilter[];
  priority: QueryPriority;
  enqueuedAt: number;
}

interface RelaySchedulerState {
  tokens: number;
  maxTokens: number;
  refillPerSec: number;
  lastRefillAt: number;
  activeSubIds: Set<string>;
  maxConcurrentSubs: number;
  queue: QueuedReq[];
  rateLimitedUntil: number;
  rateLimitHits: number;
  lastActivityAt: number;
  authChallenge: string | null;
  authSentForChallenge: string | null;
}

type StatusListener = (states: RelayRuntimeState[]) => void;

export function loadStoredRelays(): RelayConfig[] {
  try {
    if (typeof localStorage === 'undefined') return [...DEFAULT_RELAYS];
    const raw = localStorage.getItem(RELAYS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_RELAYS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.length) return [...DEFAULT_RELAYS];

    const out: RelayConfig[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && /^wss?:\/\//i.test(item.trim())) {
        const clean = normalizeRelayUrl(item);
        if (clean && !DEAD_RELAY_URLS.has(clean) && !seen.has(clean)) {
          seen.add(clean);
          out.push({ url: clean, read: true, write: true });
        }
      } else if (
        item &&
        typeof item === 'object' &&
        typeof item.url === 'string' &&
        /^wss?:\/\//i.test(item.url.trim())
      ) {
        const clean = normalizeRelayUrl(item.url);
        if (clean && !DEAD_RELAY_URLS.has(clean) && !seen.has(clean)) {
          seen.add(clean);
          out.push({
            url: clean,
            read: item.read !== false,
            write: item.write !== false,
          });
        }
      }
    }
    if (!out.length) return [...DEFAULT_RELAYS];
    // Migrate legacy stored lists that had dead relays so proven defaults are included
    const hasDamus = out.some((r) => r.url === 'wss://relay.damus.io');
    const hasNos = out.some((r) => r.url === 'wss://nos.lol');
    if (!hasDamus) out.unshift({ url: 'wss://relay.damus.io', read: true, write: true });
    if (!hasNos) out.push({ url: 'wss://nos.lol', read: true, write: true });
    return out;
  } catch {
    return [...DEFAULT_RELAYS];
  }
}

export function saveStoredRelays(relays: RelayConfig[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(RELAYS_STORAGE_KEY, JSON.stringify(relays));
  } catch {
    // ignore
  }
}

export function parseNip65Relays(event: NostrEvent): RelayConfig[] {
  return parseNip65Tags(event);
}

export function getCachedEvents(key: string): NostrEvent[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const c = JSON.parse(localStorage.getItem(EVENT_CACHE_KEY) || '{}') || {};
    const list = Array.isArray(c[key]) ? c[key] : [];
    return list.filter((ev: unknown) => verifyNostrEvent(ev));
  } catch {
    return [];
  }
}

export function cacheEvents(key: string, events: NostrEvent[]): void {
  if (!key || !events.length || typeof localStorage === 'undefined') return;
  try {
    const c = JSON.parse(localStorage.getItem(EVENT_CACHE_KEY) || '{}') || {};
    const existing: NostrEvent[] = Array.isArray(c[key]) ? c[key] : [];
    const byId = new Map<string, NostrEvent>();
    for (const ev of existing) if (ev?.id) byId.set(ev.id, ev);
    for (const ev of events) if (ev?.id) byId.set(ev.id, ev);
    c[key] = Array.from(byId.values())
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
      .slice(0, EVENT_CACHE_MAX);
    localStorage.setItem(EVENT_CACHE_KEY, JSON.stringify(c));
  } catch {
    // ignore quota errors
  }
}

export function isRateLimitReason(message: string): boolean {
  return /rate[- _]?limit|too many|slow down|throttl|cooldown|max.*sub|concurrent.*req|exceeded|quota/i.test(
    message
  );
}

export function isAuthRequiredReason(message: string): boolean {
  return /auth[- ]?required|restricted|must authenticate|please auth/i.test(message);
}

function isIndexerRelayUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return INDEXER_HOST_HINTS.has(host);
  } catch {
    return false;
  }
}

function filtersOnlyMetadata(filters: NostrFilter[]): boolean {
  if (!filters.length) return false;
  return filters.every(
    (f) => Array.isArray(f.kinds) && f.kinds.length > 0 && f.kinds.every((k) => METADATA_ONLY_KINDS.has(k))
  );
}

function shouldProxyRelayViaCustomDns(url: string): boolean {
  const settings = getResolverSettings();
  if (settings.useCustomDnsForRelays || settings.dnssecEnabled) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    const kind = classifyIdentifier(host).kind;
    if (kind === 'hns_tld' || kind === 'hns_sld' || kind === 'ens') return true;
  } catch {
    // ignore
  }
  return false;
}

const WS_CONNECTING = typeof WebSocket !== 'undefined' ? WebSocket.CONNECTING : 0;
const WS_OPEN = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
const WS_CLOSING = typeof WebSocket !== 'undefined' ? WebSocket.CLOSING : 2;
const WS_CLOSED = typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3;

interface NativeBridgeSocket {
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

const nativeWsRegistry = new Map<string, NativeBridgeSocket>();

if (typeof window !== 'undefined') {
  window.__cosanostrNativeWsEvent = (wsId, eventType, payload) => {
    const sock = nativeWsRegistry.get(wsId);
    if (!sock) return;
    if (eventType === 'open') {
      sock.readyState = WS_OPEN;
      sock.onopen?.(new Event('open'));
    } else if (eventType === 'message') {
      sock.onmessage?.(new MessageEvent('message', { data: payload }));
    } else if (eventType === 'error') {
      sock.onerror?.(new Event('error'));
    } else if (eventType === 'close') {
      nativeWsRegistry.delete(wsId);
      sock.readyState = WS_CLOSED;
      sock.onclose?.({ reason: payload || '' } as CloseEvent);
    }
  };
}

export function createAndroidBridgeWebSocket(
  url: string,
  resolvedIp = '',
  hostHeader = ''
): WebSocket {
  const wsId = 'nws-' + Math.random().toString(36).slice(2, 12);
  const bridge = window.CosanostrAndroid;
  const sock: NativeBridgeSocket = {
    readyState: WS_CONNECTING,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data: string) => {
      if (sock.readyState !== WS_OPEN || !bridge) return;
      bridge.sendNativeWebSocket(wsId, data);
    },
    close: (code = 1000, reason = 'Normal closure') => {
      if (sock.readyState === WS_CLOSED || sock.readyState === WS_CLOSING) return;
      sock.readyState = WS_CLOSING;
      bridge?.closeNativeWebSocket(wsId, code, reason);
      nativeWsRegistry.delete(wsId);
      sock.readyState = WS_CLOSED;
    },
  };
  nativeWsRegistry.set(wsId, sock);
  queueMicrotask(() => {
    try {
      if (!bridge) {
        sock.readyState = WS_CLOSED;
        nativeWsRegistry.delete(wsId);
        sock.onclose?.({ reason: 'Android bridge unavailable' } as CloseEvent);
        return;
      }
      bridge.openNativeWebSocket(wsId, url, resolvedIp, hostHeader);
    } catch (err) {
      sock.readyState = WS_CLOSED;
      nativeWsRegistry.delete(wsId);
      sock.onerror?.(new Event('error'));
      sock.onclose?.({
        reason: err instanceof Error ? err.message : 'Native WebSocket open failed',
      } as CloseEvent);
    }
  });
  return sock as unknown as WebSocket;
}

function canonicalQueryKey(relays: string[], filters: NostrFilter[]): string {
  const r = [...relays].sort().join(',');
  return `${r}::${JSON.stringify(filters)}`;
}

function priorityWeight(p: QueryPriority): number {
  if (p === 'high') return 3;
  if (p === 'normal') return 2;
  return 1;
}

export class RelayPoolManager {
  private configs: RelayConfig[] = [];
  private dynamicRelays = new Map<string, { role: RelayRole; lastUsedAt: number }>();
  private personalRelay: PersonalRelayConfig = loadPersonalRelayConfig();
  private nip66Enabled = loadNip66Enabled();
  private lastNip66SyncAt = 0;

  private states = new Map<string, RelayRuntimeState>();
  private sockets = new Map<string, WebSocket>();
  private connectPromises = new Map<string, Promise<boolean>>();
  private schedulers = new Map<string, RelaySchedulerState>();
  private subscriptions = new Map<string, ActiveSubscription>();
  private pendingOk = new Map<
    string,
    Array<(url: string, ok: boolean, message: string) => void>
  >();
  private statusListeners = new Set<StatusListener>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;

  private nip11InFlight = new Map<string, Promise<Nip11Info | null>>();
  private inFlightQueries = new Map<string, Promise<NostrEvent[]>>();
  private nip65CheckedAt = new Map<string, number>();

  // Debounced hydration buffers
  private authorHydrateQueue = new Set<string>();
  private authorHydrateTimer: ReturnType<typeof setTimeout> | null = null;
  private authorHydrateWaiters: Array<(metaMap: Map<string, ProfileMetadata>) => void> = [];
  private authorCheckedAt = new Map<string, number>();

  private countsHydrateQueue = new Set<string>();
  private countsHydrateTimer: ReturnType<typeof setTimeout> | null = null;
  private countsHydrateWaiters: Array<(counts: Record<string, NoteCounts>) => void> = [];
  private countsCache = new Map<string, { counts: NoteCounts; updatedAt: number }>();

  // Optional NIP-42 AUTH signer
  private authSigner: ActiveSigner | null = null;
  private allowExternalAuth = false;
  private disposed = false;

  constructor(initialRelays?: RelayConfig[]) {
    this.configs = (initialRelays ? [...initialRelays] : loadStoredRelays()).map((c) => ({
      ...c,
      url: normalizeRelayUrl(c.url) || c.url,
    }));
    this.syncStateMap();
  }

  private getOrCreateScheduler(url: string): RelaySchedulerState {
    const clean = normalizeRelayUrl(url) || url;
    let sched = this.schedulers.get(clean);
    if (!sched) {
      const persisted = eventStore.getRelayStatsSync(clean);
      const nip11MaxSubs = persisted?.nip11?.limitation?.max_subscriptions;
      const capSubs =
        typeof nip11MaxSubs === 'number' && nip11MaxSubs > 2
          ? Math.min(DEFAULT_MAX_SUBS_PER_RELAY, Math.max(2, nip11MaxSubs - 2))
          : DEFAULT_MAX_SUBS_PER_RELAY;

      sched = {
        tokens: DEFAULT_BURST_TOKENS,
        maxTokens: DEFAULT_BURST_TOKENS,
        refillPerSec: DEFAULT_REQS_PER_SEC,
        lastRefillAt: Date.now(),
        activeSubIds: new Set(),
        maxConcurrentSubs: capSubs,
        queue: [],
        rateLimitedUntil: persisted?.backoffUntil || 0,
        rateLimitHits: persisted?.rateLimitHits || 0,
        lastActivityAt: Date.now(),
        authChallenge: null,
        authSentForChallenge: null,
      };
      this.schedulers.set(clean, sched);
    }
    return sched;
  }

  private determineRole(url: string): RelayRole {
    const clean = normalizeRelayUrl(url) || url;
    if (
      this.personalRelay.enabled &&
      normalizeRelayUrl(this.personalRelay.url) === clean
    ) {
      return 'personal';
    }
    if (this.configs.some((c) => c.url === clean)) {
      return isIndexerRelayUrl(clean) ? 'indexer' : 'home';
    }
    return this.dynamicRelays.get(clean)?.role || (isIndexerRelayUrl(clean) ? 'indexer' : 'outbox');
  }

  private isManagedUrl(url: string): boolean {
    const clean = normalizeRelayUrl(url) || url;
    if (this.configs.some((c) => c.url === clean)) return true;
    if (
      this.personalRelay.enabled &&
      normalizeRelayUrl(this.personalRelay.url) === clean
    ) {
      return true;
    }
    return this.dynamicRelays.has(clean);
  }

  private getAllConfiguredUrls(): RelayConfig[] {
    const map = new Map<string, RelayConfig>();
    if (this.personalRelay.enabled) {
      const pUrl = normalizeRelayUrl(this.personalRelay.url);
      if (pUrl) {
        map.set(pUrl, { url: pUrl, read: true, write: true });
      }
    }
    for (const c of this.configs) {
      map.set(c.url, { ...c });
    }
    for (const [dUrl] of this.dynamicRelays.entries()) {
      if (!map.has(dUrl)) {
        map.set(dUrl, { url: dUrl, read: true, write: true });
      }
    }
    return Array.from(map.values());
  }

  private syncStateMap(): void {
    const allConfigs = this.getAllConfiguredUrls();
    const urls = new Set(allConfigs.map((c) => c.url));

    for (const existingUrl of Array.from(this.states.keys())) {
      if (!urls.has(existingUrl)) {
        this.disconnectRelay(existingUrl);
        this.states.delete(existingUrl);
        this.schedulers.delete(existingUrl);
      }
    }

    for (const cfg of allConfigs) {
      const sched = this.getOrCreateScheduler(cfg.url);
      const persisted = eventStore.getRelayStatsSync(cfg.url);
      const role = this.determineRole(cfg.url);
      const prev = this.states.get(cfg.url);
      if (prev) {
        prev.read = cfg.read;
        prev.write = cfg.write;
        prev.role = role;
        prev.activeSubs = sched.activeSubIds.size;
        prev.queuedReqs = sched.queue.length;
        prev.rateLimitedUntil = sched.rateLimitedUntil;
        prev.rateLimitHits = sched.rateLimitHits;
        prev.maxSubs = sched.maxConcurrentSubs;
        prev.reqsPerSec = sched.refillPerSec;
        prev.nip11 = prev.nip11 || persisted?.nip11;
        prev.nip66Status = persisted?.nip66Status;
        prev.score = eventStore.scoreRelay(cfg.url);
      } else {
        this.states.set(cfg.url, {
          ...cfg,
          status: 'offline',
          latencyMs: persisted?.avgLatencyMs ?? null,
          eventsReceived: 0,
          lastError: null,
          failureCount: 0,
          nextRetryAt: 0,
          role,
          activeSubs: sched.activeSubIds.size,
          queuedReqs: sched.queue.length,
          rateLimitedUntil: sched.rateLimitedUntil,
          rateLimitHits: sched.rateLimitHits,
          maxSubs: sched.maxConcurrentSubs,
          reqsPerSec: sched.refillPerSec,
          nip11: persisted?.nip11,
          authRequired: Boolean(persisted?.nip11?.limitation?.auth_required),
          authAuthenticated: false,
          score: eventStore.scoreRelay(cfg.url),
          nip66Status: persisted?.nip66Status,
        });
      }
    }
    this.emitStatus();
  }

  private refreshRuntimeMetrics(url: string): void {
    const clean = normalizeRelayUrl(url) || url;
    const state = this.states.get(clean);
    const sched = this.schedulers.get(clean);
    if (!state || !sched) return;
    const persisted = eventStore.getRelayStatsSync(clean);
    state.activeSubs = sched.activeSubIds.size;
    state.queuedReqs = sched.queue.length;
    state.rateLimitedUntil = sched.rateLimitedUntil;
    state.rateLimitHits = sched.rateLimitHits;
    state.maxSubs = sched.maxConcurrentSubs;
    state.reqsPerSec = sched.refillPerSec;
    state.role = this.determineRole(clean);
    state.nip11 = state.nip11 || persisted?.nip11;
    state.nip66Status = persisted?.nip66Status;
    state.score = eventStore.scoreRelay(clean);
  }

  onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.getStates());
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatus(): void {
    for (const url of this.states.keys()) {
      this.refreshRuntimeMetrics(url);
    }
    const snapshot = this.getStates();
    this.statusListeners.forEach((fn) => fn(snapshot));
  }

  getStates(): RelayRuntimeState[] {
    const ordered: RelayRuntimeState[] = [];
    const seen = new Set<string>();
    const pUrl = this.personalRelay.enabled ? normalizeRelayUrl(this.personalRelay.url) : '';
    if (pUrl && this.states.has(pUrl)) {
      ordered.push({ ...this.states.get(pUrl)! });
      seen.add(pUrl);
    }
    for (const cfg of this.configs) {
      const st = this.states.get(cfg.url);
      if (st && !seen.has(cfg.url)) {
        ordered.push({ ...st });
        seen.add(cfg.url);
      }
    }
    for (const [url, st] of this.states.entries()) {
      if (!seen.has(url)) {
        ordered.push({ ...st });
      }
    }
    return ordered;
  }

  getConfigs(): RelayConfig[] {
    return this.configs.map((c) => ({ ...c }));
  }

  setConfigs(next: RelayConfig[]): void {
    const seen = new Set<string>();
    const cleaned: RelayConfig[] = [];
    for (const r of next) {
      const url = normalizeRelayUrl(r.url) || r.url.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      cleaned.push({ url, read: r.read, write: r.write });
      this.dynamicRelays.delete(url);
    }
    this.configs = cleaned;
    saveStoredRelays(this.configs);
    this.syncStateMap();
    void this.connectAll();
  }

  getPersonalRelay(): PersonalRelayConfig {
    return { ...this.personalRelay };
  }

  setPersonalRelay(cfg: PersonalRelayConfig): void {
    const normalizedUrl = normalizeRelayUrl(cfg.url) || cfg.url.trim();
    this.personalRelay = {
      enabled: Boolean(cfg.enabled) && Boolean(normalizedUrl),
      url: normalizedUrl || 'ws://127.0.0.1:4869',
      preferFirst: cfg.preferFirst !== false,
    };
    savePersonalRelayConfig(this.personalRelay);
    this.syncStateMap();
    if (this.personalRelay.enabled && this.personalRelay.url) {
      void this.connectRelay(this.personalRelay.url);
    }
  }

  getNip66Enabled(): boolean {
    return this.nip66Enabled;
  }

  setNip66Enabled(enabled: boolean): void {
    this.nip66Enabled = enabled;
    saveNip66Enabled(enabled);
    if (enabled && typeof WebSocket !== 'undefined') {
      void this.syncNip66Monitors(true);
    }
  }

  getHealthyNip66Relays(): Array<{ url: string; rttMs: number | null; updatedAt?: number }> {
    return eventStore
      .getAllRelayStats()
      .filter((r) => r.nip66Status === 'healthy')
      .map((r) => ({
        url: r.url,
        rttMs: r.nip66RttMs ?? r.avgLatencyMs ?? null,
        updatedAt: r.nip66UpdatedAt,
      }))
      .sort((a, b) => (a.rttMs ?? 99999) - (b.rttMs ?? 99999) || a.url.localeCompare(b.url));
  }

  async clearPersonalCachingRelay(opts: { resetPersonalUrl?: boolean } = {}): Promise<void> {
    await eventStore.clearAll();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(EVENT_CACHE_KEY);
      }
    } catch {
      // ignore
    }
    this.countsCache.clear();
    this.authorCheckedAt.clear();
    this.nip65CheckedAt.clear();
    this.lastNip66SyncAt = 0;

    if (opts.resetPersonalUrl) {
      const def = { enabled: false, url: 'ws://127.0.0.1:4869', preferFirst: true };
      this.setPersonalRelay(def);
    } else if (this.personalRelay.enabled && this.personalRelay.url) {
      const clean = normalizeRelayUrl(this.personalRelay.url) || this.personalRelay.url;
      this.disconnectRelay(clean);
      void this.connectRelay(clean);
    }
    this.emitStatus();
  }

  setAuthSigner(signer: ActiveSigner | null, allowExternal = false): void {
    this.authSigner = signer;
    this.allowExternalAuth = allowExternal;
    // If any relay already sent an AUTH challenge while signed out, authenticate now if permitted
    if (signer && (signer.method === 'local' || allowExternal)) {
      for (const [url, sched] of this.schedulers.entries()) {
        if (sched.authChallenge && sched.authSentForChallenge !== sched.authChallenge) {
          void this.respondToAuthChallenge(url, sched.authChallenge);
        }
      }
    }
  }

  clearRateLimitBackoff(targetUrl?: string): void {
    if (targetUrl) {
      const clean = normalizeRelayUrl(targetUrl) || targetUrl;
      const sched = this.schedulers.get(clean);
      if (sched) {
        sched.rateLimitedUntil = 0;
        sched.rateLimitHits = 0;
        sched.refillPerSec = DEFAULT_REQS_PER_SEC;
        sched.tokens = sched.maxTokens;
      }
      const st = this.states.get(clean);
      if (st) {
        st.nextRetryAt = 0;
        st.lastError = null;
      }
      eventStore.updateRelayStats(clean, (rec) => {
        rec.backoffUntil = 0;
      });
    } else {
      for (const clean of this.schedulers.keys()) {
        this.clearRateLimitBackoff(clean);
      }
    }
    this.emitStatus();
    this.drainQueues();
  }

  reconnectAllWithSettings(): Promise<number> {
    for (const url of Array.from(this.sockets.keys())) {
      this.disconnectRelay(url);
    }
    for (const st of this.states.values()) {
      st.nextRetryAt = 0;
      st.failureCount = 0;
      st.lastError = null;
      st.dnssecStatus = undefined;
      st.resolvedIp = undefined;
      st.viaDnsProxy = false;
      st.daneActive = false;
    }
    this.emitStatus();
    return this.connectAll();
  }

  async connectAll(): Promise<number> {
    if (typeof WebSocket === 'undefined') return 0;
    const targets: string[] = [];
    if (this.personalRelay.enabled) {
      const p = normalizeRelayUrl(this.personalRelay.url);
      if (p) targets.push(p);
    }
    for (const cfg of this.configs) {
      targets.push(cfg.url);
    }

    const promises = targets.map((url) => this.connectRelay(url));
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((r) => setTimeout(r, 4000)),
    ]);

    if (this.nip66Enabled && Date.now() - this.lastNip66SyncAt > NIP66_SYNC_TTL_MS) {
      void this.syncNip66Monitors(false);
    }
    return this.getStates().filter((s) => s.status === 'online').length;
  }

  private ensureRelayRegistered(url: string, role: RelayRole = 'outbox'): string {
    const clean = normalizeRelayUrl(url);
    if (!clean) return '';
    if (this.configs.some((c) => c.url === clean)) return clean;
    if (
      this.personalRelay.enabled &&
      normalizeRelayUrl(this.personalRelay.url) === clean
    ) {
      return clean;
    }
    const existing = this.dynamicRelays.get(clean);
    if (existing) {
      existing.lastUsedAt = Date.now();
    } else {
      this.dynamicRelays.set(clean, { role, lastUsedAt: Date.now() });
      this.syncStateMap();
    }
    return clean;
  }

  private enforceSocketCap(neededUrl: string): void {
    const openCount = Array.from(this.sockets.values()).filter(
      (ws) => ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING
    ).length;
    if (openCount < MAX_TOTAL_SOCKETS) return;

    // Evict only truly idle dynamic outbox/indexer sockets (never active or queued ones)
    const dynamicCandidates = Array.from(this.dynamicRelays.entries())
      .filter(([u]) => u !== neededUrl && this.sockets.has(u))
      .map(([u, info]) => ({
        url: u,
        activeCount:
          (this.schedulers.get(u)?.activeSubIds.size || 0) +
          (this.schedulers.get(u)?.queue.length || 0),
        lastUsedAt: this.schedulers.get(u)?.lastActivityAt || info.lastUsedAt,
      }))
      .filter((c) => c.activeCount === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    if (dynamicCandidates.length > 0) {
      const victim = dynamicCandidates[0];
      this.disconnectRelay(victim.url);
      this.dynamicRelays.delete(victim.url);
      this.syncStateMap();
    }
  }

  private startBackgroundTimers(): void {
    if (this.disposed) return;
    if (!this.drainTimer && typeof setInterval !== 'undefined') {
      this.drainTimer = setInterval(() => {
        this.drainQueues();
      }, 120);
    }
    if (!this.idleSweepTimer && typeof setInterval !== 'undefined') {
      this.idleSweepTimer = setInterval(() => {
        this.sweepIdleDynamicRelays();
      }, 15_000);
    }
  }

  private stopDrainTimerIfEmpty(): void {
    const hasQueued = Array.from(this.schedulers.values()).some((s) => s.queue.length > 0);
    if (!hasQueued && this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private sweepIdleDynamicRelays(): void {
    const now = Date.now();
    let changed = false;
    for (const [url, info] of Array.from(this.dynamicRelays.entries())) {
      const sched = this.schedulers.get(url);
      const active = sched?.activeSubIds.size || 0;
      const queued = sched?.queue.length || 0;
      const last = Math.max(info.lastUsedAt, sched?.lastActivityAt || 0);
      if (active === 0 && queued === 0 && now - last > DYNAMIC_IDLE_DISCONNECT_MS) {
        this.disconnectRelay(url);
        this.dynamicRelays.delete(url);
        changed = true;
      }
    }
    if (changed) this.syncStateMap();
  }

  async connectRelay(rawUrl: string, force = false): Promise<boolean> {
    if (this.disposed || typeof WebSocket === 'undefined') return false;
    const url = normalizeRelayUrl(rawUrl) || rawUrl;
    if (!url || isWalletRelayUrl(url)) return false;

    const existing = this.sockets.get(url);
    if (existing && existing.readyState === WebSocket.OPEN) {
      return true;
    }
    const inflight = this.connectPromises.get(url);
    if (inflight) return inflight;

    const state = this.states.get(url);
    if (!state) return false;
    if (force) {
      state.nextRetryAt = 0;
      state.lastError = null;
      const sched = this.schedulers.get(url);
      if (sched) {
        sched.rateLimitedUntil = 0;
        sched.tokens = sched.maxTokens;
      }
    }
    if (!force && Date.now() < state.nextRetryAt) return false;
    if (
      !force &&
      this.nip66Enabled &&
      state.nip66Status === 'dead' &&
      !this.configs.some((c) => c.url === url)
    ) {
      return false;
    }

    this.enforceSocketCap(url);

    const pendingTimer = this.reconnectTimers.get(url);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.reconnectTimers.delete(url);
    }

    const promise = (async (): Promise<boolean> => {
      state.status = 'connecting';
      state.lastError = null;
      this.emitStatus();

      // Fetch NIP-11 lazily in the background without blocking connection
      void this.fetchNip11(url);

      const nativeAndroid = isNativeAndroid();
      const useProxy =
        typeof window !== 'undefined' &&
        (nativeAndroid || Boolean(window.location?.host)) &&
        shouldProxyRelayViaCustomDns(url);

      let connectUrl = url;
      let resolvedNativeIp = '';
      let resolvedNativeHost = '';
      if (useProxy) {
        const settings = getResolverSettings();
        const dnsList = getActiveDnsServers().map((d) => d.ip);
        try {
          const res = await nativeApiFetch('/api/relay/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url,
              dnsServers: dnsList,
              dnssec: settings.dnssecEnabled,
              allowLocal: settings.allowLocalDns,
            }),
          });
          const info = (await res.json()) as {
            valid?: boolean;
            host?: string;
            addresses?: string[];
            dnssecStatus?: DnssecStatus;
            tlsaRecords?: unknown[];
            error?: string;
          };
          state.dnssecStatus = info.dnssecStatus || 'unsigned';
          state.resolvedIp = info.addresses?.[0];
          state.viaDnsProxy = true;
          state.daneActive = Array.isArray(info.tlsaRecords) && info.tlsaRecords.length > 0;

          if (!res.ok || !info.valid) {
            state.status = 'offline';
            state.lastError = info.error || 'Relay DNS/DNSSEC resolution failed';
            this.flushFailedSubscriptionsForRelay(url, state.lastError);
            this.scheduleReconnect(url);
            this.emitStatus();
            return false;
          }
          if (settings.dnssecEnabled && info.dnssecStatus === 'failed') {
            state.status = 'offline';
            state.lastError = 'DNSSEC verification failed';
            this.flushFailedSubscriptionsForRelay(url, state.lastError);
            this.scheduleReconnect(url);
            this.emitStatus();
            return false;
          }

          if (nativeAndroid) {
            resolvedNativeIp = info.addresses?.[0] || '';
            resolvedNativeHost = info.host || '';
          } else {
            const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const qs = new URLSearchParams({
              url,
              dns: dnsList.join(','),
              dnssec: settings.dnssecEnabled ? '1' : '0',
              allowLocal: settings.allowLocalDns ? '1' : '0',
            });
            connectUrl = `${wsProto}//${window.location.host}/ws/relay?${qs.toString()}`;
          }
        } catch (e) {
          state.status = 'offline';
          state.lastError = e instanceof Error ? e.message : 'Relay DNS resolution error';
          this.flushFailedSubscriptionsForRelay(url, state.lastError);
          this.scheduleReconnect(url);
          this.emitStatus();
          return false;
        }
      } else {
        state.viaDnsProxy = false;
        state.dnssecStatus = undefined;
        state.resolvedIp = undefined;
        state.daneActive = false;
      }

      const startMs = Date.now();
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let ws: WebSocket;
        try {
          if (nativeAndroid && useProxy && resolvedNativeIp && window.CosanostrAndroid) {
            ws = createAndroidBridgeWebSocket(
              connectUrl,
              resolvedNativeIp,
              resolvedNativeHost
            );
          } else {
            ws = new WebSocket(connectUrl);
          }
        } catch (e) {
          state.status = 'offline';
          state.lastError = e instanceof Error ? e.message : 'WebSocket error';
          this.flushFailedSubscriptionsForRelay(url, state.lastError);
          this.scheduleReconnect(url);
          this.emitStatus();
          return resolve(false);
        }

        this.sockets.set(url, ws);

        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(connectTimeout);
          resolve(ok);
        };

        const connectTimeout = setTimeout(() => {
          if (ws.readyState === WebSocket.CONNECTING) {
            try {
              ws.close();
            } catch {
              // ignore
            }
            finish(false);
          }
        }, 4800);

        ws.onopen = () => {
          const latency = Date.now() - startMs;
          state.status = 'online';
          state.latencyMs = latency;
          state.failureCount = 0;
          state.nextRetryAt = 0;
          state.lastError = null;

          eventStore.updateRelayStats(url, (rec) => {
            rec.successCount += 1;
            rec.lastSeenAt = Date.now();
            rec.avgLatencyMs =
              rec.avgLatencyMs === null
                ? latency
                : Math.round(rec.avgLatencyMs * 0.7 + latency * 0.3);
          });

          const sched = this.getOrCreateScheduler(url);
          sched.lastActivityAt = Date.now();

          // Only replay persistent live subscriptions via the rate-limited queue
          if (state.read) {
            for (const sub of this.subscriptions.values()) {
              if (sub.persistent && sub.targetRelays.has(url)) {
                this.enqueueReq(url, sub.id, sub.filters, sub.priority);
              }
            }
          }
          this.drainQueues();
          this.emitStatus();
          finish(true);
        };

        ws.onmessage = (msgEvent) => {
          this.handleMessage(url, msgEvent.data);
        };

        ws.onerror = () => {
          if (!state.lastError) state.lastError = 'Connection error';
        };

        ws.onclose = (closeEv) => {
          if (this.sockets.get(url) === ws) {
            this.sockets.delete(url);
          }
          this.flushFailedSubscriptionsForRelay(url, closeEv.reason || 'Socket closed');
          const sched = this.schedulers.get(url);
          if (sched) {
            sched.authChallenge = null;
            sched.authSentForChallenge = null;
          }
          if (closeEv.reason && !state.lastError) {
            state.lastError = closeEv.reason;
          }
          state.status = 'offline';
          eventStore.updateRelayStats(url, (rec) => {
            rec.failureCount += 1;
          });
          if (this.configs.some((c) => c.url === url) || this.determineRole(url) === 'personal') {
            this.scheduleReconnect(url);
          }
          this.emitStatus();
          finish(false);
        };
      });
    })().finally(() => {
      this.connectPromises.delete(url);
    });

    this.connectPromises.set(url, promise);
    return promise;
  }

  private flushFailedSubscriptionsForRelay(url: string, reason: string): void {
    const clean = normalizeRelayUrl(url) || url;
    const sched = this.schedulers.get(clean);
    if (!sched) return;

    const failedIds = new Set<string>(sched.activeSubIds);
    const remainingQueue: QueuedReq[] = [];
    for (const q of sched.queue) {
      const sub = this.subscriptions.get(q.subId);
      if (sub && !sub.persistent) {
        failedIds.add(q.subId);
      } else {
        remainingQueue.push(q);
      }
    }
    sched.activeSubIds.clear();
    sched.queue = remainingQueue;

    for (const subId of failedIds) {
      const sub = this.subscriptions.get(subId);
      if (sub && !sub.persistent) {
        sub.onRelayDone?.(clean, 'closed', reason);
      }
    }
  }

  private disconnectRelay(url: string): void {
    const clean = normalizeRelayUrl(url) || url;
    const t = this.reconnectTimers.get(clean);
    if (t) {
      clearTimeout(t);
      this.reconnectTimers.delete(clean);
    }
    const sched = this.schedulers.get(clean);
    if (sched) {
      sched.activeSubIds.clear();
      sched.queue = [];
    }
    const ws = this.sockets.get(clean);
    if (ws) {
      this.sockets.delete(clean);
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.authorHydrateTimer) {
      clearTimeout(this.authorHydrateTimer);
      this.authorHydrateTimer = null;
    }
    if (this.countsHydrateTimer) {
      clearTimeout(this.countsHydrateTimer);
      this.countsHydrateTimer = null;
    }
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.subscriptions.clear();
    this.inFlightQueries.clear();
    this.pendingOk.clear();
    for (const url of Array.from(this.sockets.keys())) {
      this.disconnectRelay(url);
    }
    this.statusListeners.clear();
  }

  private scheduleReconnect(url: string): void {
    if (this.disposed) return;
    const clean = normalizeRelayUrl(url) || url;
    const state = this.states.get(clean);
    if (!state) return;
    if (!this.isManagedUrl(clean)) return;
    state.failureCount = Math.min(state.failureCount + 1, 6);
    const delayMs = Math.min(45000, 1500 * Math.pow(2, state.failureCount - 1));
    state.nextRetryAt = Date.now() + delayMs;
    if (this.reconnectTimers.has(clean)) return;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(clean);
      void this.connectRelay(clean);
    }, delayMs + 50);
    this.reconnectTimers.set(clean, timer);
  }

  async fetchNip11(rawUrl: string): Promise<Nip11Info | null> {
    const url = normalizeRelayUrl(rawUrl) || rawUrl;
    if (!url) return null;

    const cached = eventStore.getRelayStatsSync(url)?.nip11;
    if (cached?.fetchedAt && Date.now() - cached.fetchedAt < NIP11_CACHE_TTL_MS) {
      return cached;
    }

    const existing = this.nip11InFlight.get(url);
    if (existing) return existing;

    const promise = (async (): Promise<Nip11Info | null> => {
      try {
        const parsed = new URL(url);
        const httpUrl = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}${parsed.pathname || '/'}`;
        let rawDoc: unknown = null;

        const useServerProxy =
          typeof window !== 'undefined' &&
          (isNativeAndroid() || Boolean(window.location?.host)) &&
          shouldProxyRelayViaCustomDns(url);

        if (!useServerProxy && typeof fetch !== 'undefined') {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 3500);
            const res = await fetch(httpUrl, {
              headers: { Accept: 'application/nostr+json' },
              signal: ctrl.signal,
            });
            clearTimeout(t);
            if (res.ok) {
              rawDoc = await res.json();
            }
          } catch {
            rawDoc = null;
          }
        }

        if (!rawDoc && typeof window !== 'undefined' && (isNativeAndroid() || window.location?.host)) {
          try {
            const settings = getResolverSettings();
            const dnsList = getActiveDnsServers().map((d) => d.ip);
            const res = await nativeApiFetch('/api/relay/nip11', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                url,
                dnsServers: dnsList,
                allowLocal: settings.allowLocalDns,
              }),
            });
            if (res.ok) {
              const json = (await res.json()) as { ok?: boolean; nip11?: unknown };
              if (json.ok && json.nip11) rawDoc = json.nip11;
            }
          } catch {
            rawDoc = null;
          }
        }

        if (!rawDoc || typeof rawDoc !== 'object') return null;
        const doc = rawDoc as Record<string, unknown>;
        const limRaw =
          doc.limitation && typeof doc.limitation === 'object'
            ? (doc.limitation as Record<string, unknown>)
            : undefined;

        const info: Nip11Info = {
          name: typeof doc.name === 'string' ? doc.name : undefined,
          description: typeof doc.description === 'string' ? doc.description : undefined,
          pubkey: typeof doc.pubkey === 'string' ? doc.pubkey : undefined,
          contact: typeof doc.contact === 'string' ? doc.contact : undefined,
          supported_nips: Array.isArray(doc.supported_nips)
            ? doc.supported_nips.filter((n): n is number => typeof n === 'number')
            : undefined,
          software: typeof doc.software === 'string' ? doc.software : undefined,
          version: typeof doc.version === 'string' ? doc.version : undefined,
          limitation: limRaw
            ? {
                max_message_length:
                  typeof limRaw.max_message_length === 'number'
                    ? limRaw.max_message_length
                    : undefined,
                max_subscriptions:
                  typeof limRaw.max_subscriptions === 'number'
                    ? limRaw.max_subscriptions
                    : undefined,
                max_filters:
                  typeof limRaw.max_filters === 'number' ? limRaw.max_filters : undefined,
                max_limit:
                  typeof limRaw.max_limit === 'number' ? limRaw.max_limit : undefined,
                max_subid_length:
                  typeof limRaw.max_subid_length === 'number'
                    ? limRaw.max_subid_length
                    : undefined,
                auth_required: Boolean(limRaw.auth_required),
                payment_required: Boolean(limRaw.payment_required),
                min_pow_difficulty:
                  typeof limRaw.min_pow_difficulty === 'number'
                    ? limRaw.min_pow_difficulty
                    : undefined,
                restricted_writes: Boolean(limRaw.restricted_writes),
              }
            : undefined,
          fetchedAt: Date.now(),
        };

        this.applyNip11Info(url, info);
        return info;
      } catch {
        return null;
      } finally {
        this.nip11InFlight.delete(url);
      }
    })();

    this.nip11InFlight.set(url, promise);
    return promise;
  }

  applyNip11Info(rawUrl: string, info: Nip11Info): void {
    const url = normalizeRelayUrl(rawUrl) || rawUrl;
    eventStore.updateRelayStats(url, (rec) => {
      rec.nip11 = info;
    });
    const sched = this.getOrCreateScheduler(url);
    if (typeof info.limitation?.max_subscriptions === 'number' && info.limitation.max_subscriptions > 2) {
      sched.maxConcurrentSubs = Math.min(
        DEFAULT_MAX_SUBS_PER_RELAY,
        Math.max(2, info.limitation.max_subscriptions - 2)
      );
    }
    const state = this.states.get(url);
    if (state) {
      state.nip11 = info;
      state.authRequired = Boolean(info.limitation?.auth_required);
      this.refreshRuntimeMetrics(url);
      this.emitStatus();
    }
  }

  private recordRateLimit(url: string, reason: string): void {
    const clean = normalizeRelayUrl(url) || url;
    const sched = this.getOrCreateScheduler(clean);
    sched.rateLimitHits += 1;
    // Exponential backoff: 5s -> 15s -> 45s -> 120s
    const exp = Math.min(sched.rateLimitHits - 1, 3);
    const cooldownMs = Math.min(120_000, 5000 * Math.pow(3, exp));
    sched.rateLimitedUntil = Date.now() + cooldownMs;
    sched.tokens = 0;
    sched.refillPerSec = Math.max(2, Math.floor(sched.refillPerSec * 0.7));
    sched.maxConcurrentSubs = Math.max(4, sched.maxConcurrentSubs - 2);

    const state = this.states.get(clean);
    if (state) {
      state.lastError = `Rate-limited (${Math.round(cooldownMs / 1000)}s): ${reason.slice(0, 80)}`;
    }
    eventStore.updateRelayStats(clean, (rec) => {
      rec.rateLimitHits += 1;
      rec.backoffUntil = sched.rateLimitedUntil;
    });
    this.emitStatus();
  }

  private async respondToAuthChallenge(url: string, challenge: string): Promise<void> {
    const clean = normalizeRelayUrl(url) || url;
    const sched = this.getOrCreateScheduler(clean);
    if (!this.authSigner) return;
    if (this.authSigner.method !== 'local' && !this.allowExternalAuth) return;
    if (sched.authSentForChallenge === challenge) return;

    sched.authSentForChallenge = challenge;
    try {
      const authEvent = await this.authSigner.signEvent({
        kind: 22242,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['relay', clean],
          ['challenge', challenge],
        ],
        content: '',
      });
      const ws = this.sockets.get(clean);
      if (!ws || ws.readyState !== WS_OPEN) return;

      const callbacks = this.pendingOk.get(authEvent.id) || [];
      callbacks.push((_rUrl, ok, msg) => {
        const st = this.states.get(clean);
        if (st) {
          st.authAuthenticated = ok;
          if (!ok && msg) st.lastError = `AUTH rejected: ${msg}`;
          this.emitStatus();
        }
        if (ok) {
          this.drainQueues();
        }
      });
      this.pendingOk.set(authEvent.id, callbacks);
      ws.send(JSON.stringify(['AUTH', authEvent]));
    } catch {
      // ignore failed auth signing
    }
  }

  private handleMessage(rawUrl: string, raw: unknown): void {
    if (typeof raw !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || parsed.length < 2) return;

    const url = normalizeRelayUrl(rawUrl) || rawUrl;
    const type = parsed[0];

    if (type === 'EVENT' && parsed.length >= 3) {
      const subId = String(parsed[1]);
      const ev = parsed[2];
      if (!verifyNostrEvent(ev)) {
        return;
      }

      const sub = this.subscriptions.get(subId);
      if (!sub?.skipStore) {
        eventStore.putEvent(ev, url, true);
      }

      const st = this.states.get(url);
      if (st) st.eventsReceived += 1;

      const sched = this.schedulers.get(url);
      if (sched) sched.lastActivityAt = Date.now();

      if (sub) {
        sub.onEvent(ev, url);
      }
    } else if (type === 'EOSE') {
      const subId = String(parsed[1]);
      const sub = this.subscriptions.get(subId);
      if (sub && !sub.persistent) {
        this.closeSubOnRelay(url, subId);
        this.drainQueues();
      }
      if (sub?.onEose) sub.onEose(url);
      if (sub?.onRelayDone) sub.onRelayDone(url, 'eose');
    } else if (type === 'CLOSED') {
      const subId = String(parsed[1]);
      const reason = String(parsed[2] || '');
      const sched = this.schedulers.get(url);
      if (sched) {
        sched.activeSubIds.delete(subId);
      }
      eventStore.updateRelayStats(url, (rec) => {
        rec.closedCount += 1;
      });
      if (isRateLimitReason(reason)) {
        this.recordRateLimit(url, reason);
      } else if (isAuthRequiredReason(reason)) {
        const st = this.states.get(url);
        if (st) st.authRequired = true;
        if (sched?.authChallenge) {
          void this.respondToAuthChallenge(url, sched.authChallenge);
        }
      } else if (reason) {
        const st = this.states.get(url);
        if (st) st.lastError = reason.slice(0, 100);
      }
      const sub = this.subscriptions.get(subId);
      if (sub?.onRelayDone) sub.onRelayDone(url, 'closed', reason);
      this.drainQueues();
      this.emitStatus();
    } else if (type === 'NOTICE') {
      const msg = String(parsed[1] || '');
      if (isRateLimitReason(msg)) {
        this.recordRateLimit(url, msg);
      } else if (msg) {
        const st = this.states.get(url);
        if (st) st.lastError = msg.slice(0, 100);
      }
    } else if (type === 'AUTH') {
      const challenge = String(parsed[1] || '');
      if (challenge) {
        const sched = this.getOrCreateScheduler(url);
        sched.authChallenge = challenge;
        const st = this.states.get(url);
        if (st) st.authRequired = true;
        void this.respondToAuthChallenge(url, challenge);
      }
    } else if (type === 'OK' && parsed.length >= 3) {
      const eventId = String(parsed[1]);
      const ok = Boolean(parsed[2]);
      const msg = String(parsed[3] || '');
      if (!ok && isRateLimitReason(msg)) {
        this.recordRateLimit(url, msg);
      }
      const waiters = this.pendingOk.get(eventId);
      if (waiters) {
        waiters.forEach((cb) => cb(url, ok, msg));
      }
    }
  }

  private refillTokens(sched: RelaySchedulerState, now: number): void {
    const elapsedSec = Math.max(0, (now - sched.lastRefillAt) / 1000);
    if (elapsedSec > 0) {
      sched.tokens = Math.min(sched.maxTokens, sched.tokens + elapsedSec * sched.refillPerSec);
      sched.lastRefillAt = now;
    }
  }

  private enqueueReq(
    url: string,
    subId: string,
    filters: NostrFilter[],
    priority: QueryPriority
  ): void {
    const clean = normalizeRelayUrl(url) || url;
    const sched = this.getOrCreateScheduler(clean);
    if (sched.activeSubIds.has(subId)) return;
    if (sched.queue.some((q) => q.subId === subId)) return;

    // Respect NIP-11 max_filters if advertised
    const maxFilters = this.states.get(clean)?.nip11?.limitation?.max_filters;
    const cappedFilters =
      typeof maxFilters === 'number' && maxFilters > 0 && filters.length > maxFilters
        ? filters.slice(0, maxFilters)
        : filters;

    sched.queue.push({
      subId,
      filters: cappedFilters,
      priority,
      enqueuedAt: Date.now(),
    });
    sched.queue.sort((a, b) => priorityWeight(b.priority) - priorityWeight(a.priority));
    this.startBackgroundTimers();
  }

  private drainQueues(): void {
    const now = Date.now();
    for (const [url, sched] of this.schedulers.entries()) {
      if (!sched.queue.length) continue;

      // Drop stale queued items whose logical sub was already closed
      sched.queue = sched.queue.filter((q) => this.subscriptions.has(q.subId));
      if (!sched.queue.length) continue;

      if (sched.rateLimitedUntil > now) {
        continue;
      }

      const ws = this.sockets.get(url);
      if (!ws || ws.readyState !== WS_OPEN) {
        continue;
      }

      this.refillTokens(sched, now);

      while (
        sched.queue.length > 0 &&
        sched.activeSubIds.size < sched.maxConcurrentSubs &&
        sched.tokens >= 1
      ) {
        const next = sched.queue.shift()!;
        if (!this.subscriptions.has(next.subId)) continue;
        sched.tokens -= 1;
        sched.activeSubIds.add(next.subId);
        sched.lastActivityAt = now;
        try {
          ws.send(JSON.stringify(['REQ', next.subId, ...next.filters]));
        } catch {
          sched.activeSubIds.delete(next.subId);
        }
      }
    }
    this.stopDrainTimerIfEmpty();
  }

  private closeSubOnRelay(url: string, subId: string): void {
    const clean = normalizeRelayUrl(url) || url;
    const sched = this.schedulers.get(clean);
    if (sched) {
      sched.queue = sched.queue.filter((q) => q.subId !== subId);
      const wasActive = sched.activeSubIds.delete(subId);
      if (!wasActive) return;
    }
    const ws = this.sockets.get(clean);
    if (ws && ws.readyState === WS_OPEN) {
      try {
        ws.send(JSON.stringify(['CLOSE', subId]));
      } catch {
        // ignore
      }
    }
  }

  private getReadSockets(): Array<{ url: string; ws: WebSocket }> {
    const out: Array<{ url: string; ws: WebSocket }> = [];
    for (const cfg of this.getAllConfiguredUrls()) {
      if (!cfg.read) continue;
      const ws = this.sockets.get(cfg.url);
      if (ws && ws.readyState === WebSocket.OPEN) {
        out.push({ url: cfg.url, ws });
      }
    }
    return out;
  }

  private getWriteSockets(extraUrls: string[] = []): Array<{ url: string; ws: WebSocket }> {
    const seen = new Set<string>();
    const out: Array<{ url: string; ws: WebSocket }> = [];

    const addIfWritable = (url: string) => {
      const clean = normalizeRelayUrl(url) || url;
      if (!clean || seen.has(clean)) return;
      const ws = this.sockets.get(clean);
      if (ws && ws.readyState === WebSocket.OPEN) {
        seen.add(clean);
        out.push({ url: clean, ws });
      }
    };

    if (this.personalRelay.enabled) {
      addIfWritable(this.personalRelay.url);
    }
    for (const cfg of this.configs) {
      if (cfg.write) addIfWritable(cfg.url);
    }
    for (const u of extraUrls) {
      addIfWritable(u);
    }
    return out;
  }

  private selectBestReadRelays(filters: NostrFilter[], maxRelays = 5): string[] {
    const now = Date.now();
    const metaOnly = filtersOnlyMetadata(filters);
    const candidates: Array<{ url: string; score: number }> = [];

    if (this.personalRelay.enabled) {
      const pUrl = normalizeRelayUrl(this.personalRelay.url);
      if (pUrl) candidates.push({ url: pUrl, score: 1000 });
    }

    for (const cfg of this.configs) {
      if (!cfg.read) continue;
      if (!metaOnly && isIndexerRelayUrl(cfg.url)) continue;
      const sched = this.schedulers.get(cfg.url);
      if (sched && sched.rateLimitedUntil > now) continue;
      const rec = eventStore.getRelayStatsSync(cfg.url);
      if (this.nip66Enabled && rec?.nip66Status === 'dead') continue;
      const openBonus = this.sockets.get(cfg.url)?.readyState === WS_OPEN ? 20 : 0;
      candidates.push({ url: cfg.url, score: eventStore.scoreRelay(cfg.url) + openBonus });
    }

    if (metaOnly) {
      for (const idxUrl of INDEXER_RELAYS) {
        const clean = normalizeRelayUrl(idxUrl);
        if (!clean || candidates.some((c) => c.url === clean)) continue;
        const sched = this.schedulers.get(clean);
        if (sched && sched.rateLimitedUntil > now) continue;
        candidates.push({ url: clean, score: eventStore.scoreRelay(clean) + 10 });
      }
    }

    // Fallback if every relay is currently in backoff
    if (!candidates.length) {
      for (const cfg of this.configs) {
        if (cfg.read) candidates.push({ url: cfg.url, score: 0 });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const deduped: string[] = [];
    for (const c of candidates) {
      if (!deduped.includes(c.url)) {
        deduped.push(c.url);
        if (deduped.length >= maxRelays) break;
      }
    }
    return deduped;
  }

  private async ensureRelaysConnected(
    urls: string[],
    waitMs = 2400,
    force = false
  ): Promise<string[]> {
    const normalized = Array.from(
      new Set(
        urls
          .map((u) => normalizeRelayUrl(u) || '')
          .filter((u) => Boolean(u && !isWalletRelayUrl(u)))
      )
    );
    const pending: Array<Promise<boolean>> = [];
    for (const u of normalized) {
      this.ensureRelayRegistered(u, isIndexerRelayUrl(u) ? 'indexer' : 'outbox');
      const ws = this.sockets.get(u);
      if (!ws || ws.readyState !== WS_OPEN) {
        pending.push(this.connectRelay(u, force));
      }
    }
    if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((r) => setTimeout(r, waitMs)),
      ]);
    }
    return normalized.filter((u) => {
      const ws = this.sockets.get(u);
      return Boolean(ws && ws.readyState === WS_OPEN);
    });
  }

  subscribe(
    filters: NostrFilter | NostrFilter[],
    onEvent: (ev: NostrEvent, relayUrl: string) => void,
    onEose?: (relayUrl: string) => void,
    opts: SubscribeOptions & { forceConnect?: boolean } = {}
  ): () => void {
    const filterList = Array.isArray(filters) ? filters : [filters];
    const id = 'cn-' + Math.random().toString(36).slice(2, 11);
    const seen = new Set<string>();
    const persistent = opts.persistent ?? !opts.onRelayDone;
    const priority = opts.priority ?? 'normal';

    const chosenRelays = opts.relays?.length
      ? Array.from(
          new Set(
            opts.relays
              .map((u) => normalizeRelayUrl(u) || '')
              .filter((u) => Boolean(u && !isWalletRelayUrl(u)))
          )
        )
      : this.selectBestReadRelays(filterList, persistent ? 5 : 4);

    // If global logical subs exceed cap, drop lowest-priority stale non-persistent subs
    if (this.subscriptions.size >= MAX_CONCURRENT_LOGICAL_SUBS) {
      for (const [oldId, oldSub] of Array.from(this.subscriptions.entries())) {
        if (!oldSub.persistent && Date.now() - oldSub.createdAt > 5000) {
          this.subscriptions.delete(oldId);
          for (const r of oldSub.targetRelays) this.closeSubOnRelay(r, oldId);
          if (this.subscriptions.size < MAX_CONCURRENT_LOGICAL_SUBS) break;
        }
      }
    }

    const targetSet = new Set(chosenRelays);
    const sub: ActiveSubscription = {
      id,
      filters: filterList,
      targetRelays: targetSet,
      persistent,
      priority,
      skipStore: opts.skipStore,
      createdAt: Date.now(),
      onEvent: (ev, url) => {
        if (seen.has(ev.id)) return;
        seen.add(ev.id);
        onEvent(ev, url);
      },
      onEose,
      onRelayDone: opts.onRelayDone,
    };
    this.subscriptions.set(id, sub);

    for (const url of chosenRelays) {
      this.ensureRelayRegistered(url, isIndexerRelayUrl(url) ? 'indexer' : 'outbox');
      const sched = this.getOrCreateScheduler(url);
      if (!opts.forceConnect && sched.rateLimitedUntil > Date.now() && chosenRelays.length > 1) {
        // Skip rate-limited relay when alternatives exist
        targetSet.delete(url);
        queueMicrotask(() => sub.onRelayDone?.(url, 'closed', 'Local rate-limit backoff'));
        continue;
      }
      this.enqueueReq(url, id, filterList, priority);
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState === WS_CLOSED) {
        void this.connectRelay(url, Boolean(opts.forceConnect)).then((ok) => {
          if (!ok && !sub.persistent && this.subscriptions.has(id)) {
            this.flushFailedSubscriptionsForRelay(
              url,
              this.states.get(url)?.lastError || 'Connect failed'
            );
          }
        });
      }
    }
    this.drainQueues();

    return () => {
      const removed = this.subscriptions.delete(id);
      if (!removed) return;
      for (const url of targetSet) {
        this.closeSubOnRelay(url, id);
      }
    };
  }

  async queryOnRelays(
    relays: string[],
    filters: NostrFilter | NostrFilter[],
    opts: RelayQueryOptions & { onEvent?: (ev: NostrEvent) => void } = {}
  ): Promise<NostrEvent[]> {
    const filterList = Array.isArray(filters) ? filters : [filters];
    const targetRelays = Array.from(
      new Set(
        relays
          .map((u) => normalizeRelayUrl(u) || '')
          .filter((u) => Boolean(u && !isWalletRelayUrl(u)))
      )
    );
    if (!targetRelays.length) return [];

    // Deduplicate identical concurrent network queries unless forceConnect retry
    const dedupeKey = canonicalQueryKey(targetRelays, filterList);
    if (!opts.forceConnect) {
      const existing = this.inFlightQueries.get(dedupeKey);
      if (existing) {
        const res = await existing;
        if (opts.onEvent) res.forEach((ev) => opts.onEvent!(ev));
        return res;
      }
    }

    const promise = (async (): Promise<NostrEvent[]> => {
      const connected = await this.ensureRelaysConnected(
        targetRelays,
        1400,
        Boolean(opts.forceConnect)
      );
      const connectingOrPending = targetRelays.filter((u) => {
        if (connected.includes(u)) return true;
        const st = this.states.get(u);
        const ws = this.sockets.get(u);
        if (ws && ws.readyState === WS_CONNECTING) return true;
        if (this.connectPromises.has(u)) return true;
        return Boolean(opts.forceConnect || !st || Date.now() >= st.nextRetryAt);
      });
      const activeTargets = connectingOrPending.length
        ? Array.from(new Set([...connected, ...connectingOrPending]))
        : targetRelays;
      if (!activeTargets.length) return [];

      const timeoutMs = opts.timeoutMs ?? 3800;
      const earlyCount = opts.earlyCount ?? 0;

      return new Promise<NostrEvent[]>((resolve) => {
        const events = new Map<string, NostrEvent>();
        const doneRelays = new Set<string>();
        let finished = false;
        let timer: ReturnType<typeof setTimeout>;
        let unsub = () => {};

        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          unsub();
          resolve(Array.from(events.values()));
        };

        timer = setTimeout(finish, timeoutMs);
        unsub = this.subscribe(
          filterList,
          (ev) => {
            if (finished) return;
            if (!events.has(ev.id)) {
              events.set(ev.id, ev);
              opts.onEvent?.(ev);
              if (earlyCount > 0 && events.size >= earlyCount) {
                finish();
              }
            }
          },
          undefined,
          {
            relays: activeTargets,
            persistent: false,
            priority: opts.priority ?? 'normal',
            skipStore: opts.skipStore,
            forceConnect: opts.forceConnect,
            onRelayDone: (relayUrl) => {
              doneRelays.add(relayUrl);
              if (doneRelays.size >= activeTargets.length) {
                finish();
              }
            },
          }
        );
      });
    })().finally(() => {
      if (this.inFlightQueries.get(dedupeKey) === promise) {
        this.inFlightQueries.delete(dedupeKey);
      }
    });

    if (!opts.forceConnect) {
      this.inFlightQueries.set(dedupeKey, promise);
    }
    return promise;
  }

  async queryProgressive(
    filters: NostrFilter | NostrFilter[],
    onEvent?: (ev: NostrEvent) => void,
    opts: RelayQueryOptions = {}
  ): Promise<NostrEvent[]> {
    await this.ensureReady();
    const filterList = Array.isArray(filters) ? filters : [filters];
    const targetRelays = opts.relays?.length
      ? opts.relays
      : this.selectBestReadRelays(filterList, 5);

    if (!targetRelays.length) return [];
    return this.queryOnRelays(targetRelays, filterList, {
      timeoutMs: opts.timeoutMs ?? 3800,
      earlyCount: opts.earlyCount ?? 25,
      priority: opts.priority ?? 'normal',
      skipStore: opts.skipStore,
      onEvent,
    });
  }

  async query(
    filters: NostrFilter | NostrFilter[],
    timeoutMs = 4500,
    opts: Omit<RelayQueryOptions, 'timeoutMs'> = {}
  ): Promise<NostrEvent[]> {
    return this.queryProgressive(filters, undefined, {
      timeoutMs,
      earlyCount: opts.earlyCount ?? 0,
      relays: opts.relays,
      priority: opts.priority,
    });
  }

  async ensureReady(): Promise<void> {
    await eventStore.ensureHydrated();
    const nonIndexerOpen = this.getReadSockets().filter((s) => !isIndexerRelayUrl(s.url));
    if (!nonIndexerOpen.length) {
      await Promise.race([
        this.connectAll(),
        new Promise<void>((r) => setTimeout(r, 1400)),
      ]);
    }
  }

  // ---------- NIP-65 Outbox Model ----------
  resolveWriteRelaysForAuthor(pubHex: string, maxRelays = 2): string[] {
    const cleanPub = pubHex.toLowerCase();
    const now = Date.now();
    const scored: Array<{ url: string; score: number }> = [];
    const seen = new Set<string>();

    const addCandidate = (url: string, bonus = 0) => {
      const clean = normalizeRelayUrl(url);
      if (!clean || seen.has(clean) || isIndexerRelayUrl(clean) || isWalletRelayUrl(clean)) return;
      seen.add(clean);
      const rec = eventStore.getRelayStatsSync(clean);
      if (this.nip66Enabled && rec?.nip66Status === 'dead') return;
      const sched = this.schedulers.get(clean);
      const backoffPenalty = sched && sched.rateLimitedUntil > now ? -60 : 0;
      scored.push({
        url: clean,
        score: eventStore.scoreRelay(clean) + bonus + backoffPenalty,
      });
    };

    const nip65 = eventStore.getNip65RelaysSync(cleanPub);
    if (nip65?.length) {
      for (const r of nip65) {
        if (r.write) addCandidate(r.url, 30);
      }
    }

    for (const hint of eventStore.getAuthorRelayHints(cleanPub).slice(0, 3)) {
      addCandidate(hint, 12);
    }

    if (!scored.length) {
      for (const cfg of this.configs) {
        if (cfg.read && !isIndexerRelayUrl(cfg.url)) {
          addCandidate(cfg.url, 0);
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxRelays).map((s) => s.url);
  }

  resolveReadRelaysForAuthor(pubHex: string, maxRelays = 2): string[] {
    const cleanPub = pubHex.toLowerCase();
    const nip65 = eventStore.getNip65RelaysSync(cleanPub);
    const candidates: Array<{ url: string; score: number }> = [];
    if (nip65?.length) {
      for (const r of nip65) {
        if (!r.read) continue;
        const rec = eventStore.getRelayStatsSync(r.url);
        if (this.nip66Enabled && rec?.nip66Status === 'dead') continue;
        candidates.push({ url: r.url, score: eventStore.scoreRelay(r.url) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, maxRelays).map((c) => c.url);
  }

  async batchResolveNip65(pubkeys: string[], timeoutMs = 2400): Promise<void> {
    await eventStore.ensureHydrated();
    const now = Date.now();
    const missing = Array.from(
      new Set(pubkeys.map((p) => p.toLowerCase()).filter((p) => /^[0-9a-f]{64}$/.test(p)))
    ).filter((p) => {
      if (eventStore.getNip65RelaysSync(p)) return false;
      const checkedAt = this.nip65CheckedAt.get(p) || 0;
      return now - checkedAt > 10 * 60 * 1000;
    });

    if (!missing.length) return;
    for (const p of missing) this.nip65CheckedAt.set(p, now);

    const discoverRelays = [
      ...(this.personalRelay.enabled ? [this.personalRelay.url] : []),
      ...INDEXER_RELAYS.slice(0, 3),
    ];

    const chunkSize = 45;
    const chunks: string[][] = [];
    for (let i = 0; i < missing.length; i += chunkSize) {
      chunks.push(missing.slice(i, i + chunkSize));
    }

    await Promise.all(
      chunks.map((chunk) =>
        this.queryOnRelays(
          discoverRelays,
          { authors: chunk, kinds: [10002], limit: chunk.length * 2 },
          { timeoutMs, priority: 'normal' }
        )
      )
    );
  }

  async queryOutbox(opts: OutboxQueryOptions): Promise<NostrEvent[]> {
    await this.ensureReady();
    const cleanAuthors = Array.from(
      new Set(
        opts.authors
          .map((a) => a.toLowerCase())
          .filter((a) => /^[0-9a-f]{64}$/.test(a))
      )
    );
    if (!cleanAuthors.length) return [];

    if (opts.discoverNip65 !== false) {
      await this.batchResolveNip65(cleanAuthors, 2200);
    }

    const kinds = opts.kinds?.length ? opts.kinds : [1];
    const relayToAuthors = new Map<string, Set<string>>();

    const assign = (relayUrl: string, authorHex: string) => {
      const clean = normalizeRelayUrl(relayUrl);
      if (!clean) return;
      let set = relayToAuthors.get(clean);
      if (!set) {
        set = new Set();
        relayToAuthors.set(clean, set);
      }
      set.add(authorHex);
    };

    // Personal relay queries all authors first if enabled
    if (this.personalRelay.enabled && this.personalRelay.preferFirst) {
      const pUrl = normalizeRelayUrl(this.personalRelay.url);
      if (pUrl) {
        for (const a of cleanAuthors) assign(pUrl, a);
      }
    }

    for (const a of cleanAuthors) {
      const writeRelays = this.resolveWriteRelaysForAuthor(a, 2);
      for (const r of writeRelays) assign(r, a);
    }

    if (opts.extraRelays?.length) {
      for (const er of opts.extraRelays) {
        for (const a of cleanAuthors) assign(er, a);
      }
    }

    // Add top scored home fallback relays + reliable defaults for resiliency
    const fallbackHome = this.selectBestReadRelays([{ kinds }], 3);
    for (const hr of fallbackHome) {
      if (!relayToAuthors.has(hr)) {
        for (const a of cleanAuthors) assign(hr, a);
      }
    }
    if (relayToAuthors.size < 2) {
      for (const def of DEFAULT_RELAYS.slice(0, 3)) {
        if (def.read && !relayToAuthors.has(def.url)) {
          for (const a of cleanAuthors) assign(def.url, a);
        }
      }
    }

    // Cap total outbox relays per batch query to stay well under socket/sub limits
    const sortedPlan = Array.from(relayToAuthors.entries())
      .sort((a, b) => {
        const pUrl = this.personalRelay.enabled ? normalizeRelayUrl(this.personalRelay.url) : '';
        if (a[0] === pUrl) return -1;
        if (b[0] === pUrl) return 1;
        return b[1].size - a[1].size || eventStore.scoreRelay(b[0]) - eventStore.scoreRelay(a[0]);
      })
      .slice(0, 8);

    const collected = new Map<string, NostrEvent>();
    await Promise.all(
      sortedPlan.map(async ([relayUrl, authorSet]) => {
        const authorsList = Array.from(authorSet);
        const filter: NostrFilter = {
          authors: authorsList,
          kinds,
          limit: opts.limitPerRelay ?? Math.min(80, Math.max(20, authorsList.length * 10)),
        };
        if (typeof opts.since === 'number') filter.since = opts.since;
        if (typeof opts.until === 'number') filter.until = opts.until;

        const res = await this.queryOnRelays([relayUrl], [filter], {
          timeoutMs: opts.timeoutMs ?? 3800,
          priority: 'normal',
          onEvent: (ev) => {
            if (!collected.has(ev.id)) {
              collected.set(ev.id, ev);
              opts.onEvent?.(ev);
            }
          },
        });
        for (const ev of res) {
          collected.set(ev.id, ev);
        }
      })
    );

    return Array.from(collected.values()).sort((a, b) => b.created_at - a.created_at);
  }

  async queryProfileBundle(
    pubHex: string,
    opts: {
      identityRelays?: string[];
      limit?: number;
      since?: number;
      until?: number;
      timeoutMs?: number;
      forceRefresh?: boolean;
      onLocal?: (bundle: ProfileBundleResult) => void;
      onEvent?: (ev: NostrEvent) => void;
    } = {}
  ): Promise<ProfileBundleResult> {
    await eventStore.ensureHydrated();
    const cleanPub = pubHex.toLowerCase();
    const noteLimit = opts.limit ?? 40;

    const buildResultFromStore = (usedRelays: string[]): ProfileBundleResult => {
      const metaEvents = eventStore.queryLocalSync({ authors: [cleanPub], kinds: [0], limit: 1 });
      const contactEvents = eventStore.queryLocalSync({ authors: [cleanPub], kinds: [3], limit: 1 });
      const nip65Events = eventStore.queryLocalSync({ authors: [cleanPub], kinds: [10002], limit: 1 });
      const noteFilter: NostrFilter = { authors: [cleanPub], kinds: [1], limit: noteLimit };
      if (typeof opts.until === 'number') noteFilter.until = opts.until;
      const noteEvents = eventStore.queryLocalSync(noteFilter);
      return {
        metaEvent: metaEvents[0] || null,
        contactEvent: contactEvents[0] || null,
        nip65Event: nip65Events[0] || null,
        noteEvents,
        usedRelays,
      };
    };

    // 1. Emit immediate cache-first result
    const initialLocal = buildResultFromStore([]);
    opts.onLocal?.(initialLocal);

    if (opts.forceRefresh) {
      this.nip65CheckedAt.delete(cleanPub);
      this.clearRateLimitBackoff();
    }

    // 2. Build targeted outbox + proven public note relay list immediately
    // (don't block kind:1 on ensureReady or batchResolveNip65!)
    const outboxRelays = this.resolveWriteRelaysForAuthor(cleanPub, 3);
    const identityHints = (opts.identityRelays || [])
      .map((u) => normalizeRelayUrl(u))
      .filter((u) => Boolean(u && !isIndexerRelayUrl(u) && !isWalletRelayUrl(u)));
    const homeFallbacks = this.selectBestReadRelays([{ authors: [cleanPub], kinds: [1] }], 5);
    const personal =
      this.personalRelay.enabled ? normalizeRelayUrl(this.personalRelay.url) : '';

    const noteRelays = Array.from(
      new Set(
        [
          personal,
          ...identityHints.slice(0, 2),
          ...outboxRelays,
          ...RELIABLE_NOTE_RELAYS,
          ...homeFallbacks,
        ].filter((u) => Boolean(u && !isWalletRelayUrl(u)))
      )
    ).slice(0, 9);

    const metaRelays = Array.from(
      new Set([...noteRelays.slice(0, 3), ...INDEXER_RELAYS.slice(0, 4)].filter(Boolean))
    ).slice(0, 6);

    const noteFilter: NostrFilter = {
      authors: [cleanPub],
      kinds: [1],
      limit: noteLimit,
      ...(typeof opts.since === 'number' ? { since: opts.since } : {}),
      ...(typeof opts.until === 'number' ? { until: opts.until } : {}),
    };

    const forceConnect = Boolean(opts.forceRefresh);
    const primaryNotePromise = this.queryOnRelays(noteRelays, noteFilter, {
      timeoutMs: opts.timeoutMs ?? 4500,
      earlyCount: 0,
      priority: 'high',
      forceConnect,
      onEvent: opts.onEvent,
    });
    const metaPromise = this.queryOnRelays(
      metaRelays,
      { authors: [cleanPub], kinds: [0, 3, 10002], limit: 8 },
      {
        timeoutMs: 3200,
        earlyCount: 0,
        priority: 'high',
        forceConnect,
        onEvent: opts.onEvent,
      }
    );

    // Discover NIP-65 relays concurrently and follow up on any newly learned author write relays
    const nip65FollowUp = (async () => {
      if (!eventStore.getNip65RelaysSync(cleanPub)) {
        await this.batchResolveNip65([cleanPub], 1800);
      }
      const discovered = this.resolveWriteRelaysForAuthor(cleanPub, 4).filter(
        (u) => !noteRelays.includes(u)
      );
      if (discovered.length) {
        await this.queryOnRelays(discovered, noteFilter, {
          timeoutMs: 3000,
          earlyCount: 0,
          priority: 'high',
          forceConnect,
          onEvent: opts.onEvent,
        });
      }
    })();

    await Promise.allSettled([primaryNotePromise, metaPromise, nip65FollowUp]);
    const resultAfterPrimary = buildResultFromStore(noteRelays);

    // 3. Secondary fallback sweep across any remaining reliable relays if still 0 notes
    if (resultAfterPrimary.noteEvents.length === 0 && typeof opts.until !== 'number') {
      const configuredRead = this.configs
        .filter((c) => c.read && !isIndexerRelayUrl(c.url))
        .map((c) => normalizeRelayUrl(c.url))
        .filter(Boolean);
      const allWrites = this.resolveWriteRelaysForAuthor(cleanPub, 6);
      const fallbackRelays = Array.from(
        new Set(
          [...allWrites, ...RELIABLE_NOTE_RELAYS, ...configuredRead].filter(
            (u) => u && !noteRelays.includes(u)
          )
        )
      );
      const retryTargets = fallbackRelays.length ? fallbackRelays : RELIABLE_NOTE_RELAYS;
      await this.queryOnRelays(retryTargets.slice(0, 8), noteFilter, {
        timeoutMs: 3600,
        earlyCount: 0,
        priority: 'high',
        forceConnect: true,
        onEvent: opts.onEvent,
      });
      return buildResultFromStore(Array.from(new Set([...noteRelays, ...retryTargets])));
    }

    return resultAfterPrimary;
  }

  // ---------- Debounced Subscription Merging / Hydration ----------
  hydrateAuthors(pubkeys: string[]): Promise<Map<string, ProfileMetadata>> {
    return new Promise((resolve) => {
      const now = Date.now();
      for (const raw of pubkeys) {
        const clean = raw?.toLowerCase();
        if (!clean || !/^[0-9a-f]{64}$/.test(clean)) continue;
        const checkedAt = this.authorCheckedAt.get(clean) || 0;
        const hasMeta = eventStore.hasFreshProfileMeta(clean);
        const hasNip65 = Boolean(eventStore.getNip65RelaysSync(clean));
        if (hasMeta && hasNip65) continue;
        if (now - checkedAt < AUTHOR_HYDRATE_TTL_MS) continue;
        this.authorHydrateQueue.add(clean);
      }

      this.authorHydrateWaiters.push(resolve);
      if (this.authorHydrateTimer) return;

      this.authorHydrateTimer = setTimeout(() => {
        this.authorHydrateTimer = null;
        void this.flushAuthorHydration();
      }, 80);
    });
  }

  private async flushAuthorHydration(): Promise<void> {
    const authors = Array.from(this.authorHydrateQueue);
    this.authorHydrateQueue.clear();
    const waiters = this.authorHydrateWaiters.splice(0);

    const buildMetaMap = () => {
      const out = new Map<string, ProfileMetadata>();
      for (const a of authors) {
        const m = eventStore.getProfileMetaSync(a);
        if (m) out.set(a, m);
      }
      return out;
    };

    if (!authors.length) {
      const m = buildMetaMap();
      waiters.forEach((w) => w(m));
      return;
    }

    await this.ensureReady();
    const now = Date.now();
    for (const a of authors) this.authorCheckedAt.set(a, now);

    const targetRelays = Array.from(
      new Set([
        ...(this.personalRelay.enabled ? [normalizeRelayUrl(this.personalRelay.url)] : []),
        ...INDEXER_RELAYS.slice(0, 2),
        ...this.selectBestReadRelays([{ kinds: [0, 10002] }], 3),
      ].filter(Boolean))
    ).slice(0, 5);

    const chunks: string[][] = [];
    for (let i = 0; i < authors.length; i += 45) {
      chunks.push(authors.slice(i, i + 45));
    }

    await Promise.allSettled(
      chunks.map((chunk) =>
        this.queryOnRelays(
          targetRelays,
          [{ authors: chunk, kinds: [0, 10002], limit: chunk.length * 2 }],
          { timeoutMs: 3200, priority: 'low' }
        )
      )
    );

    const metaMap = buildMetaMap();
    waiters.forEach((w) => w(metaMap));
  }

  hydrateNoteCounts(eventIds: string[]): Promise<Record<string, NoteCounts>> {
    return new Promise((resolve) => {
      const now = Date.now();
      for (const rawId of eventIds) {
        const id = rawId?.toLowerCase();
        if (!id || !/^[0-9a-f]{64}$/.test(id)) continue;
        const cached = this.countsCache.get(id);
        if (cached && now - cached.updatedAt < NOTE_COUNTS_TTL_MS) continue;
        this.countsHydrateQueue.add(id);
      }

      this.countsHydrateWaiters.push(resolve);
      if (this.countsHydrateTimer) return;

      this.countsHydrateTimer = setTimeout(() => {
        this.countsHydrateTimer = null;
        void this.flushCountsHydration();
      }, 90);
    });
  }

  getCachedNoteCounts(eventIds: string[]): Record<string, NoteCounts> {
    const out: Record<string, NoteCounts> = {};
    for (const rawId of eventIds) {
      const id = rawId?.toLowerCase();
      if (!id) continue;
      const hit = this.countsCache.get(id);
      if (hit) out[id] = hit.counts;
    }
    return out;
  }

  private async flushCountsHydration(): Promise<void> {
    const ids = Array.from(this.countsHydrateQueue);
    this.countsHydrateQueue.clear();
    const waiters = this.countsHydrateWaiters.splice(0);

    if (!ids.length) {
      const out: Record<string, NoteCounts> = {};
      for (const [id, v] of this.countsCache.entries()) out[id] = v.counts;
      waiters.forEach((w) => w(out));
      return;
    }

    await this.ensureReady();
    const targetRelays = this.selectBestReadRelays([{ kinds: [1, 6, 7, 9735] }], 4);
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += 40) {
      chunks.push(ids.slice(i, i + 40));
    }

    const reactionsByTarget = new Map<string, Set<string>>();
    const repostsByTarget = new Map<string, Set<string>>();
    const repliesByTarget = new Map<string, Set<string>>();
    const zapsByTarget = new Map<string, Set<string>>();

    for (const id of ids) {
      reactionsByTarget.set(id, new Set());
      repostsByTarget.set(id, new Set());
      repliesByTarget.set(id, new Set());
      zapsByTarget.set(id, new Set());
    }

    // Seed from local eventStore first
    for (const ev of eventStore.queryLocalSync({ kinds: [1, 6, 7, 9735], '#e': ids })) {
      const eTags = ev.tags.filter((t) => t[0] === 'e' && t[1]).map((t) => t[1].toLowerCase());
      for (const targetId of eTags) {
        if (!reactionsByTarget.has(targetId)) continue;
        if (ev.kind === 7) reactionsByTarget.get(targetId)!.add(ev.id);
        else if (ev.kind === 6) repostsByTarget.get(targetId)!.add(ev.id);
        else if (ev.kind === 1) repliesByTarget.get(targetId)!.add(ev.id);
        else if (ev.kind === 9735) zapsByTarget.get(targetId)!.add(ev.id);
      }
    }

    await Promise.allSettled(
      chunks.map(async (chunk) => {
        const res = await this.queryOnRelays(
          targetRelays,
          [{ kinds: [1, 6, 7, 9735], '#e': chunk, limit: chunk.length * 10 }],
          { timeoutMs: 3200, priority: 'low' }
        );
        for (const ev of res) {
          const eTags = ev.tags.filter((t) => t[0] === 'e' && t[1]).map((t) => t[1].toLowerCase());
          for (const targetId of eTags) {
            if (!reactionsByTarget.has(targetId)) continue;
            if (ev.kind === 7) reactionsByTarget.get(targetId)!.add(ev.id);
            else if (ev.kind === 6) repostsByTarget.get(targetId)!.add(ev.id);
            else if (ev.kind === 1) repliesByTarget.get(targetId)!.add(ev.id);
            else if (ev.kind === 9735) zapsByTarget.get(targetId)!.add(ev.id);
          }
        }
      })
    );

    const now = Date.now();
    const out: Record<string, NoteCounts> = {};
    for (const id of ids) {
      const counts: NoteCounts = {
        replies: repliesByTarget.get(id)?.size || 0,
        reposts: repostsByTarget.get(id)?.size || 0,
        likes: reactionsByTarget.get(id)?.size || 0,
        zaps: zapsByTarget.get(id)?.size || 0,
      };
      this.countsCache.set(id, { counts, updatedAt: now });
      out[id] = counts;
    }

    waiters.forEach((w) => w(out));
  }

  // ---------- NIP-66 Relay Monitor Sync ----------
  async syncNip66Monitors(force = false): Promise<number> {
    if (!this.nip66Enabled && !force) return 0;
    const now = Date.now();
    if (!force && now - this.lastNip66SyncAt < NIP66_SYNC_TTL_MS) return 0;
    this.lastNip66SyncAt = now;

    const since = Math.floor(now / 1000) - 6 * 3600;
    const relays = [
      'wss://relay.nostr.watch',
      'wss://history.nostr.watch',
      ...INDEXER_RELAYS.slice(0, 2),
    ];

    try {
      const events = await this.queryOnRelays(
        relays,
        [{ kinds: [30166], since, limit: 150 }],
        { timeoutMs: 3200, priority: 'low', skipStore: true }
      );
      const count = applyNip66Events(events);
      this.emitStatus();
      return count;
    } catch {
      return 0;
    }
  }

  // ---------- Publishing (Standard + NIP-65 Outbox) ----------
  async publishOutbox(
    event: NostrEvent,
    opts: {
      targetReadPubkeys?: string[];
      extraRelays?: string[];
      dmRelays?: boolean;
      timeoutMs?: number;
    } = {}
  ): Promise<PublishResult> {
    if (!verifyNostrEvent(event)) {
      throw new Error('Refusing to publish invalid event signature');
    }
    await this.ensureReady();

    const extraUrls = new Set<string>(opts.extraRelays || []);
    if (opts.targetReadPubkeys?.length) {
      if (opts.dmRelays) {
        // Discover missing kind:10050 DM relays if needed
        const missingDm = opts.targetReadPubkeys
          .map((p) => p.toLowerCase())
          .filter((p) => eventStore.getNip10050RelaysSync(p).length === 0);
        if (missingDm.length) {
          await this.queryOnRelays(
            INDEXER_RELAYS.slice(0, 3),
            [{ authors: missingDm, kinds: [10050, 10002], limit: missingDm.length * 2 }],
            { timeoutMs: 1800, priority: 'high' }
          );
        }
      } else {
        await this.batchResolveNip65(opts.targetReadPubkeys, 1800);
      }

      for (const pub of opts.targetReadPubkeys) {
        if (opts.dmRelays) {
          const dmList = eventStore.getNip10050RelaysSync(pub);
          for (const u of dmList.slice(0, 3)) extraUrls.add(u);
        }
        for (const r of this.resolveReadRelaysForAuthor(pub, 2)) {
          extraUrls.add(r);
        }
      }
    }

    if (extraUrls.size) {
      await this.ensureRelaysConnected(Array.from(extraUrls), 2000);
    }

    eventStore.putEvent(event, undefined, true);
    return this.publish(event, opts.timeoutMs ?? 4500, Array.from(extraUrls));
  }

  async publish(
    event: NostrEvent,
    timeoutMs = 4500,
    extraRelays: string[] = []
  ): Promise<PublishResult> {
    if (!verifyNostrEvent(event)) {
      throw new Error('Refusing to publish invalid event signature');
    }
    await this.ensureReady();
    if (extraRelays.length) {
      await this.ensureRelaysConnected(extraRelays, 2000);
    }
    const targets = this.getWriteSockets(extraRelays);
    if (!targets.length) {
      throw new Error('No writable relays are connected');
    }

    eventStore.putEvent(event, undefined, true);
    const accepted = new Set<string>();
    const rejected: Array<{ url: string; reason: string }> = [];

    return new Promise<PublishResult>((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingOk.delete(event.id);
        const acceptedRelays = Array.from(accepted);
        if (!acceptedRelays.length) {
          reject(
            new Error(
              rejected[0]?.reason || 'No relay confirmed acceptance of this event'
            )
          );
          return;
        }
        resolve({ event, acceptedRelays, rejectedRelays: rejected });
      };

      const callbacks = this.pendingOk.get(event.id) || [];
      callbacks.push((url, ok, msg) => {
        if (ok) accepted.add(url);
        else rejected.push({ url, reason: msg || 'Rejected' });
        if (accepted.size + rejected.length >= targets.length) {
          done();
        }
      });
      this.pendingOk.set(event.id, callbacks);

      const payload = JSON.stringify(['EVENT', event]);
      for (const { ws } of targets) {
        try {
          ws.send(payload);
        } catch {
          // ignore send errors
        }
      }

      const timer = setTimeout(done, timeoutMs);
    });
  }
}

export const relayPool = new RelayPoolManager();
