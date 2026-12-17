import net from 'node:net';
import WebSocket from 'ws';
import { verifyNostrEvent } from '../src/lib/nostr/crypto.ts';
import type { NostrEvent } from '../src/lib/types.ts';
import {
  DEFAULT_DNS_SERVERS,
  isPermittedTargetIP,
  resolveTargetAddresses,
} from './dnsNip05.ts';

export const PROVEN_PUBLIC_NOTE_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://nostr.wine',
  'wss://nostr.mom',
  'wss://offchain.pub',
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://eden.nostr.land',
];

const INDEXER_HOSTS = new Set([
  'purplepag.es',
  'indexer.coracle.social',
  'user.kindpag.es',
]);

const AUTHOR_NOTES_CACHE = new Map<string, { events: NostrEvent[]; ts: number }>();
const AUTHOR_NOTES_TTL_MS = 15_000;

export function isWalletOrIndexerRelayUrl(rawUrl: string): boolean {
  const lower = String(rawUrl || '').trim().toLowerCase();
  if (!lower.startsWith('wss://')) return true;
  if (/nwc\.|nostrwalletconnect|\/v1\/.*secret/i.test(lower)) return true;
  try {
    const u = new URL(lower);
    if (INDEXER_HOSTS.has(u.hostname)) return true;
  } catch {
    return true;
  }
  return false;
}

async function queryRelayDirect(opts: {
  relayUrl: string;
  connectUrl?: string;
  hostHeader?: string;
  servername?: string;
  pubhex: string;
  limit: number;
  until?: number;
  timeoutMs: number;
}): Promise<NostrEvent[]> {
  const {
    relayUrl,
    connectUrl,
    hostHeader,
    servername,
    pubhex,
    limit,
    until,
    timeoutMs,
  } = opts;

  return new Promise((resolve) => {
    const events: NostrEvent[] = [];
    const subId = 'cn-srv-' + Math.random().toString(36).slice(2, 9);
    let settled = false;
    let ws: WebSocket | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(['CLOSE', subId]));
          }
          ws.terminate();
        } catch {
          // ignore
        }
      }
      resolve(events);
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      const wsOpts: WebSocket.ClientOptions & { servername?: string } = {
        handshakeTimeout: Math.min(2500, timeoutMs),
      };
      if (hostHeader) wsOpts.headers = { Host: hostHeader };
      if (servername) wsOpts.servername = servername;

      ws = new WebSocket(connectUrl || relayUrl, wsOpts);
    } catch {
      finish();
      return;
    }

    ws.on('open', () => {
      if (!ws || settled) return;
      const filter: Record<string, unknown> = {
        authors: [pubhex],
        kinds: [1],
        limit,
      };
      if (typeof until === 'number' && Number.isFinite(until) && until > 0) {
        filter.until = Math.floor(until);
      }
      try {
        ws.send(JSON.stringify(['REQ', subId, filter]));
      } catch {
        finish();
      }
    });

    ws.on('message', (data) => {
      if (settled) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!Array.isArray(parsed) || parsed.length < 2) return;
      const type = parsed[0];
      if (type === 'EVENT' && parsed[1] === subId && parsed[2]) {
        const ev = parsed[2] as NostrEvent;
        if (
          ev.kind === 1 &&
          typeof ev.pubkey === 'string' &&
          ev.pubkey.toLowerCase() === pubhex &&
          verifyNostrEvent(ev)
        ) {
          events.push(ev);
        }
      } else if (type === 'EOSE' && parsed[1] === subId) {
        finish();
      } else if (type === 'CLOSED' && parsed[1] === subId) {
        finish();
      }
    });

    ws.on('error', finish);
    ws.on('close', finish);
  });
}

