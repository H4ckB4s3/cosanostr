import { finalizeEvent, getPublicKey, nip04 } from 'nostr-tools';
import {
  getActiveDnsServers,
  getResolverSettings,
  isValidLightningAddress,
} from '../identity/resolver.ts';
import { nativeApiFetch } from '../native/androidBridge.ts';
import type { WalletConnection, WalletType } from '../types.ts';
import { ActiveSigner, bytesToHex, hexToBytes } from './crypto.ts';
import { loadStoredRelays } from './relays.ts';

export const WALLETS_STORAGE_KEY = 'cosanostr-wallets-v1';

declare global {
  interface Window {
    webln?: {
      enable(): Promise<void>;
      sendPayment(paymentRequest: string): Promise<{ preimage?: string }>;
      getInfo?(): Promise<{ node?: { alias?: string } }>;
      getBalance?(): Promise<{ balance?: number }>;
    };
  }
}

export function loadWallets(): WalletConnection[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(WALLETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WalletConnection[]) : [];
  } catch {
    return [];
  }
}

export function saveWallets(list: WalletConnection[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(WALLETS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

export function clearAllWallets(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(WALLETS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function getActiveWallet(list: WalletConnection[] = loadWallets()): WalletConnection | null {
  return list.find((w) => w.active) || null;
}

export function setActiveWallet(id: string): WalletConnection[] {
  const list = loadWallets();
  const next = list.map((w) => ({ ...w, active: w.id === id }));
  saveWallets(next);
  return next;
}

export function addOrUpdateWallet(
  input: Omit<WalletConnection, 'id' | 'connectedAt'> & { id?: string }
): WalletConnection[] {
  const list = loadWallets();
  const id =
    input.id ||
    `${input.type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const entry: WalletConnection = {
    ...input,
    id,
    connectedAt: Date.now(),
  };
  const filtered = list.filter((w) => w.id !== id);
  const next = entry.active
    ? [...filtered.map((w) => ({ ...w, active: false })), entry]
    : [...filtered, entry];
  saveWallets(next);
  return next;
}

export function removeWallet(id: string): WalletConnection[] {
  const list = loadWallets().filter((w) => w.id !== id);
  if (list.length > 0 && !list.some((w) => w.active)) {
    list[0] = { ...list[0], active: true };
  }
  saveWallets(list);
  return list;
}

export interface ParsedNwcUri {
  walletPubkey: string;
  relays: string[];
  secretHex: string;
  lud16?: string;
}

export function parseNwcUri(rawUri: string): ParsedNwcUri | null {
  const s = String(rawUri || '').trim();
  if (!s) return null;
  // Support nostr+walletconnect://..., nostr+walletconnect:..., clink://..., ndebit://...
  const normalized = s.replace(/^clink:\/\//i, 'nostr+walletconnect://').replace(/^ndebit:\/\//i, 'nostr+walletconnect://');
  if (!/^nostr\+walletconnect:/i.test(normalized)) return null;
  try {
    const u = new URL(normalized.replace(/^nostr\+walletconnect:/i, 'https:'));
    const walletPubkey = (u.hostname || u.pathname.replace(/^\/+/, '')).trim().toLowerCase();
    const secretHex = (u.searchParams.get('secret') || '').trim().toLowerCase();
    const relays = u.searchParams
      .getAll('relay')
      .map((r) => r.trim())
      .filter((r) => /^wss?:\/\//i.test(r));
    const lud16 = (u.searchParams.get('lud16') || '').trim() || undefined;
    if (!/^[0-9a-f]{64}$/.test(walletPubkey) || !/^[0-9a-f]{64}$/.test(secretHex) || !relays.length) {
      return null;
    }
    return { walletPubkey, relays, secretHex, lud16 };
  } catch {
    return null;
  }
}

export function validateWalletInput(
  type: WalletType,
  value: string,
  mintUrl?: string
): { ok: boolean; error?: string; label?: string; normalized?: string; lud16?: string } {
  const v = value.trim();
  if (type === 'nwc') {
    const parsed = parseNwcUri(v);
    if (!parsed) {
      return {
        ok: false,
        error: 'Invalid NWC URI. Expected nostr+walletconnect://<pubkey>?relay=wss://...&secret=...',
      };
    }
    return {
      ok: true,
      label: parsed.lud16 || `NWC (${parsed.walletPubkey.slice(0, 8)}…)`,
      normalized: v,
      lud16: parsed.lud16,
    };
  }
  if (type === 'clinkdeb') {
    const parsedNwc = parseNwcUri(v);
    if (parsedNwc) {
      return {
        ok: true,
        label: parsedNwc.lud16 || `Clinkdeb (${parsedNwc.walletPubkey.slice(0, 8)}…)`,
        normalized: v,
        lud16: parsedNwc.lud16,
      };
    }
    if (/^(clink|ndebit|nostr\+walletconnect):\/\//i.test(v) || /^[0-9a-f]{64}$/i.test(v)) {
      return {
        ok: true,
        label: `Clinkdeb (${v.slice(0, 14)}…)`,
        normalized: v,
      };
    }
    return {
      ok: false,
      error: 'Enter a valid Clinkdeb URI (clink://, ndebit://, nostr+walletconnect://, or wallet pubkey)',
    };
  }
  if (type === 'nip60') {
    const mint = (mintUrl || v).trim();
    try {
      const u = new URL(mint);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        return { ok: false, error: 'Cashu Mint URL must start with https://' };
      }
      return {
        ok: true,
        label: `NIP-60 (${u.hostname})`,
        normalized: u.toString().replace(/\/$/, ''),
      };
    } catch {
      return { ok: false, error: 'Enter a valid Cashu Mint URL (e.g. https://mint.minibits.cash/Bitcoin)' };
    }
  }
  if (type === 'webln') {
    if (typeof window === 'undefined' || !window.webln) {
      return { ok: false, error: 'No WebLN browser extension detected (install Alby or similar)' };
    }
    return { ok: true, label: 'WebLN Extension', normalized: 'webln://extension' };
  }
  if (type === 'lnaddress') {
    if (!isValidLightningAddress(v)) {
      return { ok: false, error: 'Invalid Lightning address (user@domain)' };
    }
    return { ok: true, label: v, normalized: v, lud16: v };
  }
  return { ok: false, error: 'Unsupported wallet type' };
}

export async function sendNwcRequest(
  rawUri: string,
  method: 'get_info' | 'get_balance' | 'pay_invoice',
  params: Record<string, unknown> = {},
  timeoutMs = 12000
): Promise<{ result?: Record<string, unknown>; error?: { code?: string; message?: string } }> {
  const parsed = parseNwcUri(rawUri);
  if (!parsed) {
    return { error: { code: 'INVALID_URI', message: 'Invalid NWC connection URI' } };
  }

  const secretBytes = hexToBytes(parsed.secretHex);
  const clientPubHex = getPublicKey(secretBytes).toLowerCase();
  const payload = JSON.stringify({ method, params });
  const encrypted = await nip04.encrypt(secretBytes, parsed.walletPubkey, payload);
  const reqEvent = finalizeEvent(
    {
      kind: 23194,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', parsed.walletPubkey]],
      content: encrypted,
    },
    secretBytes
  );

  const relayUrl = parsed.relays[0];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: {
      result?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const ws = new WebSocket(relayUrl);
    const subId = `nwc-${bytesToHex(secretBytes.slice(0, 4))}-${Date.now()}`;
    const timer = setTimeout(() => {
      finish({ error: { code: 'TIMEOUT', message: `Wallet relay timed out (${relayUrl})` } });
    }, timeoutMs);

    ws.onopen = () => {
      ws.send(
        JSON.stringify([
          'REQ',
          subId,
          {
            kinds: [23195],
            authors: [parsed.walletPubkey],
            '#p': [clientPubHex],
            '#e': [reqEvent.id],
          },
        ])
      );
      ws.send(JSON.stringify(['EVENT', reqEvent]));
    };

    ws.onmessage = async (msg) => {
      try {
        const frame = JSON.parse(String(msg.data)) as unknown[];
        if (!Array.isArray(frame)) return;
        if (frame[0] === 'EVENT' && frame[2] && typeof frame[2] === 'object') {
          const ev = frame[2] as { kind?: number; pubkey?: string; content?: string };
          if (ev.kind === 23195 && ev.pubkey?.toLowerCase() === parsed.walletPubkey && ev.content) {
            const plain = await nip04.decrypt(secretBytes, parsed.walletPubkey, ev.content);
            const parsedResp = JSON.parse(plain) as {
              result_type?: string;
              result?: Record<string, unknown>;
              error?: { code?: string; message?: string };
            };
            finish({ result: parsedResp.result, error: parsedResp.error });
          }
        }
      } catch {
        // ignore malformed relay frames
      }
    };

    ws.onerror = () => {
      finish({ error: { code: 'RELAY_ERROR', message: `Failed to connect to ${relayUrl}` } });
    };
  });
}

export interface LnurlCheckResult {
  valid: boolean;
  address: string;
  callback?: string;
  minSendable?: number;
  maxSendable?: number;
  commentAllowed?: number;
  allowsNostr?: boolean;
  nostrPubkey?: string;
  error?: string;
}

export async function checkLightningAddressRemote(rawAddress: string): Promise<LnurlCheckResult> {
  const address = String(rawAddress || '').trim();
  if (!isValidLightningAddress(address)) {
    return { valid: false, address, error: 'Invalid Lightning address format' };
  }
  if (/^lnurl1/i.test(address) || /^lno1/i.test(address)) {
    return { valid: true, address };
  }

  const settings = getResolverSettings();
  const dnsServers = getActiveDnsServers().map((d) => d.ip);

  // 1. Try server / native DNS proxy (handles HNS/DNS/ENS & avoids CORS)
  try {
    const resp = await nativeApiFetch('/api/lnurl/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        address,
        dnsServers,
        allowLocal: settings.allowLocalDns,
      }),
    });
    const data = (await resp.json()) as LnurlCheckResult;
    if (resp.ok && data.valid) {
      return data;
    }
    if (data?.error) {
      // Fallback to direct browser fetch just in case
      const at = address.lastIndexOf('@');
      const user = address.slice(0, at);
      const domain = address.slice(at + 1);
      try {
        const directResp = await fetch(
          `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`,
          { cache: 'no-store' }
        );
        if (directResp.ok) {
          const j = (await directResp.json()) as Record<string, unknown>;
          if (j?.tag === 'payRequest' && typeof j.callback === 'string') {
            return {
              valid: true,
              address,
              callback: j.callback,
              minSendable: Number(j.minSendable) || 1000,
              maxSendable: Number(j.maxSendable) || 100000000,
              commentAllowed: Number(j.commentAllowed) || 0,
              allowsNostr: Boolean(j.allowsNostr),
              nostrPubkey: typeof j.nostrPubkey === 'string' ? j.nostrPubkey : undefined,
            };
          }
        }
      } catch {
        // ignore
      }
      return { valid: false, address, error: data.error };
    }
  } catch {
    // ignore and try direct browser
  }

  const at = address.lastIndexOf('@');
  const user = address.slice(0, at);
  const domain = address.slice(at + 1);
  try {
    const directResp = await fetch(
      `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`,
      { cache: 'no-store' }
    );
    if (directResp.ok) {
      const j = (await directResp.json()) as Record<string, unknown>;
      if (j?.tag === 'payRequest' && typeof j.callback === 'string') {
        return {
          valid: true,
          address,
          callback: j.callback,
          minSendable: Number(j.minSendable) || 1000,
          maxSendable: Number(j.maxSendable) || 100000000,
          commentAllowed: Number(j.commentAllowed) || 0,
          allowsNostr: Boolean(j.allowsNostr),
          nostrPubkey: typeof j.nostrPubkey === 'string' ? j.nostrPubkey : undefined,
        };
      }
    }
  } catch {
    // ignore
  }

  return {
    valid: false,
    address,
    error: 'Could not reach LNURL-pay endpoint for this Lightning address',
  };
}

export async function requestLnurlZapInvoice(opts: {
  address: string;
  amountSats: number;
  comment?: string;
  recipientPubHex: string;
  eventId?: string;
  signer?: ActiveSigner | null;
}): Promise<{ pr: string; nip57: boolean }> {
  const meta = await checkLightningAddressRemote(opts.address);
  if (!meta.valid || !meta.callback) {
    throw new Error(meta.error || 'Could not resolve LNURL-pay endpoint');
  }
  const amountMsats = Math.max(1000, Math.round(opts.amountSats * 1000));
  if (meta.minSendable && amountMsats < meta.minSendable) {
    throw new Error(`Minimum zap is ${Math.ceil(meta.minSendable / 1000)} sats`);
  }
  if (meta.maxSendable && amountMsats > meta.maxSendable) {
    throw new Error(`Maximum zap is ${Math.floor(meta.maxSendable / 1000)} sats`);
  }

  let nostrParam: string | undefined;
  if (meta.allowsNostr && opts.signer) {
    const relays = loadStoredRelays()
      .filter((r) => r.read)
      .slice(0, 5)
      .map((r) => r.url);
    const tags: string[][] = [
      ['relays', ...(relays.length ? relays : ['wss://relay.damus.io', 'wss://nos.lol'])],
      ['amount', String(amountMsats)],
      ['p', opts.recipientPubHex],
    ];
    if (opts.eventId) tags.push(['e', opts.eventId]);
    const zapReq = await opts.signer.signEvent({
      kind: 9734,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: opts.comment || '',
    });
    nostrParam = JSON.stringify(zapReq);
  }

  const settings = getResolverSettings();
  const dnsServers = getActiveDnsServers().map((d) => d.ip);
  const cleanComment =
    opts.comment && (!meta.commentAllowed || opts.comment.length <= meta.commentAllowed)
      ? opts.comment
      : opts.comment?.slice(0, meta.commentAllowed || 0) || undefined;

  const invResp = await nativeApiFetch('/api/lnurl/invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback: meta.callback,
      amountMsats,
      nostr: nostrParam,
      comment: cleanComment,
      dnsServers,
      allowLocal: settings.allowLocalDns,
    }),
  });
  const invData = (await invResp.json()) as { pr?: string; error?: string };
  if (invResp.ok && invData.pr) {
    return { pr: invData.pr, nip57: Boolean(nostrParam) };
  }
  throw new Error(invData.error || 'Failed to generate Lightning invoice');
}

export async function payBolt11WithWallet(
  pr: string,
  wallet: WalletConnection
): Promise<{ paid: boolean; preimage?: string; note?: string }> {
  if (wallet.type === 'webln') {
    if (typeof window === 'undefined' || !window.webln) {
      throw new Error('WebLN extension is not available');
    }
    await window.webln.enable();
    const res = await window.webln.sendPayment(pr);
    return { paid: true, preimage: res?.preimage };
  }
  if (wallet.type === 'nwc' || wallet.type === 'clinkdeb') {
    const parsed = parseNwcUri(wallet.uriOrEndpoint);
    if (!parsed) {
      throw new Error('Wallet uses a Clink/external debit URI — open in your wallet app to confirm payment');
    }
    const resp = await sendNwcRequest(wallet.uriOrEndpoint, 'pay_invoice', { invoice: pr });
    if (resp.error) {
      throw new Error(resp.error.message || resp.error.code || 'Wallet payment rejected');
    }
    return {
      paid: true,
      preimage: typeof resp.result?.preimage === 'string' ? resp.result.preimage : undefined,
    };
  }
  if (wallet.type === 'nip60') {
    throw new Error(
      `NIP-60 Cashu mint (${wallet.label}) requires spending proof tokens — use the invoice QR or Open Wallet below`
    );
  }
  throw new Error('Selected wallet cannot auto-pay BOLT11 invoices — use Open Wallet or scan QR');
}
