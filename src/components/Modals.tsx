import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import QrScanner from 'qr-scanner';
import {
  ArrowLeft,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Delete,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  Plug,
  QrCode,
  RefreshCw,
  Send,
  Shield,
  Smartphone,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import {
  ActiveSigner,
  decryptPrivateKeyVault,
  encryptPrivateKeyVault,
  generateKeyPair,
  hexToNpub,
  isValidNumericPin,
  nsecToHex,
  sanitizeNumericPin,
  shortenNpub,
  verifyPinHash,
} from '../lib/nostr/crypto.ts';
import {
  DEFAULT_EXPLORE_FILTER,
  loadExploreFilter,
  saveExploreFilter,
} from '../lib/nostr/spam.ts';
import { eventStore } from '../lib/nostr/eventStore.ts';
import { relayPool } from '../lib/nostr/relays.ts';
import {
  payBolt11WithWallet,
  requestLnurlZapInvoice,
} from '../lib/nostr/wallet.ts';
import {
  buildShareableProfileUrl,
  sanitizeExternalHttpUrl,
} from '../lib/identity/resolver.ts';
import {
  copyText,
  downloadTextFile,
  isNativeAndroid,
  nativeGetNip55Signers,
  nativeOpenExternal,
} from '../lib/native/androidBridge.ts';
import type {
  EncryptedKeyVault,
  NostrEvent,
  PinHashRecord,
  ProfileMetadata,
  SpamFilterConfig,
  TxtProfileFields,
  WalletConnection,
} from '../lib/types.ts';
import { BrandIcon } from './icons/BrandIcons.tsx';
import { NostrLogo } from './icons/NostrLogo.tsx';

// =========================================================
// 1. Auth Modal (Local Vault + PIN Pad / Create / Import / NIP-07 / NIP-46)
// =========================================================
interface AuthModalProps {
  open: boolean;
  vault: EncryptedKeyVault | null;
  initialPanel?: AuthPanel;
  appPinLock?: PinHashRecord | null;
  duressPin?: PinHashRecord | null;
  onClose: () => void;
  onAuthenticated: (
    signer: ActiveSigner,
    newVault?: EncryptedKeyVault,
    opts?: { isNewAccount?: boolean }
  ) => void;
  onPinUnlocked?: () => void;
  onDuressTriggered?: () => void;
  onForgetVault: () => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
}

function usePinPadKeyboard({
  active,
  inputRef,
  containerRef,
  onDigit,
  onBackspace,
  onSubmit,
}: {
  active: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  containerRef?: React.RefObject<HTMLElement | null>;
  onDigit: (digit: string) => void;
  onBackspace: () => void;
  onSubmit: () => void;
}) {
  const handlersRef = useRef({ onDigit, onBackspace, onSubmit });
  useEffect(() => {
    handlersRef.current = { onDigit, onBackspace, onSubmit };
  }, [onDigit, onBackspace, onSubmit]);

  useEffect(() => {
    if (!active) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      const inModal = Boolean(containerRef?.current?.closest('[data-pin-modal="true"]'));
      if (!inModal && document.querySelector('[data-pin-modal="true"]')) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const isPinInput = Boolean(inputRef.current && target === inputRef.current);

      if (isPinInput) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handlersRef.current.onSubmit();
        }
        return;
      }

      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        return;
      }

      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        handlersRef.current.onDigit(e.key);
        return;
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        handlersRef.current.onBackspace();
        return;
      }

      if (e.key === 'Enter') {
        if (
          target &&
          target.closest('button, a, [role="button"]') &&
          !target.closest('[data-pin-pad-btn="true"]')
        ) {
          return;
        }
        e.preventDefault();
        handlersRef.current.onSubmit();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, containerRef, inputRef]);
}

export type AuthPanel = 'unlock' | 'options' | 'create' | 'backup' | 'import' | 'bunker';