async function resolveExtraRelayTarget(relayUrl: string): Promise<{
  relayUrl: string;
  connectUrl: string;
  hostHeader: string;
  servername: string;
} | null> {
  if (isWalletOrIndexerRelayUrl(relayUrl)) return null;
  let parsed: URL;
  try {
    parsed = new URL(relayUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'wss:') return null;
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 443;

  if (net.isIP(host) !== 0) {
    if (!isPermittedTargetIP(host, false)) return null;
    return {
      relayUrl,
      connectUrl: relayUrl,
      hostHeader: parsed.host,
      servername: host,
    };
  }

  const dnsServers = DEFAULT_DNS_SERVERS.map((d) => d.ip).filter(
    (ip) => !ip.startsWith('127.') && ip !== '::1'
  );
  try {
    const resolved = await resolveTargetAddresses(host, dnsServers, {
      port,
      dnssec: false,
      allowLocal: false,
    });
    const publicIp = resolved.addresses.find((ip) => isPermittedTargetIP(ip, false));
    if (!publicIp) return null;
    const formattedIp = net.isIP(publicIp) === 6 ? `[${publicIp}]` : publicIp;
    const pathname = (parsed.pathname || '/') + (parsed.search || '');
    return {
      relayUrl,
      connectUrl: `wss://${formattedIp}:${port}${pathname}`,
      hostHeader: port === 443 ? host : `${host}:${port}`,
      servername: host,
    };
  } catch {
    return null;
  }
}

export async function fetchAuthorNotesServer(opts: {
  pubhex: string;
  extraRelays?: string[];
  limit?: number;
  until?: number;
  timeoutMs?: number;
  bypassCache?: boolean;
}): Promise<NostrEvent[]> {
  const cleanPub = String(opts.pubhex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) {
    throw new Error('Invalid author hex pubkey');
  }

  const limit = Math.max(1, Math.min(80, Math.floor(Number(opts.limit) || 40)));
  const until =
    typeof opts.until === 'number' && Number.isFinite(opts.until) && opts.until > 0
      ? Math.floor(opts.until)
      : undefined;
  const timeoutMs = Math.max(1500, Math.min(6000, Number(opts.timeoutMs) || 3200));
  const cacheKey = `${cleanPub}:${limit}`;

  if (!opts.bypassCache && !until) {
    const cached = AUTHOR_NOTES_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < AUTHOR_NOTES_TTL_MS) {
      return cached.events;
    }
  }

  const baseSet = new Set(PROVEN_PUBLIC_NOTE_RELAYS);
  const rawExtras = Array.isArray(opts.extraRelays)
    ? opts.extraRelays
        .map((r) => String(r || '').trim())
        .filter((r) => r.startsWith('wss://') && !baseSet.has(r) && !isWalletOrIndexerRelayUrl(r))
        .slice(0, 3)
    : [];

  const extraTargets = (
    await Promise.all(rawExtras.map((r) => resolveExtraRelayTarget(r)))
  ).filter((t): t is NonNullable<typeof t> => Boolean(t));

  const queries = [
    ...PROVEN_PUBLIC_NOTE_RELAYS.map((relayUrl) =>
      queryRelayDirect({
        relayUrl,
        pubhex: cleanPub,
        limit,
        until,
        timeoutMs,
      })
    ),
    ...extraTargets.map((t) =>
      queryRelayDirect({
        relayUrl: t.relayUrl,
        connectUrl: t.connectUrl,
        hostHeader: t.hostHeader,
        servername: t.servername,
        pubhex: cleanPub,
        limit,
        until,
        timeoutMs,
      })
    ),
  ];

  const results = await Promise.allSettled(queries);
  const dedup = new Map<string, NostrEvent>();
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const ev of r.value) {
      dedup.set(ev.id, ev);
    }
  }

  const sorted = Array.from(dedup.values())
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, limit);

  if (!until && sorted.length > 0) {
    if (AUTHOR_NOTES_CACHE.size > 200) AUTHOR_NOTES_CACHE.clear();
    AUTHOR_NOTES_CACHE.set(cacheKey, { events: sorted, ts: Date.now() });
  }

  return sorted;
}
