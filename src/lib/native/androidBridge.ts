import type { EncryptedKeyVault } from '../types.ts';

export interface AndroidDeviceInfo {
  isTablet: boolean;
  versionName: string;
  versionCode: number;
  sdkInt: number;
}

export interface Nip55SignerApp {
  packageName: string;
  label: string;
}

export interface Nip55Response {
  ok: boolean;
  result?: string;
  event?: string;
  signature?: string;
  package?: string;
  id?: string;
  error?: string;
}

export interface CosanostrAndroidInterface {
  saveVaultJson(vaultJson: string): boolean;
  loadVaultJson(): string;
  clearVault(): boolean;
  callApiAsync(reqId: string, method: string, path: string, bodyJson: string): void;
  openNativeWebSocket(wsId: string, url: string, resolvedIp: string, hostHeader: string): void;
  sendNativeWebSocket(wsId: string, data: string): void;
  closeNativeWebSocket(wsId: string, code: number, reason: string): void;
  startRelayService(pubHex: string): boolean;
  stopRelayService(): boolean;
  saveTextFile?(filename: string, mimeType: string, content: string): boolean;
  copyText?(text: string): boolean;
  getNip55SignersJson?(): string;
  callNip55Async?(
    reqId: string,
    methodType: string,
    payload: string,
    extraParam: string,
    currentUser: string,
    packageName: string
  ): void;
  shareText(title: string, text: string): boolean;
  vibrateLight(): void;
  setThemeBar(isDark: boolean): void;
  openExternalUrl(url: string): boolean;
  getDeviceInfoJson(): string;
}

declare global {
  interface Window {
    CosanostrAndroid?: CosanostrAndroidInterface;
    __cosanostrNativeCallback?: (reqId: string, status: number, bodyJson: string) => void;
    __cosanostrNativeWsEvent?: (
      wsId: string,
      eventType: 'open' | 'message' | 'close' | 'error',
      payload: string
    ) => void;
    __cosanostrNip55Callback?: (reqId: string, responseJson: string) => void;
    __cosanostrHandleBack?: () => boolean;
  }
}

export function isNativeAndroid(): boolean {
  return typeof window !== 'undefined' && Boolean(window.CosanostrAndroid);
}

const pendingApiCalls = new Map<
  string,
  { resolve: (res: Response) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

const pendingNip55Calls = new Map<
  string,
  {
    resolve: (res: Nip55Response) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

if (typeof window !== 'undefined') {
  window.__cosanostrNativeCallback = (reqId: string, status: number, bodyJson: string) => {
    const entry = pendingApiCalls.get(reqId);
    if (!entry) return;
    pendingApiCalls.delete(reqId);
    clearTimeout(entry.timer);
    entry.resolve(
      new Response(bodyJson || '{}', {
        status: status || 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  };

  window.__cosanostrNip55Callback = (reqId: string, responseJson: string) => {
    const entry = pendingNip55Calls.get(reqId);
    if (!entry) return;
    pendingNip55Calls.delete(reqId);
    clearTimeout(entry.timer);
    try {
      const parsed = JSON.parse(responseJson || '{}') as Nip55Response;
      entry.resolve(parsed);
    } catch {
      entry.reject(new Error('Invalid NIP-55 signer response'));
    }
  };
}

export async function nativeApiFetch(
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const bridge = typeof window !== 'undefined' ? window.CosanostrAndroid : undefined;
  if (!bridge) {
    return fetch(path, init);
  }

  const reqId = 'nat-' + Math.random().toString(36).slice(2, 12);
  const method = (init.method || 'GET').toUpperCase();
  const bodyJson = typeof init.body === 'string' ? init.body : '';

  return new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingApiCalls.delete(reqId);
      reject(new Error(`Native API timeout for ${path}`));
    }, 10000);

    pendingApiCalls.set(reqId, { resolve, reject, timer });
    try {
      bridge.callApiAsync(reqId, method, path, bodyJson);
    } catch (err) {
      pendingApiCalls.delete(reqId);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error('Native API call failed'));
    }
  });
}

export function nativeVaultLoad(): EncryptedKeyVault | null {
  try {
    const raw = window.CosanostrAndroid?.loadVaultJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as EncryptedKeyVault;
    return parsed && parsed.data && parsed.salt && parsed.iv ? parsed : null;
  } catch {
    return null;
  }
}

export function nativeVaultSave(vault: EncryptedKeyVault): void {
  try {
    window.CosanostrAndroid?.saveVaultJson(JSON.stringify(vault));
  } catch {
    // ignore
  }
}