export const AuthModal: React.FC<AuthModalProps> = ({
  open,
  vault,
  initialPanel,
  appPinLock,
  duressPin,
  onClose,
  onAuthenticated,
  onPinUnlocked,
  onDuressTriggered,
  onForgetVault,
  onNotify,
}) => {
  const canUnlock = Boolean(vault || appPinLock);
  const [panel, setPanel] = useState<AuthPanel>(canUnlock ? 'unlock' : 'options');
  const [password, setPassword] = useState('');
  const [nsecInput, setNsecInput] = useState('');
  const [bunkerInput, setBunkerInput] = useState('');
  const [bunkerMode, setBunkerMode] = useState<'qr' | 'uri'>('qr');
  const [nostrConnectUri, setNostrConnectUri] = useState('');
  const [nostrConnectQrSvg, setNostrConnectQrSvg] = useState('');
  const [nostrConnectWaiting, setNostrConnectWaiting] = useState(false);
  const [nostrConnectRefreshSeq, setNostrConnectRefreshSeq] = useState(0);
  const nostrConnectAbortRef = useRef<AbortController | null>(null);
  const unlockContainerRef = useRef<HTMLDivElement | null>(null);
  const unlockInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [createdKeys, setCreatedKeys] = useState<{
    privHex: string;
    pubHex: string;
    npub: string;
    nsec: string;
  } | null>(null);
  const [createdSigner, setCreatedSigner] = useState<ActiveSigner | null>(null);
  const [createdVault, setCreatedVault] = useState<EncryptedKeyVault | null>(null);

  const callbacksRef = useRef({
    onAuthenticated,
    onClose,
    onNotify,
  });
  useEffect(() => {
    callbacksRef.current = {
      onAuthenticated,
      onClose,
      onNotify,
    };
  }, [onAuthenticated, onClose, onNotify]);

  const installedNip55Signers = useMemo(
    () => (open ? nativeGetNip55Signers() : []),
    [open]
  );

  useEffect(() => {
    if (open) {
      let targetPanel: AuthPanel = vault || appPinLock ? 'unlock' : 'options';
      if (initialPanel) {
        if (initialPanel === 'unlock' && !vault && !appPinLock) {
          targetPanel = 'options';
        } else {
          targetPanel = initialPanel;
        }
      }
      setPanel(targetPanel);
      setPassword('');
      setNsecInput('');
      setBunkerInput('');
      setCreatedSigner(null);
      setCreatedVault(null);
      setCreatedKeys(targetPanel === 'create' ? generateKeyPair() : null);
    } else {
      nostrConnectAbortRef.current?.abort();
      nostrConnectAbortRef.current = null;
      setNostrConnectWaiting(false);
    }
  }, [appPinLock, initialPanel, open, vault]);

  // Start / stop nostrconnect:// listener when NIP-46 QR mode is visible.
  // Intentionally omits callback props from deps (reads callbacksRef) so parent renders
  // never tear down the active relay subscription while Amber is approving.
  useEffect(() => {
    if (!open || panel !== 'bunker' || bunkerMode !== 'qr') {
      nostrConnectAbortRef.current?.abort();
      nostrConnectAbortRef.current = null;
      setNostrConnectWaiting(false);
      return;
    }

    const ac = new AbortController();
    nostrConnectAbortRef.current = ac;
    setNostrConnectWaiting(true);
    setNostrConnectQrSvg('');

    const originUrl =
      typeof window !== 'undefined' &&
      /^https?:\/\//i.test(window.location.origin) &&
      window.location.hostname !== 'appassets.androidplatform.net'
        ? window.location.origin
        : undefined;

    const session = ActiveSigner.createNostrConnectSession({
      name: 'Cosa Nostr',
      url: originUrl,
    });
    setNostrConnectUri(session.uri);

    void QRCode.toString(session.uri, {
      type: 'svg',
      margin: 1,
      width: 200,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((svg) => {
        if (!ac.signal.aborted) setNostrConnectQrSvg(svg);
      })
      .catch(() => {
        if (!ac.signal.aborted) setNostrConnectQrSvg('');
      });

    session
      .waitForConnection(ac.signal)
      .then((newSigner) => {
        if (ac.signal.aborted) {
          newSigner.destroy();
          return;
        }
        callbacksRef.current.onAuthenticated(newSigner);
        callbacksRef.current.onNotify('success', 'Connected via Amber / NIP-46 Nostr Connect');
        callbacksRef.current.onClose();
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setNostrConnectWaiting(false);
        callbacksRef.current.onNotify(
          'error',
          err instanceof Error ? err.message : 'Nostr Connect timed out'
        );
      });

    return () => {
      ac.abort();
      setNostrConnectWaiting(false);
    };
  }, [bunkerMode, nostrConnectRefreshSeq, open, panel]);

  usePinPadKeyboard({
    active: open && panel === 'unlock' && Boolean(vault || appPinLock),
    inputRef: unlockInputRef,
    containerRef: unlockContainerRef,
    onDigit: (digit) => setPassword((p) => p + digit),
    onBackspace: () => setPassword((p) => p.slice(0, -1)),
    onSubmit: () => void handleUnlock(),
  });

  if (!open) return null;

  const handleUnlock = async () => {
    if (!password || busy || (!vault && !appPinLock)) return;
    setBusy(true);
    try {
      // Check optional Duress PIN silently before decrypting vault
      if (duressPin && (await verifyPinHash(password, duressPin))) {
        onDuressTriggered?.();
        onClose();
        return;
      }

      if (vault) {
        try {
          const privHex = await decryptPrivateKeyVault(vault, password);
          const signer = ActiveSigner.fromPrivHex(privHex);
          onAuthenticated(signer);
          onPinUnlocked?.();
          onClose();
          return;
        } catch (vaultErr) {
          if (appPinLock && (await verifyPinHash(password, appPinLock))) {
            onPinUnlocked?.();
            onClose();
            return;
          }
          throw vaultErr;
        }
      }

      if (appPinLock) {
        const ok = await verifyPinHash(password, appPinLock);
        if (!ok) {
          throw new Error('Incorrect PIN');
        }
        onPinUnlocked?.();
        onClose();
      }
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Unlock failed');
      setPassword('');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateStart = () => {
    const keys = generateKeyPair();
    setCreatedKeys(keys);
    setPassword('');
    setPanel('create');
  };

  const handleCreateSave = async () => {
    const keys = createdKeys || generateKeyPair();
    if (!createdKeys) setCreatedKeys(keys);
    const numericPin = sanitizeNumericPin(password);
    if (!isValidNumericPin(numericPin, 4)) {
      onNotify('error', 'Choose a numeric PIN (digits 0–9, at least 4 digits)');
      return;
    }
    setBusy(true);
    try {
      const newVault = await encryptPrivateKeyVault(
        keys.privHex,
        numericPin,
        keys.pubHex
      );
      const signer = ActiveSigner.fromPrivHex(keys.privHex);
      setCreatedSigner(signer);
      setCreatedVault(newVault);
      setPanel('backup');
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Encryption failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadBackup = async () => {
    if (!createdKeys) return;
    const filename = `cosanostr-backup-${createdKeys.npub.slice(0, 12)}.txt`;
    const text = [
      'COSA NOSTR — NOSTR KEY BACKUP',
      `Created: ${new Date().toISOString()}`,
      '',
      `Public Key (npub): ${createdKeys.npub}`,
      `Public Key (hex):  ${createdKeys.pubHex}`,
      `Secret Key (nsec): ${createdKeys.nsec}`,
      '',
      'KEEP YOUR SECRET KEY (nsec) PRIVATE AND OFFLINE.',
    ].join('\n');
    const result = await downloadTextFile(filename, text, 'text/plain;charset=utf-8');
    if (result.ok) {
      if (result.method === 'android') {
        onNotify('success', `Saved to Downloads/${filename}`);
      } else if (result.method === 'share') {
        onNotify('success', 'Opened system share/save sheet for key backup');
      } else {
        onNotify('success', `Downloaded ${filename}`);
      }
    } else {
      try {
        await navigator.clipboard.writeText(text);
        onNotify('info', 'Browser blocked file download — copied full backup text to clipboard instead');
      } catch {
        onNotify('error', 'Could not save file — please use Copy nsec');
      }
    }
  };

  const handleImport = async () => {
    const raw = nsecInput.trim().replace(/^nostr:/i, '');
    const numericPin = sanitizeNumericPin(password);
    if (!isValidNumericPin(numericPin, 4)) {
      onNotify('error', 'Choose a numeric encryption PIN (digits 0–9, at least 4 digits)');
      return;
    }
    let privHex: string | null = null;
    if (raw.toLowerCase().startsWith('nsec1')) {
      privHex = nsecToHex(raw);
    } else if (/^[0-9a-f]{64}$/i.test(raw)) {
      privHex = raw.toLowerCase();
    }
    if (!privHex) {
      onNotify('error', 'Invalid nsec1 or 64-char hex secret key');
      return;
    }
    setBusy(true);
    try {
      const signer = ActiveSigner.fromPrivHex(privHex);
      const newVault = await encryptPrivateKeyVault(privHex, numericPin, signer.pubHex);
      onAuthenticated(signer, newVault);
      onNotify('success', `Signed in as ${shortenNpub(signer.npub)}`);
      onClose();
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  const handleNip07 = async () => {
    setBusy(true);
    try {
      const signer = await ActiveSigner.fromNip07();
      onAuthenticated(signer);
      onNotify('success', 'Connected via NIP-07 browser extension');
      onClose();
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'NIP-07 extension unavailable');
    } finally {
      setBusy(false);
    }
  };

  const handleNip55 = async () => {
    setBusy(true);
    try {
      const signer = await ActiveSigner.fromNip55();
      onAuthenticated(signer);
      onNotify('success', 'Connected via Android External Signer (NIP-55)');
      onClose();
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Android NIP-55 signer failed');
    } finally {
      setBusy(false);
    }
  };

  const handleBunker = async () => {
    if (!bunkerInput.trim()) return;
    setBusy(true);
    try {
      const signer = await ActiveSigner.fromBunkerUri(bunkerInput);
      onAuthenticated(signer);
      onNotify('success', 'Connected via NIP-46 Nostr Connect');
      onClose();
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'NIP-46 connection failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={unlockContainerRef}
      data-pin-modal={panel === 'unlock' && (vault || appPinLock) ? 'true' : undefined}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-6 relative max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          aria-label="Close modal"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="text-center mb-5 flex flex-col items-center">
          <NostrLogo className="w-14 h-11 text-[var(--text)] mb-2" />
          <div className="text-lg font-extrabold tracking-tight text-[var(--text)]">
            COSA NOSTR
          </div>
          {vault?.npub && panel === 'unlock' && (
            <div className="text-xs font-mono-tabular text-[var(--text-secondary)] mt-1">
              {shortenNpub(vault.npub)}
            </div>
          )}
        </div>

        {panel === 'unlock' && (vault || appPinLock) && (
          <div className="flex flex-col items-center gap-4">
            <p className="text-sm text-[var(--text-secondary)]">
              Enter numeric PIN to unlock
            </p>

            <div className="flex items-center gap-3 min-h-[28px]">
              {Array.from(
                { length: Math.max(4, Math.min(8, password.length)) },
                (_, i) => (
                  <span
                    key={i}
                    className={`w-3.5 h-3.5 rounded-full border transition-all ${
                      i < password.length
                        ? 'bg-[var(--text)] border-[var(--text)] scale-105'
                        : 'bg-[var(--bg-secondary)] border-[var(--border)]'
                    }`}
                  />
                )
              )}
            </div>

            <input
              ref={unlockInputRef}
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(sanitizeNumericPin(e.target.value))}
              placeholder="Enter numeric PIN…"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm text-center font-mono-tabular tracking-widest text-[var(--text)] focus:outline-none focus:border-[var(--accent)]"
            />

            <div className="grid grid-cols-3 gap-2.5">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  data-pin-pad-btn="true"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setPassword((p) => p + digit)}
                  className="w-16 h-16 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-lg font-medium flex items-center justify-center cursor-pointer active:scale-95 transition-transform"
                >
                  {digit}
                </button>
              ))}
              <button
                type="button"
                data-pin-pad-btn="true"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setPassword((p) => p.slice(0, -1))}
                className="w-16 h-16 rounded-full hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
                aria-label="Backspace"
              >
                <Delete className="w-5 h-5" />
              </button>
              <button
                type="button"
                data-pin-pad-btn="true"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setPassword((p) => p + '0')}
                className="w-16 h-16 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-lg font-medium flex items-center justify-center cursor-pointer active:scale-95 transition-transform"
              >
                0
              </button>
              <button
                type="button"
                data-pin-pad-btn="true"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleUnlock()}
                disabled={busy || !password}
                className="w-16 h-16 rounded-full bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                aria-label="Unlock"
              >
                <Check className="w-5 h-5" />
              </button>
            </div>

            <div className="flex gap-2 w-full pt-1">
              {vault && (
                <button
                  type="button"
                  onClick={onForgetVault}
                  className="flex-1 py-2 rounded-xl border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  Forget Key
                </button>
              )}
              <button
                type="button"
                onClick={() => setPanel('options')}
                className="flex-1 py-2 rounded-xl border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                Other Signer
              </button>
            </div>
          </div>
        )}

        {panel === 'options' && (
          <div className="space-y-2.5">
            <p className="text-sm text-[var(--text-secondary)] text-center mb-3">
              Choose how to sign Nostr events
            </p>
            <button
              type="button"
              onClick={handleCreateStart}
              className="w-full py-2.5 px-4 rounded-full bg-[var(--accent)] text-white font-semibold text-sm hover:bg-[var(--accent-hover)] cursor-pointer"
            >
              Create New Account
            </button>
            <button
              type="button"
              onClick={() => setPanel('import')}
              className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
            >
              <KeyRound className="w-4 h-4" />
              Import nsec (Encrypted Local)
            </button>
            {!isNativeAndroid() && (
              <button
                type="button"
                onClick={() => void handleNip07()}
                disabled={busy}
                className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
              >
                <Shield className="w-4 h-4" />
                Browser Extension (NIP-07)
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleNip55()}
              disabled={busy}
              className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
            >
              <Smartphone className="w-4 h-4" />
              <span>
                Android Signer / Amber (NIP-55)
                {installedNip55Signers.length > 0 ? ` · ${installedNip55Signers[0].label}` : ''}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setPanel('bunker')}
              className="w-full py-2.5 px-4 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-2 cursor-pointer"
            >
              <Plug className="w-4 h-4" />
              Remote Signer / Amber (NIP-46)
            </button>
            {(vault || appPinLock) && (
              <button
                type="button"
                onClick={() => setPanel('unlock')}
                className="w-full py-2 text-xs text-[var(--accent)] hover:underline cursor-pointer"
              >
                Unlock with PIN / password
              </button>
            )}
          </div>
        )}

        {panel === 'create' && (
          <div className="space-y-3">
            <p className="text-sm text-[var(--text-secondary)]">
              Choose a numeric PIN (digits 0–9) to encrypt your new key locally with AES-256-GCM.
            </p>
            <input
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(sanitizeNumericPin(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateSave();
              }}
              placeholder="Numeric PIN (min 4 digits, 0–9)"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-sm tracking-widest focus:outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={busy || !isValidNumericPin(password, 4)}
              onClick={() => void handleCreateSave()}
              className="w-full py-2.5 rounded-full bg-[var(--accent)] text-white font-semibold text-sm hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {busy ? 'Encrypting…' : 'Encrypt & Generate Keys'}
            </button>
            <button
              type="button"
              onClick={() => setPanel('options')}
              className="w-full py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              ← Back
            </button>
          </div>
        )}

        {panel === 'backup' && createdKeys && createdSigner && createdVault && (
          <div className="space-y-3">
            <div className="p-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs text-[var(--text)]">
              Back up your secret <span className="font-mono">nsec</span> now. It cannot
              be recovered if lost or forgotten.
            </div>
            <div>
              <div className="text-xs text-[var(--text-secondary)] mb-1">Public (npub)</div>
              <div className="p-2 rounded-lg bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-[11px] break-all">
                {createdKeys.npub}
              </div>
            </div>
            <div>
              <div className="text-xs text-[var(--text-secondary)] mb-1">
                Secret (nsec — keep private!)
              </div>
              <div className="p-2 rounded-lg bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-[11px] break-all">
                {createdKeys.nsec}
              </div>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  void copyText(createdKeys.nsec).then((ok) =>
                    onNotify(ok ? 'info' : 'error', ok ? 'Copied nsec to clipboard' : 'Clipboard unavailable')
                  );
                }}
                className="flex-1 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy nsec
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadBackup()}
                className="flex-1 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Save .txt
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                onAuthenticated(createdSigner, createdVault, { isNewAccount: true });
                onNotify('success', 'Account created — set up your profile');
                onClose();
              }}
              className="w-full py-2.5 rounded-full bg-[var(--accent)] text-white font-semibold text-sm hover:bg-[var(--accent-hover)] cursor-pointer"
            >
              I Saved My Key — Continue
            </button>
          </div>
        )}

        {panel === 'import' && (
          <div className="space-y-3">
            <p className="text-xs text-[var(--text-secondary)]">
              Paste your <span className="font-mono">nsec1…</span> secret key and choose
              a numeric encryption PIN (digits 0–9).
            </p>
            <input
              type="password"
              value={nsecInput}
              onChange={(e) => setNsecInput(e.target.value)}
              placeholder="nsec1… or 64-char hex"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm focus:outline-none focus:border-[var(--accent)]"
            />
            <input
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(sanitizeNumericPin(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleImport();
              }}
              placeholder="Numeric encryption PIN (min 4 digits)"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-sm tracking-widest focus:outline-none focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={busy || !isValidNumericPin(password, 4)}
              onClick={() => void handleImport()}
              className="w-full py-2.5 rounded-full bg-[var(--accent)] text-white font-semibold text-sm hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
            >
              {busy ? 'Importing…' : 'Encrypt & Sign In'}
            </button>
            <button
              type="button"
              onClick={() => setPanel('options')}
              className="w-full py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              ← Back
            </button>
          </div>
        )}

        {panel === 'bunker' && (
          <div className="space-y-3">
            <div className="flex rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setBunkerMode('qr')}
                className={`flex-1 py-1.5 rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                  bunkerMode === 'qr'
                    ? 'bg-[var(--accent)] text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                <QrCode className="w-3.5 h-3.5" />
                Amber QR
              </button>
              <button
                type="button"
                onClick={() => setBunkerMode('uri')}
                className={`flex-1 py-1.5 rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                  bunkerMode === 'uri'
                    ? 'bg-[var(--accent)] text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                <Plug className="w-3.5 h-3.5" />
                bunker:// URI
              </button>
            </div>

            {bunkerMode === 'qr' ? (
              <div className="space-y-3 text-center">
                <p className="text-xs text-[var(--text-secondary)]">
                  Scan with Amber or any NIP-46 signer app to authorize this session.
                </p>
                <div className="mx-auto w-fit p-3 rounded-2xl bg-white shadow-sm">
                  {nostrConnectQrSvg ? (
                    <div
                      className="w-[190px] h-[190px] [&>svg]:w-full [&>svg]:h-full"
                      dangerouslySetInnerHTML={{ __html: nostrConnectQrSvg }}
                    />
                  ) : (
                    <div className="w-[190px] h-[190px] flex items-center justify-center text-xs text-slate-500">
                      Generating session…
                    </div>
                  )}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {nostrConnectWaiting
                    ? 'Listening on relays for signer approval…'
                    : 'Session timed out or paused.'}
                </div>
                {nostrConnectUri && (
                  <div className="p-2 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-[10px] text-[var(--text-secondary)] break-all max-h-14 overflow-y-auto text-left select-all">
                    {nostrConnectUri}
                  </div>
                )}
                {nostrConnectUri && (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void copyText(nostrConnectUri).then((ok) =>
                          onNotify(
                            ok ? 'info' : 'error',
                            ok ? 'Copied nostrconnect:// URI' : 'Could not copy URI'
                          )
                        );
                      }}
                      className="flex-1 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      Copy URI
                    </button>
                    <a
                      href={nostrConnectUri}
                      onClick={(e) => {
                        if (isNativeAndroid()) {
                          e.preventDefault();
                          if (!nativeOpenExternal(nostrConnectUri)) {
                            onNotify('error', 'No Nostr signer app (like Amber) installed');
                          }
                        }
                      }}
                      className="flex-1 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center justify-center gap-1.5"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Open Signer
                    </a>
                  </div>
                )}
                {!nostrConnectWaiting && (
                  <button
                    type="button"
                    onClick={() => setNostrConnectRefreshSeq((s) => s + 1)}
                    className="w-full py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Refresh QR Session
                  </button>
                )}
              </div>
            ) : (
              <>
                <p className="text-xs text-[var(--text-secondary)]">
                  Paste your <span className="font-mono">bunker://</span> URI or NIP-05
                  signer address.
                </p>
                <input
                  type="text"
                  value={bunkerInput}
                  onChange={(e) => setBunkerInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && bunkerInput.trim()) void handleBunker();
                  }}
                  placeholder="bunker://pubkey?relay=wss://…"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs focus:outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={busy || !bunkerInput.trim()}
                  onClick={() => void handleBunker()}
                  className="w-full py-2.5 rounded-full bg-[var(--accent)] text-white font-semibold text-sm hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
                >
                  {busy ? 'Connecting to Bunker…' : 'Connect Remote Signer'}
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setPanel('options')}
              className="w-full py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              ← Back
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

