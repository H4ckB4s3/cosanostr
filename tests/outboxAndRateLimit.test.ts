import test from 'node:test';
import assert from 'node:assert/strict';
import { ActiveSigner, generateKeyPair } from '../src/lib/nostr/crypto.ts';
import {
  eventStore,
  matchesNostrFilter,
  normalizeRelayUrl,
  parseNip65Tags,
  parseNip10050DmRelays,
} from '../src/lib/nostr/eventStore.ts';
import { applyNip66Events, parseNip66Event } from '../src/lib/nostr/nip66.ts';
import { RelayPoolManager, isRateLimitReason } from '../src/lib/nostr/relays.ts';
import type { NostrEvent } from '../src/lib/types.ts';

class MockRelaySocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static instances: MockRelaySocket[] = [];
  static onReq: ((ws: MockRelaySocket, subId: string, filters: unknown[]) => void) | null = null;
  static onCloseSub: ((ws: MockRelaySocket, subId: string) => void) | null = null;

  url: string;
  readyState = MockRelaySocket.CONNECTING;
  sent: unknown[][] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockRelaySocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === MockRelaySocket.CLOSED) return;
      this.readyState = MockRelaySocket.OPEN;
      this.onopen?.({});
    });
  }

  send(raw: string): void {
    const parsed = JSON.parse(raw) as unknown[];
    this.sent.push(parsed);
    if (parsed[0] === 'REQ') {
      const subId = String(parsed[1]);
      MockRelaySocket.onReq?.(this, subId, parsed.slice(2));
    } else if (parsed[0] === 'CLOSE') {
      const subId = String(parsed[1]);
      MockRelaySocket.onCloseSub?.(this, subId);
    }
  }

  emitServerMessage(frame: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close(code = 1000, reason = ''): void {
    this.readyState = MockRelaySocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

test('eventStore stores replaceable events, matches filters, and parses NIP-10050 DM relays', async () => {
  await eventStore.clearAll();
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);

  const oldMeta = await signer.signEvent({
    kind: 0,
    created_at: 1000,
    tags: [],
    content: JSON.stringify({ name: 'OldName' }),
  });
  const newMeta = await signer.signEvent({
    kind: 0,
    created_at: 2000,
    tags: [],
    content: JSON.stringify({ name: 'NewName', nip05: 'alice@example.com' }),
  });
  const dmList = await signer.signEvent({
    kind: 10050,
    created_at: 2100,
    tags: [
      ['relay', 'wss://auth.nostr1.com/'],
      ['relay', 'wss://nostr.oxtr.dev'],
    ],
    content: '',
  });
  const note = await signer.signEvent({
    kind: 1,
    created_at: 2200,
    tags: [
      ['p', kp.pubHex],
      ['t', 'outbox'],
    ],
    content: 'Hello cache-first world!',
  });

  eventStore.putEvents([oldMeta, newMeta, dmList, note], 'wss://relay.damus.io/');

  // Replaceable event keeps newest metadata
  assert.equal(eventStore.getProfileMetaSync(kp.pubHex)?.name, 'NewName');
  assert.deepEqual(eventStore.queryLocalSync({ authors: [kp.pubHex], kinds: [0] }).map((e) => e.id), [
    newMeta.id,
  ]);

  // NIP-10050 normalized DM relays
  assert.deepEqual(parseNip10050DmRelays(dmList), [
    'wss://auth.nostr1.com',
    'wss://nostr.oxtr.dev',
  ]);
  assert.deepEqual(eventStore.getNip10050RelaysSync(kp.pubHex), [
    'wss://auth.nostr1.com',
    'wss://nostr.oxtr.dev',
  ]);

  // Filter matching checks tags & time bounds
  assert.equal(matchesNostrFilter(note, { authors: [kp.pubHex], kinds: [1], '#t': ['outbox'] }), true);
  assert.equal(matchesNostrFilter(note, { kinds: [1], since: 2300 }), false);

  assert.equal(normalizeRelayUrl('WSS://Relay.Damus.io/'), 'wss://relay.damus.io');
  signer.destroy();
  await eventStore.clearAll();
});

test('parseNip66Event and applyNip66Events classify healthy, degraded, and dead relays', async () => {
  await eventStore.clearAll();
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);

  const healthyEv = await signer.signEvent({
    kind: 30166,
    created_at: 5000,
    tags: [
      ['d', 'wss://relay.good.example/'],
      ['rtt-open', '180'],
    ],
    content: '',
  });
  const degradedEv = await signer.signEvent({
    kind: 30166,
    created_at: 5000,
    tags: [
      ['d', 'wss://relay.slow.example'],
      ['rtt-open', '2500'],
    ],
    content: '',
  });
  const deadEv = await signer.signEvent({
    kind: 30166,
    created_at: 5000,
    tags: [
      ['d', 'wss://relay.dead.example'],
      ['l', 'unreachable'],
    ],
    content: '',
  });

  assert.equal(parseNip66Event(healthyEv)?.status, 'healthy');
  assert.equal(parseNip66Event(degradedEv)?.status, 'degraded');
  assert.equal(parseNip66Event(deadEv)?.status, 'dead');

  const count = applyNip66Events([healthyEv, degradedEv, deadEv]);
  assert.equal(count, 3);
  assert.ok(
    eventStore.scoreRelay('wss://relay.good.example') >
      eventStore.scoreRelay('wss://relay.dead.example')
  );

  signer.destroy();
  await eventStore.clearAll();
});

