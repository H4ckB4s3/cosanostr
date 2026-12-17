import crypto from 'node:crypto';
import type express from 'express';
import { getPublicKey } from 'nostr-tools';
import type { AuthMethod, EncryptedKeyVault, FollowEntry } from '../src/lib/types.ts';

export interface StoredNip46Session {
  clientSecretHex: string;
  remotePubHex: string;
  relays: string[];
  bunkerUri?: string;
}

export interface AuthSessionPayload {
  method: AuthMethod;
  pubHex: string;
  privHex?: string;
  vault?: EncryptedKeyVault | null;
  nip46?: StoredNip46Session | null;
  nip55Package?: string;
  following?: FollowEntry[];
}

interface InternalFamilyRecord {
  familyId: string;
  sealedJson: string;
  pubHex: string;
  method: AuthMethod;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface SidBinding {
  familyId: string;
  expiresAt: number;
}

interface SsoCodeEntry {
  familyId: string;
  expiresAt: number;
}

const SESSION_COOKIE_NAME = 'cosanostr_sid';
const PROBE_COOKIE_NAME = 'cosanostr_probe';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SSO_CODE_TTL_MS = 30 * 1000;
const MAX_SESSIONS = 4000;
const MAX_FAMILIES = 2000;
const MAX_SSO_CODES = 500;
const MAX_FOLLOWING_ENTRIES = 500;

// Ephemeral AES-256-GCM key generated per process so active session material is sealed in RAM
// and never written to disk or logs.
const EPHEMERAL_SEAL_KEY = crypto.randomBytes(32);

const SESSION_FAMILIES = new Map<string, InternalFamilyRecord>();
const SID_TO_FAMILY = new Map<string, SidBinding>();
const SSO_CODE_STORE = new Map<string, SsoCodeEntry>();

function sealPayload(payload: AuthSessionPayload): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', EPHEMERAL_SEAL_KEY, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function unsealPayload(sealed: string): AuthSessionPayload | null {
  try {
    const parts = sealed.split('.');
    if (parts.length !== 3) return null;
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const encrypted = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', EPHEMERAL_SEAL_KEY, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as AuthSessionPayload;
  } catch {
    return null;
  }
}

function cleanupExpired(): void {
  const now = Date.now();
  for (const [fid, rec] of SESSION_FAMILIES.entries()) {
    if (rec.expiresAt <= now) {
      SESSION_FAMILIES.delete(fid);
    }
  }
  for (const [sid, binding] of SID_TO_FAMILY.entries()) {
    if (binding.expiresAt <= now || !SESSION_FAMILIES.has(binding.familyId)) {
      SID_TO_FAMILY.delete(sid);
    }
  }
  for (const [code, entry] of SSO_CODE_STORE.entries()) {
    if (entry.expiresAt <= now || !SESSION_FAMILIES.has(entry.familyId)) {
      SSO_CODE_STORE.delete(code);
    }
  }
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isTrustedAuthOrigin(
  originOrUrl: string | undefined,
  reqHostHeader?: string
): boolean {
  if (!originOrUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(originOrUrl);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalDevHost = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!isLocalDevHost) return false;
  } else if (parsed.protocol !== 'https:') {
    return false;
  }

  if (host === 'cosanostr' || host.endsWith('.cosanostr')) {
    return true;
  }

  const reqHost = String(reqHostHeader || '')
    .split(',')[0]
    .trim()
    .split(':')[0]
    .toLowerCase();
  if (reqHost && host === reqHost) {
    return true;
  }
  return isLocalDevHost;
}

export function validateSsoNextUrl(
  rawNext: string,
  reqHostHeader?: string
): URL | null {
  const trimmed = String(rawNext || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!isTrustedAuthOrigin(parsed.origin, reqHostHeader)) {
    return null;
  }
  parsed.searchParams.delete('sso_code');
  parsed.searchParams.delete('sso_none');
  return parsed;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
  return host === 'cosanostr' || host.endsWith('.cosanostr');
}

function buildCookieString(
  name: string,
  value: string,
  opts: { https: boolean; maxAgeSec: number; clear?: boolean }
): string {
  const parts = [
    `${name}=${opts.clear ? '' : encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${opts.clear ? 0 : opts.maxAgeSec}`,
    'HttpOnly',
  ];
  if (opts.clear) {
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  if (opts.https) {
    parts.push('Secure', 'SameSite=None');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function appendSetCookie(res: express.Response, cookieValue: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieValue]);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieValue]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieValue]);
  }
}