export function nativeVaultClear(): void {
  try {
    window.CosanostrAndroid?.clearVault();
  } catch {
    // ignore
  }
}

export async function nativeShare(title: string, text: string): Promise<boolean> {
  if (window.CosanostrAndroid) {
    try {
      return window.CosanostrAndroid.shareText(title, text);
    } catch {
      // fallback
    }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function nativeHaptic(): void {
  try {
    window.CosanostrAndroid?.vibrateLight();
  } catch {
    // ignore
  }
}

export function nativeSyncTheme(isDark: boolean): void {
  try {
    window.CosanostrAndroid?.setThemeBar(isDark);
  } catch {
    // ignore
  }
}

export function nativeStartRelayService(pubHex: string): void {
  try {
    window.CosanostrAndroid?.startRelayService(pubHex);
  } catch {
    // ignore
  }
}

export function nativeStopRelayService(): void {
  try {
    window.CosanostrAndroid?.stopRelayService();
  } catch {
    // ignore
  }
}

export function nativeOpenExternal(url: string): boolean {
  if (window.CosanostrAndroid) {
    try {
      return window.CosanostrAndroid.openExternalUrl(url);
    } catch {
      return false;
    }
  }
  return false;
}

export function nativeGetDeviceInfo(): AndroidDeviceInfo | null {
  try {
    const raw = window.CosanostrAndroid?.getDeviceInfoJson();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidDeviceInfo;
  } catch {
    return null;
  }
}

export async function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'text/plain;charset=utf-8'
): Promise<{ ok: boolean; method: 'android' | 'browser' | 'share' | 'failed' }> {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_') || 'cosanostr-file.txt';
  const bridge = typeof window !== 'undefined' ? window.CosanostrAndroid : undefined;

  if (bridge && typeof bridge.saveTextFile === 'function') {
    try {
      if (bridge.saveTextFile(safeName, mimeType, content)) {
        return { ok: true, method: 'android' };
      }
    } catch {
      // fall through
    }
  }

  if (isNativeAndroid()) {
    const shared = await nativeShare(safeName, content);
    return { ok: shared, method: shared ? 'share' : 'failed' };
  }

  if (typeof document === 'undefined') {
    return { ok: false, method: 'failed' };
  }

  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 15000);
    return { ok: true, method: 'browser' };
  } catch {
    return { ok: false, method: 'failed' };
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  const bridge = typeof window !== 'undefined' ? window.CosanostrAndroid : undefined;
  if (bridge && typeof bridge.copyText === 'function') {
    try {
      if (bridge.copyText(text)) return true;
    } catch {
      // fall through
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback (common inside Android WebView / iframes)
    }
  }

  if (typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      if (copied) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function nativeGetNip55Signers(): Nip55SignerApp[] {
  const bridge = typeof window !== 'undefined' ? window.CosanostrAndroid : undefined;
  if (!bridge || typeof bridge.getNip55SignersJson !== 'function') return [];
  try {
    const parsed = JSON.parse(bridge.getNip55SignersJson());
    return Array.isArray(parsed)
      ? parsed.filter(
          (x): x is Nip55SignerApp =>
            Boolean(x && typeof x.packageName === 'string' && typeof x.label === 'string')
        )
      : [];
  } catch {
    return [];
  }
}

export async function nativeCallNip55(
  methodType:
    | 'get_public_key'
    | 'sign_event'
    | 'nip04_encrypt'
    | 'nip04_decrypt'
    | 'nip44_encrypt'
    | 'nip44_decrypt',
  payload: string,
  extraParam = '',
  currentUser = '',
  packageName = ''
): Promise<Nip55Response> {
  const bridge = typeof window !== 'undefined' ? window.CosanostrAndroid : undefined;
  if (!bridge || typeof bridge.callNip55Async !== 'function') {
    throw new Error('Android NIP-55 external signer is only available in the Cosa Nostr Android app');
  }

  const reqId = 'n55-' + Math.random().toString(36).slice(2, 12);
  return new Promise<Nip55Response>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingNip55Calls.delete(reqId);
      reject(new Error('NIP-55 signer timed out waiting for approval'));
    }, 120000);

    pendingNip55Calls.set(reqId, { resolve, reject, timer });
    try {
      bridge.callNip55Async!(reqId, methodType, payload, extraParam, currentUser, packageName);
    } catch (err) {
      pendingNip55Calls.delete(reqId);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error('NIP-55 call failed'));
    }
  });
}
