import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Star,
  Trash2,
  Upload,
  Wallet,
  X,
} from 'lucide-react';
import {
  clearStoredApps,
  DEFAULT_EXTERNAL_STORE_URL,
  exportStoreJsonString,
  fetchStoreCatalog,
  getExternalStoreUrl,
  loadStarredApps,
  normalizeAppEntry,
  saveStarredApps,
  saveStoredApps,
  setExternalStoreUrl,
} from '../lib/nostr/appsDirectory.ts';
import { removeWallet, setActiveWallet } from '../lib/nostr/wallet.ts';
import { downloadTextFile } from '../lib/native/androidBridge.ts';
import type { AppDirectoryEntry, WalletConnection } from '../lib/types.ts';
import { BrandIcon } from './icons/BrandIcons.tsx';

interface AppFormState {
  id: string;
  name: string;
  developer: string;
  category: string;
  domain: string;
  icon: string;
  github: string;
  installUrl: string;
  description: string;
  install: boolean;
  featured: boolean;
}

const EMPTY_FORM: AppFormState = {
  id: '',
  name: '',
  developer: '',
  category: 'Client',
  domain: '',
  icon: '',
  github: '',
  installUrl: '',
  description: '',
  install: true,
  featured: false,
};

const STORE_CATEGORIES = [
  'Client',
  'Mobile',
  'Web',
  'Desktop',
  'Signer',
  'Relay',
  'Communication',
  'Publishing',
  'Marketplace',
  'Tool',
  'Developer',
  'Other',
];

const AppIconTile: React.FC<{
  app: AppDirectoryEntry;
  sizeClass?: string;
}> = ({ app, sizeClass = 'w-14 h-14' }) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [app.icon]);

  return (
    <div
      className={`${sizeClass} rounded-2xl overflow-hidden bg-[var(--bg)] border border-[var(--border)] flex items-center justify-center shrink-0`}
    >
      {app.icon && !imgFailed ? (
        <img
          src={app.icon}
          alt={app.name}
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover"
          onError={() => setImgFailed(true)}
        />
      ) : (
        <span className="text-base font-extrabold tracking-tight text-[var(--accent)]">
          {app.name.slice(0, 2).toUpperCase()}
        </span>
      )}
    </div>
  );
};

interface AppsViewProps {
  wallets?: WalletConnection[];
  onUpdateWallets?: (next: WalletConnection[]) => void;
  onOpenWalletSettings?: () => void;
}

