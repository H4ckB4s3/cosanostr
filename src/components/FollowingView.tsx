import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  Link2,
  Lock,
  RefreshCw,
  Upload,
  UserMinus,
} from 'lucide-react';
import {
  ActiveSigner,
  npubToHex,
  shortenNpub,
} from '../lib/nostr/crypto.ts';
import { relayPool } from '../lib/nostr/relays.ts';
import { sanitizeExternalHttpUrl } from '../lib/identity/resolver.ts';
import type { FollowEntry, FollowVisibility, ProfileMetadata } from '../lib/types.ts';

export function formatFollowDisplay(
  f: Pick<FollowEntry, 'npub' | 'domain' | 'nip05' | 'type'>,
  meta?: ProfileMetadata
): { name: string; handle: string; pic: string } {
  const isNpubFollow = f.type === 'npub' || (!f.domain && !f.nip05);
  const name = isNpubFollow
    ? meta?.display_name || meta?.name || shortenNpub(f.npub)
    : f.domain
      ? meta?.display_name || meta?.name || f.domain
      : f.nip05
        ? meta?.display_name || meta?.name || f.nip05
        : shortenNpub(f.npub);

  const handle = f.domain
    ? `@${f.domain}`
    : f.nip05 || `@${shortenNpub(f.npub)}`;

  const pic = meta?.picture ? sanitizeExternalHttpUrl(meta.picture) : '';
  return { name, handle, pic };
}

interface FollowingViewProps {
  following: FollowEntry[];
  profileCache: Map<string, ProfileMetadata>;
  signer: ActiveSigner | null;
  onSelectProfile: (npub: string, domain: string | null, nip05: string | null) => void;
  onUnfollow: (npub: string) => void;
  onSetVisibility: (npub: string, visibility: FollowVisibility) => void;
  onImportFollowing: (file: File) => void;
  onExportFollowing: () => void;
  onSyncKind3: () => Promise<void>;
}

export const FollowingView: React.FC<FollowingViewProps> = ({
  following,
  profileCache,
  signer,
  onSelectProfile,
  onUnfollow,
  onSetVisibility,
  onImportFollowing,
  onExportFollowing,
  onSyncKind3,
}) => {
  const [filter, setFilter] = useState<'all' | 'private' | 'public'>('all');
  const [, setHydrateTick] = useState(0);

  useEffect(() => {
    const missingHexes = following
      .map((f) => npubToHex(f.npub))
      .filter((h): h is string => Boolean(h && !profileCache.has(h)));
    if (!missingHexes.length) return;
    let cancelled = false;
    void relayPool.hydrateAuthors(missingHexes.slice(0, 80)).then((map) => {
      if (cancelled || !map.size) return;
      for (const [k, v] of map.entries()) {
        profileCache.set(k.toLowerCase(), v);
      }
      setHydrateTick((t) => t + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [following, profileCache]);

  const counts = useMemo(() => {
    let priv = 0;
    let pub = 0;
    for (const f of following) {
      if (f.visibility === 'public') pub++;
      else priv++;
    }
    return { all: following.length, priv, pub };
  }, [following]);

  const effectiveFilter = !signer && filter === 'public' ? 'all' : filter;

  const visibleList = useMemo(() => {
    if (effectiveFilter === 'all') return following;
    if (effectiveFilter === 'public') {
      return following.filter((f) => f.visibility === 'public');
    }
    return following.filter((f) => f.visibility !== 'public');
  }, [effectiveFilter, following]);

  return (
    <div>
      <div className="p-4 border-b border-[var(--border)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold">Following ({following.length})</h2>
            <p className="text-xs text-[var(--text-secondary)]">
              {signer
                ? 'Toggle between Private local follows and Public Nostr protocol (Kind 3) follows.'
                : 'Private local follows stored on this device. Sign in to manage On-Nostr (Kind 3) follows.'}
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {signer && (
              <button
                type="button"
                onClick={() => void onSyncKind3()}
                className="px-3.5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Sync Kind 3 ({counts.pub})
              </button>
            )}
            <button
              type="button"
              onClick={onExportFollowing}
              className="px-3.5 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export
            </button>
            <label className="px-3.5 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              Import
              <input
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onImportFollowing(f);
                  e.currentTarget.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {/* Private vs On-Chain/Nostr Protocol Toggle (Kind 3 tab shown only when signed in) */}
        <div className="inline-flex rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] p-1 text-xs font-semibold">
          {(
            [
              ['all', `All (${counts.all})`],
              ['private', `Private Local (${counts.priv})`],
              ...(signer ? ([['public', `On-Nostr Kind 3 (${counts.pub})`]] as const) : []),
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`px-3.5 py-1.5 rounded-full cursor-pointer transition-colors ${
                effectiveFilter === id
                  ? 'bg-[var(--accent)] text-white'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {visibleList.length === 0 ? (
        <div className="py-12 px-4 text-center text-sm text-[var(--text-secondary)]">
          {following.length === 0
            ? 'You are not following anyone yet. Search for a domain, NIP-05, ENS, or npub to follow someone.'
            : `No ${effectiveFilter === 'public' ? 'on-protocol Kind 3' : 'private local'} follows yet.`}
        </div>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {visibleList.map((f) => {
            const hex = npubToHex(f.npub);
            const meta = hex ? profileCache.get(hex) : undefined;
            const { name, handle, pic } = formatFollowDisplay(f, meta);
            const isPublic = f.visibility === 'public';

            return (
              <div
                key={f.npub}
                onClick={() => onSelectProfile(f.npub, f.domain, f.nip05)}
                className="px-4 py-3 flex items-center gap-3 hover:bg-[var(--bg-hover)]/60 cursor-pointer"
              >
                <div className="w-10 h-10 rounded-full bg-[var(--bg-secondary)] border border-[var(--border)] overflow-hidden flex items-center justify-center font-bold text-xs shrink-0">
                  {pic ? (
                    <img
                      src={pic}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    name.slice(0, 1).toUpperCase()
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-sm truncate">{name}</div>
                  <div className="text-xs font-mono-tabular text-[var(--text-secondary)] truncate">
                    {handle} · {isPublic ? 'Nostr Kind 3' : 'Private local'}
                  </div>
                </div>
                <div
                  className="flex items-center gap-1.5 shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  {signer ? (
                    <button
                      type="button"
                      onClick={() =>
                        onSetVisibility(f.npub, isPublic ? 'private' : 'public')
                      }
                      title={
                        isPublic
                          ? 'Public on Nostr (Kind 3) — click to make Private local'
                          : 'Private local — click to publish on Nostr (Kind 3)'
                      }
                      className={`px-2.5 py-1.5 rounded-full border text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors ${
                        isPublic
                          ? 'border-[var(--accent)] bg-[var(--accent)]/12 text-[var(--accent)]'
                          : 'border-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text)]'
                      }`}
                    >
                      {isPublic ? (
                        <>
                          <Link2 className="w-3.5 h-3.5" />
                          Kind 3
                        </>
                      ) : (
                        <>
                          <Lock className="w-3.5 h-3.5" />
                          Private
                        </>
                      )}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled
                      title="Sign in to toggle Private / On-Nostr Kind 3"
                      className="px-2.5 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold inline-flex items-center gap-1 text-[var(--text-secondary)] opacity-60 cursor-not-allowed"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      Private
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onUnfollow(f.npub)}
                    className="px-3 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <UserMinus className="w-3.5 h-3.5" />
                    Unfollow
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