// =========================================================
// 2. QR Share Modal (with SVG social & wallet chips)
// =========================================================
interface QrShareModalProps {
  open: boolean;
  onClose: () => void;
  name: string;
  picture?: string;
  npub: string;
  domain?: string | null;
  nip05?: string | null;
  ensName?: string | null;
  canonicalOrigin?: string;
  txtFields?: TxtProfileFields;
  onCopy: (value: string) => void;
}

export function formatQrProfileDomain(raw?: string | null): string {
  let clean = String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (clean.toLowerCase().endsWith('.cosanostr') && clean.length > '.cosanostr'.length) {
    clean = clean.slice(0, -'.cosanostr'.length);
  }
  return clean;
}

export function buildQrPrimaryOptions(opts: {
  domain?: string | null;
  ensName?: string | null;
  nip05?: string | null;
  npub: string;
  shareUrl: string;
}): Array<{ id: string; label: string; value: string }> {
  const list: Array<{ id: string; label: string; value: string }> = [];
  const profileDomain = formatQrProfileDomain(opts.domain || opts.ensName);
  if (profileDomain) {
    list.push({
      id: 'profile',
      label: 'Profile',
      value: profileDomain,
    });
  }
  if (opts.shareUrl) {
    list.push({
      id: 'web',
      label: 'Web',
      value: opts.shareUrl,
    });
  }
  if (opts.npub) {
    list.push({ id: 'npub', label: 'Npub', value: opts.npub });
  }
  if (opts.nip05) {
    list.push({ id: 'nip05', label: 'NIP-05', value: opts.nip05 });
  }
  return list;
}