export function sanitizeAuthSessionInput(raw: unknown): AuthSessionPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const method = input.method;
  if (method !== 'local' && method !== 'nip07' && method !== 'nip46' && method !== 'nip55') {
    return null;
  }

  const rawPub = typeof input.pubHex === 'string' ? input.pubHex.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(rawPub)) return null;

  const clean: AuthSessionPayload = {
    method,
    pubHex: rawPub,
  };

  if (method === 'local' && typeof input.privHex === 'string' && input.privHex.trim()) {
    const privHex = input.privHex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(privHex)) return null;
    try {
      const derivedPub = getPublicKey(hexToBytes(privHex)).toLowerCase();
      if (derivedPub !== rawPub) return null;
    } catch {
      return null;
    }
    clean.privHex = privHex;
  }

  if (input.vault && typeof input.vault === 'object') {
    const v = input.vault as Record<string, unknown>;
    if (
      typeof v.salt === 'string' &&
      typeof v.iv === 'string' &&
      typeof v.data === 'string' &&
      v.salt.length <= 256 &&
      v.iv.length <= 256 &&
      v.data.length <= 2048
    ) {
      clean.vault = {
        salt: v.salt,
        iv: v.iv,
        data: v.data,
        ...(typeof v.pubHex === 'string' && /^[0-9a-f]{64}$/i.test(v.pubHex)
          ? { pubHex: v.pubHex.toLowerCase() }
          : {}),
        ...(typeof v.npub === 'string' && /^npub1[a-z0-9]{58,}$/i.test(v.npub)
          ? { npub: v.npub.toLowerCase() }
          : {}),
      };
    }
  }

  if (method === 'nip46' && input.nip46 && typeof input.nip46 === 'object') {
    const n = input.nip46 as Record<string, unknown>;
    const clientSecretHex =
      typeof n.clientSecretHex === 'string' ? n.clientSecretHex.trim().toLowerCase() : '';
    const remotePubHex =
      typeof n.remotePubHex === 'string' ? n.remotePubHex.trim().toLowerCase() : '';
    const relays = Array.isArray(n.relays)
      ? n.relays
          .filter((r): r is string => typeof r === 'string' && /^wss?:\/\//i.test(r.trim()))
          .map((r) => r.trim())
          .slice(0, 12)
      : [];
    if (!/^[0-9a-f]{64}$/.test(clientSecretHex) || !/^[0-9a-f]{64}$/.test(remotePubHex) || !relays.length) {
      return null;
    }
    clean.nip46 = {
      clientSecretHex,
      remotePubHex,
      relays,
      ...(typeof n.bunkerUri === 'string' && n.bunkerUri.trim()
        ? { bunkerUri: n.bunkerUri.trim().slice(0, 512) }
        : {}),
    };
  }

  if (method === 'nip55' && typeof input.nip55Package === 'string') {
    clean.nip55Package = input.nip55Package.trim().slice(0, 160);
  }

  if (Array.isArray(input.following)) {
    const follows: FollowEntry[] = [];
    for (const item of input.following.slice(0, MAX_FOLLOWING_ENTRIES)) {
      if (!item || typeof item !== 'object') continue;
      const f = item as Record<string, unknown>;
      if (typeof f.npub !== 'string' || !/^npub1[a-z0-9]{58,}$/i.test(f.npub.trim())) continue;
      follows.push({
        npub: f.npub.trim().toLowerCase(),
        domain: typeof f.domain === 'string' ? f.domain.trim().slice(0, 180) : null,
        nip05: typeof f.nip05 === 'string' ? f.nip05.trim().slice(0, 180) : null,
        type:
          f.type === 'domain' || f.type === 'nip05' || f.type === 'npub'
            ? f.type
            : 'npub',
        visibility: f.visibility === 'public' ? 'public' : 'private',
        addedAt: typeof f.addedAt === 'number' && Number.isFinite(f.addedAt) ? f.addedAt : Date.now(),
        ...(typeof f.relayHint === 'string' ? { relayHint: f.relayHint.slice(0, 240) } : {}),
        ...(typeof f.petname === 'string' ? { petname: f.petname.slice(0, 80) } : {}),
      });
    }
    clean.following = follows;
  }

  return clean;
}

