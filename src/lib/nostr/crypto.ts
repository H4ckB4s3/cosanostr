import {
  finalizeEvent,
  generateSecretKey,
  getEventHash,
  getPublicKey,
  nip04,
  nip19,
  nip44,
  nip59,
  verifyEvent,
  type EventTemplate,
  type VerifiedEvent,
} from 'nostr-tools';
import {
  nativeCallNip55,
  nativeGetNip55Signers,
} from '../native/androidBridge.ts';
import {
  buildNostrConnectUri,
  DEFAULT_NIP46_RELAYS,
  Nip46Client,
} from './nip46Client.ts';
import type {
  AuthMethod,
  EncryptedKeyVault,
  NostrEvent,
  PinHashRecord,
  UnsignedNostrEvent,
} from '../types.ts';

declare global {
  interface Window {
    nostr?: {
      getPublicKey(): Promise<string>;
      signEvent(event: EventTemplate): Promise<VerifiedEvent>;
      nip04?: {
        encrypt(pubkey: string, plaintext: string): Promise<string>;
        decrypt(pubkey: string, ciphertext: string): Promise<string>;
      };
      nip44?: {
        encrypt(pubkey: string, plaintext: string): Promise<string>;
        decrypt(pubkey: string, ciphertext: string): Promise<string>;
      };
    };
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = String(hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function hexToNpub(hex: string): string | null {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  try {
    return nip19.npubEncode(hex.toLowerCase());
  } catch {
    return null;
  }
}

export function hexToNsec(hex: string): string | null {
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  try {
    return nip19.nsecEncode(hexToBytes(hex));
  } catch {
    return null;
  }
}

export function npubToHex(npub: string): string | null {
  if (!npub || typeof npub !== 'string') return null;
  try {
    const decoded = nip19.decode(npub.trim().toLowerCase());
    if (decoded.type === 'npub') return decoded.data.toLowerCase();
    if (decoded.type === 'nprofile') return decoded.data.pubkey.toLowerCase();
    return null;
  } catch {
    return null;
  }
}

export function nsecToHex(nsec: string): string | null {
  if (!nsec || typeof nsec !== 'string') return null;
  try {
    const decoded = nip19.decode(nsec.trim().toLowerCase());
    if (decoded.type === 'nsec') return bytesToHex(decoded.data);
    return null;
  } catch {
    return null;
  }
}

export function shortenNpub(npub: string): string {
  if (!npub) return '';
  if (npub.length <= 18) return npub;
  return `${npub.slice(0, 12)}…${npub.slice(-6)}`;
}

export function decodeNip19Entity(raw: string): {
  type: string;
  pubHex?: string;
  eventId?: string;
  relays?: string[];
} | null {
  try {
    const decoded = nip19.decode(raw.trim());
    if (decoded.type === 'npub') {
      return { type: 'npub', pubHex: decoded.data.toLowerCase() };
    }
    if (decoded.type === 'nprofile') {
      return {
        type: 'nprofile',
        pubHex: decoded.data.pubkey.toLowerCase(),
        relays: decoded.data.relays || [],
      };
    }
    if (decoded.type === 'note') {
      return { type: 'note', eventId: decoded.data.toLowerCase() };
    }
    if (decoded.type === 'nevent') {
      return {
        type: 'nevent',
        eventId: decoded.data.id.toLowerCase(),
        pubHex: decoded.data.author?.toLowerCase(),
        relays: decoded.data.relays || [],
      };
    }
    return { type: decoded.type };
  } catch {
    return null;
  }
}

export function verifyNostrEvent(ev: unknown): ev is NostrEvent {
  if (!ev || typeof ev !== 'object') return false;
  const candidate = ev as Record<string, unknown>;
  if (
    typeof candidate.id !== 'string' ||
    typeof candidate.pubkey !== 'string' ||
    typeof candidate.sig !== 'string' ||
    typeof candidate.content !== 'string' ||
    typeof candidate.kind !== 'number' ||
    typeof candidate.created_at !== 'number' ||
    !Array.isArray(candidate.tags)
  ) {
    return false;
  }
  try {
    const clean = {
      id: candidate.id,
      pubkey: candidate.pubkey,
      created_at: candidate.created_at,
      kind: candidate.kind,
      tags: candidate.tags as string[][],
      content: candidate.content,
      sig: candidate.sig,
    };
    const computedId = getEventHash(clean);
    if (computedId !== clean.id.toLowerCase()) {
      return false;
    }
    return verifyEvent(clean);
  } catch {
    return false;
  }
}

export function generateKeyPair(): { privHex: string; pubHex: string; npub: string; nsec: string } {
  const sk = generateSecretKey();
  const privHex = bytesToHex(sk);
  const pubHex = getPublicKey(sk).toLowerCase();
  const npub = nip19.npubEncode(pubHex);
  const nsec = nip19.nsecEncode(sk);
  return { privHex, pubHex, npub, nsec };
}

export function derivePubkeyFromPrivHex(privHex: string): string {
  const sk = hexToBytes(privHex);
  if (sk.length !== 32) throw new Error('Private key must be 32 bytes');
  return getPublicKey(sk).toLowerCase();
}

// ---------- PBKDF2 + AES-GCM Vault ----------
function getSubtle(): SubtleCrypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('Web Crypto subtle API unavailable (use https or localhost)');
  }
  return cryptoObj.subtle;
}

async function deriveAesKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const subtle = getSubtle();
  const km = await subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations: 100000,
      hash: 'SHA-256',
    },
    km,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptPrivateKeyVault(
  privHex: string,
  password: string,
  pubHex?: string
): Promise<EncryptedKeyVault> {
  if (!password) throw new Error('Password is required');
  const subtle = getSubtle();
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);
  const key = await deriveAesKey(password, salt);
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    new TextEncoder().encode(privHex)
  );
  const derivedPub = pubHex || derivePubkeyFromPrivHex(privHex);
  return {
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    data: bytesToHex(new Uint8Array(ciphertext)),
    pubHex: derivedPub,
    npub: nip19.npubEncode(derivedPub),
  };
}

