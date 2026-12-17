import {
  finalizeEvent,
  getPublicKey,
  nip04,
  nip19,
  nip44,
  verifyEvent,
  type EventTemplate,
  type VerifiedEvent,
} from 'nostr-tools';
import { createAndroidBridgeWebSocket } from './relays.ts';
import { isNativeAndroid, nativeOpenExternal } from '../native/androidBridge.ts';
import type { NostrEvent } from '../types.ts';

export const DEFAULT_NIP46_RELAYS = [
  'wss://relay.nsec.app',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.primal.net',
];

export interface ParsedBunkerTarget {
  remotePubkeyHex: string;
  relays: string[];
  secret?: string;
}

function bytesToHexLocal(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function normalizeRelayUrl(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!/^wss?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function decodePubkeyToHex(raw: string): string | null {
  const clean = String(raw || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    return clean.toLowerCase();
  }
  if (/^npub1/i.test(clean)) {
    try {
      const dec = nip19.decode(clean.toLowerCase());
      if (dec.type === 'npub') return dec.data.toLowerCase();
      if (dec.type === 'nprofile') return dec.data.pubkey.toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
}

export async function parseBunkerTarget(input: string): Promise<ParsedBunkerTarget> {
  const raw = String(input || '').trim().replace(/^nostr:/i, '');
  if (!raw) {
    throw new Error('Enter a bunker:// URI or NIP-05 address');
  }

  if (/^bunker:\/\//i.test(raw)) {
    const withoutScheme = raw.slice('bunker://'.length);
    const qIdx = withoutScheme.indexOf('?');
    const authorityPart = (qIdx >= 0 ? withoutScheme.slice(0, qIdx) : withoutScheme).replace(/\/+$/, '');
    const queryPart = qIdx >= 0 ? withoutScheme.slice(qIdx + 1) : '';

    const remotePubkeyHex = decodePubkeyToHex(authorityPart);
    if (!remotePubkeyHex) {
      throw new Error('Invalid pubkey in bunker:// URI (expected 64-char hex or npub1...)');
    }

    const params = new URLSearchParams(queryPart);
    const relays = Array.from(
      new Set(
        params
          .getAll('relay')
          .map(normalizeRelayUrl)
          .filter((u): u is string => Boolean(u))
      )
    );
    const secretRaw = params.get('secret');
    const secret = secretRaw !== null && secretRaw.length > 0 ? secretRaw : undefined;

    return {
      remotePubkeyHex,
      relays: relays.length ? relays : [...DEFAULT_NIP46_RELAYS],
      secret,
    };
  }

  // NIP-05 address lookup for NIP-46 signer (user@domain.tld)
  const nip05Match = raw.match(/^([a-zA-Z0-9._-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z0-9-]{2,})$/);
  if (nip05Match) {
    const [, name, domain] = nip05Match;
    const url = `https://${domain.toLowerCase()}/.well-known/nostr.json?name=${encodeURIComponent(name.toLowerCase())}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`NIP-05 signer lookup failed (${res.status}) for ${raw}`);
    }
    const data = (await res.json()) as {
      names?: Record<string, string>;
      nip46?: Record<string, string[]>;
    };
    const hex = data.names?.[name] || data.names?.[name.toLowerCase()];
    if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error(`No pubkey found in nostr.json for ${raw}`);
    }
    const rawRelays = data.nip46?.[hex] || data.nip46?.[hex.toLowerCase()] || [];
    const relays = Array.from(
      new Set(rawRelays.map(normalizeRelayUrl).filter((u): u is string => Boolean(u)))
    );
    return {
      remotePubkeyHex: hex.toLowerCase(),
      relays: relays.length ? relays : [...DEFAULT_NIP46_RELAYS],
    };
  }

  throw new Error('Invalid bunker:// URI or NIP-05 Nostr Connect address');
}

export function buildNostrConnectUri(params: {
  clientPubkey: string;
  relays: string[];
  secret: string;
  name?: string;
  url?: string;
  perms?: string[];
}): string {
  const relays = params.relays.length ? params.relays : DEFAULT_NIP46_RELAYS;
  const qp = new URLSearchParams();
  for (const r of relays) {
    qp.append('relay', r);
  }
  qp.set('secret', params.secret);
  if (params.perms && params.perms.length) {
    qp.set('perms', params.perms.join(','));
  }
  if (params.name) {
    qp.set('name', params.name);
  }
  if (params.url && /^https?:\/\//i.test(params.url)) {
    qp.set('url', params.url);
  }
  return `nostrconnect://${params.clientPubkey.toLowerCase()}?${qp.toString()}`;
}

interface PendingRpc {
  resolve: (value: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface Nip46RpcResponse {
  id?: string;
  result?: string;
  error?: string;
  method?: string;
  params?: string[];
}

export class Nip46Client {
  private readonly clientSecret: Uint8Array;
  private readonly clientPubHex: string;
  private relays: string[];
  private remotePubHex: string | null;
  private sockets = new Map<string, WebSocket>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private seenEvents = new Set<string>();
  private pendingRpcs = new Map<string, PendingRpc>();
  private subId = 'n46-' + Math.random().toString(36).slice(2, 10);
  private reqSince = Math.floor(Date.now() / 1000) - 180;
  private closed = false;
  private preferNip04 = false;

  private incomingSecretMatcher: {
    secret: string;
    onMatched: (remotePubHex: string) => void;
  } | null = null;

  private focusListener: (() => void) | null = null;
  private visibilityListener: (() => void) | null = null;

  private constructor(
    clientSecret: Uint8Array,
    relays: string[],
    remotePubHex: string | null = null
  ) {
    this.clientSecret = clientSecret;
    this.clientPubHex = getPublicKey(clientSecret).toLowerCase();
    this.relays = Array.from(
      new Set(relays.map(normalizeRelayUrl).filter((u): u is string => Boolean(u)))
    );
    if (!this.relays.length) {
      this.relays = [...DEFAULT_NIP46_RELAYS];
    }
    this.remotePubHex = remotePubHex;
    this.installLifecycleReconnect();
  }

  private installLifecycleReconnect(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const kick = () => {
      if (this.closed) return;
      this.ensureConnectedAndSubscribed();
    };
    this.focusListener = kick;
    this.visibilityListener = () => {
      if (document.visibilityState === 'visible') kick();
    };
    window.addEventListener('focus', this.focusListener);
    document.addEventListener('visibilitychange', this.visibilityListener);
  }

  private openSocket(url: string): WebSocket {
    if (isNativeAndroid()) {
      return createAndroidBridgeWebSocket(url, '', '');
    }
    return new WebSocket(url);
  }

  private sendReq(ws: WebSocket): void {
    if (ws.readyState !== 1) return;
    try {
      ws.send(
        JSON.stringify([
          'REQ',
          this.subId,
          {
            kinds: [24133],
            '#p': [this.clientPubHex],
            since: this.reqSince,
          },
        ])
      );
    } catch {
      // ignore send errors
    }
  }

  private connectRelay(url: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const existing = this.sockets.get(url);
    if (existing && existing.readyState === 1) {
      this.sendReq(existing);
      return Promise.resolve();
    }
    if (existing && existing.readyState === 0) {
      return new Promise((resolve) => {
        const check = setInterval(() => {
          const cur = this.sockets.get(url);
          if (!cur || cur.readyState !== 0 || this.closed) {
            clearInterval(check);
            resolve();
          }
        }, 80);
        setTimeout(() => {
          clearInterval(check);
          resolve();
        }, 4000);
      });
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const ws = this.openSocket(url);
      this.sockets.set(url, ws);

      const openTimeout = setTimeout(done, 4500);

      ws.onopen = () => {
        clearTimeout(openTimeout);
        if (this.closed) {
          ws.close();
          done();
          return;
        }
        this.sendReq(ws);
        done();
      };

      ws.onmessage = (msg) => {
        void this.handleMessage(url, typeof msg.data === 'string' ? msg.data : '');
      };

      ws.onerror = () => {
        clearTimeout(openTimeout);
        done();
      };

      ws.onclose = () => {
        clearTimeout(openTimeout);
        if (this.sockets.get(url) === ws) {
          this.sockets.delete(url);
        }
        done();
        if (!this.closed) {
          const prevTimer = this.reconnectTimers.get(url);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            this.reconnectTimers.delete(url);
            if (!this.closed) {
              void this.connectRelay(url);
            }
          }, 1200);
          this.reconnectTimers.set(url, timer);
        }
      };
    });
  }

  private ensureConnectedAndSubscribed(): void {
    for (const url of this.relays) {
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState > 1) {
        void this.connectRelay(url);
      } else if (ws.readyState === 1) {
        this.sendReq(ws);
      }
    }
  }

  private async ensureAtLeastOneRelayOpen(timeoutMs = 7000): Promise<void> {
    const start = Date.now();
    await Promise.race([
      Promise.allSettled(this.relays.map((u) => this.connectRelay(u))),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ]);

    const openCount = Array.from(this.sockets.values()).filter((s) => s.readyState === 1).length;
    if (openCount === 0 && Date.now() - start < timeoutMs) {
      await new Promise<void>((r) => setTimeout(r, 800));
    }
    const finalOpen = Array.from(this.sockets.values()).filter((s) => s.readyState === 1).length;
    if (finalOpen === 0) {
      throw new Error('Could not reach any NIP-46 signer relays');
    }
  }

  private async decryptIncoming(senderPubHex: string, ciphertext: string): Promise<string> {
    const looksNip04 = ciphertext.includes('?iv=');
    if (looksNip04) {
      try {
        return nip04.decrypt(this.clientSecret, senderPubHex, ciphertext);
      } catch {
        // fall through to NIP-44 attempt
      }
    }
    try {
      const convKey = nip44.v2.utils.getConversationKey(this.clientSecret, senderPubHex);
      return nip44.v2.decrypt(ciphertext, convKey);
    } catch {
      const plain = nip04.decrypt(this.clientSecret, senderPubHex, ciphertext);
      this.preferNip04 = true;
      return plain;
    }
  }

  private encryptOutgoing(targetPubHex: string, plaintext: string): string {
    if (this.preferNip04) {
      return nip04.encrypt(this.clientSecret, targetPubHex, plaintext);
    }
    const convKey = nip44.v2.utils.getConversationKey(this.clientSecret, targetPubHex);
    return nip44.v2.encrypt(plaintext, convKey);
  }

  private async handleMessage(_relayUrl: string, raw: string): Promise<void> {
    if (this.closed || !raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || parsed[0] !== 'EVENT') return;
    const ev = parsed[2] as VerifiedEvent | undefined;
    if (!ev || ev.kind !== 24133 || typeof ev.id !== 'string') return;
    if (this.seenEvents.has(ev.id)) return;
    this.seenEvents.add(ev.id);

    try {
      if (!verifyEvent(ev)) return;
    } catch {
      return;
    }

    const sender = ev.pubkey.toLowerCase();
    let payloadJson: string;
    try {
      payloadJson = await this.decryptIncoming(sender, ev.content);
    } catch {
      return;
    }

    let msg: Nip46RpcResponse;
    try {
      msg = JSON.parse(payloadJson) as Nip46RpcResponse;
    } catch {
      return;
    }

    // Incoming nostrconnect:// approval from Amber
    if (this.incomingSecretMatcher) {
      const expectedSecret = this.incomingSecretMatcher.secret;
      const resultMatches =
        msg.result === expectedSecret ||
        msg.result === 'ack' ||
        (msg.method === 'connect' &&
          Array.isArray(msg.params) &&
          (!msg.params[1] || msg.params[1] === expectedSecret));

      if (resultMatches) {
        const cb = this.incomingSecretMatcher.onMatched;
        this.incomingSecretMatcher = null;
        this.remotePubHex = sender;
        cb(sender);
        return;
      }
    }

    // Standard RPC response matching id
    if (!msg.id) return;
    const pending = this.pendingRpcs.get(msg.id);
    if (!pending) return;

    // Handle NIP-46 auth_url challenge gracefully without killing the RPC prematurely
    if (msg.result === 'auth_url' && msg.error && /^https?:\/\//i.test(msg.error)) {
      if (isNativeAndroid()) {
        nativeOpenExternal(msg.error);
      } else if (typeof window !== 'undefined') {
        window.open(msg.error, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    this.pendingRpcs.delete(msg.id);
    clearTimeout(pending.timer);

    if (msg.error) {
      const errLower = msg.error.toLowerCase();
      if (pending.method === 'connect' && errLower.includes('already connected')) {
        pending.resolve('ack');
        return;
      }
      if (pending.method === 'connect' && errLower.includes('invalid secret')) {
        pending.reject(
          new Error(
            'Signer rejected the secret. Amber bunker:// secrets are one-time use — generate a fresh bunker:// URI in Amber or use Amber QR / Android Signer (NIP-55).'
          )
        );
        return;
      }
      pending.reject(new Error(msg.error));
      return;
    }

    pending.resolve(typeof msg.result === 'string' ? msg.result : '');
  }

  private async sendRpc(
    method: string,
    params: string[],
    timeoutMs = 45000
  ): Promise<string> {
    if (this.closed) {
      throw new Error('NIP-46 signer session is closed');
    }
    if (!this.remotePubHex) {
      throw new Error('Remote signer pubkey not established yet');
    }

    await this.ensureAtLeastOneRelayOpen(7000);
    this.ensureConnectedAndSubscribed();

    const id = 'rpc-' + Math.random().toString(36).slice(2, 12);
    const reqObj = { id, method, params };
    const encrypted = this.encryptOutgoing(this.remotePubHex, JSON.stringify(reqObj));
    const event = finalizeEvent(
      {
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', this.remotePubHex]],
        content: encrypted,
      },
      this.clientSecret
    );

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Remote signer timed out waiting for ${method} approval`));
      }, timeoutMs);

      this.pendingRpcs.set(id, { resolve, reject, timer, method });

      const frame = JSON.stringify(['EVENT', event]);
      let sent = 0;
      for (const ws of this.sockets.values()) {
        if (ws.readyState === 1) {
          try {
            ws.send(frame);
            sent += 1;
          } catch {
            // ignore failed socket send
          }
        }
      }
      if (sent === 0) {
        this.pendingRpcs.delete(id);
        clearTimeout(timer);
        reject(new Error('No open NIP-46 relays available to send request'));
      }
    });
  }

  static listenForNostrConnect(opts: {
    clientSecret: Uint8Array;
    relays: string[];
    secret: string;
    abortSignal?: AbortSignal;
  }): Promise<{ client: Nip46Client; userPubHex: string }> {
    const client = new Nip46Client(opts.clientSecret, opts.relays, null);

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        opts.abortSignal?.removeEventListener('abort', onAbort);
        client.close();
        reject(err);
      };

      const onAbort = () => {
        fail(new Error('Nostr Connect session cancelled'));
      };

      if (opts.abortSignal?.aborted) {
        onAbort();
        return;
      }
      opts.abortSignal?.addEventListener('abort', onAbort);

      const overallTimer = setTimeout(() => {
        fail(new Error('Timed out waiting for Amber / remote signer approval'));
      }, 180_000);

      client.incomingSecretMatcher = {
        secret: opts.secret,
        onMatched: (remotePubHex) => {
          void (async () => {
            try {
              const userPub = (await client.getPublicKey()).toLowerCase();
              if (settled) return;
              settled = true;
              clearTimeout(overallTimer);
              opts.abortSignal?.removeEventListener('abort', onAbort);
              resolve({
                client,
                userPubHex: /^[0-9a-f]{64}$/.test(userPub) ? userPub : remotePubHex,
              });
            } catch {
              // If signer pubkey itself is user key and refuses follow-up call, still succeed
              if (settled) return;
              settled = true;
              clearTimeout(overallTimer);
              opts.abortSignal?.removeEventListener('abort', onAbort);
              resolve({ client, userPubHex: remotePubHex });
            }
          })();
        },
      };

      void client.ensureAtLeastOneRelayOpen(9000).catch((err) => {
        fail(err instanceof Error ? err : new Error('Failed to open NIP-46 relays'));
      });
    });
  }

  static async connectWithBunker(
    uriOrNip05: string,
    clientSecret: Uint8Array
  ): Promise<{ client: Nip46Client; userPubHex: string; bunkerUri: string }> {
    const target = await parseBunkerTarget(uriOrNip05);
    const client = new Nip46Client(clientSecret, target.relays, target.remotePubkeyHex);
    try {
      await client.ensureAtLeastOneRelayOpen(8000);
      const connectParams = target.secret
        ? [target.remotePubkeyHex, target.secret]
        : [target.remotePubkeyHex];
      await client.sendRpc('connect', connectParams, 35_000);
      const userPubHex = await client.getPublicKey();
      return {
        client,
        userPubHex: userPubHex.toLowerCase(),
        bunkerUri: uriOrNip05.trim(),
      };
    } catch (err) {
      client.close();
      throw err instanceof Error ? err : new Error('NIP-46 bunker connection failed');
    }
  }

  static restore(
    clientSecretHex: string,
    relays: string[],
    remotePubHex: string
  ): Nip46Client {
    const cleanHex = String(clientSecretHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHex)) {
      throw new Error('Invalid NIP-46 client secret');
    }
    const secretBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      secretBytes[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
    }
    const client = new Nip46Client(secretBytes, relays, remotePubHex.toLowerCase());
    client.ensureConnectedAndSubscribed();
    return client;
  }

  getClientSecretHex(): string {
    return bytesToHexLocal(this.clientSecret);
  }

  getSessionData(): {
    clientSecretHex: string;
    remotePubHex: string;
    relays: string[];
  } | null {
    if (!this.remotePubHex) return null;
    return {
      clientSecretHex: this.getClientSecretHex(),
      remotePubHex: this.remotePubHex,
      relays: [...this.relays],
    };
  }

  async getPublicKey(): Promise<string> {
    const res = (await this.sendRpc('get_public_key', [], 25_000)).trim();
    const hex = decodePubkeyToHex(res);
    if (!hex) {
      throw new Error('Remote signer returned an invalid public key');
    }
    return hex;
  }

  async signEvent(template: EventTemplate): Promise<NostrEvent> {
    const rawSigned = await this.sendRpc('sign_event', [JSON.stringify(template)], 60_000);
    const parsed = JSON.parse(rawSigned) as NostrEvent;
    if (!verifyEvent(parsed as unknown as VerifiedEvent)) {
      throw new Error('Remote signer returned an invalid event signature');
    }
    return parsed;
  }

  async nip44Encrypt(peerPubHex: string, plaintext: string): Promise<string> {
    return this.sendRpc('nip44_encrypt', [peerPubHex.toLowerCase(), plaintext], 45_000);
  }

  async nip44Decrypt(peerPubHex: string, ciphertext: string): Promise<string> {
    return this.sendRpc('nip44_decrypt', [peerPubHex.toLowerCase(), ciphertext], 45_000);
  }

  async nip04Encrypt(peerPubHex: string, plaintext: string): Promise<string> {
    return this.sendRpc('nip04_encrypt', [peerPubHex.toLowerCase(), plaintext], 45_000);
  }

  async nip04Decrypt(peerPubHex: string, ciphertext: string): Promise<string> {
    return this.sendRpc('nip04_decrypt', [peerPubHex.toLowerCase(), ciphertext], 45_000);
  }

  close(): void {
    this.closed = true;
    this.incomingSecretMatcher = null;

    if (typeof window !== 'undefined' && this.focusListener) {
      window.removeEventListener('focus', this.focusListener);
      this.focusListener = null;
    }
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }

    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();

    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('NIP-46 signer session closed'));
      this.pendingRpcs.delete(id);
    }

    for (const ws of this.sockets.values()) {
      try {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.close();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
  }
}