export function createOrUpdateServerSession(
  payload: AuthSessionPayload,
  existingSid?: string | null
): string {
  cleanupExpired();
  const now = Date.now();
  const validSid =
    existingSid && /^[A-Za-z0-9_-]{24,}$/.test(existingSid)
      ? existingSid
      : crypto.randomBytes(32).toString('base64url');

  const existingBinding = SID_TO_FAMILY.get(validSid);
  const existingFamily = existingBinding ? SESSION_FAMILIES.get(existingBinding.familyId) : undefined;
  const familyId =
    existingFamily && existingFamily.pubHex === payload.pubHex
      ? existingFamily.familyId
      : crypto.randomBytes(24).toString('base64url');

  if (!SESSION_FAMILIES.has(familyId) && SESSION_FAMILIES.size >= MAX_FAMILIES) {
    const oldest = SESSION_FAMILIES.keys().next().value;
    if (oldest) SESSION_FAMILIES.delete(oldest);
  }
  if (!SID_TO_FAMILY.has(validSid) && SID_TO_FAMILY.size >= MAX_SESSIONS) {
    const oldest = SID_TO_FAMILY.keys().next().value;
    if (oldest) SID_TO_FAMILY.delete(oldest);
  }

  const prev = SESSION_FAMILIES.get(familyId);
  const expiresAt = now + SESSION_TTL_MS;
  SESSION_FAMILIES.set(familyId, {
    familyId,
    sealedJson: sealPayload(payload),
    pubHex: payload.pubHex,
    method: payload.method,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    expiresAt,
  });
  SID_TO_FAMILY.set(validSid, { familyId, expiresAt });
  return validSid;
}

export function readServerSession(sid: string | undefined): AuthSessionPayload | null {
  if (!sid) return null;
  const binding = SID_TO_FAMILY.get(sid);
  if (!binding) return null;
  const fam = SESSION_FAMILIES.get(binding.familyId);
  if (!fam || fam.expiresAt <= Date.now()) {
    SID_TO_FAMILY.delete(sid);
    if (fam) SESSION_FAMILIES.delete(fam.familyId);
    return null;
  }
  const nextExp = Date.now() + SESSION_TTL_MS;
  binding.expiresAt = nextExp;
  fam.expiresAt = nextExp;
  return unsealPayload(fam.sealedJson);
}

export function deleteServerSession(sid: string | undefined): void {
  if (!sid) return;
  const binding = SID_TO_FAMILY.get(sid);
  SID_TO_FAMILY.delete(sid);
  if (!binding) return;
  const famId = binding.familyId;
  SESSION_FAMILIES.delete(famId);
  for (const [otherSid, b] of SID_TO_FAMILY.entries()) {
    if (b.familyId === famId) {
      SID_TO_FAMILY.delete(otherSid);
    }
  }
  for (const [code, entry] of SSO_CODE_STORE.entries()) {
    if (entry.familyId === famId) {
      SSO_CODE_STORE.delete(code);
    }
  }
}

export function mintSsoCodeForSession(sid: string): string | null {
  cleanupExpired();
  const binding = SID_TO_FAMILY.get(sid);
  if (!binding) return null;
  const fam = SESSION_FAMILIES.get(binding.familyId);
  if (!fam || fam.expiresAt <= Date.now()) return null;
  if (SSO_CODE_STORE.size >= MAX_SSO_CODES) {
    const oldest = SSO_CODE_STORE.keys().next().value;
    if (oldest) SSO_CODE_STORE.delete(oldest);
  }
  const code = crypto.randomBytes(24).toString('base64url');
  SSO_CODE_STORE.set(code, {
    familyId: fam.familyId,
    expiresAt: Date.now() + SSO_CODE_TTL_MS,
  });
  return code;
}

export function consumeSsoCode(
  code: string
): { session: AuthSessionPayload; newSid: string } | null {
  const clean = String(code || '').trim();
  if (!clean || !/^[A-Za-z0-9_-]{16,}$/.test(clean)) return null;
  const entry = SSO_CODE_STORE.get(clean);
  SSO_CODE_STORE.delete(clean);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  const fam = SESSION_FAMILIES.get(entry.familyId);
  if (!fam || fam.expiresAt <= Date.now()) return null;
  const session = unsealPayload(fam.sealedJson);
  if (!session) return null;
  if (SID_TO_FAMILY.size >= MAX_SESSIONS) {
    const oldest = SID_TO_FAMILY.keys().next().value;
    if (oldest) SID_TO_FAMILY.delete(oldest);
  }
  const newSid = crypto.randomBytes(32).toString('base64url');
  const nextExp = Date.now() + SESSION_TTL_MS;
  fam.expiresAt = nextExp;
  SID_TO_FAMILY.set(newSid, { familyId: fam.familyId, expiresAt: nextExp });
  return { session, newSid };
}

export function resetAuthSessionStoresForTest(): void {
  SESSION_FAMILIES.clear();
  SID_TO_FAMILY.clear();
  SSO_CODE_STORE.clear();
}

