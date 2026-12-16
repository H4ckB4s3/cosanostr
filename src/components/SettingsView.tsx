import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  Globe,
  Image as ImageIcon,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Server,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Wallet,
  Zap,
} from 'lucide-react';
import {
  ActiveSigner,
  decryptPrivateKeyVault,
  encryptPrivateKeyVault,
  hashPinWithSalt,
  isValidNumericPin,
  sanitizeNumericPin,
  shortenNpub,
  verifyPinHash,
} from '../lib/nostr/crypto.ts';
import {
  DEFAULT_DNS_SERVERS,
  DEFAULT_DOH_TEMPLATE,
  getDnsServers,
  getDohTemplate,
  getResolverSettings,
  saveResolverSettings,
} from '../lib/identity/resolver.ts';
import {
  DEFAULT_RELAYS,
  parseNip65Relays,
  relayPool,
} from '../lib/nostr/relays.ts';
import { eventStore } from '../lib/nostr/eventStore.ts';
import {
  loadNip66Enabled,
  loadPersonalRelayConfig,
} from '../lib/nostr/nip66.ts';
import { normalizeDmRuleEntry } from '../lib/nostr/dmPolicy.ts';
import {
  addOrUpdateWallet,
  removeWallet,
  sendNwcRequest,
  setActiveWallet,
  validateWalletInput,
} from '../lib/nostr/wallet.ts';
import {
  isNativeAndroid,
  nativeApiFetch,
  nativeGetDeviceInfo,
  nativeStartRelayService,
  nativeStopRelayService,
} from '../lib/native/androidBridge.ts';
import {
  buildPassportOgImagePath,
  DEFAULT_SEO_SETTINGS,
  loadSeoSettings,
  resetSeoSettings,
  saveSeoSettings,
  type SeoSettings,
} from '../lib/seo.ts';
import type {
  DmPolicy,
  DnsServerConfig,
  EncryptedKeyVault,
  PersonalRelayConfig,
  PinHashRecord,
  RelayConfig,
  RelayRuntimeState,
  ResolverSettings,
  ThemePreference,
  WalletConnection,
  WalletType,
} from '../lib/types.ts';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface SettingsViewProps {
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  signer: ActiveSigner | null;
  vault: EncryptedKeyVault | null;
  appPinLock: PinHashRecord | null;
  duressPin: PinHashRecord | null;
  onUpdateVault: (next: EncryptedKeyVault | null) => void;
  onUpdateAppPin: (next: PinHashRecord | null) => void;
  onUpdateDuressPin: (next: PinHashRecord | null) => void;
  onLockNow?: () => void;
  onDuressTriggered?: () => void;
  onOpenLogin: () => void;
  onLogout: () => void;
  mutedPubkeys: string[];
  onUnmute: (hex: string) => void;
  dmPolicy: DmPolicy;
  onUpdateDmPolicy: (next: DmPolicy) => void;
  wallets: WalletConnection[];
  onUpdateWallets: (next: WalletConnection[]) => void;
  seoSettings?: SeoSettings;
  onUpdateSeoSettings?: (next: SeoSettings) => void;
  onCopy: (val: string) => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  theme,
  onThemeChange,
  signer,
  vault,
  appPinLock,
  duressPin,
  onUpdateVault,
  onUpdateAppPin,
  onUpdateDuressPin,
  onLockNow,
  onDuressTriggered,
  onOpenLogin,
  onLogout,
  mutedPubkeys,
  onUnmute,
  dmPolicy,
  onUpdateDmPolicy,
  wallets,
  onUpdateWallets,
  seoSettings,
  onUpdateSeoSettings,
  onCopy,
  onNotify,
}) => {
  const [relays, setRelays] = useState<RelayConfig[]>(() => relayPool.getConfigs());
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [relayStates, setRelayStates] = useState<RelayRuntimeState[]>(() =>
    relayPool.getStates()
  );
  const [personalRelay, setPersonalRelay] = useState<PersonalRelayConfig>(() =>
    loadPersonalRelayConfig()
  );
  const [nip66Enabled, setNip66Enabled] = useState<boolean>(() =>
    loadNip66Enabled()
  );
  const [nip66Busy, setNip66Busy] = useState(false);
  const [showGoodRelays, setShowGoodRelays] = useState(false);
  const [healthyRelays, setHealthyRelays] = useState<
    ReturnType<typeof relayPool.getHealthyNip66Relays>
  >(() => relayPool.getHealthyNip66Relays());
  const [localCacheEnabled, setLocalCacheEnabled] = useState<boolean>(() =>
    eventStore.isPersistenceEnabled()
  );
  const [clearingRelayCache, setClearingRelayCache] = useState(false);
  const [cacheSummary, setCacheSummary] = useState(() => eventStore.getSummary());
  const [diagNow, setDiagNow] = useState(() => Date.now());

  const [dnsServers, setDnsServers] = useState<DnsServerConfig[]>(() => getDnsServers());
  const [resolverCfg, setResolverCfg] = useState<ResolverSettings>(() =>
    getResolverSettings()
  );
  const [newDnsIp, setNewDnsIp] = useState('');
  const [newDnsLabel, setNewDnsLabel] = useState('');

  const [doh, setDoh] = useState<string>(() => getDohTemplate());
  const [nip05Api, setNip05Api] = useState<string>(
    () => localStorage.getItem('cosanostr-nip05-api') || ''
  );

  // PIN & Duress PIN inputs
  const [primaryPinInput, setPrimaryPinInput] = useState('');
  const [duressPinInput, setDuressPinInput] = useState('');
  const [pinBusy, setPinBusy] = useState(false);

  // DM Block / Unblock Users dropdown under Duress settings
  const [dmBlockDropdownOpen, setDmBlockDropdownOpen] = useState(false);
  const [dmBlockInput, setDmBlockInput] = useState('');
  const [dmWhitelistInput, setDmWhitelistInput] = useState('');

  // Connected Wallets (NWC, NIP-60, Clinkdeb, WebLN, LN Address)
  const [walletType, setWalletType] = useState<WalletType>('nwc');
  const [walletUri, setWalletUri] = useState('');
  const [walletLabel, setWalletLabel] = useState('');
  const [testingWalletId, setTestingWalletId] = useState<string | null>(null);
  const [walletStatusMap, setWalletStatusMap] = useState<Record<string, string>>({});

  // Live Diagnostic tester
  const [diagInput, setDiagInput] = useState('wss://nos.lol');
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagResult, setDiagResult] = useState<string | null>(null);

  const [showNsec, setShowNsec] = useState(false);
  const [nsecPromptOpen, setNsecPromptOpen] = useState(false);
  const [nsecPinInput, setNsecPinInput] = useState('');
  const [nsecPinBusy, setNsecPinBusy] = useState(false);
  const [installPrompt, setInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const nativeAndroid = isNativeAndroid();
  const deviceInfo = nativeAndroid ? nativeGetDeviceInfo() : null;
  const [bgRelayAlerts, setBgRelayAlerts] = useState<boolean>(
    () => localStorage.getItem('cosanostr-bg-alerts') !== '0'
  );

  // SEO & Social Sharing (OpenGraph) local state
  const [seoDraft, setSeoDraft] = useState<SeoSettings>(
    () => seoSettings || loadSeoSettings()
  );
  const [passportPreviewInput, setPassportPreviewInput] = useState('hnstld');
  const [passportPreviewMode, setPassportPreviewMode] = useState<'auto' | 'tld' | 'sld'>('auto');

  useEffect(() => {
    if (seoSettings) {
      setSeoDraft(seoSettings);
    }
  }, [seoSettings]);

  useEffect(() => {
    if (window.matchMedia('(display-mode: standalone)').matches) {
      setIsInstalled(true);
    }
    const handler = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  useEffect(() => {
    const unsub = relayPool.onStatusChange((states) => {
      setRelayStates(states);
      setCacheSummary(eventStore.getSummary());
      setHealthyRelays(relayPool.getHealthyNip66Relays());
    });
    const timer = window.setInterval(() => {
      setDiagNow(Date.now());
      setCacheSummary(eventStore.getSummary());
    }, 1000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    setShowNsec(false);
    setNsecPromptOpen(false);
    setNsecPinInput('');
  }, [signer?.pubHex]);

  const applyResolverCfg = (
    patch: Partial<ResolverSettings>,
    reconnectRelays = false
  ) => {
    const next = { ...resolverCfg, ...patch };
    setResolverCfg(next);
    saveResolverSettings(next);
    if (reconnectRelays) {
      void relayPool.reconnectAllWithSettings();
    }
  };

  const updateRelays = (next: RelayConfig[]) => {
    setRelays(next);
    relayPool.setConfigs(next);
  };

  const addRelay = () => {
    const u = newRelayUrl.trim();
    if (!/^wss?:\/\//i.test(u)) {
      onNotify('error', 'Relay URL must start with wss://');
      return;
    }
    if (relays.some((r) => r.url === u)) {
      onNotify('info', 'Relay already in list');
      return;
    }
    updateRelays([...relays, { url: u, read: true, write: true }]);
    setNewRelayUrl('');
  };

  const moveRelay = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= relays.length) return;
    const copy = [...relays];
    [copy[idx], copy[target]] = [copy[target], copy[idx]];
    updateRelays(copy);
  };

  const pullNip65 = async () => {
    if (!signer) return;
    const evs = await relayPool.query(
      { authors: [signer.pubHex], kinds: [10002], limit: 3 },
      4000
    );
    if (!evs.length) {
      onNotify('info', 'No NIP-65 relay list published for this account');
      return;
    }
    evs.sort((a, b) => b.created_at - a.created_at);
    const parsed = parseNip65Relays(evs[0]);
    if (parsed.length) {
      updateRelays(parsed);
      onNotify('success', `Imported ${parsed.length} NIP-65 relays`);
    }
  };

  const publishNip65 = async () => {
    if (!signer) return;
    try {
      const tags = relays.map((r) => {
        if (r.read && r.write) return ['r', r.url];
        if (r.read) return ['r', r.url, 'read'];
        return ['r', r.url, 'write'];
      });
      const signed = await signer.signEvent({
        kind: 10002,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: '',
      });
      const res = await relayPool.publish(signed);
      onNotify(
        'success',
        `NIP-65 relay list published to ${res.acceptedRelays.length} relay(s)`
      );
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'NIP-65 publish failed');
    }
  };

  const updateDns = (next: DnsServerConfig[]) => {
    setDnsServers(next);
    localStorage.setItem('cosanostr-dns', JSON.stringify(next));
  };

  const addDns = () => {
    const ip = newDnsIp.trim();
    // Accept IPv4, IPv4:port, IPv6, [IPv6]:port
    const valid =
      /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?$/.test(ip) ||
      /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(ip) ||
      /^[0-9a-fA-F:]+$/.test(ip);
    if (!valid) {
      onNotify('error', 'Enter a valid IP or IP:port (e.g. 127.0.0.1:5350 or 82.68.70.162)');
      return;
    }
    if (dnsServers.some((s) => s.ip === ip)) {
      applyResolverCfg({ activeDnsIp: ip }, true);
      onNotify('info', `Selected ${ip} as active DNS`);
      return;
    }
    const nextList = [{ ip, label: newDnsLabel.trim() || ip }, ...dnsServers];
    updateDns(nextList);
    applyResolverCfg({ activeDnsIp: ip }, true);
    setNewDnsIp('');
    setNewDnsLabel('');
    onNotify('success', `Added and activated ${ip}`);
  };

  const runDiagnostic = async () => {
    const q = diagInput.trim();
    if (!q) return;
    setDiagBusy(true);
    setDiagResult(null);
    try {
      if (/^wss?:\/\//i.test(q)) {
        const res = await nativeApiFetch('/api/relay/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: q,
            dnsServers: [
              resolverCfg.activeDnsIp,
              ...dnsServers.map((d) => d.ip).filter((x) => x !== resolverCfg.activeDnsIp),
            ],
            dnssec: resolverCfg.dnssecEnabled,
            allowLocal: resolverCfg.allowLocalDns,
          }),
        });
        const data = await res.json();
        setDiagResult(JSON.stringify(data, null, 2));
      } else {
        const res = await nativeApiFetch('/api/dns/txt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            domain: q,
            dnsServers: [
              resolverCfg.activeDnsIp,
              ...dnsServers.map((d) => d.ip).filter((x) => x !== resolverCfg.activeDnsIp),
            ],
            fallbackDoh: resolverCfg.dohFallbackEnabled,
            doh,
            dnssec: false,
          }),
        });
        const data = await res.json();
        setDiagResult(JSON.stringify(data, null, 2));
      }
    } catch (e) {
      setDiagResult(e instanceof Error ? e.message : 'Diagnostic failed');
    } finally {
      setDiagBusy(false);
    }
  };

  const handleSavePrimaryPin = async () => {
    const pin = sanitizeNumericPin(primaryPinInput);
    if (!isValidNumericPin(pin, 4)) {
      onNotify('error', 'Primary PIN must be at least 4 digits (0-9 only)');
      return;
    }
    setPinBusy(true);
    try {
      if (duressPin && (await verifyPinHash(pin, duressPin))) {
        onNotify('error', 'Primary PIN must be different from your Duress PIN');
        return;
      }
      const record = await hashPinWithSalt(pin);
      onUpdateAppPin(record);
      if (signer?.canExposeNsec()) {
        const privHex = signer.exportPrivHex();
        if (privHex) {
          const nextVault = await encryptPrivateKeyVault(privHex, pin, signer.pubHex);
          onUpdateVault(nextVault);
        }
      }
      setPrimaryPinInput('');
      onNotify('success', 'Primary PIN updated');
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to save PIN');
    } finally {
      setPinBusy(false);
    }
  };

  const handleSaveDuressPin = async () => {
    const dPin = sanitizeNumericPin(duressPinInput);
    if (!isValidNumericPin(dPin, 4)) {
      onNotify('error', 'Duress PIN must be at least 4 digits (0-9 only)');
      return;
    }
    setPinBusy(true);
    try {
      if (appPinLock && (await verifyPinHash(dPin, appPinLock))) {
        onNotify('error', 'Duress PIN must be different from your Primary PIN');
        return;
      }
      if (vault) {
        let matchesVault = false;
        try {
          await decryptPrivateKeyVault(vault, dPin);
          matchesVault = true;
        } catch {
          matchesVault = false;
        }
        if (matchesVault) {
          onNotify('error', 'Duress PIN cannot match your encrypted vault password');
          return;
        }
      }
      const record = await hashPinWithSalt(dPin);
      onUpdateDuressPin(record);
      setDuressPinInput('');
      onNotify('success', 'Duress PIN saved');
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to save Duress PIN');
    } finally {
      setPinBusy(false);
    }
  };

  const handleClearPersonalCachingRelay = async () => {
    setClearingRelayCache(true);
    try {
      await relayPool.clearPersonalCachingRelay({ resetPersonalUrl: false });
      setCacheSummary(eventStore.getSummary());
      onNotify('success', 'Cleared personal/caching relay & local note cache');
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to clear relay cache');
    } finally {
      setClearingRelayCache(false);
    }
  };

  const handleToggleGoodRelays = async () => {
    if (showGoodRelays) {
      setShowGoodRelays(false);
      return;
    }
    let list = relayPool.getHealthyNip66Relays();
    if (!list.length) {
      setNip66Busy(true);
      try {
        await relayPool.syncNip66Monitors(true);
        list = relayPool.getHealthyNip66Relays();
      } finally {
        setNip66Busy(false);
      }
    }
    setHealthyRelays(list);
    setShowGoodRelays(true);
  };

  const handleAddHealthyRelay = (url: string) => {
    const clean = url.trim().replace(/\/+$/, '');
    if (relays.some((r) => r.url.replace(/\/+$/, '') === clean)) {
      onNotify('info', 'Relay already in your relay list');
      return;
    }
    updateRelays([...relays, { url: clean, read: true, write: true }]);
    onNotify('success', `Added ${clean} to relay list`);
  };

  const handleVerifyNsecPin = async () => {
    const pin = sanitizeNumericPin(nsecPinInput);
    if (!pin || nsecPinBusy) return;
    setNsecPinBusy(true);
    try {
      if (duressPin && (await verifyPinHash(pin, duressPin))) {
        setNsecPinInput('');
        setNsecPromptOpen(false);
        setShowNsec(false);
        onDuressTriggered?.();
        return;
      }

      if (appPinLock && (await verifyPinHash(pin, appPinLock))) {
        setNsecPinInput('');
        setNsecPromptOpen(false);
        setShowNsec(true);
        return;
      }

      if (vault) {
        try {
          await decryptPrivateKeyVault(vault, pin);
          setNsecPinInput('');
          setNsecPromptOpen(false);
          setShowNsec(true);
          return;
        } catch {
          // fall through to invalid PIN message
        }
      }

      onNotify('error', 'Incorrect PIN');
      setNsecPinInput('');
    } finally {
      setNsecPinBusy(false);
    }
  };

  const nsec = signer?.canExposeNsec() ? signer.exportNsec() : null;

  return (
    <div className="divide-y divide-[var(--border)] pb-20">
      {/* Appearance & PWA */}
      <section className="p-4 space-y-3">
        <h3 className="text-base font-bold">Appearance & App</h3>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <span className="text-sm text-[var(--text-secondary)]">Theme</span>
          <div
            className="inline-flex items-center p-1 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)]"
            role="radiogroup"
            aria-label="Theme preference"
          >
            {(
              [
                ['system', 'System', Monitor],
                ['light', 'Light', Sun],
                ['dark', 'Dark', Moon],
              ] as const
            ).map(([id, label, Icon]) => {
              const active = theme === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onThemeChange(id)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[var(--accent)] text-white shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {!nativeAndroid && installPrompt && !isInstalled && (
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-sm text-[var(--text-secondary)]">
              Install as standalone app (PWA)
            </span>
            <button
              type="button"
              onClick={async () => {
                await installPrompt.prompt();
                const choice = await installPrompt.userChoice;
                if (choice.outcome === 'accepted') setInstallPrompt(null);
              }}
              className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Install App
            </button>
          </div>
        )}

        {nativeAndroid && (
          <div className="p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--text)]">
                Native Android App ({deviceInfo?.isTablet ? 'Tablet' : 'Mobile'})
              </span>
              <span className="font-mono-tabular text-[var(--text-secondary)]">
                v{deviceInfo?.versionName || '1.0.0'} · Keystore Active
              </span>
            </div>
            <label className="flex items-center justify-between gap-3 cursor-pointer pt-2 border-t border-[var(--border)]">
              <div>
                <div className="text-xs font-semibold text-[var(--text)]">
                  Background Relay Notifications
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Listen for mentions, zaps &amp; encrypted DMs while signed in
                </div>
              </div>
              <input
                type="checkbox"
                checked={bgRelayAlerts}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setBgRelayAlerts(enabled);
                  localStorage.setItem('cosanostr-bg-alerts', enabled ? '1' : '0');
                  if (enabled && signer) {
                    nativeStartRelayService(signer.pubHex);
                  } else {
                    nativeStopRelayService();
                  }
                  onNotify(
                    'info',
                    enabled
                      ? 'Background relay notifications enabled'
                      : 'Background relay notifications paused'
                  );
                }}
                className="w-4 h-4 accent-[var(--accent)]"
              />
            </label>
          </div>
        )}
      </section>

      {/* HNS / DNS / ENS Direct IP & letsdane DNSSEC */}
      <section className="p-4 space-y-3.5">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[var(--accent)]" />
            <h3 className="text-base font-bold">
              HNS / DNS / ENS Resolver &amp; DNSSEC (letsdane)
            </h3>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Select the primary HNS/DNS/ENS IP (supports local nodes like{' '}
            <span className="font-mono">127.0.0.1:5350</span>). TXT records query your chosen IP directly without requiring DNSSEC; toggle DNSSEC ON to verify relays &amp; NIP-05 hosts.
          </p>
        </div>

        {/* Toggle switches */}
        <div className="space-y-2 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] p-3.5">
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <div>
              <div className="text-xs font-semibold text-[var(--text)]">
                DNSSEC + DANE Verification (Relays &amp; NIP-05)
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Verifies RRSIG/DNSKEY/DS &amp; TLSA records (letsdane-style) before trusting relays
              </div>
            </div>
            <input
              type="checkbox"
              checked={resolverCfg.dnssecEnabled}
              onChange={(e) => {
                applyResolverCfg({ dnssecEnabled: e.target.checked }, true);
                onNotify(
                  'info',
                  `DNSSEC verification ${e.target.checked ? 'enabled' : 'disabled'} — reconnecting relays`
                );
              }}
              className="w-4 h-4 accent-[var(--accent)]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer pt-2 border-t border-[var(--border)]">
            <div>
              <div className="text-xs font-semibold text-[var(--text)]">
                Resolve Relays via Selected HNS/DNS/ENS IP
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Routes relay WebSockets through {resolverCfg.activeDnsIp} instead of browser OS DNS
              </div>
            </div>
            <input
              type="checkbox"
              checked={resolverCfg.useCustomDnsForRelays}
              onChange={(e) => {
                applyResolverCfg({ useCustomDnsForRelays: e.target.checked }, true);
                onNotify(
                  'info',
                  e.target.checked
                    ? `Routing relays via ${resolverCfg.activeDnsIp}`
                    : 'Direct browser WebSocket mode restored'
                );
              }}
              className="w-4 h-4 accent-[var(--accent)]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer pt-2 border-t border-[var(--border)]">
            <div>
              <div className="text-xs font-semibold text-[var(--text)]">
                Allow Local / LAN IP Targets
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Permits loopback &amp; local network relays/NIP-05 hosts (e.g. 127.0.0.1, 192.168.x.x)
              </div>
            </div>
            <input
              type="checkbox"
              checked={resolverCfg.allowLocalDns}
              onChange={(e) =>
                applyResolverCfg({ allowLocalDns: e.target.checked }, true)
              }
              className="w-4 h-4 accent-[var(--accent)]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer pt-2 border-t border-[var(--border)]">
            <div>
              <div className="text-xs font-semibold text-[var(--text)]">
                DoH Fallback (only if direct IP returns empty)
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Off by default so TXT lookups go strictly to your chosen IP
              </div>
            </div>
            <input
              type="checkbox"
              checked={resolverCfg.dohFallbackEnabled}
              onChange={(e) =>
                applyResolverCfg({ dohFallbackEnabled: e.target.checked }, false)
              }
              className="w-4 h-4 accent-[var(--accent)]"
            />
          </label>
        </div>

        {/* Active IP selector list */}
        <div className="space-y-2">
          {dnsServers.map((s, i) => {
            const isActive = resolverCfg.activeDnsIp === s.ip;
            return (
              <div
                key={s.ip}
                className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border transition-colors ${
                  isActive
                    ? 'border-[var(--accent)] bg-[var(--accent)]/10'
                    : 'border-[var(--border)] bg-[var(--bg-secondary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    applyResolverCfg({ activeDnsIp: s.ip }, true);
                    onNotify('success', `Active HNS/DNS IP set to ${s.ip}`);
                  }}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <span
                    className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                      isActive
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                        : 'border-[var(--border)]'
                    }`}
                  >
                    {isActive && <Check className="w-3 h-3" />}
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate">{s.label}</div>
                    <div className="font-mono-tabular text-[11px] text-[var(--text-secondary)]">
                      {s.ip}
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (i === 0) return;
                      const copy = [...dnsServers];
                      [copy[i], copy[i - 1]] = [copy[i - 1], copy[i]];
                      updateDns(copy);
                    }}
                    className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                    title="Move up"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (i >= dnsServers.length - 1) return;
                      const copy = [...dnsServers];
                      [copy[i], copy[i + 1]] = [copy[i + 1], copy[i]];
                      updateDns(copy);
                    }}
                    className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                    title="Move down"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateDns(dnsServers.filter((_, idx) => idx !== i))
                    }
                    className="p-1 text-[var(--danger)] cursor-pointer"
                    title="Remove"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex gap-2 flex-wrap">
          <input
            type="text"
            value={newDnsIp}
            onChange={(e) => setNewDnsIp(e.target.value)}
            placeholder="IP or IP:port (e.g. 127.0.0.1:5350)"
            className="flex-1 min-w-[160px] px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
          />
          <input
            type="text"
            value={newDnsLabel}
            onChange={(e) => setNewDnsLabel(e.target.value)}
            placeholder="Label (e.g. Local letsdane)"
            className="flex-[1.5] min-w-[140px] px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
          />
          <button
            type="button"
            onClick={addDns}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            Add &amp; Use
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => {
              updateDns([...DEFAULT_DNS_SERVERS]);
              applyResolverCfg({ activeDnsIp: DEFAULT_DNS_SERVERS[0].ip }, true);
            }}
            className="px-3.5 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            Reset Default DNS
          </button>
        </div>

        {/* Live Resolver Diagnostic */}
        <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2">
          <div className="text-xs font-bold text-[var(--text)]">
            Test Direct IP Lookup / DNSSEC Check
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={diagInput}
              onChange={(e) => setDiagInput(e.target.value)}
              placeholder="domain (e.g. hnsbroker) or wss://nos.lol"
              className="flex-1 px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
            />
            <button
              type="button"
              disabled={diagBusy}
              onClick={() => void runDiagnostic()}
              className="px-3.5 py-1.5 rounded-lg bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer disabled:opacity-50"
            >
              {diagBusy ? 'Testing…' : 'Test'}
            </button>
          </div>
          {diagResult && (
            <pre className="p-2.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono-tabular text-[11px] overflow-x-auto max-h-44">
              {diagResult}
            </pre>
          )}
        </div>
      </section>

      {/* Relays (Read/Write + NIP-65 + Outbox + Rate-Limit Diagnostics) */}
      <section className="p-4 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3 className="text-base font-bold">Relays (NIP-65 & Outbox)</h3>
            <p className="text-xs text-[var(--text-secondary)]">
              Outbox routing discovers authors&apos; NIP-65 write relays via indexers and enforces per-relay NIP-11 subscription &amp; rate-limit budgets.
            </p>
          </div>
          {signer && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void pullNip65()}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" /> Pull
              </button>
              <button
                type="button"
                onClick={() => void publishNip65()}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                Publish List
              </button>
            </div>
          )}
        </div>

        <div className="space-y-2">
          {relays.map((r, i) => {
            const st = relayStates.find(
              (s) => s.url.replace(/\/+$/, '') === r.url.replace(/\/+$/, '')
            );
            const cooldownSec =
              st?.rateLimitedUntil && st.rateLimitedUntil > diagNow
                ? Math.ceil((st.rateLimitedUntil - diagNow) / 1000)
                : 0;
            return (
              <div
                key={r.url}
                className="p-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-1.5"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      cooldownSec > 0
                        ? 'bg-amber-500'
                        : st?.status === 'online'
                        ? 'bg-emerald-500'
                        : st?.status === 'connecting'
                        ? 'bg-amber-400'
                        : 'bg-zinc-400'
                    }`}
                  />
                  <span className="flex-1 font-mono-tabular text-xs truncate">
                    {r.url}
                  </span>
                  <label className="text-[11px] flex items-center gap-1 text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={r.read}
                      onChange={(e) => {
                        const next = relays.map((x, idx) =>
                          idx === i ? { ...x, read: e.target.checked } : x
                        );
                        updateRelays(next);
                      }}
                    />
                    R
                  </label>
                  <label className="text-[11px] flex items-center gap-1 text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={r.write}
                      onChange={(e) => {
                        const next = relays.map((x, idx) =>
                          idx === i ? { ...x, write: e.target.checked } : x
                        );
                        updateRelays(next);
                      }}
                    />
                    W
                  </label>
                  <button
                    type="button"
                    onClick={() => moveRelay(i, -1)}
                    className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                    title="Move up"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveRelay(i, 1)}
                    className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                    title="Move down"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => updateRelays(relays.filter((_, idx) => idx !== i))}
                    className="p-1 text-[var(--danger)] hover:opacity-80 cursor-pointer"
                    title="Remove"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                {st && (
                  <div className="flex items-center justify-between flex-wrap gap-2 pl-4 text-[11px] text-[var(--text-secondary)] font-mono-tabular">
                    <div className="flex items-center flex-wrap gap-2">
                      <span>
                        subs {st.activeSubs ?? 0}/{st.maxSubs ?? 10}
                        {(st.queuedReqs ?? 0) > 0 ? ` (+${st.queuedReqs} q)` : ''}
                      </span>
                      <span>· {st.reqsPerSec ?? 6} req/s</span>
                      {st.latencyMs != null && <span>· {st.latencyMs}ms</span>}
                      {st.score != null && <span>· score {Math.round(st.score)}</span>}
                      {st.nip11?.limitation?.max_subscriptions != null && (
                        <span>· NIP-11 max {st.nip11.limitation.max_subscriptions}</span>
                      )}
                      {st.authAuthenticated && (
                        <span className="text-emerald-600 font-semibold">· AUTH</span>
                      )}
                      {st.nip66Status && (
                        <span
                          className={
                            st.nip66Status === 'dead'
                              ? 'text-red-500 font-semibold'
                              : st.nip66Status === 'degraded'
                              ? 'text-amber-500 font-semibold'
                              : 'text-emerald-600'
                          }
                        >
                          · NIP-66 {st.nip66Status}
                        </span>
                      )}
                    </div>
                    {cooldownSec > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          relayPool.clearRateLimitBackoff(r.url);
                          onNotify('info', `Cleared cooldown for ${r.url}`);
                        }}
                        className="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-600 hover:bg-amber-500/25 font-semibold cursor-pointer"
                      >
                        Rate-limited {cooldownSec}s · Clear
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            value={newRelayUrl}
            onChange={(e) => setNewRelayUrl(e.target.value)}
            placeholder="wss://relay.example.com"
            className="flex-1 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
          />
          <button
            type="button"
            onClick={addRelay}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            Add
          </button>
        </div>

        <div className="flex items-center flex-wrap gap-2">
          <button
            type="button"
            onClick={() => updateRelays([...DEFAULT_RELAYS])}
            className="px-3.5 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            Reset Default Relays
          </button>
          <button
            type="button"
            onClick={() => {
              relayPool.clearRateLimitBackoff();
              onNotify('success', 'Cleared rate-limit cooldowns on all relays');
            }}
            className="px-3.5 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            Reset Rate Limits
          </button>
        </div>

        {/* Personal / Caching Relay */}
        <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-[var(--accent)]" />
              <span className="text-xs font-bold">Personal / Caching Relay</span>
            </div>
            <label className="text-xs flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={personalRelay.enabled}
                onChange={(e) => {
                  const next = { ...personalRelay, enabled: e.target.checked };
                  setPersonalRelay(next);
                  relayPool.setPersonalRelay(next);
                }}
              />
              Enable
            </label>
          </div>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Connect your own external strfry / khatru / caching relay URL (notes are cached locally by the built-in IndexedDB store below, not SQLite, and everything clears on Duress PIN).
          </p>
          <div className="flex gap-2">
            <input
              type="text"
              value={personalRelay.url}
              onChange={(e) =>
                setPersonalRelay((prev) => ({ ...prev, url: e.target.value }))
              }
              placeholder="ws://127.0.0.1:4869 or wss://my-relay.example.com"
              className="flex-1 px-3 py-1.5 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
            />
            <button
              type="button"
              onClick={() => {
                const trimmed = personalRelay.url.trim();
                if (personalRelay.enabled && !/^wss?:\/\//i.test(trimmed)) {
                  onNotify('error', 'Personal relay URL must start with ws:// or wss://');
                  return;
                }
                const next = { ...personalRelay, url: trimmed };
                setPersonalRelay(next);
                relayPool.setPersonalRelay(next);
                onNotify('success', 'Personal relay configuration saved');
              }}
              className="px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
            >
              Save
            </button>
          </div>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={personalRelay.preferFirst}
                onChange={(e) => {
                  const next = { ...personalRelay, preferFirst: e.target.checked };
                  setPersonalRelay(next);
                  relayPool.setPersonalRelay(next);
                }}
              />
              Query personal relay before falling back to public outbox relays
            </label>
            <button
              type="button"
              disabled={clearingRelayCache}
              onClick={() => void handleClearPersonalCachingRelay()}
              className="px-3 py-1.5 rounded-full border border-[var(--danger)]/40 text-[var(--danger)] text-[11px] font-semibold hover:bg-[var(--danger)]/10 disabled:opacity-50 cursor-pointer"
            >
              {clearingRelayCache ? 'Clearing…' : 'Clear Personal / Caching Relay'}
            </button>
          </div>
        </div>

        {/* NIP-66 Relay Health Monitor + Local Event Cache */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Activity className="w-4 h-4 text-[var(--accent)]" />
                <span className="text-xs font-bold">NIP-66 Monitors</span>
              </div>
              <input
                type="checkbox"
                checked={nip66Enabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setNip66Enabled(enabled);
                  relayPool.setNip66Enabled(enabled);
                }}
              />
            </div>
            <p className="text-[11px] text-[var(--text-secondary)]">
              Skip dead relays and inspect healthy relays reported by kind:30166 monitors.
            </p>
            <div className="flex items-center flex-wrap gap-2">
              <button
                type="button"
                disabled={nip66Busy}
                onClick={() => {
                  setNip66Busy(true);
                  void relayPool
                    .syncNip66Monitors(true)
                    .then((count) => {
                      setHealthyRelays(relayPool.getHealthyNip66Relays());
                      onNotify(
                        'info',
                        count
                          ? `Updated health scores for ${count} relay(s)`
                          : 'No recent NIP-66 monitor snapshots found'
                      );
                    })
                    .finally(() => setNip66Busy(false));
                }}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] text-[11px] font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
              >
                {nip66Busy ? 'Syncing…' : 'Sync NIP-66 Now'}
              </button>
              <button
                type="button"
                disabled={nip66Busy}
                onClick={() => void handleToggleGoodRelays()}
                className="px-3 py-1.5 rounded-full border border-[var(--accent)]/50 text-[var(--accent)] text-[11px] font-semibold hover:bg-[var(--accent)]/10 disabled:opacity-50 cursor-pointer"
              >
                {showGoodRelays
                  ? 'Hide Good Relays'
                  : `Show Good Relays${healthyRelays.length ? ` (${healthyRelays.length})` : ''}`}
              </button>
            </div>
            {showGoodRelays && (
              <div className="pt-2 border-t border-[var(--border)] space-y-1.5 max-h-52 overflow-y-auto">
                {healthyRelays.length === 0 ? (
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    No healthy NIP-66 relays cached yet. Click Sync NIP-66 Now to query monitors.
                  </div>
                ) : (
                  healthyRelays.map((hr) => {
                    const alreadyAdded = relays.some(
                      (r) =>
                        r.url.replace(/\/+$/, '') === hr.url.replace(/\/+$/, '')
                    );
                    return (
                      <div
                        key={hr.url}
                        className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)]"
                      >
                        <button
                          type="button"
                          onClick={() => onCopy(hr.url)}
                          className="min-w-0 flex-1 text-left font-mono-tabular text-[11px] truncate hover:text-[var(--accent)] cursor-pointer inline-flex items-center gap-1.5"
                          title="Click to copy relay URL"
                        >
                          <Copy className="w-3 h-3 shrink-0 text-[var(--text-secondary)]" />
                          <span className="truncate">{hr.url}</span>
                          {hr.rttMs != null && (
                            <span className="text-[10px] text-[var(--text-secondary)] shrink-0">
                              {hr.rttMs}ms
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={alreadyAdded}
                          onClick={() => handleAddHealthyRelay(hr.url)}
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                            alreadyAdded
                              ? 'border border-[var(--border)] text-[var(--text-secondary)] opacity-70 cursor-default'
                              : 'bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)] cursor-pointer'
                          }`}
                        >
                          {alreadyAdded ? 'Added' : '+ Add'}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>

          <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Database className="w-4 h-4 text-[var(--accent)]" />
                <span className="text-xs font-bold">Local Note Cache (IndexedDB)</span>
              </div>
              <input
                type="checkbox"
                checked={localCacheEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setLocalCacheEnabled(enabled);
                  eventStore.setPersistenceEnabled(enabled);
                  setCacheSummary(eventStore.getSummary());
                  onNotify(
                    'info',
                    enabled
                      ? 'Built-in IndexedDB note cache enabled'
                      : 'Built-in IndexedDB note cache paused'
                  );
                }}
                aria-label="Enable built-in IndexedDB local note cache"
              />
            </div>
            <div className="text-[11px] text-[var(--text-secondary)] font-mono-tabular">
              {cacheSummary.totalEvents} events · {cacheSummary.profilesCached} profiles ·{' '}
              {cacheSummary.nip65Cached} NIP-65 lists
            </div>
            <p className="text-[11px] text-[var(--text-secondary)]">
              On by default to cache notes locally in browser IndexedDB (auto-wiped on Duress PIN).
            </p>
            <button
              type="button"
              onClick={() => {
                void eventStore.clearAll().then(() => {
                  setCacheSummary(eventStore.getSummary());
                  onNotify('success', 'Cleared local IndexedDB event cache');
                });
              }}
              className="px-3 py-1.5 rounded-full border border-[var(--border)] text-[11px] font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              Clear Local Cache
            </button>
          </div>
        </div>
      </section>

      {/* Optional DoH Endpoint */}
      <section className="p-4 space-y-2.5">
        <h3 className="text-base font-bold">Optional DoH Fallback URL</h3>
        <p className="text-xs text-[var(--text-secondary)]">
          Base DoH URL only — TXT query parameters are appended automatically in the backend.
        </p>
        <input
          type="text"
          value={doh}
          onChange={(e) => setDoh(e.target.value)}
          placeholder="https://api.web3dns.net/?name="
          className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
        />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => {
              const cleaned = doh.trim() || DEFAULT_DOH_TEMPLATE;
              setDoh(cleaned);
              localStorage.setItem('cosanostr-doh', cleaned);
              onNotify('success', 'DoH fallback endpoint saved');
            }}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => {
              setDoh(DEFAULT_DOH_TEMPLATE);
              localStorage.setItem('cosanostr-doh', DEFAULT_DOH_TEMPLATE);
              onNotify('info', 'Reset to web3dns.net default');
            }}
            className="px-4 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            Reset
          </button>
        </div>
      </section>

      {/* NIP-05 API Override */}
      <section className="p-4 space-y-2">
        <h3 className="text-base font-bold">Custom NIP-05 API Base URL</h3>
        <p className="text-xs text-[var(--text-secondary)]">
          Leave blank to use built-in same-origin server endpoint (/api/nip05/resolve).
        </p>
        <div className="flex gap-2">
          <input
            type="text"
            value={nip05Api}
            onChange={(e) => setNip05Api(e.target.value)}
            placeholder="Same-origin (recommended)"
            className="flex-1 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
          />
          <button
            type="button"
            onClick={() => {
              localStorage.setItem('cosanostr-nip05-api', nip05Api.trim());
              onNotify('success', 'NIP-05 API setting saved');
            }}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
          >
            Save
          </button>
        </div>
      </section>

      {/* Muted accounts */}
      {mutedPubkeys.length > 0 && (
        <section className="p-4 space-y-2.5">
          <h3 className="text-base font-bold">Muted Accounts ({mutedPubkeys.length})</h3>
          <div className="space-y-1.5">
            {mutedPubkeys.map((hex) => (
              <div
                key={hex}
                className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)]"
              >
                <span className="font-mono-tabular text-xs truncate">{hex}</span>
                <button
                  type="button"
                  onClick={() => onUnmute(hex)}
                  className="text-xs font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                >
                  Unmute
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Optional PIN & Duress PIN */}
      <section className="p-4 space-y-3.5">
        <div>
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-[var(--accent)]" />
            <h3 className="text-base font-bold">PIN &amp; Duress Security (Optional)</h3>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Add an optional unlock PIN for this browser session, plus a separate emergency Duress PIN. Both are stored strictly as salted PBKDF2-SHA256 hashes.
          </p>
        </div>

        <div className="p-3.5 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--text)]">Primary PIN Lock</span>
              <span className="text-[var(--text-secondary)] font-mono-tabular">
                {appPinLock ? 'Active' : vault ? 'Vault Password Active' : 'Not set'}
              </span>
            </div>
            <div className="flex gap-2 flex-wrap">
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                value={primaryPinInput}
                onChange={(e) => setPrimaryPinInput(sanitizeNumericPin(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && isValidNumericPin(primaryPinInput, 4)) {
                    void handleSavePrimaryPin();
                  }
                }}
                placeholder="New numeric PIN (min 4 digits)"
                className="flex-1 min-w-[180px] px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
              />
              <button
                type="button"
                disabled={pinBusy || primaryPinInput.length < 4}
                onClick={() => void handleSavePrimaryPin()}
                className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                {appPinLock ? 'Update PIN' : 'Set PIN'}
              </button>
              {appPinLock && (
                <>
                  {onLockNow && (
                    <button
                      type="button"
                      disabled={pinBusy}
                      onClick={onLockNow}
                      className="px-3.5 py-2 rounded-full border border-[var(--accent)] text-[var(--accent)] text-xs font-semibold hover:bg-[var(--accent)]/10 cursor-pointer"
                    >
                      Lock Now
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={pinBusy}
                    onClick={() => {
                      onUpdateAppPin(null);
                      onNotify('info', 'Removed optional Primary PIN lock');
                    }}
                    className="px-3.5 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--border)] space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--text)] inline-flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-500" />
                Duress PIN
              </span>
              <span className="text-[var(--text-secondary)] font-mono-tabular">
                {duressPin ? 'Configured' : 'Not set'}
              </span>
            </div>
            <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
              Entering your Duress PIN at the unlock screen silently wipes local keys, follows, bookmarks, and cached messages, opening an empty decoy account without alerts.
            </p>
            <div className="flex gap-2 flex-wrap">
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                value={duressPinInput}
                onChange={(e) => setDuressPinInput(sanitizeNumericPin(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && isValidNumericPin(duressPinInput, 4)) {
                    void handleSaveDuressPin();
                  }
                }}
                placeholder="Duress numeric PIN (min 4 digits)"
                className="flex-1 min-w-[180px] px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
              />
              <button
                type="button"
                disabled={pinBusy || duressPinInput.length < 4}
                onClick={() => void handleSaveDuressPin()}
                className="px-4 py-2 rounded-full border border-amber-500/60 text-amber-500 hover:bg-amber-500/10 text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                {duressPin ? 'Update Duress PIN' : 'Set Duress PIN'}
              </button>
              {duressPin && (
                <button
                  type="button"
                  disabled={pinBusy}
                  onClick={() => {
                    onUpdateDuressPin(null);
                    onNotify('info', 'Cleared Duress PIN');
                  }}
                  className="px-3.5 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* DM Block / Unblock Users + Block All & Whitelist dropdown */}
          <div className="pt-3 border-t border-[var(--border)] space-y-2.5">
            <button
              type="button"
              onClick={() => setDmBlockDropdownOpen((v) => !v)}
              className="w-full flex items-center justify-between gap-2 text-left cursor-pointer"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text)]">
                <Ban className="w-3.5 h-3.5 text-[var(--danger)]" />
                <span>Block / Unblock Users (DMs)</span>
                <span className="font-mono-tabular text-[11px] text-[var(--text-secondary)]">
                  · {dmPolicy.blockAll ? `Block All (${dmPolicy.whitelist.length} whitelisted)` : `${dmPolicy.blocked.length} blocked`}
                </span>
              </div>
              {dmBlockDropdownOpen ? (
                <ChevronUp className="w-4 h-4 text-[var(--text-secondary)]" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[var(--text-secondary)]" />
              )}
            </button>

            {dmBlockDropdownOpen && (
              <div className="p-3 rounded-xl border border-[var(--border)] bg-[var(--bg)] space-y-3">
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-[var(--text)]">
                      Block All Incoming Messages
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Reject all DM conversations except accounts in your Whitelist below
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={dmPolicy.blockAll}
                    onChange={(e) => {
                      onUpdateDmPolicy({
                        ...dmPolicy,
                        blockAll: e.target.checked,
                      });
                      onNotify(
                        'info',
                        e.target.checked
                          ? 'Block-All DM filter active (whitelist only)'
                          : 'Block-All DM filter disabled'
                      );
                    }}
                    className="w-4 h-4 accent-[var(--accent)]"
                  />
                </label>

                {/* Blocked Users List */}
                <div className="pt-2 border-t border-[var(--border)] space-y-2">
                  <div className="text-xs font-semibold text-[var(--text)]">
                    Blocked Users ({dmPolicy.blocked.length})
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={dmBlockInput}
                      onChange={(e) => setDmBlockInput(e.target.value)}
                      placeholder="npub, domain, or user@domain…"
                      className="flex-1 min-w-0 px-3 py-1.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const rule = normalizeDmRuleEntry(dmBlockInput);
                        if (!rule) return;
                        onUpdateDmPolicy({
                          ...dmPolicy,
                          blocked: Array.from(new Set([...dmPolicy.blocked, rule])),
                        });
                        setDmBlockInput('');
                        onNotify('info', `Blocked ${rule} for DMs`);
                      }}
                      className="px-3.5 py-1.5 rounded-full bg-[var(--danger)] text-white text-xs font-semibold hover:opacity-90 cursor-pointer shrink-0"
                    >
                      Block
                    </button>
                  </div>
                  {dmPolicy.blocked.length > 0 && (
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {dmPolicy.blocked.map((entry) => (
                        <div
                          key={entry}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)]"
                        >
                          <span className="font-mono-tabular text-xs truncate">{entry}</span>
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateDmPolicy({
                                ...dmPolicy,
                                blocked: dmPolicy.blocked.filter((x) => x !== entry),
                              });
                              onNotify('success', `Unblocked ${entry}`);
                            }}
                            className="text-xs font-semibold text-[var(--accent)] hover:underline cursor-pointer shrink-0"
                          >
                            Unblock
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Whitelist Users List */}
                <div className="pt-2 border-t border-[var(--border)] space-y-2">
                  <div className="text-xs font-semibold text-[var(--text)]">
                    DM Whitelist ({dmPolicy.whitelist.length})
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={dmWhitelistInput}
                      onChange={(e) => setDmWhitelistInput(e.target.value)}
                      placeholder="npub, domain, or user@domain…"
                      className="flex-1 min-w-0 px-3 py-1.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const rule = normalizeDmRuleEntry(dmWhitelistInput);
                        if (!rule) return;
                        onUpdateDmPolicy({
                          ...dmPolicy,
                          whitelist: Array.from(new Set([...dmPolicy.whitelist, rule])),
                        });
                        setDmWhitelistInput('');
                        onNotify('success', `Whitelisted ${rule}`);
                      }}
                      className="px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer shrink-0"
                    >
                      Add
                    </button>
                  </div>
                  {dmPolicy.whitelist.length > 0 && (
                    <div className="space-y-1 max-h-36 overflow-y-auto">
                      {dmPolicy.whitelist.map((entry) => (
                        <div
                          key={entry}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)]"
                        >
                          <span className="font-mono-tabular text-xs truncate">{entry}</span>
                          <button
                            type="button"
                            onClick={() => {
                              onUpdateDmPolicy({
                                ...dmPolicy,
                                whitelist: dmPolicy.whitelist.filter((x) => x !== entry),
                              });
                              onNotify('info', `Removed ${entry} from whitelist`);
                            }}
                            className="p-1 text-[var(--danger)] hover:opacity-80 cursor-pointer shrink-0"
                            title="Remove from whitelist"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Lightning & Connected Wallets (NWC, NIP-60, Clinkdeb, WebLN, LN Address) */}
      <section id="wallets-settings" className="p-4 space-y-3.5 scroll-mt-28">
        <div>
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-[var(--zap)]" />
            <h3 className="text-base font-bold">Lightning &amp; Connected Wallets</h3>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Connect NWC (NIP-47), NIP-60 Cashu Mints, Clinkdeb, WebLN, or a Lightning Address for instant zapping. Active wallets also unlock quick Manage Wallets controls in Apps.
          </p>
        </div>

        {/* Connected Wallets List */}
        {wallets.length > 0 && (
          <div className="space-y-2">
            {wallets.map((w) => (
              <div
                key={w.id}
                className={`p-3 rounded-xl border flex items-center justify-between gap-2.5 ${
                  w.active
                    ? 'border-[var(--zap)] bg-amber-500/8'
                    : 'border-[var(--border)] bg-[var(--bg-secondary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    const next = setActiveWallet(w.id);
                    onUpdateWallets(next);
                    onNotify('success', `Active wallet switched to ${w.label}`);
                  }}
                  className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                >
                  <span
                    className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                      w.active
                        ? 'border-[var(--zap)] bg-[var(--zap)] text-white'
                        : 'border-[var(--border)]'
                    }`}
                  >
                    {w.active && <Check className="w-3 h-3" />}
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-[var(--text)] flex items-center gap-1.5 truncate">
                      <span className="truncate">{w.label}</span>
                      <span className="px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[10px] font-mono-tabular uppercase shrink-0">
                        {w.type}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono-tabular text-[var(--text-secondary)] truncate">
                      {walletStatusMap[w.id] || w.lud16 || w.mintUrl || w.uriOrEndpoint.slice(0, 42)}
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-1.5 shrink-0">
                  {(w.type === 'nwc' || w.type === 'clinkdeb') &&
                    w.uriOrEndpoint.includes('secret=') && (
                      <button
                        type="button"
                        disabled={testingWalletId === w.id}
                        onClick={async () => {
                          setTestingWalletId(w.id);
                          try {
                            const bal = await sendNwcRequest(w.uriOrEndpoint, 'get_balance');
                            if (bal.result && typeof bal.result.balance === 'number') {
                              const sats = Math.floor(bal.result.balance / 1000);
                              setWalletStatusMap((prev) => ({
                                ...prev,
                                [w.id]: `Balance: ${sats.toLocaleString()} sats`,
                              }));
                              onNotify('success', `${w.label}: ${sats.toLocaleString()} sats`);
                            } else {
                              const info = await sendNwcRequest(w.uriOrEndpoint, 'get_info');
                              if (!info.error) {
                                const alias = String(info.result?.alias || 'Connected');
                                setWalletStatusMap((prev) => ({
                                  ...prev,
                                  [w.id]: alias,
                                }));
                                onNotify('success', `Wallet reachable: ${alias}`);
                              } else {
                                onNotify(
                                  'error',
                                  info.error.message || bal.error?.message || 'Wallet test failed'
                                );
                              }
                            }
                          } finally {
                            setTestingWalletId(null);
                          }
                        }}
                        className="px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--bg)] text-[11px] font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        {testingWalletId === w.id ? 'Checking…' : 'Balance'}
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={() => {
                      const next = removeWallet(w.id);
                      onUpdateWallets(next);
                      onNotify('info', `Removed wallet ${w.label}`);
                    }}
                    className="p-1.5 text-[var(--danger)] hover:opacity-80 cursor-pointer"
                    title="Disconnect wallet"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Connect New Wallet Form */}
        <div className="p-3.5 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(
              [
                ['nwc', 'NWC (NIP-47)'],
                ['nip60', 'NIP-60 Mint'],
                ['clinkdeb', 'Clinkdeb'],
                ['webln', 'WebLN'],
                ['lnaddress', 'LN Address'],
              ] as const
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                onClick={() => {
                  setWalletType(t);
                  setWalletUri('');
                }}
                className={`px-3 py-1 rounded-full text-xs font-semibold cursor-pointer transition-colors ${
                  walletType === t
                    ? 'bg-[var(--zap)] text-white'
                    : 'border border-[var(--border)] bg-[var(--bg)] text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              value={walletLabel}
              onChange={(e) => setWalletLabel(e.target.value)}
              placeholder="Label (optional)"
              className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs"
            />
            {walletType !== 'webln' && (
              <input
                type="text"
                value={walletUri}
                onChange={(e) => setWalletUri(e.target.value)}
                placeholder={
                  walletType === 'nwc'
                    ? 'nostr+walletconnect://<pubkey>?relay=wss://...&secret=...'
                    : walletType === 'nip60'
                      ? 'Cashu Mint URL (https://mint.minibits.cash/Bitcoin)'
                      : walletType === 'clinkdeb'
                        ? 'clink://... or ndebit://... or nostr+walletconnect://...'
                        : 'alice@getalby.com'
                }
                className="sm:col-span-2 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
              />
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              const check = validateWalletInput(
                walletType,
                walletUri,
                walletType === 'nip60' ? walletUri : undefined
              );
              if (!check.ok || !check.normalized) {
                onNotify('error', check.error || 'Invalid wallet credentials');
                return;
              }
              const next = addOrUpdateWallet({
                type: walletType,
                label: walletLabel.trim() || check.label || walletType.toUpperCase(),
                uriOrEndpoint: check.normalized,
                mintUrl: walletType === 'nip60' ? check.normalized : undefined,
                lud16: check.lud16,
                active: true,
              });
              onUpdateWallets(next);
              setWalletUri('');
              setWalletLabel('');
              onNotify('success', `Connected wallet: ${walletLabel.trim() || check.label}`);
            }}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Zap className="w-3.5 h-3.5" />
            <Plus className="w-3.5 h-3.5 -ml-1" />
            Connect Wallet
          </button>
        </div>
      </section>

      {/* SEO & Social Sharing (OpenGraph) */}
      <section id="seo-settings" className="p-4 border-b border-[var(--border)] space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h3 className="text-base font-bold inline-flex items-center gap-2">
              <Globe className="w-4 h-4 text-[var(--accent)]" />
              SEO &amp; Social Sharing (OpenGraph)
            </h3>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Configure canonical domain, search engine metadata, default banner, and dynamic Nostr Passport OG cards for{' '}
              <span className="font-mono-tabular">tld.html</span> (<span className="font-mono-tabular">hnstld.cosanostr</span>) &amp;{' '}
              <span className="font-mono-tabular">sld.html</span> (<span className="font-mono-tabular">cosanostr/domain.com</span>).
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              const reset = resetSeoSettings();
              setSeoDraft(reset);
              onUpdateSeoSettings?.(reset);
              onNotify('info', 'Reset SEO settings to defaults');
            }}
            className="px-3 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
            Reset
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-[var(--text-secondary)] mb-1">
              Canonical HNS Origin
            </label>
            <input
              type="text"
              value={seoDraft.canonicalOrigin}
              onChange={(e) => setSeoDraft({ ...seoDraft, canonicalOrigin: e.target.value })}
              placeholder={DEFAULT_SEO_SETTINGS.canonicalOrigin}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[var(--text-secondary)] mb-1">
              Site Title
            </label>
            <input
              type="text"
              value={seoDraft.siteTitle}
              onChange={(e) => setSeoDraft({ ...seoDraft, siteTitle: e.target.value })}
              placeholder={DEFAULT_SEO_SETTINGS.siteTitle}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-[var(--text-secondary)] mb-1">
            Meta Description
          </label>
          <textarea
            rows={2}
            value={seoDraft.siteDescription}
            onChange={(e) => setSeoDraft({ ...seoDraft, siteDescription: e.target.value })}
            className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs resize-none"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-[var(--text-secondary)] mb-1">
              SEO Keywords
            </label>
            <input
              type="text"
              value={seoDraft.keywords}
              onChange={(e) => setSeoDraft({ ...seoDraft, keywords: e.target.value })}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-[var(--text-secondary)] mb-1">
              Default OG Image Path / URL
            </label>
            <input
              type="text"
              value={seoDraft.defaultOgImage}
              onChange={(e) => setSeoDraft({ ...seoDraft, defaultOgImage: e.target.value })}
              placeholder="/api/og/default.png"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] font-mono-tabular text-xs"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={seoDraft.allowIndexing}
              onChange={(e) => setSeoDraft({ ...seoDraft, allowIndexing: e.target.checked })}
              className="accent-[var(--accent)]"
            />
            Allow search crawler indexing (index, follow)
          </label>
          <button
            type="button"
            onClick={() => {
              const saved = saveSeoSettings(seoDraft);
              setSeoDraft(saved);
              onUpdateSeoSettings?.(saved);
              onNotify('success', 'SEO & OpenGraph settings saved');
            }}
            className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            Save SEO Settings
          </button>
        </div>

        {/* Default OG Banner Preview */}
        <div className="p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-bold inline-flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5 text-[var(--accent)]" />
              Default OG Share Image (1200×630)
            </span>
            <button
              type="button"
              onClick={() =>
                onCopy(
                  `${seoDraft.canonicalOrigin.replace(/\/+$/, '')}/api/og/default.png`
                )
              }
              className="px-2.5 py-1 rounded-full border border-[var(--border)] text-[11px] font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              Copy OG URL
            </button>
          </div>
          <div className="rounded-xl overflow-hidden border border-[var(--border)] bg-[#0a0c10]">
            <img
              src={`/api/og/default.png?origin=${encodeURIComponent(
                seoDraft.canonicalOrigin
              )}&title=${encodeURIComponent(seoDraft.siteTitle)}`}
              alt="Default Cosa Nostr OpenGraph share image"
              className="w-full h-auto block"
            />
          </div>
        </div>

        {/* Dynamic Passport OG Generator Preview */}
        <div className="p-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-bold inline-flex items-center gap-1.5">
              <Share2 className="w-3.5 h-3.5 text-[var(--accent)]" />
              Live User Passport OG Card Preview
            </span>
            <div className="inline-flex items-center gap-1">
              {(['hnstld', 'domain.com', 'vitalik.eth'] as const).map((sample) => (
                <button
                  key={sample}
                  type="button"
                  onClick={() => {
                    setPassportPreviewInput(sample);
                    setPassportPreviewMode(sample.includes('.') ? 'sld' : 'tld');
                  }}
                  className="px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--bg)] text-[11px] font-mono-tabular hover:border-[var(--accent)] cursor-pointer"
                >
                  {sample}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <input
              type="text"
              value={passportPreviewInput}
              onChange={(e) => setPassportPreviewInput(e.target.value)}
              placeholder="hnstld or domain.com"
              className="flex-1 min-w-[160px] px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
            />
            <select
              value={passportPreviewMode}
              onChange={(e) =>
                setPassportPreviewMode(e.target.value as 'auto' | 'tld' | 'sld')
              }
              className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold"
            >
              <option value="auto">Auto</option>
              <option value="tld">TLD (*.cosanostr)</option>
              <option value="sld">SLD (cosanostr/...)</option>
            </select>
          </div>

          {(() => {
            const cleanTarget = passportPreviewInput.trim() || 'hnstld';
            const effectiveMode =
              passportPreviewMode !== 'auto'
                ? passportPreviewMode
                : cleanTarget.includes('.') || cleanTarget.includes('@')
                  ? 'sld'
                  : 'tld';
            const ogSrc = buildPassportOgImagePath({
              identifier: cleanTarget,
              mode: effectiveMode,
            });
            const originClean = seoDraft.canonicalOrigin.replace(/\/+$/, '');
            const hostOnly = originClean.replace(/^https?:\/\//i, '');
            const shareLink =
              effectiveMode === 'tld'
                ? `https://${cleanTarget.replace(/\.cosanostr$/i, '')}.${hostOnly}`
                : `${originClean}/${cleanTarget}`;
            return (
              <>
                <div className="rounded-xl overflow-hidden border border-[var(--border)] bg-[#0a0c10]">
                  <img
                    src={ogSrc}
                    alt={`${cleanTarget} Nostr Passport OG card`}
                    className="w-full h-auto block"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 flex-wrap text-[11px] text-[var(--text-secondary)]">
                  <span className="font-mono-tabular truncate">Share URL: {shareLink}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onCopy(shareLink)}
                      className="px-2.5 py-1 rounded-full border border-[var(--border)] font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer text-[var(--text)]"
                    >
                      <Copy className="w-3 h-3" />
                      Copy Share URL
                    </button>
                    <a
                      href={ogSrc}
                      download={`${cleanTarget}-passport.png`}
                      className="px-2.5 py-1 rounded-full border border-[var(--border)] font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 text-[var(--text)]"
                    >
                      <Download className="w-3 h-3" />
                      PNG
                    </a>
                  </div>
                </div>
              </>
            );
          })()}
        </div>
      </section>

      {/* Account */}
      <section className="p-4 space-y-3">
        <h3 className="text-base font-bold">Account & Keys</h3>
        {signer ? (
          <div className="space-y-3">
            <div className="text-xs text-[var(--text-secondary)]">
              Signer mode:{' '}
              <span className="font-semibold text-[var(--text)]">
                {signer.method === 'nip55'
                  ? `NIP-55 Android Signer (${signer.nip55Package || 'Amber'})`
                  : signer.method === 'nip46'
                    ? 'NIP-46 Remote Signer / Bunker'
                    : signer.method === 'nip07'
                      ? 'NIP-07 Browser Extension'
                      : 'Local Encrypted Key'}
              </span>
            </div>

            <div>
              <div className="text-xs text-[var(--text-secondary)] mb-1">
                Public Key (npub)
              </div>
              <button
                type="button"
                onClick={() => onCopy(signer.npub)}
                className="w-full p-2.5 rounded-xl bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-xs text-left flex items-center justify-between gap-2 cursor-pointer"
              >
                <span className="truncate">{shortenNpub(signer.npub)}</span>
                <Copy className="w-3.5 h-3.5 shrink-0" />
              </button>
            </div>

            {nsec && (
              <div className="space-y-2">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs text-[var(--text-secondary)]">
                    Secret Key (nsec — never share!)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (showNsec) {
                        setShowNsec(false);
                        setNsecPromptOpen(false);
                        setNsecPinInput('');
                        return;
                      }
                      if (!appPinLock && !vault) {
                        setShowNsec(true);
                        return;
                      }
                      setNsecPromptOpen((v) => !v);
                      setNsecPinInput('');
                    }}
                    className="text-xs text-[var(--accent)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    {showNsec ? (
                      <>
                        <EyeOff className="w-3.5 h-3.5" /> Hide
                      </>
                    ) : (
                      <>
                        <Eye className="w-3.5 h-3.5" /> Reveal
                      </>
                    )}
                  </button>
                </div>
                {nsecPromptOpen && !showNsec && (
                  <div className="p-2.5 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2">
                    <div className="text-[11px] font-semibold text-[var(--text)]">
                      Enter your numeric PIN to reveal nsec
                    </div>
                    <div className="flex gap-2 flex-wrap">
                      <input
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoFocus
                        value={nsecPinInput}
                        onChange={(e) =>
                          setNsecPinInput(sanitizeNumericPin(e.target.value))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleVerifyNsecPin();
                        }}
                        placeholder="Enter PIN…"
                        className="flex-1 min-w-[140px] px-3 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
                      />
                      <button
                        type="button"
                        disabled={nsecPinBusy || !nsecPinInput}
                        onClick={() => void handleVerifyNsecPin()}
                        className="px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        {nsecPinBusy ? 'Checking…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNsecPromptOpen(false);
                          setNsecPinInput('');
                        }}
                        className="px-3 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {showNsec && (
                  <button
                    type="button"
                    onClick={() => onCopy(nsec)}
                    className="w-full p-2.5 rounded-xl bg-[var(--bg-secondary)] border border-[var(--danger)]/40 font-mono-tabular text-xs break-all text-left cursor-pointer"
                  >
                    {nsec}
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={onLogout}
              className="px-5 py-2.5 rounded-full border border-[var(--danger)]/50 text-[var(--danger)] text-xs font-semibold hover:bg-[var(--danger)]/10 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Log Out & Clear Session
            </button>
          </div>
        ) : (
          <div>
            <p className="text-sm text-[var(--text-secondary)] mb-3">
              Not currently signed in.
            </p>
            <button
              type="button"
              onClick={onOpenLogin}
              className="px-5 py-2.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
            >
              Log In / Create Account
            </button>
          </div>
        )}
      </section>
    </div>
  );
};