export const QrShareModal: React.FC<QrShareModalProps> = ({
  open,
  onClose,
  name,
  picture,
  npub,
  domain,
  nip05,
  ensName,
  canonicalOrigin = 'https://cosanostr',
  txtFields,
  onCopy,
}) => {
  const shareUrl = useMemo(
    () =>
      buildShareableProfileUrl(
        {
          kind:
            domain && !domain.includes('.')
              ? 'hns_tld'
              : ensName || domain?.endsWith('.eth')
                ? 'ens'
                : nip05
                  ? 'nip05'
                  : 'npub',
          domain: domain || null,
          ensName: ensName || null,
          nip05: nip05 || null,
          npub: npub || null,
        },
        canonicalOrigin
      ),
    [canonicalOrigin, domain, ensName, nip05, npub]
  );

  const options = useMemo(() => {
    const list: Array<{
      id: string;
      kind: 'primary' | 'social' | 'wallet';
      label: string;
      iconKey?: string;
      value: string;
    }> = buildQrPrimaryOptions({
      domain,
      ensName,
      nip05,
      npub,
      shareUrl,
    }).map((p) => ({
      ...p,
      kind: 'primary' as const,
    }));

    if (txtFields) {
      for (const s of txtFields.socials) {
        list.push({
          id: `social-${s.key}`,
          kind: 'social',
          label: s.label,
          iconKey: s.key,
          value: s.href,
        });
      }
      for (const w of txtFields.wallets) {
        list.push({
          id: `wallet-${w.key}`,
          kind: 'wallet',
          label: w.label,
          iconKey: w.key,
          value: w.value,
        });
      }
    }
    return list;
  }, [domain, ensName, nip05, npub, shareUrl, txtFields]);

  const [selectedId, setSelectedId] = useState<string>('npub');
  const [svgMarkup, setSvgMarkup] = useState<string>('');

  useEffect(() => {
    if (open) {
      const hasProfile = options.some((o) => o.id === 'profile');
      const hasNpub = options.some((o) => o.id === 'npub');
      setSelectedId(
        hasProfile ? 'profile' : hasNpub ? 'npub' : options[0]?.id || 'web'
      );
    }
  }, [open, options]);

  const activeOpt = options.find((o) => o.id === selectedId) || options[0];

  useEffect(() => {
    if (!open || !activeOpt?.value) {
      setSvgMarkup('');
      return;
    }
    QRCode.toString(activeOpt.value, {
      type: 'svg',
      margin: 1,
      width: 220,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((svg) => setSvgMarkup(svg))
      .catch(() => setSvgMarkup(''));
  }, [open, activeOpt?.value]);

  if (!open) return null;

  const primaries = options.filter((o) => o.kind === 'primary');
  const socials = options.filter((o) => o.kind === 'social');
  const wallets = options.filter((o) => o.kind === 'wallet');
  const safeAvatar = picture ? sanitizeExternalHttpUrl(picture) : '';

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-3xl border border-[var(--border)] bg-[var(--bg)] p-6 text-center relative max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-4 left-4 p-2 rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          aria-label="Back"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex flex-col items-center mt-4 mb-4">
          <div className="w-20 h-20 rounded-full border-2 border-[var(--accent)] bg-[var(--bg-secondary)] overflow-hidden flex items-center justify-center font-bold text-2xl">
            {safeAvatar ? (
              <img
                src={safeAvatar}
                alt=""
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <NostrLogo className="w-12 h-10 text-[var(--text)]" />
            )}
          </div>
          <div className="text-lg font-bold mt-2.5 text-[var(--text)]">{name}</div>
        </div>

        <div className="block">
          <div className="inline-flex items-center flex-wrap justify-center gap-1 p-1 rounded-full bg-[var(--bg-secondary)] border border-[var(--border)] mb-4">
            {primaries.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedId(p.id)}
                className={`px-4 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  activeOpt?.id === p.id
                    ? 'bg-[var(--accent)] text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="mx-auto w-fit p-3.5 rounded-2xl bg-white shadow-md mb-4">
          {svgMarkup ? (
            <div
              className="w-[210px] h-[210px] [&>svg]:w-full [&>svg]:h-full"
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
          ) : (
            <div className="w-[210px] h-[210px] flex items-center justify-center text-xs text-slate-500">
              Generating QR…
            </div>
          )}
        </div>

        {socials.length > 0 && (
          <div className="flex items-center justify-center gap-2 flex-wrap my-2">
            {socials.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSelectedId(s.id)}
                title={s.label}
                className={`w-10 h-10 rounded-full border flex items-center justify-center cursor-pointer transition-all ${
                  activeOpt?.id === s.id
                    ? 'bg-[var(--accent)] border-[var(--accent)] text-white -translate-y-0.5'
                    : 'bg-[var(--bg-secondary)] border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <BrandIcon name={s.iconKey || 'url'} size={18} />
              </button>
            ))}
          </div>
        )}

        {wallets.length > 0 && (
          <div className="flex items-center justify-center gap-2 flex-wrap my-2">
            {wallets.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setSelectedId(w.id)}
                title={w.label}
                className={`w-10 h-10 rounded-full border flex items-center justify-center cursor-pointer transition-all ${
                  activeOpt?.id === w.id
                    ? 'bg-[var(--accent)] border-[var(--accent)] text-white -translate-y-0.5'
                    : 'bg-[var(--bg-secondary)] border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <BrandIcon name={w.iconKey || 'btc'} size={18} />
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => activeOpt?.value && onCopy(activeOpt.value)}
          className="w-full mt-3 px-3.5 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] font-mono-tabular text-xs text-[var(--text)] break-all cursor-pointer transition-colors"
        >
          {activeOpt?.value || '—'}
        </button>
      </div>
    </div>
  );
};

// =========================================================
// 3. QR Scanner Modal (Camera + Image File Fallback)
// =========================================================
interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanned: (value: string) => void;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({
  open,
  onClose,
  onScanned,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [status, setStatus] = useState('Starting camera…');
  const [cameraReady, setCameraReady] = useState(false);

  useEffect(() => {
    if (!open || !videoRef.current) return;
    let cancelled = false;
    setCameraReady(false);
    const scanner = new QrScanner(
      videoRef.current,
      (res) => {
        if (cancelled) return;
        const val = typeof res === 'string' ? res : res?.data;
        if (val) {
          onClose();
          onScanned(val.trim());
        }
      },
      {
        returnDetailedScanResult: true,
        highlightScanRegion: true,
        highlightCodeOutline: true,
      }
    );

    setStatus('Starting camera…');
    scanner
      .start()
      .then(() => {
        if (!cancelled) {
          setCameraReady(true);
          setStatus('Point camera at a Nostr or domain QR code');
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setCameraReady(false);
          setStatus(
            `Camera unavailable (${e instanceof Error ? e.message : 'permission denied'}). Upload a QR image below.`
          );
        }
      });

    return () => {
      cancelled = true;
      setCameraReady(false);
      scanner.stop();
      scanner.destroy();
    };
  }, [open, onClose, onScanned]);

  const handleImageUpload = async (file: File) => {
    try {
      const result = await QrScanner.scanImage(file, {
        returnDetailedScanResult: true,
      });
      if (result?.data) {
        onClose();
        onScanned(result.data.trim());
      }
    } catch {
      setStatus('Could not decode a QR code from that image');
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2 font-bold text-sm">
            <Camera className="w-4 h-4 text-[var(--accent)]" />
            Scan QR Code
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="relative w-full aspect-square rounded-xl overflow-hidden bg-black">
          <video
            ref={videoRef}
            playsInline
            muted
            poster="data:image/gif;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs="
            onPlaying={() => setCameraReady(true)}
            className="w-full h-full object-cover bg-black"
          />
          {!cameraReady && (
            <div
              className="absolute inset-0 bg-black flex items-center justify-center"
              aria-hidden="true"
            />
          )}
        </div>

        <p className="text-xs text-[var(--text-secondary)] text-center mt-2.5">
          {status}
        </p>

        <label className="mt-3 w-full py-2 rounded-xl border border-[var(--border)] hover:bg-[var(--bg-hover)] text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer">
          <Upload className="w-3.5 h-3.5" />
          Scan QR from Image File
          <input
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImageUpload(f);
            }}
          />
        </label>
      </div>
    </div>
  );
};

// =========================================================
// 4. Explore Filter Modal (preserves SpamFilter / ExploreFilter toggles)
// =========================================================
interface ExploreFilterModalProps {
  open: boolean;
  onClose: () => void;
  onApplied: (cfg: SpamFilterConfig) => void;
}

export const ExploreFilterModal: React.FC<ExploreFilterModalProps> = ({
  open,
  onClose,
  onApplied,
}) => {
  const [cfg, setCfg] = useState<SpamFilterConfig>(() => loadExploreFilter());
  const [kwText, setKwText] = useState(() => cfg.keywords.join(', '));
  const [langsText, setLangsText] = useState(() => cfg.langs.join(', '));

  useEffect(() => {
    if (open) {
      const fresh = loadExploreFilter();
      setCfg(fresh);
      setKwText(fresh.keywords.join(', '));
      setLangsText(fresh.langs.join(', '));
    }
  }, [open]);

  if (!open) return null;

  const parseList = (s: string) =>
    s
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);

  const apply = () => {
    const next: SpamFilterConfig = {
      ...cfg,
      keywords: parseList(kwText),
      langs: parseList(langsText),
    };
    saveExploreFilter(next);
    onApplied(next);
    onClose();
  };

  const reset = () => {
    saveExploreFilter({ ...DEFAULT_EXPLORE_FILTER });
    onApplied({ ...DEFAULT_EXPLORE_FILTER });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-5 relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>

        <h3 className="text-base font-bold mb-4">Explore Content Filters</h3>

        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.spam}
              onChange={(e) => setCfg({ ...cfg, spam: e.target.checked })}
            />
            Hide spam (heuristics)
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.hideBlobs}
              onChange={(e) => setCfg({ ...cfg, hideBlobs: e.target.checked })}
            />
            Hide base64 / encoded blobs
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.hideNoNaturalLanguage}
              onChange={(e) =>
                setCfg({ ...cfg, hideNoNaturalLanguage: e.target.checked })
              }
            />
            Hide text with no natural language
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.hideCode}
              onChange={(e) => setCfg({ ...cfg, hideCode: e.target.checked })}
            />
            Hide notes that look like code
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={cfg.hideNoText}
              onChange={(e) => setCfg({ ...cfg, hideNoText: e.target.checked })}
            />
            Hide notes that are only links or images
          </label>

          <div className="pt-1">
            <div className="text-xs text-[var(--text-secondary)] mb-1">
              Hide keywords (comma separated)
            </div>
            <input
              type="text"
              value={kwText}
              onChange={(e) => setKwText(e.target.value)}
              placeholder="airdrop, giveaway, …"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm"
            />
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] mt-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={cfg.keywordsSubstring}
                onChange={(e) =>
                  setCfg({ ...cfg, keywordsSubstring: e.target.checked })
                }
              />
              Match substrings (off = whole words only)
            </label>
          </div>

          <div>
            <div className="text-xs text-[var(--text-secondary)] mb-1">
              Only show languages (ISO codes, e.g. en, de, fr)
            </div>
            <input
              type="text"
              value={langsText}
              onChange={(e) => setLangsText(e.target.value)}
              placeholder="en, nl, de"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm"
            />
          </div>
        </div>

        <div className="flex gap-2 mt-5">
          <button
            type="button"
            onClick={reset}
            className="flex-1 py-2.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            Reset Defaults
          </button>
          <button
            type="button"
            onClick={apply}
            className="flex-1 py-2.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            Apply Filters
          </button>
        </div>
      </div>
    </div>
  );
};

// =========================================================
// 5. Thread & Reply Modal
// =========================================================
interface ThreadModalProps {
  rootNote: NostrEvent | null;
  profileCache: Map<string, ProfileMetadata>;
  signer: ActiveSigner | null;
  onClose: () => void;
  onSelectAuthor: (id: string) => void;
  onPublishedReply: (reply: NostrEvent) => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
}

export const ThreadModal: React.FC<ThreadModalProps> = ({
  rootNote,
  profileCache,
  signer,
  onClose,
  onSelectAuthor,
  onPublishedReply,
  onNotify,
}) => {
  const [replies, setReplies] = useState<NostrEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!rootNote) return;
    let active = true;
    const localReplies = eventStore
      .queryLocalSync({ kinds: [1], '#e': [rootNote.id], limit: 80 })
      .sort((a, b) => a.created_at - b.created_at);
    setReplies(localReplies);
    setLoading(true);

    const authorRelays = relayPool.resolveWriteRelaysForAuthor(rootNote.pubkey, 2);
    const homeFallback = relayPool
      .getConfigs()
      .filter((c) => c.read)
      .slice(0, 3)
      .map((c) => c.url);
    const targets = Array.from(new Set([...authorRelays, ...homeFallback]));

    relayPool
      .queryOnRelays(targets, { kinds: [1], '#e': [rootNote.id], limit: 60 }, { timeoutMs: 4000, priority: 'high' })
      .then((evs) => {
        if (!active) return;
        const byId = new Map<string, NostrEvent>();
        for (const r of localReplies) byId.set(r.id, r);
        for (const r of evs) byId.set(r.id, r);
        const sorted = Array.from(byId.values()).sort((a, b) => a.created_at - b.created_at);
        setReplies(sorted);
        const missingAuthors = Array.from(
          new Set(sorted.map((r) => r.pubkey).filter((p) => !profileCache.has(p)))
        );
        if (missingAuthors.length) {
          void relayPool.hydrateAuthors(missingAuthors).then((m) => {
            for (const [k, v] of m.entries()) profileCache.set(k, v);
          });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [profileCache, rootNote]);

  if (!rootNote) return null;

  const authorMeta = profileCache.get(rootNote.pubkey);
  const rootName =
    authorMeta?.display_name ||
    authorMeta?.name ||
    shortenNpub(hexToNpub(rootNote.pubkey) || '');

  const sendReply = async () => {
    if (!signer) {
      onNotify('error', 'Sign in to reply');
      return;
    }
    const text = replyText.trim();
    if (!text) return;
    setSending(true);
    try {
      const rootTag = rootNote.tags.find((t) => t[0] === 'e' && t[3] === 'root');
      const tags: string[][] = rootTag
        ? [
            ['e', rootTag[1], '', 'root'],
            ['e', rootNote.id, '', 'reply'],
          ]
        : [['e', rootNote.id, '', 'root']];
      tags.push(['p', rootNote.pubkey]);

      const signed = await signer.signEvent({
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: text,
      });
      const res = await relayPool.publishOutbox(signed, {
        targetReadPubkeys: [rootNote.pubkey],
      });
      setReplies((prev) => [...prev, signed]);
      setReplyText('');
      onPublishedReply(signed);
      onNotify('success', `Reply published to ${res.acceptedRelays.length} relay(s)`);
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to publish reply');
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-2xl border border-[var(--border)] bg-[var(--bg)] flex flex-col max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
          <h3 className="font-bold text-sm">Thread</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 divide-y divide-[var(--border)]">
          <div className="p-4 bg-[var(--bg-secondary)]/50">
            <button
              type="button"
              onClick={() => {
                onClose();
                onSelectAuthor(hexToNpub(rootNote.pubkey) || rootNote.pubkey);
              }}
              className="font-bold text-sm text-[var(--text)] hover:underline cursor-pointer"
            >
              {rootName}
            </button>
            <div className="text-[15px] leading-relaxed whitespace-pre-wrap break-words mt-1.5">
              {rootNote.content}
            </div>
            <div className="text-xs font-mono-tabular text-[var(--text-secondary)] mt-2">
              {new Date(rootNote.created_at * 1000).toLocaleString()}
            </div>
          </div>

          {loading ? (
            <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
              Loading replies from relays…
            </div>
          ) : replies.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
              No replies yet. Be the first to reply.
            </div>
          ) : (
            replies.map((r) => {
              const rm = profileCache.get(r.pubkey);
              const rName =
                rm?.display_name ||
                rm?.name ||
                shortenNpub(hexToNpub(r.pubkey) || '');
              return (
                <div key={r.id} className="p-4">
                  <div className="flex items-baseline gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onSelectAuthor(hexToNpub(r.pubkey) || r.pubkey);
                      }}
                      className="font-semibold text-[var(--text)] hover:underline cursor-pointer"
                    >
                      {rName}
                    </button>
                    <span className="text-[var(--text-secondary)] font-mono-tabular">
                      · {new Date(r.created_at * 1000).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="text-sm whitespace-pre-wrap break-words mt-1">
                    {r.content}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="p-3 border-t border-[var(--border)] flex gap-2 items-end">
          <textarea
            rows={2}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder={signer ? 'Write your reply…' : 'Sign in to reply…'}
            className="flex-1 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm resize-none focus:outline-none focus:border-[var(--accent)]"
          />
          <button
            type="button"
            disabled={sending || !replyText.trim()}
            onClick={() => void sendReply()}
            className="px-4 py-2.5 rounded-xl bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            Reply
          </button>
        </div>
      </div>
    </div>
  );
};

// =========================================================
// 6. Zap / Lightning Modal
// =========================================================
interface ZapModalProps {
  target: { event: NostrEvent; meta?: ProfileMetadata } | null;
  signer?: ActiveSigner | null;
  activeWallet?: WalletConnection | null;
  onClose: () => void;
  onCopy: (val: string) => void;
  onNotify?: (type: 'success' | 'error' | 'info', text: string) => void;
  onOpenWalletSettings?: () => void;
}

const ZAP_PRESET_AMOUNTS = [21, 100, 500, 1000, 5000];

export const ZapModal: React.FC<ZapModalProps> = ({
  target,
  signer,
  activeWallet,
  onClose,
  onCopy,
  onNotify,
  onOpenWalletSettings,
}) => {
  const [svgQr, setSvgQr] = useState('');
  const [amountSats, setAmountSats] = useState<number>(21);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [invoicePr, setInvoicePr] = useState('');
  const [paid, setPaid] = useState(false);
  const [zapError, setZapError] = useState('');

  const lud = String(target?.meta?.lud16 || target?.meta?.lud06 || '').trim();
  const qrPayload = invoicePr || lud;

  useEffect(() => {
    setInvoicePr('');
    setPaid(false);
    setZapError('');
    setComment('');
  }, [target]);

  useEffect(() => {
    if (!qrPayload) {
      setSvgQr('');
      return;
    }
    QRCode.toString(`lightning:${qrPayload}`, { type: 'svg', margin: 1, width: 190 })
      .then(setSvgQr)
      .catch(() => setSvgQr(''));
  }, [qrPayload]);

  if (!target) return null;

  const authorName =
    target.meta?.display_name ||
    target.meta?.name ||
    shortenNpub(hexToNpub(target.event.pubkey) || '');

  const handleZap = async () => {
    if (!lud) return;
    const sats = Math.max(1, Math.round(Number(amountSats) || 21));
    setBusy(true);
    setZapError('');
    setPaid(false);
    try {
      const inv = await requestLnurlZapInvoice({
        address: lud,
        amountSats: sats,
        comment: comment.trim() || undefined,
        recipientPubHex: target.event.pubkey,
        eventId: target.event.id || undefined,
        signer,
      });
      setInvoicePr(inv.pr);

      if (activeWallet) {
        try {
          const payRes = await payBolt11WithWallet(inv.pr, activeWallet);
          if (payRes.paid) {
            setPaid(true);
            onNotify?.('success', `Zapped ${sats} sats via ${activeWallet.label}`);
          }
        } catch (walletErr) {
          setZapError(
            walletErr instanceof Error
              ? walletErr.message
              : 'Invoice created — scan QR or tap Open Wallet to complete payment'
          );
        }
      } else {
        onNotify?.('info', `Generated ${sats} sat Lightning invoice`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to create Lightning zap';
      setZapError(msg);
      onNotify?.('error', msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-5 text-center relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="w-11 h-11 rounded-full bg-amber-500/15 text-[var(--zap)] mx-auto flex items-center justify-center mb-2">
          {paid ? <CheckCircle2 className="w-6 h-6 text-[var(--success)]" /> : <Zap className="w-5 h-5" />}
        </div>
        <h3 className="font-bold text-base">
          {paid ? `Zapped ${amountSats} sats to ${authorName}!` : `Zap ${authorName}`}
        </h3>

        {lud ? (
          <div className="mt-3.5 space-y-3 text-left">
            {!paid && (
              <>
                <div className="flex items-center justify-center gap-1.5 flex-wrap">
                  {ZAP_PRESET_AMOUNTS.map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setAmountSats(amt)}
                      className={`px-3 py-1 rounded-full text-xs font-bold font-mono-tabular cursor-pointer transition-colors ${
                        amountSats === amt
                          ? 'bg-[var(--zap)] text-white'
                          : 'border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--zap)]'
                      }`}
                    >
                      {amt}
                    </button>
                  ))}
                </div>

                <div className="flex gap-2">
                  <input
                    type="number"
                    min={1}
                    value={amountSats}
                    onChange={(e) => setAmountSats(Math.max(1, Number(e.target.value) || 1))}
                    className="w-24 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
                    aria-label="Zap amount in sats"
                  />
                  <input
                    type="text"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Optional zap comment…"
                    className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                  />
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleZap()}
                  className="w-full py-2.5 rounded-full bg-[var(--zap)] text-white text-xs font-bold hover:opacity-90 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {busy ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      {activeWallet ? `Zapping via ${activeWallet.label}…` : 'Fetching Invoice…'}
                    </>
                  ) : (
                    <>
                      <Zap className="w-3.5 h-3.5" />
                      {activeWallet
                        ? `Zap ${amountSats} sats (${activeWallet.label})`
                        : `Create ${amountSats} sat Zap Invoice`}
                    </>
                  )}
                </button>
              </>
            )}

            {zapError && (
              <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] text-[var(--text)] text-center">
                {zapError}
              </div>
            )}

            {svgQr && (
              <div
                className="mx-auto w-fit p-3 rounded-xl bg-white"
                dangerouslySetInnerHTML={{ __html: svgQr }}
              />
            )}
            <div className="p-2.5 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-[11px] break-all text-center">
              {invoicePr ? `${invoicePr.slice(0, 32)}…${invoicePr.slice(-14)}` : lud}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onCopy(invoicePr || lud)}
                className="flex-1 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                {invoicePr ? 'Copy Invoice' : 'Copy Address'}
              </button>
              <a
                href={`lightning:${encodeURIComponent(invoicePr || lud)}`}
                onClick={(e) => {
                  if (isNativeAndroid()) {
                    e.preventDefault();
                    nativeOpenExternal(`lightning:${invoicePr || lud}`);
                  }
                }}
                className="flex-1 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center justify-center"
              >
                Open Wallet
              </a>
            </div>
            {!activeWallet && onOpenWalletSettings && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenWalletSettings();
                }}
                className="w-full text-center text-[11px] font-semibold text-[var(--accent)] hover:underline cursor-pointer pt-0.5"
              >
                Connect NWC / NIP-60 / Clinkdeb wallet in Settings →
              </button>
            )}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-secondary)] mt-3">
            This author has not published a Lightning Address (<span className="font-mono">lud16</span>) in their Nostr profile yet. Check their HNS/DNS wallet records on their profile.
          </p>
        )}
      </div>
    </div>
  );
};

// =========================================================
// 7. Numeric PIN Unlock Pad + Full-Screen App Lock Gate
// =========================================================
export interface PinUnlockPadProps {
  vault: EncryptedKeyVault | null;
  appPinLock: PinHashRecord | null;
  duressPin: PinHashRecord | null;
  onAuthenticated: (signer: ActiveSigner) => void;
  onUnlocked: () => void;
  onDuressTriggered: () => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
  subtitle?: string;
}

export const PinUnlockPad: React.FC<PinUnlockPadProps> = ({
  vault,
  appPinLock,
  duressPin,
  onAuthenticated,
  onUnlocked,
  onDuressTriggered,
  onNotify,
  subtitle = 'Account locked · Enter PIN to unlock',
}) => {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const padContainerRef = useRef<HTMLDivElement | null>(null);
  const pinInputRef = useRef<HTMLInputElement | null>(null);

  const handleSubmit = async () => {
    if (!pin || busy || (!vault && !appPinLock)) return;
    setBusy(true);
    try {
      // Silent Duress PIN check first
      if (duressPin && (await verifyPinHash(pin, duressPin))) {
        setPin('');
        onDuressTriggered();
        return;
      }

      if (vault) {
        try {
          const privHex = await decryptPrivateKeyVault(vault, pin);
          const unlockedSigner = ActiveSigner.fromPrivHex(privHex);
          onAuthenticated(unlockedSigner);
          setPin('');
          onUnlocked();
          return;
        } catch (vaultErr) {
          if (!appPinLock) {
            onNotify('error', vaultErr instanceof Error ? vaultErr.message : 'Incorrect PIN');
            setPin('');
            return;
          }
          // Fall through to appPinLock verification if vault used a different PIN
        }
      }

      if (appPinLock) {
        const ok = await verifyPinHash(pin, appPinLock);
        if (!ok) {
          onNotify('error', 'Incorrect PIN');
          setPin('');
          return;
        }
        setPin('');
        onUnlocked();
      }
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Unlock failed');
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  usePinPadKeyboard({
    active: Boolean(vault || appPinLock),
    inputRef: pinInputRef,
    containerRef: padContainerRef,
    onDigit: (digit) => setPin((p) => p + digit),
    onBackspace: () => setPin((p) => p.slice(0, -1)),
    onSubmit: () => void handleSubmit(),
  });

  return (
    <div
      ref={padContainerRef}
      className="w-full max-w-sm mx-auto rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-6"
    >
      <div className="text-center mb-5 flex flex-col items-center">
        <NostrLogo className="w-14 h-11 text-[var(--text)] mb-2" />
        <div className="text-lg font-extrabold tracking-tight text-[var(--text)]">
          COSA NOSTR
        </div>
        {vault?.npub && (
          <div className="text-xs font-mono-tabular text-[var(--text-secondary)] mt-1">
            {shortenNpub(vault.npub)}
          </div>
        )}
      </div>

      <div className="flex flex-col items-center gap-4">
        <p className="text-sm text-[var(--text-secondary)] text-center">{subtitle}</p>

        <div className="flex items-center gap-3 min-h-[28px]">
          {Array.from({ length: Math.max(4, Math.min(8, pin.length)) }, (_, i) => (
            <span
              key={i}
              className={`w-3.5 h-3.5 rounded-full border transition-all ${
                i < pin.length
                  ? 'bg-[var(--text)] border-[var(--text)] scale-105'
                  : 'bg-[var(--bg-secondary)] border-[var(--border)]'
              }`}
            />
          ))}
        </div>

        <input
          ref={pinInputRef}
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="current-password"
          value={pin}
          onChange={(e) => setPin(sanitizeNumericPin(e.target.value))}
          placeholder="Enter numeric PIN…"
          className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular tracking-widest text-sm text-center text-[var(--text)] focus:outline-none focus:border-[var(--accent)]"
        />

        <div className="grid grid-cols-3 gap-2.5">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
            <button
              key={digit}
              type="button"
              data-pin-pad-btn="true"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPin((p) => p + digit)}
              className="w-16 h-16 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-lg font-medium flex items-center justify-center cursor-pointer active:scale-95 transition-transform"
            >
              {digit}
            </button>
          ))}
          <button
            type="button"
            data-pin-pad-btn="true"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setPin((p) => p.slice(0, -1))}
            className="w-16 h-16 rounded-full hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
            aria-label="Backspace"
          >
            <Delete className="w-5 h-5" />
          </button>
          <button
            type="button"
            data-pin-pad-btn="true"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setPin((p) => p + '0')}
            className="w-16 h-16 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--bg-hover)] text-lg font-medium flex items-center justify-center cursor-pointer active:scale-95 transition-transform"
          >
            0
          </button>
          <button
            type="button"
            data-pin-pad-btn="true"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleSubmit()}
            disabled={busy || !pin}
            className="w-16 h-16 rounded-full bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
            aria-label="Unlock"
          >
            <Check className="w-5 h-5" />
          </button>
        </div>
      </div>
    </div>
  );
};

interface AppLockScreenProps {
  vault: EncryptedKeyVault | null;
  appPinLock: PinHashRecord | null;
  duressPin: PinHashRecord | null;
  onAuthenticated: (signer: ActiveSigner) => void;
  onUnlocked: () => void;
  onDuressTriggered: () => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
}

export const AppLockScreen: React.FC<AppLockScreenProps> = (props) => {
  return (
    <div
      data-pin-modal="true"
      className="fixed inset-0 z-[60] bg-[var(--bg)] flex items-center justify-center p-4"
    >
      <PinUnlockPad {...props} />
    </div>
  );
};