test('RelayPoolManager handles CLOSED rate-limits with exponential backoff, immediate completion, and NIP-11 concurrency caps', async () => {
  await eventStore.clearAll();
  const originalWs = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    MockRelaySocket as unknown as typeof WebSocket;

  const pool = new RelayPoolManager([
    { url: 'wss://throttled.example', read: true, write: true },
  ]);

  try {
    MockRelaySocket.instances = [];
    MockRelaySocket.onCloseSub = null;
    MockRelaySocket.onReq = (ws, subId) => {
      // Immediately simulate relay rate-limit CLOSED
      queueMicrotask(() => {
        ws.emitServerMessage(['CLOSED', subId, 'rate-limited: slow down']);
      });
    };

    assert.equal(isRateLimitReason('ERROR: rate-limited: slow down'), true);

    const t0 = Date.now();
    // Even with a 5000ms timeout, CLOSED resolves immediately instead of hanging
    const events = await pool.queryOnRelays(
      ['wss://throttled.example'],
      [{ kinds: [1], limit: 10 }],
      { timeoutMs: 5000, priority: 'high' }
    );
    const elapsed = Date.now() - t0;

    assert.deepEqual(events, []);
    assert.ok(elapsed < 1000, `Expected immediate completion on CLOSED, took ${elapsed}ms`);

    const [st] = pool.getStates();
    assert.equal(st.rateLimitHits, 1);
    assert.ok((st.rateLimitedUntil || 0) > Date.now());
    assert.ok((st.reqsPerSec || 6) < 6);

    // Clearing backoff resets cooldown and restores defaults
    pool.clearRateLimitBackoff('wss://throttled.example');
    const [cleared] = pool.getStates();
    assert.equal(cleared.rateLimitedUntil, 0);
    assert.equal(cleared.rateLimitHits, 0);
    assert.equal(cleared.reqsPerSec, 6);

    // NIP-11 max_subscriptions=4 caps concurrent active subs on the relay to max_subscriptions - 2 = 2
    pool.applyNip11Info('wss://throttled.example', {
      name: 'Capped Relay',
      limitation: { max_subscriptions: 4 },
      fetchedAt: Date.now(),
    });
    assert.equal(pool.getStates()[0].maxSubs, 2);

    const activeWhenRequested: number[] = [];
    let closedCount = 0;
    const pendingSubIds: Array<{ ws: MockRelaySocket; subId: string }> = [];

    MockRelaySocket.onReq = (ws, subId) => {
      activeWhenRequested.push(pool.getStates()[0].activeSubs || 0);
      pendingSubIds.push({ ws, subId });
      if (pendingSubIds.length === 2) {
        // Resolve first two via EOSE after short tick so the 3rd queued sub drains cleanly
        setTimeout(() => {
          for (const item of pendingSubIds.splice(0, 2)) {
            item.ws.emitServerMessage(['EOSE', item.subId]);
          }
        }, 40);
      } else if (pendingSubIds.length === 1 && activeWhenRequested.length >= 3) {
        setTimeout(() => {
          for (const item of pendingSubIds.splice(0)) {
            item.ws.emitServerMessage(['EOSE', item.subId]);
          }
        }, 40);
      }
    };
    MockRelaySocket.onCloseSub = () => {
      closedCount += 1;
    };

    await Promise.all([
      pool.queryOnRelays(['wss://throttled.example'], [{ kinds: [1], limit: 1 }], { timeoutMs: 1200 }),
      pool.queryOnRelays(['wss://throttled.example'], [{ kinds: [1], limit: 2 }], { timeoutMs: 1200 }),
      pool.queryOnRelays(['wss://throttled.example'], [{ kinds: [1], limit: 3 }], { timeoutMs: 1200 }),
    ]);

    // Every request observed <= 2 active subs and promptly sent CLOSE after EOSE
    assert.equal(activeWhenRequested.length, 3);
    assert.ok(activeWhenRequested.every((n) => n <= 2));
    assert.equal(closedCount, 3);
  } finally {
    MockRelaySocket.onReq = null;
    MockRelaySocket.onCloseSub = null;
    pool.dispose();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWs;
    await eventStore.clearAll();
  }
});

