import {
  getApexOriginFromLocation,
  isSubdomainCosanostrHost,
} from './identity/resolver.ts';
import { isNativeAndroid } from './native/androidBridge.ts';
import { ActiveSigner } from './nostr/crypto.ts';
import type { AuthMethod, EncryptedKeyVault, FollowEntry } from './types.ts';

export interface ClientAuthSession {
  method: AuthMethod;
  pubHex: string;
  privHex?: string;
  vault?: EncryptedKeyVault | null;
  nip46?: {
    clientSecretHex: string;
    remotePubHex: string;
    relays: string[];
    bunkerUri?: string;
  } | null;
  nip55Package?: string;
  following?: FollowEntry[];
}

const SSO_CHECKED_FLAG = 'cosanostr-sso-checked';

function buildPayloadFromSigner(
  signer: ActiveSigner,
  vault?: EncryptedKeyVault | null,
  following?: FollowEntry[]
): ClientAuthSession {
  const payload: ClientAuthSession = {
    method: signer.method,
    pubHex: signer.pubHex,
  };
  if (signer.method === 'local') {
    const privHex = signer.exportPrivHex();
    if (privHex) payload.privHex = privHex;
  }
  if (vault) {
    payload.vault = vault;
  }
  if (signer.method === 'nip46') {
    const n46 = signer.exportNip46SessionData();
    if (n46) payload.nip46 = n46;
  }
  if (signer.method === 'nip55' && signer.nip55Package) {
    payload.nip55Package = signer.nip55Package;
  }
  if (Array.isArray(following) && following.length) {
    payload.following = following.slice(0, 500);
  }
  return payload;
}

export function restoreSignerFromSession(session: ClientAuthSession): ActiveSigner | null {
  try {
    if (session.method === 'local' && session.privHex) {
      return ActiveSigner.fromPrivHex(session.privHex);
    }
    if (session.method === 'nip07') {
      return ActiveSigner.fromRestoredNip07(session.pubHex);
    }
    if (session.method === 'nip46' && session.nip46) {
      return ActiveSigner.fromRestoredNip46({
        pubHex: session.pubHex,
        clientSecretHex: session.nip46.clientSecretHex,
        remotePubHex: session.nip46.remotePubHex,
        relays: session.nip46.relays,
        bunkerUri: session.nip46.bunkerUri,
      });
    }
    if (session.method === 'nip55') {
      return ActiveSigner.fromRestoredNip55(session.pubHex, session.nip55Package || '');
    }
  } catch {
    return null;
  }
  return null;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs = 2500
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function syncAuthSessionToServer(
  signer: ActiveSigner,
  vault?: EncryptedKeyVault | null,
  following?: FollowEntry[]
): Promise<void> {
  if (typeof window === 'undefined' || isNativeAndroid()) return;
  const payload = buildPayloadFromSigner(signer, vault, following);
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'CosaNostr',
  };

  await fetchJsonWithTimeout('/api/auth/session', {
    method: 'POST',
    credentials: 'include',
    headers,
    body,
  });

  if (isSubdomainCosanostrHost(window.location.hostname)) {
    const apexOrigin = getApexOriginFromLocation();
    await fetchJsonWithTimeout(`${apexOrigin}/api/auth/session`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body,
    });
  }
}

export async function clearAuthSessionOnServer(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(SSO_CHECKED_FLAG);
  } catch {
    // ignore
  }
  if (isNativeAndroid()) return;

  const headers = {
    'X-Requested-With': 'CosaNostr',
  };

  await fetchJsonWithTimeout('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
    headers,
  });

  if (isSubdomainCosanostrHost(window.location.hostname)) {
    const apexOrigin = getApexOriginFromLocation();
    await fetchJsonWithTimeout(`${apexOrigin}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers,
    });
  }
}

export async function bootstrapCrossDomainSession(): Promise<
  { status: 'authenticated'; session: ClientAuthSession } | { status: 'redirecting' } | { status: 'none' }
> {
  if (typeof window === 'undefined' || isNativeAndroid()) {
    return { status: 'none' };
  }

  const currentUrl = new URL(window.location.href);
  const ssoCode = currentUrl.searchParams.get('sso_code');
  const ssoNone = currentUrl.searchParams.get('sso_none');

  if (ssoCode || ssoNone) {
    currentUrl.searchParams.delete('sso_code');
    currentUrl.searchParams.delete('sso_none');
    try {
      window.history.replaceState(
        {},
        '',
        `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
      );
    } catch {
      // ignore history errors
    }
  }

  if (ssoCode) {
    const exchanged = await fetchJsonWithTimeout<{
      authenticated?: boolean;
      session?: ClientAuthSession;
    }>('/api/auth/sso-exchange', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'CosaNostr',
      },
      body: JSON.stringify({ code: ssoCode }),
    });
    if (exchanged?.authenticated && exchanged.session) {
      return { status: 'authenticated', session: exchanged.session };
    }
  }

  if (ssoNone) {
    try {
      window.sessionStorage?.setItem(SSO_CHECKED_FLAG, '1');
    } catch {
      // ignore
    }
    return { status: 'none' };
  }

  // 1. Check same-origin server session first (instant ~2ms)
  const localCheck = await fetchJsonWithTimeout<{
    authenticated?: boolean;
    session?: ClientAuthSession;
  }>('/api/auth/session', {
    method: 'GET',
    credentials: 'include',
    headers: { 'X-Requested-With': 'CosaNostr' },
  });
  if (localCheck?.authenticated && localCheck.session) {
    return { status: 'authenticated', session: localCheck.session };
  }

  // 2. If on *.cosanostr subdomain, pull session seamlessly from apex https://cosanostr
  if (isSubdomainCosanostrHost(window.location.hostname)) {
    const apexOrigin = getApexOriginFromLocation();
    const ssoRes = await fetchJsonWithTimeout<{
      authenticated?: boolean;
      code?: string;
      cookieSupported?: boolean;
    }>(`${apexOrigin}/api/auth/sso-code`, {
      method: 'GET',
      credentials: 'include',
      headers: { 'X-Requested-With': 'CosaNostr' },
    });

    if (ssoRes?.authenticated && ssoRes.code) {
      const exchanged = await fetchJsonWithTimeout<{
        authenticated?: boolean;
        session?: ClientAuthSession;
      }>('/api/auth/sso-exchange', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'CosaNostr',
        },
        body: JSON.stringify({ code: ssoRes.code }),
      });
      if (exchanged?.authenticated && exchanged.session) {
        return { status: 'authenticated', session: exchanged.session };
      }
    }

    // Fallback for browsers blocking 3P fetch cookies (Safari ITP / Firefox ETP):
    // bounce once via top-level apex navigation to pick up first-party cookie.
    let alreadyChecked = false;
    try {
      alreadyChecked = window.sessionStorage?.getItem(SSO_CHECKED_FLAG) === '1';
    } catch {
      alreadyChecked = false;
    }
    if (!alreadyChecked && !ssoRes?.cookieSupported) {
      try {
        window.sessionStorage?.setItem(SSO_CHECKED_FLAG, '1');
      } catch {
        // ignore
      }
      const bounceUrl = `${apexOrigin}/api/auth/sso-bounce?next=${encodeURIComponent(
        window.location.href
      )}`;
      window.location.replace(bounceUrl);
      return { status: 'redirecting' };
    }
  }

  return { status: 'none' };
}
