import { verifyNostrEvent } from './crypto.ts';
import type {
  Nip11Info,
  Nip66RelayStatus,
  NostrEvent,
  ProfileMetadata,
  RelayConfig,
} from '../types.ts';

export interface NostrFilterSpec {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  '#e'?: string[];
  '#p'?: string[];
  '#q'?: string[];
  '#t'?: string[];
  '#d'?: string[];
  since?: number;
  until?: number;
  limit?: number;
}

export interface RelayScoreRecord {
  url: string;
  nip11?: Nip11Info;
  rateLimitHits: number;
  backoffUntil: number;
  successCount: number;
  failureCount: number;
  closedCount: number;
  avgLatencyMs: number | null;
  lastSeenAt: number;
  nip66Status?: Nip66RelayStatus;
  nip66RttMs?: number | null;
  nip66UpdatedAt?: number;
}

export interface Nip65CacheRecord {
  pubkey: string;
  relays: RelayConfig[];
  eventCreatedAt: number;
  updatedAt: number;
}

const DB_NAME = 'cosanostr-nostrdb-v1';
const DB_VERSION = 1;
const STORE_EVENTS = 'events';
const STORE_NIP65 = 'nip65';
const STORE_NIP10050 = 'nip10050';
const STORE_RELAY_STATS = 'relayStats';

const MAX_MEMORY_EVENTS = 1500;
const REPLACEABLE_KINDS = new Set([0, 3, 10000, 10001, 10002, 10003, 10050]);
const NON_PERSISTED_KINDS = new Set([30166]);

function isStorableEventKind(kind: number): boolean {
  if (NON_PERSISTED_KINDS.has(kind)) return false;
  if (kind >= 20000 && kind < 30000) return false;
  return true;
}