test('RelayPoolManager NIP-65 outbox routing picks author write relays and skips NIP-66 dead relays', async () => {
  await eventStore.clearAll();
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);

  const nip65Ev = await signer.signEvent({
    kind: 10002,
    created_at: 3000,
    tags: [
      ['r', 'wss://alive-outbox.example', 'write'],
      ['r', 'wss://dead-outbox.example', 'write'],
      ['r', 'wss://read-only.example', 'read'],
    ],
    content: '',
  });
  const nip66Dead = await signer.signEvent({
    kind: 30166,
    created_at: 4000,
    tags: [
      ['d', 'wss://dead-outbox.example'],
      ['l', 'dead'],
    ],
    content: '',
  });

  eventStore.putEvent(nip65Ev);
  applyNip66Events([nip66Dead]);

  const pool = new RelayPoolManager([
    { url: 'wss://fallback-home.example', read: true, write: true },
  ]);
  pool.setNip66Enabled(true);

  const writeRelays = pool.resolveWriteRelaysForAuthor(kp.pubHex, 3);
  assert.equal(writeRelays.includes('wss://alive-outbox.example'), true);
  assert.equal(writeRelays.includes('wss://dead-outbox.example'), false);
  assert.equal(writeRelays.includes('wss://read-only.example'), false);

  pool.dispose();
  signer.destroy();
  await eventStore.clearAll();
});

test('eventStore ignores kind:30166 monitor bloat, defaults local cache ON, and sorts NIP-66 healthy relays', async () => {
  await eventStore.clearAll();
  assert.equal(eventStore.isPersistenceEnabled(), true);

  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);

  const nip66Fast = await signer.signEvent({
    kind: 30166,
    created_at: 5000,
    tags: [
      ['d', 'wss://fast-relay.example'],
      ['rtt-open', '95'],
    ],
    content: '',
  });
  const nip66Normal = await signer.signEvent({
    kind: 30166,
    created_at: 5000,
    tags: [
      ['d', 'wss://normal-relay.example'],
      ['rtt-open', '320'],
    ],
    content: '',
  });
  const regularNote = await signer.signEvent({
    kind: 1,
    created_at: 5001,
    tags: [],
    content: 'Stored user note',
  });

  eventStore.putEvents([nip66Fast, nip66Normal, regularNote]);
  assert.equal(eventStore.queryLocalSync({ kinds: [30166] }).length, 0);
  assert.equal(eventStore.getSummary().totalEvents, 1);

  applyNip66Events([nip66Normal, nip66Fast]);
  const pool = new RelayPoolManager([]);
  const healthy = pool.getHealthyNip66Relays();
  assert.equal(healthy.length, 2);
  assert.equal(healthy[0].url, 'wss://fast-relay.example');
  assert.equal(healthy[1].url, 'wss://normal-relay.example');

  pool.dispose();
  signer.destroy();
  await eventStore.clearAll();
});