function applyStrictAuthCors(req: express.Request, res: express.Response): boolean {
  const origin = req.headers.origin;
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  if (!origin) return true;
  if (!isTrustedAuthOrigin(origin, reqHost)) {
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
  return true;
}

function hasValidCsrfHeader(req: express.Request): boolean {
  const header = String(req.headers['x-requested-with'] || '').trim();
  return header === 'CosaNostr';
}

export function registerAuthSessionRoutes(app: express.Application): void {
  app.options('/api/auth/*', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).end();
      return;
    }
    res.status(204).end();
  });

  app.get('/api/auth/session', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).json({ error: 'Untrusted origin' });
      return;
    }
    if (!hasValidCsrfHeader(req)) {
      res.status(403).json({ error: 'Missing required X-Requested-With header' });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE_NAME];
    const session = readServerSession(sid);
    if (!session) {
      res.json({
        authenticated: false,
        cookieSupported: Boolean(cookies[PROBE_COOKIE_NAME]),
      });
      return;
    }
    res.json({ authenticated: true, session });
  });

  app.post('/api/auth/session', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).json({ error: 'Untrusted origin' });
      return;
    }
    if (!hasValidCsrfHeader(req)) {
      res.status(403).json({ error: 'Missing required X-Requested-With header' });
      return;
    }
    const clean = sanitizeAuthSessionInput(req.body);
    if (!clean) {
      res.status(400).json({ error: 'Invalid session payload' });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = createOrUpdateServerSession(clean, cookies[SESSION_COOKIE_NAME]);
    const https = isHttpsRequest(req);
    appendSetCookie(
      res,
      buildCookieString(SESSION_COOKIE_NAME, sid, { https, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) })
    );
    appendSetCookie(
      res,
      buildCookieString(PROBE_COOKIE_NAME, '1', { https, maxAgeSec: 30 * 24 * 60 * 60 })
    );
    res.json({ ok: true, pubHex: clean.pubHex });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).json({ error: 'Untrusted origin' });
      return;
    }
    if (!hasValidCsrfHeader(req)) {
      res.status(403).json({ error: 'Missing required X-Requested-With header' });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    deleteServerSession(cookies[SESSION_COOKIE_NAME]);
    const https = isHttpsRequest(req);
    appendSetCookie(
      res,
      buildCookieString(SESSION_COOKIE_NAME, '', { https, maxAgeSec: 0, clear: true })
    );
    res.json({ ok: true });
  });

  app.get('/api/auth/sso-code', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).json({ error: 'Untrusted origin' });
      return;
    }
    if (!hasValidCsrfHeader(req)) {
      res.status(403).json({ error: 'Missing required X-Requested-With header' });
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE_NAME];
    const code = sid ? mintSsoCodeForSession(sid) : null;
    if (!code) {
      res.json({
        authenticated: false,
        cookieSupported: Boolean(cookies[PROBE_COOKIE_NAME]),
      });
      return;
    }
    res.json({ authenticated: true, code });
  });

  app.post('/api/auth/sso-exchange', (req, res) => {
    if (!applyStrictAuthCors(req, res)) {
      res.status(403).json({ error: 'Untrusted origin' });
      return;
    }
    if (!hasValidCsrfHeader(req)) {
      res.status(403).json({ error: 'Missing required X-Requested-With header' });
      return;
    }
    const rawCode = typeof req.body?.code === 'string' ? req.body.code : '';
    const consumed = consumeSsoCode(rawCode);
    if (!consumed) {
      res.status(401).json({ authenticated: false, error: 'Invalid or expired SSO code' });
      return;
    }
    const https = isHttpsRequest(req);
    appendSetCookie(
      res,
      buildCookieString(SESSION_COOKIE_NAME, consumed.newSid, {
        https,
        maxAgeSec: Math.floor(SESSION_TTL_MS / 1000),
      })
    );
    appendSetCookie(
      res,
      buildCookieString(PROBE_COOKIE_NAME, '1', { https, maxAgeSec: 30 * 24 * 60 * 60 })
    );
    res.json({ authenticated: true, session: consumed.session });
  });

  // Top-level SSO redirect bounce fallback for browsers that block 3P fetch cookies (Safari ITP / Firefox ETP)
  app.get('/api/auth/sso-bounce', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawNext = typeof req.query.next === 'string' ? req.query.next : '';
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    const nextUrl = validateSsoNextUrl(rawNext, reqHost);
    if (!nextUrl) {
      res.status(400).send('Invalid redirect target');
      return;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE_NAME];
    const code = sid ? mintSsoCodeForSession(sid) : null;
    if (code) {
      nextUrl.searchParams.set('sso_code', code);
    } else {
      nextUrl.searchParams.set('sso_none', '1');
    }
    res.redirect(302, nextUrl.toString());
  });
}