export async function decryptPrivateKeyVault(
  vault: EncryptedKeyVault,
  password: string
): Promise<string> {
  const subtle = getSubtle();
  const salt = hexToBytes(vault.salt);
  const iv = hexToBytes(vault.iv);
  const data = hexToBytes(vault.data);
  const key = await deriveAesKey(password, salt);
  try {
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      data as unknown as BufferSource
    );
    const privHex = new TextDecoder().decode(plain);
    if (!/^[0-9a-f]{64}$/i.test(privHex)) {
      throw new Error('Decrypted payload is invalid');
    }
    return privHex.toLowerCase();
  } catch {
    throw new Error('Wrong password or corrupted encrypted key');
  }
}

// ---------- Optional Primary PIN & Duress PIN (Salted PBKDF2-SHA256) ----------
export const PIN_LOCK_STORAGE_KEY = 'cosanostr-pin-lock';
export const DURESS_PIN_STORAGE_KEY = 'cosanostr-duress-pin';
const PIN_PBKDF2_ITERATIONS = 210000;

export function sanitizeNumericPin(raw: string): string {
  return String(raw || '').replace(/\D+/g, '');
}

export function isValidNumericPin(pin: string, minDigits = 4): boolean {
  if (typeof pin !== 'string') return false;
  return new RegExp(`^\\d{${minDigits},}$`).test(pin);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePinHashBytes(
  pin: string,
  salt: Uint8Array,
  iterations: number
): Promise<Uint8Array> {
  const subtle = getSubtle();
  const km = await subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    km,
    256
  );
  return new Uint8Array(bits);
}

export async function hashPinWithSalt(pin: string): Promise<PinHashRecord> {
  if (!pin || pin.length < 4) {
    throw new Error('PIN must be at least 4 characters');
  }
  const salt = new Uint8Array(16);
  globalThis.crypto.getRandomValues(salt);
  const hashBytes = await derivePinHashBytes(pin, salt, PIN_PBKDF2_ITERATIONS);
  return {
    salt: bytesToHex(salt),
    hash: bytesToHex(hashBytes),
    iterations: PIN_PBKDF2_ITERATIONS,
    updatedAt: Date.now(),
  };
}