test('RelayPoolManager resolves queryOnRelays immediately when a relay socket drops mid-query', async () => {
  await eventStore.clearAll();
  const originalWs = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    MockRelaySocket as unknown as typeof WebSocket;

  const pool = new RelayPoolManager([
    { url: 'wss://flaky.example', read: true, write: true },
  ]);

  try {
    MockRelaySocket.instances = [];
    MockRelaySocket.onCloseSub = null;
    MockRelaySocket.onReq = (ws) => {
      setTimeout(() => {
        ws.close(1006, 'connection dropped');
      }, 20);
    };

    const t0 = Date.now();
    const events = await pool.queryOnRelays(
      ['wss://flaky.example'],
      [{ kinds: [1], limit: 5 }],
      { timeoutMs: 4500, priority: 'high' }
    );
    const elapsed = Date.now() - t0;

    assert.deepEqual(events, []);
    assert.ok(elapsed < 1000, `Expected quick resolution on socket drop, took ${elapsed}ms`);
  } finally {
    MockRelaySocket.onReq = null;
    MockRelaySocket.onCloseSub = null;
    pool.dispose();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWs;
    await eventStore.clearAll();
  }
});

test('parseNip65Tags filters NWC wallet URLs and queryProfileBundle collects notes when one relay returns empty EOSE', async () => {
  await eventStore.clearAll();
  const kp = generateKeyPair();
  const signer = ActiveSigner.fromPrivHex(kp.privHex);

  const nip65WithNwc = await signer.signEvent({
    kind: 10002,
    created_at: 4000,
    tags: [
      ['r', 'wss://nwc.primal.net/ayvjleilmx0al7j2pqt24qed1z7a8s'],
      ['r', 'wss://relay.damus.io', 'write'],
    ],
    content: '',
  });
  const authorNote = await signer.signEvent({
    kind: 1,
    created_at: 4100,
    tags: [],
    content: 'Author profile note recovered cleanly',
  });

  const parsedRelays = parseNip65Tags(nip65WithNwc);
  assert.deepEqual(parsedRelays, [
    { url: 'wss://relay.damus.io', read: false, write: true },
  ]);

  const originalWs = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    MockRelaySocket as unknown as typeof WebSocket;

  const pool = new RelayPoolManager([
    { url: 'wss://empty-fast.example', read: true, write: true },
    { url: 'wss://has-notes.example', read: true, write: true },
  ]);

  try {
    MockRelaySocket.instances = [];
    MockRelaySocket.onCloseSub = null;
    MockRelaySocket.onReq = (ws, subId, filters) => {
      const f = (filters[0] || {}) as { kinds?: number[] };
      if (ws.url === 'wss://empty-fast.example') {
        // Fast empty EOSE
        queueMicrotask(() => ws.emitServerMessage(['EOSE', subId]));
      } else if (ws.url === 'wss://has-notes.example') {
        setTimeout(() => {
          if (f.kinds?.includes(1)) {
            ws.emitServerMessage(['EVENT', subId, authorNote]);
          }
          ws.emitServerMessage(['EOSE', subId]);
        }, 35);
      } else {
        queueMicrotask(() => ws.emitServerMessage(['EOSE', subId]));
      }
    };

    const bundle = await pool.queryProfileBundle(kp.pubHex, {
      limit: 20,
      timeoutMs: 1200,
      forceRefresh: true,
    });
    assert.equal(bundle.noteEvents.length, 1);
    assert.equal(bundle.noteEvents[0].id, authorNote.id);
  } finally {
    MockRelaySocket.onReq = null;
    MockRelaySocket.onCloseSub = null;
    pool.dispose();
    signer.destroy();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWs;
    await eventStore.clearAll();
  }
});