export function normalizeRelayUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!/^wss?:\/\//i.test(trimmed)) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    const host = u.hostname.toLowerCase();
    const port = u.port ? `:${u.port}` : '';
    let path = u.pathname || '';
    if (path === '/') path = '';
    else if (path.endsWith('/') && path.length > 1) path = path.slice(0, -1);
    const search = u.search || '';
    return `${proto}//${host}${port}${path}${search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function isWalletRelayUrl(url: string): boolean {
  return /(?:^wss?:\/\/nwc\.|nostrwalletconnect|\/v1\/.*secret)/i.test(url);
}

export function parseNip65Tags(event: NostrEvent): RelayConfig[] {
  const seen = new Map<string, RelayConfig>();
  for (const tag of event.tags || []) {
    if (tag[0] !== 'r' || !tag[1]) continue;
    const url = normalizeRelayUrl(tag[1]);
    if (!url || isWalletRelayUrl(url)) continue;
    const mode = (tag[2] || '').toLowerCase().trim();
    const read = mode === '' || mode === 'read';
    const write = mode === '' || mode === 'write';
    const prev = seen.get(url);
    if (prev) {
      seen.set(url, {
        url,
        read: prev.read || read,
        write: prev.write || write,
      });
    } else {
      seen.set(url, { url, read, write });
    }
  }
  return Array.from(seen.values());
}

export function parseNip10050DmRelays(event: NostrEvent): string[] {
  const out = new Set<string>();
  for (const tag of event.tags || []) {
    if (tag[0] !== 'relay' || !tag[1]) continue;
    const url = normalizeRelayUrl(tag[1]);
    if (url) out.add(url);
  }
  return Array.from(out);
}

export function matchesNostrFilter(ev: NostrEvent, filter: NostrFilterSpec): boolean {
  if (filter.ids?.length) {
    const idLower = ev.id.toLowerCase();
    if (!filter.ids.some((id) => id.toLowerCase() === idLower)) return false;
  }
  if (filter.authors?.length) {
    const pubLower = ev.pubkey.toLowerCase();
    if (!filter.authors.some((a) => a.toLowerCase() === pubLower)) return false;
  }
  if (filter.kinds?.length) {
    if (!filter.kinds.includes(ev.kind)) return false;
  }
  if (typeof filter.since === 'number' && ev.created_at < filter.since) {
    return false;
  }
  if (typeof filter.until === 'number' && ev.created_at > filter.until) {
    return false;
  }

  for (const key of Object.keys(filter)) {
    if (!key.startsWith('#') || key.length !== 2) continue;
    const tagName = key.slice(1);
    const wanted = (filter as Record<string, unknown>)[key];
    if (!Array.isArray(wanted) || wanted.length === 0) continue;
    const wantedSet = new Set(wanted.map((v) => String(v).toLowerCase()));
    const hasMatch = ev.tags.some(
      (t) => t[0] === tagName && typeof t[1] === 'string' && wantedSet.has(t[1].toLowerCase())
    );
    if (!hasMatch) return false;
  }

  return true;
}

class LocalEventStore {
  private eventsById = new Map<string, NostrEvent>();
  private replaceableIndex = new Map<string, string>(); // `${kind}:${pubkey}` -> eventId
  private profileMeta = new Map<string, { meta: ProfileMetadata; createdAt: number }>();
  private nip65Map = new Map<string, Nip65CacheRecord>();
  private nip10050Map = new Map<string, { relays: string[]; eventCreatedAt: number }>();
  private relayStats = new Map<string, RelayScoreRecord>();
  private authorRelayHits = new Map<string, Map<string, number>>(); // pubkey -> (relayUrl -> hitCount)
  private eventRelays = new Map<string, Set<string>>();

  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;

  private pendingEvents: NostrEvent[] = [];
  private pendingNip65: Nip65CacheRecord[] = [];
  private pendingNip10050: Array<{ pubkey: string; relays: string[]; eventCreatedAt: number }> = [];
  private pendingRelayStats = new Map<string, RelayScoreRecord>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private persistenceEnabled: boolean =
    typeof localStorage === 'undefined'
      ? true
      : localStorage.getItem('cosanostr-local-cache-enabled') !== 'false';

  constructor() {
    if (typeof indexedDB !== 'undefined') {
      void this.ensureHydrated();
    } else {
      this.hydrated = true;
    }
  }

  isPersistenceEnabled(): boolean {
    return this.persistenceEnabled;
  }

  setPersistenceEnabled(enabled: boolean): void {
    this.persistenceEnabled = enabled;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('cosanostr-local-cache-enabled', enabled ? 'true' : 'false');
      }
    } catch {
      // ignore
    }
    if (!enabled) {
      this.pendingEvents = [];
      this.pendingNip65 = [];
      this.pendingNip10050 = [];
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_EVENTS)) {
            const evStore = db.createObjectStore(STORE_EVENTS, { keyPath: 'id' });
            evStore.createIndex('pubkey', 'pubkey', { unique: false });
            evStore.createIndex('kind', 'kind', { unique: false });
            evStore.createIndex('created_at', 'created_at', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_NIP65)) {
            db.createObjectStore(STORE_NIP65, { keyPath: 'pubkey' });
          }
          if (!db.objectStoreNames.contains(STORE_NIP10050)) {
            db.createObjectStore(STORE_NIP10050, { keyPath: 'pubkey' });
          }
          if (!db.objectStoreNames.contains(STORE_RELAY_STATS)) {
            db.createObjectStore(STORE_RELAY_STATS, { keyPath: 'url' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (this.hydratePromise) return this.hydratePromise;

    this.hydratePromise = (async () => {
      const db = await this.openDb();
      if (!db) {
        this.hydrated = true;
        return;
      }

      try {
        await Promise.all([
          this.loadAllFromStore<NostrEvent>(db, STORE_EVENTS, (items) => {
            const junkIds: string[] = [];
            const validItems: NostrEvent[] = [];
            for (const ev of items) {
              if (!ev || !isStorableEventKind(ev.kind)) {
                if (ev?.id) junkIds.push(ev.id);
              } else {
                validItems.push(ev);
              }
            }
            // Sort newest first so memory cap keeps fresh events
            validItems.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            const kept = validItems.slice(0, MAX_MEMORY_EVENTS);
            for (const extra of validItems.slice(MAX_MEMORY_EVENTS)) {
              if (extra?.id) junkIds.push(extra.id);
            }
            if (this.persistenceEnabled) {
              for (const ev of kept) {
                this.indexEventInMemory(ev, undefined, false);
              }
            }
            // Clean legacy NIP-66 / bloated events out of IndexedDB in background
            if (junkIds.length) {
              try {
                const delTx = db.transaction(STORE_EVENTS, 'readwrite');
                const st = delTx.objectStore(STORE_EVENTS);
                for (const jId of junkIds.slice(0, 1500)) st.delete(jId);
              } catch {
                // ignore
              }
            }
          }),
          this.loadAllFromStore<Nip65CacheRecord>(db, STORE_NIP65, (items) => {
            for (const rec of items) {
              if (rec?.pubkey && Array.isArray(rec.relays)) {
                this.nip65Map.set(rec.pubkey.toLowerCase(), rec);
              }
            }
          }),
          this.loadAllFromStore<{ pubkey: string; relays: string[]; eventCreatedAt: number }>(
            db,
            STORE_NIP10050,
            (items) => {
              for (const rec of items) {
                if (rec?.pubkey && Array.isArray(rec.relays)) {
                  this.nip10050Map.set(rec.pubkey.toLowerCase(), {
                    relays: rec.relays,
                    eventCreatedAt: rec.eventCreatedAt || 0,
                  });
                }
              }
            }
          ),
          this.loadAllFromStore<RelayScoreRecord>(db, STORE_RELAY_STATS, (items) => {
            for (const rec of items) {
              if (rec?.url) {
                this.relayStats.set(normalizeRelayUrl(rec.url), rec);
              }
            }
          }),
        ]);
      } finally {
        this.hydrated = true;
      }
    })();

    return this.hydratePromise;
  }

  private loadAllFromStore<T>(
    db: IDBDatabase,
    storeName: string,
    onDone: (items: T[]) => void
  ): Promise<void> {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => {
          onDone(Array.isArray(req.result) ? (req.result as T[]) : []);
          resolve();
        };
        req.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private scheduleFlush(): void {
    if (typeof indexedDB === 'undefined') return;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushToDb();
    }, 180);
  }

  private async flushToDb(): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.pendingEvents = [];
      this.pendingNip65 = [];
      this.pendingNip10050 = [];
      this.pendingRelayStats.clear();
      return;
    }

    const eventsBatch = this.pendingEvents.splice(0, 250);
    const nip65Batch = this.pendingNip65.splice(0, 100);
    const nip10050Batch = this.pendingNip10050.splice(0, 100);
    const statsBatch = Array.from(this.pendingRelayStats.values());
    this.pendingRelayStats.clear();

    try {
      const storeNames: string[] = [];
      if (eventsBatch.length) storeNames.push(STORE_EVENTS);
      if (nip65Batch.length) storeNames.push(STORE_NIP65);
      if (nip10050Batch.length) storeNames.push(STORE_NIP10050);
      if (statsBatch.length) storeNames.push(STORE_RELAY_STATS);
      if (!storeNames.length) return;

      const tx = db.transaction(storeNames, 'readwrite');
      if (eventsBatch.length) {
        const st = tx.objectStore(STORE_EVENTS);
        for (const ev of eventsBatch) st.put(ev);
      }
      if (nip65Batch.length) {
        const st = tx.objectStore(STORE_NIP65);
        for (const rec of nip65Batch) st.put(rec);
      }
      if (nip10050Batch.length) {
        const st = tx.objectStore(STORE_NIP10050);
        for (const rec of nip10050Batch) st.put(rec);
      }
      if (statsBatch.length) {
        const st = tx.objectStore(STORE_RELAY_STATS);
        for (const rec of statsBatch) st.put(rec);
      }
    } catch {
      // ignore IDB write errors (e.g. private browsing quota)
    }

    if (
      this.pendingEvents.length ||
      this.pendingNip65.length ||
      this.pendingNip10050.length
    ) {
      this.scheduleFlush();
    }
  }

  private indexEventInMemory(
    ev: NostrEvent,
    relayUrl?: string,
    queuePersist = true
  ): boolean {
    if (!ev?.id || !ev?.pubkey) return false;
    if (!isStorableEventKind(ev.kind)) return false;
    const pubLower = ev.pubkey.toLowerCase();
    const idLower = ev.id.toLowerCase();

    if (relayUrl) {
      const cleanRelay = normalizeRelayUrl(relayUrl);
      if (cleanRelay) {
        let rSet = this.eventRelays.get(idLower);
        if (!rSet) {
          rSet = new Set();
          this.eventRelays.set(idLower, rSet);
        }
        rSet.add(cleanRelay);

        let authorHits = this.authorRelayHits.get(pubLower);
        if (!authorHits) {
          authorHits = new Map();
          this.authorRelayHits.set(pubLower, authorHits);
        }
        authorHits.set(cleanRelay, (authorHits.get(cleanRelay) || 0) + 1);
      }
    }

    if (REPLACEABLE_KINDS.has(ev.kind)) {
      const repKey = `${ev.kind}:${pubLower}`;
      const existingId = this.replaceableIndex.get(repKey);
      if (existingId) {
        const existing = this.eventsById.get(existingId);
        if (existing && existing.created_at > ev.created_at) {
          return false;
        }
        if (existing && existing.id !== idLower) {
          this.eventsById.delete(existing.id);
        }
      }
      this.replaceableIndex.set(repKey, idLower);
    }

    const isNew = !this.eventsById.has(idLower);
    const stored: NostrEvent = {
      ...ev,
      id: idLower,
      pubkey: pubLower,
      _relays: Array.from(this.eventRelays.get(idLower) || []),
    };
    this.eventsById.set(idLower, stored);

    if (ev.kind === 0) {
      const curMeta = this.profileMeta.get(pubLower);
      if (!curMeta || ev.created_at >= curMeta.createdAt) {
        try {
          const parsed = JSON.parse(ev.content) as ProfileMetadata;
          this.profileMeta.set(pubLower, { meta: parsed, createdAt: ev.created_at });
        } catch {
          // ignore malformed kind 0
        }
      }
    } else if (ev.kind === 10002) {
      const cur = this.nip65Map.get(pubLower);
      if (!cur || ev.created_at >= cur.eventCreatedAt) {
        const relays = parseNip65Tags(ev);
        if (relays.length) {
          const rec: Nip65CacheRecord = {
            pubkey: pubLower,
            relays,
            eventCreatedAt: ev.created_at,
            updatedAt: Date.now(),
          };
          this.nip65Map.set(pubLower, rec);
          if (queuePersist && this.persistenceEnabled) this.pendingNip65.push(rec);
        }
      }
    } else if (ev.kind === 10050) {
      const cur = this.nip10050Map.get(pubLower);
      if (!cur || ev.created_at >= cur.eventCreatedAt) {
        const relays = parseNip10050DmRelays(ev);
        if (relays.length) {
          const rec = { pubkey: pubLower, relays, eventCreatedAt: ev.created_at };
          this.nip10050Map.set(pubLower, { relays, eventCreatedAt: ev.created_at });
          if (queuePersist && this.persistenceEnabled) this.pendingNip10050.push(rec);
        }
      }
    }

    if (queuePersist && isNew && this.persistenceEnabled) {
      this.pendingEvents.push(stored);
      this.scheduleFlush();
    }

    if (this.eventsById.size > MAX_MEMORY_EVENTS + 250) {
      this.pruneMemory();
    }
    return isNew;
  }

  private pruneMemory(): void {
    const candidates: NostrEvent[] = [];
    for (const ev of this.eventsById.values()) {
      if (!REPLACEABLE_KINDS.has(ev.kind)) {
        candidates.push(ev);
      }
    }
    candidates.sort((a, b) => a.created_at - b.created_at);
    const excess = this.eventsById.size - MAX_MEMORY_EVENTS;
    for (let i = 0; i < excess && i < candidates.length; i++) {
      this.eventsById.delete(candidates[i].id);
      this.eventRelays.delete(candidates[i].id);
    }
  }

  putEvent(ev: NostrEvent, relayUrl?: string, skipVerify = false): boolean {
    if (!skipVerify && !verifyNostrEvent(ev)) return false;
    return this.indexEventInMemory(ev, relayUrl, true);
  }

  putEvents(events: NostrEvent[], relayUrl?: string, skipVerify = false): number {
    let added = 0;
    for (const ev of events) {
      if (this.putEvent(ev, relayUrl, skipVerify)) added += 1;
    }
    return added;
  }

  queryLocalSync(filters: NostrFilterSpec | NostrFilterSpec[]): NostrEvent[] {
    const list = Array.isArray(filters) ? filters : [filters];
    const matched = new Map<string, NostrEvent>();

    for (const f of list) {
      const candidates: NostrEvent[] = [];
      if (f.ids?.length && f.ids.length <= 20) {
        for (const id of f.ids) {
          const hit = this.eventsById.get(id.toLowerCase());
          if (hit && matchesNostrFilter(hit, f)) candidates.push(hit);
        }
      } else {
        for (const ev of this.eventsById.values()) {
          if (matchesNostrFilter(ev, f)) candidates.push(ev);
        }
      }
      candidates.sort((a, b) => b.created_at - a.created_at);
      const limited = typeof f.limit === 'number' && f.limit > 0
        ? candidates.slice(0, f.limit)
        : candidates;
      for (const ev of limited) {
        matched.set(ev.id, ev);
      }
    }

    return Array.from(matched.values()).sort((a, b) => b.created_at - a.created_at);
  }

  async queryLocal(filters: NostrFilterSpec | NostrFilterSpec[]): Promise<NostrEvent[]> {
    await this.ensureHydrated();
    return this.queryLocalSync(filters);
  }

  getProfileMetaSync(pubHex: string): ProfileMetadata | undefined {
    return this.profileMeta.get(pubHex.toLowerCase())?.meta;
  }

  hasFreshProfileMeta(pubHex: string): boolean {
    return this.profileMeta.has(pubHex.toLowerCase());
  }

  getNip65RelaysSync(pubHex: string): RelayConfig[] | null {
    return this.nip65Map.get(pubHex.toLowerCase())?.relays ?? null;
  }

  getNip65RecordSync(pubHex: string): Nip65CacheRecord | null {
    return this.nip65Map.get(pubHex.toLowerCase()) ?? null;
  }

  getNip10050RelaysSync(pubHex: string): string[] {
    return this.nip10050Map.get(pubHex.toLowerCase())?.relays ?? [];
  }

  getAuthorRelayHints(pubHex: string): string[] {
    const hits = this.authorRelayHits.get(pubHex.toLowerCase());
    if (!hits) return [];
    return Array.from(hits.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([url]) => url);
  }

  getOrCreateRelayStats(url: string): RelayScoreRecord {
    const clean = normalizeRelayUrl(url);
    let rec = this.relayStats.get(clean);
    if (!rec) {
      rec = {
        url: clean,
        rateLimitHits: 0,
        backoffUntil: 0,
        successCount: 0,
        failureCount: 0,
        closedCount: 0,
        avgLatencyMs: null,
        lastSeenAt: 0,
      };
      this.relayStats.set(clean, rec);
    }
    return rec;
  }

  getRelayStatsSync(url: string): RelayScoreRecord | undefined {
    return this.relayStats.get(normalizeRelayUrl(url));
  }

  getAllRelayStats(): RelayScoreRecord[] {
    return Array.from(this.relayStats.values());
  }

  updateRelayStats(
    url: string,
    updater: (rec: RelayScoreRecord) => void
  ): RelayScoreRecord {
    const rec = this.getOrCreateRelayStats(url);
    updater(rec);
    this.pendingRelayStats.set(rec.url, { ...rec });
    this.scheduleFlush();
    return rec;
  }

  scoreRelay(url: string): number {
    const rec = this.relayStats.get(normalizeRelayUrl(url));
    if (!rec) return 50;
    const now = Date.now();
    if (rec.nip66Status === 'dead') return -100;
    if (rec.backoffUntil > now) return -50;
    let score = 50;
    if (rec.nip66Status === 'healthy') score += 15;
    else if (rec.nip66Status === 'degraded') score -= 15;
    score += Math.min(25, rec.successCount * 2);
    score -= Math.min(40, rec.failureCount * 5 + rec.rateLimitHits * 8);
    if (rec.avgLatencyMs !== null) {
      if (rec.avgLatencyMs < 250) score += 15;
      else if (rec.avgLatencyMs < 600) score += 5;
      else if (rec.avgLatencyMs > 1500) score -= 10;
    }
    return Math.max(-100, Math.min(100, score));
  }

  getSummary(): {
    totalEvents: number;
    profilesCached: number;
    nip65Cached: number;
    relaysTracked: number;
  } {
    return {
      totalEvents: this.eventsById.size,
      profilesCached: this.profileMeta.size,
      nip65Cached: this.nip65Map.size,
      relaysTracked: this.relayStats.size,
    };
  }

  async clearAll(): Promise<void> {
    this.eventsById.clear();
    this.replaceableIndex.clear();
    this.profileMeta.clear();
    this.nip65Map.clear();
    this.nip10050Map.clear();
    this.relayStats.clear();
    this.authorRelayHits.clear();
    this.eventRelays.clear();
    this.pendingEvents = [];
    this.pendingNip65 = [];
    this.pendingNip10050 = [];
    this.pendingRelayStats.clear();

    const db = await this.openDb();
    if (!db) return;
    try {
      const tx = db.transaction(
        [STORE_EVENTS, STORE_NIP65, STORE_NIP10050, STORE_RELAY_STATS],
        'readwrite'
      );
      tx.objectStore(STORE_EVENTS).clear();
      tx.objectStore(STORE_NIP65).clear();
      tx.objectStore(STORE_NIP10050).clear();
      tx.objectStore(STORE_RELAY_STATS).clear();
    } catch {
      // ignore
    }
  }
}

export const eventStore = new LocalEventStore();