export async function verifyPinHash(
  pin: string,
  record: PinHashRecord | null | undefined
): Promise<boolean> {
  if (!pin || !record?.salt || !record?.hash) return false;
  try {
    const salt = hexToBytes(record.salt);
    const expected = hexToBytes(record.hash);
    const iterations =
      typeof record.iterations === 'number' && record.iterations >= 100000
        ? record.iterations
        : PIN_PBKDF2_ITERATIONS;
    const candidate = await derivePinHashBytes(pin, salt, iterations);
    return constantTimeEqual(candidate, expected);
  } catch {
    return false;
  }
}

function loadPinRecord(key: string): PinHashRecord | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PinHashRecord>;
    if (
      typeof parsed?.salt === 'string' &&
      typeof parsed?.hash === 'string' &&
      typeof parsed?.iterations === 'number'
    ) {
      return parsed as PinHashRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function loadAppPinLock(): PinHashRecord | null {
  return loadPinRecord(PIN_LOCK_STORAGE_KEY);
}

export function saveAppPinLock(record: PinHashRecord | null): void {
  if (typeof localStorage === 'undefined') return;
  if (!record) {
    localStorage.removeItem(PIN_LOCK_STORAGE_KEY);
  } else {
    localStorage.setItem(PIN_LOCK_STORAGE_KEY, JSON.stringify(record));
  }
}

export function loadDuressPin(): PinHashRecord | null {
  return loadPinRecord(DURESS_PIN_STORAGE_KEY);
}

export function saveDuressPin(record: PinHashRecord | null): void {
  if (typeof localStorage === 'undefined') return;
  if (!record) {
    localStorage.removeItem(DURESS_PIN_STORAGE_KEY);
  } else {
    localStorage.setItem(DURESS_PIN_STORAGE_KEY, JSON.stringify(record));
  }
}

function randomizedWrapTimestamp(): number {
  const twoDays = 2 * 24 * 60 * 60;
  return Math.floor(Date.now() / 1000) - Math.floor(Math.random() * twoDays);
}

// ---------- Unified Signer Abstraction (Local / NIP-07 / NIP-46 / NIP-55) ----------
export class ActiveSigner {
  readonly method: AuthMethod;
  readonly pubHex: string;
  readonly npub: string;
  private privBytes: Uint8Array | null;
  private nip46Client: Nip46Client | null;
  readonly bunkerUri?: string;
  readonly nip55Package?: string;

  private constructor(opts: {
    method: AuthMethod;
    pubHex: string;
    privBytes?: Uint8Array | null;
    nip46Client?: Nip46Client | null;
    bunkerUri?: string;
    nip55Package?: string;
  }) {
    this.method = opts.method;
    this.pubHex = opts.pubHex.toLowerCase();
    this.npub = nip19.npubEncode(this.pubHex);
    this.privBytes = opts.privBytes ?? null;
    this.nip46Client = opts.nip46Client ?? null;
    this.bunkerUri = opts.bunkerUri;
    this.nip55Package = opts.nip55Package;
  }

  static fromPrivHex(privHex: string): ActiveSigner {
    const bytes = hexToBytes(privHex);
    const pubHex = getPublicKey(bytes).toLowerCase();
    return new ActiveSigner({ method: 'local', pubHex, privBytes: bytes });
  }

  static async fromNip07(): Promise<ActiveSigner> {
    if (typeof window === 'undefined' || !window.nostr) {
      throw new Error('No NIP-07 browser extension detected (install Alby, nos2x, etc.)');
    }
    const pubHex = (await window.nostr.getPublicKey()).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pubHex)) {
      throw new Error('NIP-07 extension returned an invalid pubkey');
    }
    return new ActiveSigner({ method: 'nip07', pubHex });
  }

  static fromRestoredNip07(pubHex: string): ActiveSigner {
    const clean = String(pubHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) {
      throw new Error('Invalid stored NIP-07 public key');
    }
    return new ActiveSigner({ method: 'nip07', pubHex: clean });
  }

  static async fromNip55(preferredPackage?: string): Promise<ActiveSigner> {
    const installed = nativeGetNip55Signers();
    const targetPkg =
      preferredPackage ||
      installed.find((s) => s.packageName === 'com.greenart7c3.nostrsigner')?.packageName ||
      installed[0]?.packageName ||
      '';

    const res = await nativeCallNip55('get_public_key', '', '', '', targetPkg);
    if (!res.ok) {
      throw new Error(res.error || 'NIP-55 Android signer authorization cancelled');
    }

    const rawPub = String(res.result || '').trim();
    const pubHex = /^[0-9a-fA-F]{64}$/.test(rawPub)
      ? rawPub.toLowerCase()
      : npubToHex(rawPub);
    if (!pubHex) {
      throw new Error('Android external signer returned an invalid public key');
    }

    return new ActiveSigner({
      method: 'nip55',
      pubHex,
      nip55Package: res.package || targetPkg || 'com.greenart7c3.nostrsigner',
    });
  }

  static fromRestoredNip55(pubHex: string, nip55Package: string): ActiveSigner {
    if (!/^[0-9a-f]{64}$/i.test(pubHex)) {
      throw new Error('Invalid stored NIP-55 public key');
    }
    return new ActiveSigner({
      method: 'nip55',
      pubHex: pubHex.toLowerCase(),
      nip55Package: nip55Package || 'com.greenart7c3.nostrsigner',
    });
  }

  static async fromBunkerUri(uri: string): Promise<ActiveSigner> {
    const clientSecret = generateSecretKey();
    const { client, userPubHex, bunkerUri } = await Nip46Client.connectWithBunker(
      uri.trim(),
      clientSecret
    );
    return new ActiveSigner({
      method: 'nip46',
      pubHex: userPubHex,
      nip46Client: client,
      bunkerUri,
    });
  }

  static fromRestoredNip46(opts: {
    pubHex: string;
    clientSecretHex: string;
    remotePubHex: string;
    relays: string[];
    bunkerUri?: string;
  }): ActiveSigner {
    const cleanPub = String(opts.pubHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanPub)) {
      throw new Error('Invalid stored NIP-46 public key');
    }
    const client = Nip46Client.restore(
      opts.clientSecretHex,
      opts.relays,
      opts.remotePubHex
    );
    return new ActiveSigner({
      method: 'nip46',
      pubHex: cleanPub,
      nip46Client: client,
      bunkerUri: opts.bunkerUri,
    });
  }

  static createNostrConnectSession(opts?: {
    relays?: string[];
    name?: string;
    url?: string;
  }): {
    uri: string;
    waitForConnection: (abortSignal?: AbortSignal) => Promise<ActiveSigner>;
  } {
    const clientSecret = generateSecretKey();
    const clientPubkey = getPublicKey(clientSecret);
    const secretBytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(secretBytes);
    const secret = bytesToHex(secretBytes);
    const relays =
      opts?.relays && opts.relays.length
        ? opts.relays
        : [...DEFAULT_NIP46_RELAYS];

    const uri = buildNostrConnectUri({
      clientPubkey,
      relays,
      secret,
      name: opts?.name || 'Cosa Nostr',
      url: opts?.url,
      perms: [
        'get_public_key',
        'sign_event',
        'nip04_encrypt',
        'nip04_decrypt',
        'nip44_encrypt',
        'nip44_decrypt',
      ],
    });

    const waitForConnection = async (abortSignal?: AbortSignal) => {
      const { client, userPubHex } = await Nip46Client.listenForNostrConnect({
        clientSecret,
        relays,
        secret,
        abortSignal,
      });
      return new ActiveSigner({
        method: 'nip46',
        pubHex: userPubHex,
        nip46Client: client,
        bunkerUri: uri,
      });
    };

    return { uri, waitForConnection };
  }

  canExposeNsec(): boolean {
    return this.method === 'local' && this.privBytes !== null;
  }

  exportNsec(): string | null {
    if (!this.privBytes) return null;
    return nip19.nsecEncode(this.privBytes);
  }

  exportPrivHex(): string | null {
    if (!this.privBytes) return null;
    return bytesToHex(this.privBytes);
  }

  exportNip46SessionData(): {
    clientSecretHex: string;
    remotePubHex: string;
    relays: string[];
    bunkerUri?: string;
  } | null {
    if (this.method !== 'nip46' || !this.nip46Client) return null;
    const data = this.nip46Client.getSessionData();
    if (!data) return null;
    return {
      ...data,
      ...(this.bunkerUri ? { bunkerUri: this.bunkerUri } : {}),
    };
  }

  async signEvent(unsigned: UnsignedNostrEvent): Promise<NostrEvent> {
    const template: EventTemplate = {
      kind: unsigned.kind,
      created_at: unsigned.created_at,
      tags: unsigned.tags,
      content: unsigned.content,
    };

    if (this.method === 'local') {
      if (!this.privBytes) throw new Error('Local key locked');
      const signed = finalizeEvent(template, this.privBytes);
      return signed as NostrEvent;
    }

    if (this.method === 'nip07') {
      if (!window.nostr) throw new Error('NIP-07 extension disconnected');
      const signed = await window.nostr.signEvent(template);
      if (!verifyNostrEvent(signed)) {
        throw new Error('NIP-07 returned an invalid event signature');
      }
      return signed as NostrEvent;
    }

    if (this.method === 'nip46') {
      if (!this.nip46Client) throw new Error('NIP-46 bunker disconnected');
      const signed = await this.nip46Client.signEvent(template);
      if (!verifyNostrEvent(signed)) {
        throw new Error('NIP-46 returned an invalid event signature');
      }
      return signed;
    }

    if (this.method === 'nip55') {
      const preEvent = {
        pubkey: this.pubHex,
        created_at: template.created_at,
        kind: template.kind,
        tags: template.tags,
        content: template.content,
      };
      const expectedId = getEventHash(preEvent);
      const res = await nativeCallNip55(
        'sign_event',
        JSON.stringify({ ...preEvent, id: expectedId }),
        '',
        this.npub,
        this.nip55Package || ''
      );
      if (!res.ok) {
        throw new Error(res.error || 'Android external signer declined signing');
      }

      const rawEventStr = res.event || (res.result?.trim().startsWith('{') ? res.result : undefined);
      let candidate: NostrEvent | null = null;
      if (rawEventStr) {
        try {
          candidate = JSON.parse(rawEventStr) as NostrEvent;
        } catch {
          candidate = null;
        }
      }

      if (!candidate) {
        const sigHex = (res.signature || res.result || '').trim().toLowerCase();
        if (!/^[0-9a-f]{128}$/.test(sigHex)) {
          throw new Error('Android external signer returned neither signed event nor valid signature');
        }
        candidate = {
          ...preEvent,
          id: expectedId,
          sig: sigHex,
        };
      }

      if (!verifyNostrEvent(candidate)) {
        throw new Error('NIP-55 external signer returned an invalid signature');
      }
      return candidate;
    }

    throw new Error('Unsupported signer method');
  }

  async nip44Encrypt(peerPubHex: string, plaintext: string): Promise<string> {
    if (this.method === 'local' && this.privBytes) {
      const convKey = nip44.v2.utils.getConversationKey(this.privBytes, peerPubHex);
      return nip44.v2.encrypt(plaintext, convKey);
    }
    if (this.method === 'nip07' && window.nostr?.nip44) {
      return window.nostr.nip44.encrypt(peerPubHex, plaintext);
    }
    if (this.method === 'nip46' && this.nip46Client) {
      return this.nip46Client.nip44Encrypt(peerPubHex, plaintext);
    }
    if (this.method === 'nip55') {
      const res = await nativeCallNip55(
        'nip44_encrypt',
        plaintext,
        peerPubHex.toLowerCase(),
        this.npub,
        this.nip55Package || ''
      );
      if (!res.ok || !res.result) {
        throw new Error(res.error || 'NIP-55 NIP-44 encryption failed');
      }
      return res.result;
    }
    throw new Error('NIP-44 encryption unavailable with current signer');
  }

  async nip44Decrypt(peerPubHex: string, ciphertext: string): Promise<string> {
    if (this.method === 'local' && this.privBytes) {
      const convKey = nip44.v2.utils.getConversationKey(this.privBytes, peerPubHex);
      return nip44.v2.decrypt(ciphertext, convKey);
    }
    if (this.method === 'nip07' && window.nostr?.nip44) {
      return window.nostr.nip44.decrypt(peerPubHex, ciphertext);
    }
    if (this.method === 'nip46' && this.nip46Client) {
      return this.nip46Client.nip44Decrypt(peerPubHex, ciphertext);
    }
    if (this.method === 'nip55') {
      const res = await nativeCallNip55(
        'nip44_decrypt',
        ciphertext,
        peerPubHex.toLowerCase(),
        this.npub,
        this.nip55Package || ''
      );
      if (!res.ok || res.result === undefined) {
        throw new Error(res.error || 'NIP-55 NIP-44 decryption failed');
      }
      return res.result;
    }
    throw new Error('NIP-44 decryption unavailable with current signer');
  }

  async nip04Encrypt(peerPubHex: string, plaintext: string): Promise<string> {
    if (this.method === 'local' && this.privBytes) {
      return nip04.encrypt(this.privBytes, peerPubHex, plaintext);
    }
    if (this.method === 'nip07' && window.nostr?.nip04) {
      return window.nostr.nip04.encrypt(peerPubHex, plaintext);
    }
    if (this.method === 'nip46' && this.nip46Client) {
      return this.nip46Client.nip04Encrypt(peerPubHex, plaintext);
    }
    if (this.method === 'nip55') {
      const res = await nativeCallNip55(
        'nip04_encrypt',
        plaintext,
        peerPubHex.toLowerCase(),
        this.npub,
        this.nip55Package || ''
      );
      if (!res.ok || !res.result) {
        throw new Error(res.error || 'NIP-55 NIP-04 encryption failed');
      }
      return res.result;
    }
    throw new Error('NIP-04 encryption unavailable with current signer');
  }

  async nip04Decrypt(peerPubHex: string, ciphertext: string): Promise<string> {
    if (this.method === 'local' && this.privBytes) {
      return nip04.decrypt(this.privBytes, peerPubHex, ciphertext);
    }
    if (this.method === 'nip07' && window.nostr?.nip04) {
      return window.nostr.nip04.decrypt(peerPubHex, ciphertext);
    }
    if (this.method === 'nip46' && this.nip46Client) {
      return this.nip46Client.nip04Decrypt(peerPubHex, ciphertext);
    }
    if (this.method === 'nip55') {
      const res = await nativeCallNip55(
        'nip04_decrypt',
        ciphertext,
        peerPubHex.toLowerCase(),
        this.npub,
        this.nip55Package || ''
      );
      if (!res.ok || res.result === undefined) {
        throw new Error(res.error || 'NIP-55 NIP-04 decryption failed');
      }
      return res.result;
    }
    throw new Error('NIP-04 decryption unavailable with current signer');
  }

  // NIP-17 Gift Wrap creation (returns wraps + exact rumorId to prevent duplicate echo rendering)
  async createGiftWrappedDms(
    recipientPubHex: string,
    message: string
  ): Promise<{ wraps: NostrEvent[]; rumorId: string; createdAt: number }> {
    const createdAt = Math.floor(Date.now() / 1000);
    const unsignedRumor = {
      pubkey: this.pubHex,
      kind: 14,
      created_at: createdAt,
      tags: [['p', recipientPubHex]],
      content: message,
    };
    const rumorId = getEventHash(unsignedRumor);
    const fullRumor = { ...unsignedRumor, id: rumorId };

    if (this.method === 'local' && this.privBytes) {
      const wrappedForRecipient = nip59.wrapEvent(
        unsignedRumor,
        this.privBytes,
        recipientPubHex
      );
      const wrappedForSelf = nip59.wrapEvent(unsignedRumor, this.privBytes, this.pubHex);
      return {
        wraps: [wrappedForRecipient as NostrEvent, wrappedForSelf as NostrEvent],
        rumorId,
        createdAt,
      };
    }

    // NIP-07 / NIP-46 NIP-17 wrapping: sign kind-13 seals via signer, wrap with ephemeral keys
    const buildRemoteWrap = async (targetHex: string): Promise<NostrEvent> => {
      const encryptedRumor = await this.nip44Encrypt(
        targetHex,
        JSON.stringify(fullRumor)
      );
      const seal = await this.signEvent({
        kind: 13,
        created_at: randomizedWrapTimestamp(),
        tags: [],
        content: encryptedRumor,
      });
      const ephSecret = generateSecretKey();
      const convKey = nip44.v2.utils.getConversationKey(ephSecret, targetHex);
      const wrapContent = nip44.v2.encrypt(JSON.stringify(seal), convKey);
      return finalizeEvent(
        {
          kind: 1059,
          created_at: randomizedWrapTimestamp(),
          tags: [['p', targetHex]],
          content: wrapContent,
        },
        ephSecret
      ) as NostrEvent;
    };

    const wrappedForRecipient = await buildRemoteWrap(recipientPubHex);
    const wrappedForSelf = await buildRemoteWrap(this.pubHex);
    return {
      wraps: [wrappedForRecipient, wrappedForSelf],
      rumorId,
      createdAt,
    };
  }

  async unwrapGiftWrap(wrapEvent: NostrEvent): Promise<{
    id: string;
    pubkey: string;
    created_at: number;
    content: string;
    tags: string[][];
  } | null> {
    try {
      if (this.method === 'local' && this.privBytes) {
        const rumor = nip59.unwrapEvent(
          wrapEvent as unknown as VerifiedEvent,
          this.privBytes
        );
        if (rumor && rumor.kind === 14) {
          return {
            id: rumor.id,
            pubkey: rumor.pubkey.toLowerCase(),
            created_at: rumor.created_at,
            content: rumor.content,
            tags: rumor.tags,
          };
        }
        return null;
      }

      // NIP-07 / NIP-46 NIP-17 unwrap
      const sealJson = await this.nip44Decrypt(wrapEvent.pubkey, wrapEvent.content);
      const seal = JSON.parse(sealJson) as NostrEvent;
      if (!verifyNostrEvent(seal) || seal.kind !== 13) return null;
      const rumorJson = await this.nip44Decrypt(seal.pubkey, seal.content);
      const rumor = JSON.parse(rumorJson) as {
        id?: string;
        pubkey?: string;
        kind?: number;
        created_at?: number;
        content?: string;
        tags?: string[][];
      };
      if (
        !rumor ||
        rumor.kind !== 14 ||
        typeof rumor.pubkey !== 'string' ||
        rumor.pubkey.toLowerCase() !== seal.pubkey.toLowerCase()
      ) {
        return null;
      }
      const id =
        rumor.id ||
        getEventHash({
          pubkey: rumor.pubkey.toLowerCase(),
          kind: 14,
          created_at: Number(rumor.created_at || seal.created_at),
          tags: Array.isArray(rumor.tags) ? rumor.tags : [],
          content: String(rumor.content || ''),
        });
      return {
        id,
        pubkey: rumor.pubkey.toLowerCase(),
        created_at: Number(rumor.created_at || seal.created_at),
        content: String(rumor.content || ''),
        tags: Array.isArray(rumor.tags) ? rumor.tags : [],
      };
    } catch {
      return null;
    }
  }

  destroy(): void {
    if (this.privBytes) {
      this.privBytes.fill(0);
      this.privBytes = null;
    }
    if (this.nip46Client) {
      this.nip46Client.close();
      this.nip46Client = null;
    }
  }
}