export const AppsView: React.FC<AppsViewProps> = ({
  wallets = [],
  onUpdateWallets,
  onOpenWalletSettings,
}) => {
  const [apps, setApps] = useState<AppDirectoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>('All');
  const [stars, setStars] = useState<string[]>(() => loadStarredApps());
  const [selectedApp, setSelectedApp] = useState<AppDirectoryEntry | null>(null);
  const [externalUrl, setExternalUrl] = useState<string>(() => getExternalStoreUrl());
  const [catalogSource, setCatalogSource] = useState<string>(() => getExternalStoreUrl());

  // Manage Wallets dropdown
  const [walletsMenuOpen, setWalletsMenuOpen] = useState(false);

  // Single-page App Store management mode
  const [manageMode, setManageMode] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<AppFormState>(EMPTY_FORM);
  const [storeNotice, setStoreNotice] = useState<string | null>(null);

  const activeWallet = useMemo(
    () => wallets.find((w) => w.active) || null,
    [wallets]
  );

  useEffect(() => {
    let mounted = true;
    void fetchStoreCatalog().then((res) => {
      if (mounted) {
        setApps(res.apps);
        setCatalogSource(res.sourceUrl);
        setLoading(false);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const flashNotice = (msg: string) => {
    setStoreNotice(msg);
    setTimeout(() => setStoreNotice(null), 3200);
  };

  const persistApps = (next: AppDirectoryEntry[]) => {
    setApps(next);
    saveStoredApps(next);
  };

  const toggleStar = (name: string) => {
    setStars((prev) => {
      const idx = prev.indexOf(name);
      const next =
        idx === -1 ? [name, ...prev] : prev.filter((item) => item !== name);
      saveStarredApps(next);
      return next;
    });
  };

  const categories = useMemo(() => {
    const set = new Set<string>();
    apps.forEach((a) => set.add(a.category || 'Other'));
    return ['All', ...(stars.length ? ['Favorites'] : []), ...Array.from(set).sort()];
  }, [apps, stars.length]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return apps.filter((a) => {
      if (activeCategory === 'Favorites' && !stars.includes(a.name)) return false;
      if (
        activeCategory !== 'All' &&
        activeCategory !== 'Favorites' &&
        (a.category || 'Other') !== activeCategory
      ) {
        return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.domain.toLowerCase().includes(q) ||
        (a.developer || '').toLowerCase().includes(q) ||
        a.category.toLowerCase().includes(q)
      );
    });
  }, [activeCategory, apps, query, stars]);

  const featuredApps = useMemo(
    () => filtered.filter((a) => a.featured),
    [filtered]
  );

  const openAddForm = () => {
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setManageMode(true);
  };

  const handleSaveForm = (e: React.FormEvent) => {
    e.preventDefault();
    const entry = normalizeAppEntry(form);
    if (!entry) return;
    persistApps([entry, ...apps]);
    flashNotice(`Added "${entry.name}" to store`);
    setFormOpen(false);
    setForm(EMPTY_FORM);
  };

  const handleDeleteApp = (index: number) => {
    const target = apps[index];
    if (!target) return;
    persistApps(apps.filter((_, i) => i !== index));
    if (selectedApp?.name === target.name) setSelectedApp(null);
    flashNotice(`Removed "${target.name}"`);
  };

  const handleExportStore = async () => {
    const json = exportStoreJsonString(apps);
    const result = await downloadTextFile('nostr.json', json, 'application/json;charset=utf-8');
    if (result.ok) {
      flashNotice(result.method === 'android' ? 'Saved nostr.json to Downloads' : 'Exported nostr.json');
    } else {
      flashNotice('Export failed — try Copy nostr.json');
    }
  };

  const handleCopyStoreJson = async () => {
    const json = exportStoreJsonString(apps);
    try {
      await navigator.clipboard.writeText(json);
      flashNotice(`Copied nostr.json (${apps.length} apps) to clipboard`);
    } catch {
      flashNotice('Clipboard access denied');
    }
  };

  const handleImportStore = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '[]'));
        const arr = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.apps)
            ? parsed.apps
            : null;
        if (!arr) throw new Error('Expected JSON array');
        const cleaned = arr
          .map((x: Partial<AppDirectoryEntry>) => normalizeAppEntry(x))
          .filter((x: AppDirectoryEntry | null): x is AppDirectoryEntry => Boolean(x));
        if (!cleaned.length) throw new Error('No valid apps in file');
        persistApps(cleaned);
        setCatalogSource('localStorage');
        flashNotice(`Loaded ${cleaned.length} apps into store`);
      } catch {
        flashNotice('Invalid store JSON file');
      }
    };
    reader.readAsText(file);
  };

  const handleResetStore = async (overrideUrl?: string) => {
    clearStoredApps();
    const targetUrl = setExternalStoreUrl(overrideUrl ?? externalUrl);
    setExternalUrl(targetUrl);
    setLoading(true);
    const fresh = await fetchStoreCatalog({ forceRemote: true, url: targetUrl });
    setApps(fresh.apps);
    setCatalogSource(fresh.sourceUrl);
    setLoading(false);
    setFormOpen(false);
    flashNotice(
      fresh.fromRemote
        ? `Loaded ${fresh.apps.length} apps from ${fresh.sourceUrl}`
        : `Fallback catalog loaded (${fresh.sourceUrl})`
    );
  };

  const getPrimaryAction = (app: AppDirectoryEntry) => {
    const domainHref = app.domain
      ? app.domain.startsWith('http')
        ? app.domain
        : `https://${app.domain}`
      : '';
    const installHref = app.install ? app.installUrl || domainHref : '';
    const primaryHref = installHref || domainHref || app.github;
    const label = app.install && installHref ? 'Get' : domainHref ? 'Open' : 'Repo';
    return { domainHref, installHref, primaryHref, label };
  };

  return (
    <div className="p-4 pb-24 space-y-5">
      {/* Storefront Header */}
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h2 className="text-xl font-extrabold tracking-tight text-[var(--text)]">
            Nostr Apps
          </h2>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5 font-mono-tabular break-all">
            {apps.length} curated Nostr apps · Source: {catalogSource}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap relative">
          <button
            type="button"
            onClick={openAddForm}
            className="px-3.5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Add App
          </button>
          <button
            type="button"
            onClick={() => setManageMode((v) => !v)}
            className={`px-3.5 py-2 rounded-full border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              manageMode
                ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]'
                : 'border-[var(--border)] hover:bg-[var(--bg-hover)] text-[var(--text)]'
            }`}
          >
            <Settings2 className="w-3.5 h-3.5" />
            {manageMode ? 'Done Managing' : 'Manage Store'}
          </button>

          {activeWallet && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setWalletsMenuOpen((v) => !v)}
                className={`px-3.5 py-2 rounded-full border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                  walletsMenuOpen
                    ? 'border-[var(--zap)] bg-amber-500/15 text-[var(--zap)]'
                    : 'border-amber-500/50 bg-amber-500/10 text-[var(--zap)] hover:bg-amber-500/20'
                }`}
              >
                <Wallet className="w-3.5 h-3.5" />
                Manage Wallets
                <ChevronDown className="w-3.5 h-3.5" />
              </button>

              {walletsMenuOpen && (
                <div className="absolute right-0 mt-2 w-72 rounded-2xl border border-[var(--border)] bg-[var(--bg)] shadow-xl p-3 z-40 space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-bold text-[var(--text)]">
                    <span>Connected Wallets ({wallets.length})</span>
                    <button
                      type="button"
                      onClick={() => setWalletsMenuOpen(false)}
                      className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                      aria-label="Close wallet menu"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {wallets.map((w) => (
                      <div
                        key={w.id}
                        className={`p-2 rounded-xl border flex items-center justify-between gap-2 text-xs ${
                          w.active
                            ? 'border-[var(--zap)] bg-amber-500/10'
                            : 'border-[var(--border)] bg-[var(--bg-secondary)]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            const next = setActiveWallet(w.id);
                            onUpdateWallets?.(next);
                            flashNotice(`Switched active wallet to ${w.label}`);
                          }}
                          className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <span
                            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                              w.active ? 'bg-[var(--zap)]' : 'bg-[var(--border)]'
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="font-bold truncate">{w.label}</div>
                            <div className="text-[10px] font-mono-tabular uppercase text-[var(--text-secondary)]">
                              {w.type}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = removeWallet(w.id);
                            onUpdateWallets?.(next);
                            flashNotice(`Removed ${w.label}`);
                          }}
                          className="p-1 text-[var(--danger)] hover:opacity-80 cursor-pointer shrink-0"
                          title="Remove wallet"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                  {onOpenWalletSettings && (
                    <button
                      type="button"
                      onClick={() => {
                        setWalletsMenuOpen(false);
                        onOpenWalletSettings();
                      }}
                      className="w-full py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] cursor-pointer"
                    >
                      Add / Configure in Settings
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {storeNotice && (
        <div className="px-3.5 py-2 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent)]/10 text-xs font-semibold text-[var(--text)] flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-[var(--accent)]" />
          {storeNotice}
        </div>
      )}

      {/* Store Manager Toolbar & Single-Page Editor */}
      {manageMode && (
        <div className="p-4 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <div className="text-sm font-bold text-[var(--text)]">
                Single-Page Store Editor
              </div>
              <div className="text-xs text-[var(--text-secondary)]">
                Remote catalog URL: <span className="font-mono">{DEFAULT_EXTERNAL_STORE_URL}</span>. Save the exported <span className="font-mono">nostr.json</span> at that location to serve apps remotely.
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void handleCopyStoreJson()}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy nostr.json
              </button>
              <button
                type="button"
                onClick={handleExportStore}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Export nostr.json
              </button>
              <label className="px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                Import JSON
                <input
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleImportStore(f);
                    e.currentTarget.value = '';
                  }}
                />
              </label>
              <button
                type="button"
                onClick={() => void handleResetStore(DEFAULT_EXTERNAL_STORE_URL)}
                className="px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reload Remote
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap pt-1">
            <input
              type="text"
              value={externalUrl}
              onChange={(e) => setExternalUrl(e.target.value)}
              placeholder={DEFAULT_EXTERNAL_STORE_URL}
              className="flex-1 min-w-[200px] px-3 py-1.5 rounded-xl border border-[var(--border)] bg-[var(--bg)] font-mono-tabular text-xs"
            />
            <button
              type="button"
              onClick={() => void handleResetStore(externalUrl)}
              className="px-3.5 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Save URL &amp; Fetch
            </button>
          </div>

          {formOpen && (
            <form
              onSubmit={handleSaveForm}
              className="p-3.5 rounded-xl border border-[var(--border)] bg-[var(--bg)] space-y-2.5"
            >
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                  New App Entry
                </h4>
                <button
                  type="button"
                  onClick={() => {
                    setFormOpen(false);
                  }}
                  className="p-1 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="App Name *"
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                />
                <input
                  type="text"
                  value={form.developer}
                  onChange={(e) => setForm({ ...form, developer: e.target.value })}
                  placeholder="Developer / Team"
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                />
                <select
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                >
                  {STORE_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={form.domain}
                  onChange={(e) => setForm({ ...form, domain: e.target.value })}
                  placeholder="Domain (e.g. primal.net)"
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                />
                <input
                  type="text"
                  value={form.icon}
                  onChange={(e) => setForm({ ...form, icon: e.target.value })}
                  placeholder="Icon URL (https://…)"
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                />
                <input
                  type="text"
                  value={form.github}
                  onChange={(e) => setForm({ ...form, github: e.target.value })}
                  placeholder="GitHub URL"
                  className="px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
                />
              </div>
              <input
                type="text"
                value={form.installUrl}
                onChange={(e) => setForm({ ...form, installUrl: e.target.value })}
                placeholder="Install / Release URL"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs"
              />
              <textarea
                rows={2}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Short description of what the app does…"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs resize-none"
              />
              <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
                <div className="flex items-center gap-4 text-xs">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.install}
                      onChange={(e) => setForm({ ...form, install: e.target.checked })}
                    />
                    Installable (Show Get button)
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.featured}
                      onChange={(e) => setForm({ ...form, featured: e.target.checked })}
                    />
                    Spotlight Featured
                  </label>
                </div>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Add to Store
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Search Bar & Category Filter Strip */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search apps, signers, relays, developers…"
            className="w-full pl-10 pr-4 py-2.5 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] text-sm text-[var(--text)] focus:outline-none focus:border-[var(--accent)]"
          />
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {categories.map((cat) => {
            const active = activeCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setActiveCategory(cat)}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                  active
                    ? 'bg-[var(--text)] text-[var(--bg)]'
                    : 'bg-[var(--bg-secondary)] border border-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text)]'
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
          Loading App Store catalog…
        </div>
      ) : !filtered.length ? (
        <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
          No apps match "{query}".
        </div>
      ) : (
        <div className="space-y-6">
          {/* Featured Spotlight Banner */}
          {featuredApps.length > 0 && activeCategory === 'All' && !query && (
            <section className="space-y-2.5">
              <div className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                Featured Spotlight
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {featuredApps.slice(0, 3).map((app) => {
                  const { primaryHref, label } = getPrimaryAction(app);
                  return (
                    <div
                      key={app.name}
                      onClick={() => setSelectedApp(app)}
                      className="p-4 rounded-2xl border border-[var(--border)] bg-gradient-to-br from-[var(--bg-secondary)] to-[var(--bg)] hover:border-[var(--accent)] transition-colors cursor-pointer flex flex-col justify-between gap-3"
                    >
                      <div className="flex items-center gap-3">
                        <AppIconTile app={app} sizeClass="w-12 h-12" />
                        <div className="min-w-0">
                          <div className="font-bold text-sm text-[var(--text)] truncate">
                            {app.name}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)] truncate">
                            {app.category}
                            {app.developer ? ` · ${app.developer}` : ''}
                          </div>
                        </div>
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                        {app.description}
                      </p>
                      <div className="flex items-center justify-between pt-1">
                        <span className="text-[11px] font-mono-tabular text-[var(--text-secondary)] truncate">
                          {app.domain || 'Open Source'}
                        </span>
                        {primaryHref && (
                          <a
                            href={primaryHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="px-3.5 py-1 rounded-full bg-[var(--accent)] text-white text-[11px] font-bold hover:bg-[var(--accent-hover)]"
                          >
                            {label}
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Store App Rows / Grid */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                {activeCategory === 'All' ? 'All Apps' : activeCategory} ({filtered.length})
              </h3>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {filtered.map((app) => {
                const rawIndex = apps.indexOf(app);
                const starred = stars.includes(app.name);
                const { primaryHref, label } = getPrimaryAction(app);

                return (
                  <div
                    key={`${app.id || app.name}-${rawIndex}`}
                    onClick={() => setSelectedApp(app)}
                    className="p-3.5 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] transition-colors flex items-start gap-3 cursor-pointer"
                  >
                    <AppIconTile app={app} sizeClass="w-14 h-14" />

                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-sm text-[var(--text)] truncate">
                            {app.name}
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)] truncate">
                            {app.category}
                            {app.developer ? ` · ${app.developer}` : ''}
                            {app.domain ? ` · ${app.domain}` : ''}
                          </div>
                        </div>

                        <div
                          className="flex items-center gap-1 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {manageMode ? (
                            <button
                              type="button"
                              onClick={() => handleDeleteApp(rawIndex)}
                              className="p-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[var(--danger)] hover:bg-[var(--danger)]/10 cursor-pointer"
                              title="Delete app"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => toggleStar(app.name)}
                                className={`p-1.5 rounded-lg cursor-pointer transition-colors ${
                                  starred
                                    ? 'text-amber-400'
                                    : 'text-[var(--text-secondary)] opacity-60 hover:opacity-100'
                                }`}
                                title={starred ? 'Remove from favorites' : 'Save to favorites'}
                              >
                                <Star
                                  className="w-4 h-4"
                                  fill={starred ? 'currentColor' : 'none'}
                                />
                              </button>
                              {primaryHref && (
                                <a
                                  href={primaryHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-3.5 py-1.5 rounded-full bg-[var(--accent)]/15 text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white text-xs font-bold transition-colors"
                                >
                                  {label}
                                </a>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      <p className="text-xs text-[var(--text-secondary)] line-clamp-2 mt-1.5 leading-relaxed">
                        {app.description}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {/* App Detail Modal */}
      {selectedApp && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setSelectedApp(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-6 relative"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => setSelectedApp(null)}
              className="absolute top-3 right-3 p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-3.5 mb-4">
              <AppIconTile app={selectedApp} sizeClass="w-16 h-16" />
              <div className="min-w-0">
                <h3 className="text-lg font-extrabold text-[var(--text)] truncate">
                  {selectedApp.name}
                </h3>
                <div className="text-xs text-[var(--text-secondary)]">
                  {selectedApp.category}
                  {selectedApp.developer ? ` · ${selectedApp.developer}` : ''}
                </div>
                {selectedApp.domain && (
                  <div className="text-xs font-mono-tabular text-[var(--accent)] mt-0.5">
                    {selectedApp.domain}
                  </div>
                )}
              </div>
            </div>
            <p className="text-sm leading-relaxed text-[var(--text)] mb-5">
              {selectedApp.description}
            </p>
            <div className="flex items-center gap-2.5 flex-wrap">
              {selectedApp.install && (selectedApp.installUrl || selectedApp.domain) && (
                <a
                  href={selectedApp.installUrl || `https://${selectedApp.domain}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  Get App
                </a>
              )}
              {selectedApp.domain && (
                <a
                  href={
                    selectedApp.domain.startsWith('http')
                      ? selectedApp.domain
                      : `https://${selectedApp.domain}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Website
                </a>
              )}
              {selectedApp.github && (
                <a
                  href={selectedApp.github}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5"
                >
                  <BrandIcon name="gh" size={14} />
                  Source
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
