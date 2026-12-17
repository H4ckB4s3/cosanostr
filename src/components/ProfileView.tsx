import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Link2,
  Mail,
  Plus,
  QrCode,
  RefreshCw,
  Share2,
  ShieldAlert,
  ShieldCheck,
  UserMinus,
  UserPlus,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  ActiveSigner,
  hexToNpub,
  shortenNpub,
  verifyNostrEvent,
} from '../lib/nostr/crypto.ts';
import {
  buildShareableProfileUrl,
  clearDomainCache,
  isValidLightningAddress,
  resolveIdentity,
  sanitizeExternalHttpUrl,
  saveVerifiedIdentity,
} from '../lib/identity/resolver.ts';
import {
  isNativeAndroid,
  nativeApiFetch,
  nativeHaptic,
  nativeOpenExternal,
  nativeShare,
} from '../lib/native/androidBridge.ts';
import { eventStore } from '../lib/nostr/eventStore.ts';
import { relayPool } from '../lib/nostr/relays.ts';
import { checkLightningAddressRemote } from '../lib/nostr/wallet.ts';
import type {
  NostrEvent,
  ProfileMetadata,
  ResolvedIdentity,
} from '../lib/types.ts';
import { BrandIcon } from './icons/BrandIcons.tsx';
import { NostrLogo } from './icons/NostrLogo.tsx';
import { NoteCard, type NoteCounts } from './NoteCard.tsx';

export function formatLightningAddressShort(raw: string, maxChars = 13): string {
  const trimmed = String(raw || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}...`;
}

async function fetchVerifiedAuthorNotesFromServer(
  targetHex: string,
  opts: {
    limit?: number;
    until?: number;
    extraRelays?: string[];
    refresh?: boolean;
  } = {}
): Promise<NostrEvent[]> {
  try {
    const qs = new URLSearchParams({
      pubkey: targetHex,
      limit: String(opts.limit ?? 40),
    });
    if (typeof opts.until === 'number' && Number.isFinite(opts.until) && opts.until > 0) {
      qs.set('until', String(Math.floor(opts.until)));
    }
    const relayList = [
      ...(opts.extraRelays || []),
      ...relayPool.resolveWriteRelaysForAuthor(targetHex, 4),
    ].filter(Boolean);
    if (relayList.length) {
      qs.set('relays', Array.from(new Set(relayList)).slice(0, 6).join(','));
    }
    if (opts.refresh) {
      qs.set('refresh', '1');
    }
    const res = await nativeApiFetch(`/api/nostr/author-notes?${qs.toString()}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { events?: unknown[] };
    const list = Array.isArray(data?.events) ? data.events : [];
    const verified = list.filter(
      (ev): ev is NostrEvent =>
        Boolean(ev) &&
        typeof ev === 'object' &&
        (ev as NostrEvent).kind === 1 &&
        typeof (ev as NostrEvent).pubkey === 'string' &&
        (ev as NostrEvent).pubkey.toLowerCase() === targetHex &&
        verifyNostrEvent(ev)
    );
    if (verified.length) {
      eventStore.putEvents(verified, undefined, true);
    }
    return verified;
  } catch {
    return [];
  }
}

export function isReplyNote(ev: Pick<NostrEvent, 'tags'>): boolean {
  return ev.tags.some((t) => t[0] === 'e' && t[3] !== 'mention');
}

export function resolveFollowParams(
  identity: Pick<ResolvedIdentity, 'kind' | 'domain' | 'ensName' | 'nip05'>,
  meta?: Pick<ProfileMetadata, 'domain' | 'nip05'>
): { domain: string | null; nip05: string | null } {
  if (
    identity.kind === 'npub' ||
    identity.kind === 'nprofile' ||
    identity.kind === 'hex'
  ) {
    return { domain: null, nip05: null };
  }
  if (identity.kind === 'nip05') {
    return {
      domain: null,
      nip05: identity.nip05 || meta?.nip05 || null,
    };
  }
  return {
    domain: identity.domain || identity.ensName || meta?.domain || null,
    nip05: identity.nip05 || meta?.nip05 || null,
  };
}

function renderBioWithLinks(bio: string): React.ReactNode {
  const tokenRe = /(https?:\/\/[^\s<>"{}|\\^`]+)/gi;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(bio)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(bio.slice(lastIndex, match.index));
    }
    const rawToken = match[0];
    const cleanCandidate = rawToken.replace(/[),.;:!?]+$/, '');
    const safeUrl = sanitizeExternalHttpUrl(cleanCandidate);
    if (safeUrl) {
      const trailing = rawToken.slice(cleanCandidate.length);
      nodes.push(
        <a
          key={`bio-link-${match.index}`}
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (isNativeAndroid()) {
              e.preventDefault();
              nativeOpenExternal(safeUrl);
            }
          }}
          className="text-[var(--accent)] hover:underline break-all"
        >
          {cleanCandidate}
        </a>
      );
      if (trailing) nodes.push(trailing);
    } else {
      nodes.push(rawToken);
    }
    lastIndex = match.index + rawToken.length;
  }
  if (lastIndex < bio.length) {
    nodes.push(bio.slice(lastIndex));
  }
  return nodes;
}

interface ProfileViewProps {
  identity: ResolvedIdentity;
  canonicalOrigin?: string;
  signer: ActiveSigner | null;
  profileCache: Map<string, ProfileMetadata>;
  followingNpubs: Set<string>;
  publicFollowingNpubs: Set<string>;
  mutedPubkeys: Set<string>;
  countsMap: Map<string, NoteCounts>;
  autoOpenEdit?: boolean;
  onAutoOpenEditHandled?: () => void;
  onOpenComposer?: () => void;
  onFollowToggle: (npub: string, domain: string | null, nip05: string | null) => void;
  onPublicFollowToggle: (npub: string, domain: string | null, nip05: string | null) => void;
  onMuteToggle: (pubHex: string) => void;
  onOpenDm: (pubHex: string) => void;
  onOpenQr: (opts: {
    name: string;
    picture?: string;
    npub: string;
    domain?: string | null;
    nip05?: string | null;
    ensName?: string | null;
    canonicalOrigin?: string;
    txtFields?: ResolvedIdentity['txtFields'];
  }) => void;
  onSelectAuthor: (id: string) => void;
  onOpenThread: (ev: NostrEvent) => void;
  onRepost: (ev: NostrEvent) => void;
  onQuote: (ev: NostrEvent) => void;
  onLike: (ev: NostrEvent) => void;
  onZap: (ev: NostrEvent) => void;
  onToggleBookmark: (ev: NostrEvent) => void;
  onCopy: (val: string) => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
  onIdentityUpdated: (next: ResolvedIdentity) => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  identity,
  canonicalOrigin = 'https://cosanostr',
  signer,
  profileCache,
  followingNpubs,
  publicFollowingNpubs,
  mutedPubkeys,
  countsMap,
  autoOpenEdit,
  onAutoOpenEditHandled,
  onOpenComposer,
  onFollowToggle,
  onPublicFollowToggle,
  onMuteToggle,
  onOpenDm,
  onOpenQr,
  onSelectAuthor,
  onOpenThread,
  onRepost,
  onQuote,
  onLike,
  onZap,
  onToggleBookmark,
  onCopy,
  onNotify,
  onIdentityUpdated,
}) => {
  const [meta, setMeta] = useState<ProfileMetadata>(
    () => (identity.hex ? profileCache.get(identity.hex) : undefined) || {}
  );
  const [notes, setNotes] = useState<NostrEvent[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [tab, setTab] = useState<'notes' | 'replies'>('notes');
  const [editing, setEditing] = useState(false);

  // Real Nostr Kind-3 Following & Followers fetched from relays
  const [realFollowingHexes, setRealFollowingHexes] = useState<string[]>([]);
  const [realFollowerHexes, setRealFollowerHexes] = useState<string[]>([]);
  const [loadingFollowGraph, setLoadingFollowGraph] = useState(false);
  const [followGraphModal, setFollowGraphModal] = useState<'following' | 'followers' | null>(null);
  const [, setGraphMetaTick] = useState(0);

  // Edit fields
  const [editName, setEditName] = useState('');
  const [editAbout, setEditAbout] = useState('');
  const [editPicture, setEditPicture] = useState('');
  const [editBg, setEditBg] = useState('');
  const [editDomain, setEditDomain] = useState(identity.domain || '');
  const [editNip05, setEditNip05] = useState(identity.nip05 || '');
  const [editLud16, setEditLud16] = useState(identity.txtFields.ln || '');
  const [saving, setSaving] = useState(false);
  const [verifyingDomain, setVerifyingDomain] = useState(false);
  const [verifyingNip05, setVerifyingNip05] = useState(false);
  const [verifyingLn, setVerifyingLn] = useState(false);
  const [domainCheckMsg, setDomainCheckMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [nip05CheckMsg, setNip05CheckMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [lnCheckMsg, setLnCheckMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const npub = identity.npub || '';
  const hex = identity.hex || '';
  const isOwn = Boolean(signer && hex && signer.pubHex === hex);

  useEffect(() => {
    setEditDomain(identity.domain || identity.ensName || '');
    setEditNip05(identity.nip05 || '');
    setEditLud16(identity.txtFields.ln || '');
    setDomainCheckMsg(null);
    setNip05CheckMsg(null);
    setLnCheckMsg(null);
    if (!autoOpenEdit) {
      setEditing(false);
    }
  }, [identity.hex, identity.npub]); // eslint-disable-line react-hooks/exhaustive-deps

  // Automatically open Edit Profile after new account creation redirect
  useEffect(() => {
    if (autoOpenEdit && isOwn) {
      setEditName(meta.display_name || meta.name || '');
      setEditAbout(meta.about || '');
      setEditPicture(meta.picture || identity.txtFields.pfp || '');
      setEditBg(meta.banner || identity.txtFields.bg || '');
      setEditNip05(identity.nip05 || meta.nip05 || '');
      setEditDomain(identity.domain || identity.ensName || meta.domain || '');
      setEditLud16(String(meta.lud16 || identity.txtFields.ln || ''));
      setEditing(true);
      onAutoOpenEditHandled?.();
    }
  }, [
    autoOpenEdit,
    identity.domain,
    identity.ensName,
    identity.nip05,
    identity.txtFields.bg,
    identity.txtFields.ln,
    identity.txtFields.pfp,
    isOwn,
    meta.about,
    meta.banner,
    meta.display_name,
    meta.domain,
    meta.lud16,
    meta.name,
    meta.nip05,
    meta.picture,
    onAutoOpenEditHandled,
  ]);

  useEffect(() => {
    if (!identity.hex) {
      setLoadingNotes(false);
      return;
    }
    let cancelled = false;
    const targetHex = identity.hex.toLowerCase();
    setLoadingNotes(true);
    setHasMoreOlder(true);

    // Seed immediately from local persistent cache so profile opens instantaneously
    const cachedMeta = eventStore.getProfileMetaSync(targetHex);
    if (cachedMeta) {
      profileCache.set(targetHex, cachedMeta);
      setMeta(cachedMeta);
    }
    const cachedNotes = eventStore.queryLocalSync({
      authors: [targetHex],
      kinds: [1],
      limit: 40,
    });
    setNotes(cachedNotes);

    const applyMetaEvent = async (ev: NostrEvent) => {
      try {
        const parsed = JSON.parse(ev.content) as ProfileMetadata;
        profileCache.set(targetHex, parsed);
        setMeta(parsed);

        const dnsTag = ev.tags?.find(
          (t) => t[0] === 'i' && typeof t[1] === 'string' && t[1].startsWith('dns:')
        )?.[1]?.slice(4);
        const onlineDomain = (parsed.domain || dnsTag || '').trim().toLowerCase() || null;
        const onlineNip05 = (parsed.nip05 || '').trim().toLowerCase() || null;

        const targetToVerify =
          (!identity.domain && onlineDomain) ||
          (!identity.txtFields.rawRecords.length && (onlineDomain || onlineNip05))
            ? onlineDomain || onlineNip05
            : null;

        if (targetToVerify && identity.npub) {
          const verifiedRes = await resolveIdentity(targetToVerify).catch(() => null);
          if (!cancelled && verifiedRes?.npub?.toLowerCase() === identity.npub.toLowerCase()) {
            const effDomain = verifiedRes.domain || onlineDomain;
            const effNip05 = onlineNip05 || verifiedRes.nip05 || identity.nip05;
            saveVerifiedIdentity(identity.npub, {
              domain: effDomain,
              nip05: effNip05,
              ens: effDomain?.endsWith('.eth') ? effDomain : null,
            });
            onIdentityUpdated({
              ...identity,
              domain: effDomain || identity.domain,
              nip05: effNip05 || identity.nip05,
              ensName: effDomain?.endsWith('.eth') ? effDomain : identity.ensName,
              txtFields: verifiedRes.txtFields.rawRecords.length
                ? verifiedRes.txtFields
                : identity.txtFields,
              verificationStatus: verifiedRes.verificationStatus,
              verificationDetail: verifiedRes.verificationDetail,
            });
          }
        }
      } catch {
        // ignore invalid metadata JSON
      }
    };

    const applyContactEvent = (ev: NostrEvent) => {
      const pTags = ev.tags
        .filter((t) => t[0] === 'p' && typeof t[1] === 'string' && /^[0-9a-f]{64}$/i.test(t[1]))
        .map((t) => t[1].toLowerCase());
      setRealFollowingHexes(Array.from(new Set(pTags)));
    };

    let wsFoundNotes = cachedNotes.length > 0;
    let fallbackStarted = false;
    let fallbackPromise: Promise<void> | null = null;

    const triggerServerFallback = (forceBypassCache: boolean) => {
      if (fallbackStarted || cancelled) return fallbackPromise || Promise.resolve();
      fallbackStarted = true;
      fallbackPromise = fetchVerifiedAuthorNotesFromServer(targetHex, {
        limit: 40,
        extraRelays: identity.relays,
        refresh: forceBypassCache,
      }).then((serverNotes) => {
        if (cancelled || !serverNotes.length) return;
        setNotes((prev) => {
          const byId = new Map<string, NostrEvent>();
          for (const p of prev) byId.set(p.id, p);
          for (const s of serverNotes) byId.set(s.id, s);
          return Array.from(byId.values()).sort((a, b) => b.created_at - a.created_at);
        });
      });
      return fallbackPromise;
    };

    // On Retry, or if WebSocket relays haven't yielded any notes after 1.5s, assist via server fallback
    const fallbackTimer =
      refreshSeq > 0
        ? null
        : setTimeout(() => {
            if (!wsFoundNotes) {
              void triggerServerFallback(false);
            }
          }, 1500);

    if (refreshSeq > 0) {
      void triggerServerFallback(true);
    }

    // 1. Outbox-routed bundled profile + notes query (merges kind 0, 3, 10002 + kind 1)
    void relayPool
      .queryProfileBundle(targetHex, {
        identityRelays: identity.relays,
        limit: 40,
        timeoutMs: 4200,
        forceRefresh: refreshSeq > 0,
        onLocal: (local) => {
          if (cancelled) return;
          if (local.metaEvent) void applyMetaEvent(local.metaEvent);
          if (local.contactEvent) applyContactEvent(local.contactEvent);
          if (local.noteEvents.length) {
            wsFoundNotes = true;
            setNotes(local.noteEvents);
          }
        },
        onEvent: (ev) => {
          if (cancelled) return;
          if (ev.kind === 1) {
            wsFoundNotes = true;
            setNotes((prev) => {
              if (prev.some((p) => p.id === ev.id)) return prev;
              return [...prev, ev].sort((a, b) => b.created_at - a.created_at);
            });
          } else if (ev.kind === 0) {
            void applyMetaEvent(ev);
          } else if (ev.kind === 3 && ev.pubkey.toLowerCase() === targetHex) {
            applyContactEvent(ev);
          }
        },
      })
      .then(async (bundle) => {
        if (cancelled) return;
        if (bundle.metaEvent) void applyMetaEvent(bundle.metaEvent);
        if (bundle.contactEvent) applyContactEvent(bundle.contactEvent);
        if (bundle.noteEvents.length) {
          wsFoundNotes = true;
          setNotes((prev) => {
            const byId = new Map<string, NostrEvent>();
            for (const p of prev) byId.set(p.id, p);
            for (const n of bundle.noteEvents) byId.set(n.id, n);
            return Array.from(byId.values()).sort((a, b) => b.created_at - a.created_at);
          });
        } else {
          await triggerServerFallback(refreshSeq > 0);
        }
      })
      .finally(() => {
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (!cancelled) setLoadingNotes(false);
      });

    // 2. Defer heavy Kind-3 followers lookup so it never competes with notes/metadata
    setRealFollowingHexes([]);
    setRealFollowerHexes([]);
    setLoadingFollowGraph(true);

    const localFollowers = eventStore.queryLocalSync({ kinds: [3], '#p': [targetHex] });
    const computeFollowers = (evs: NostrEvent[]) => {
      const latestByFollower = new Map<string, NostrEvent>();
      for (const ev of evs) {
        const auth = ev.pubkey.toLowerCase();
        const cur = latestByFollower.get(auth);
        if (!cur || ev.created_at > cur.created_at) {
          latestByFollower.set(auth, ev);
        }
      }
      const activeFollowers: string[] = [];
      for (const [auth, ev] of latestByFollower.entries()) {
        if (auth === targetHex) continue;
        if (ev.tags.some((t) => t[0] === 'p' && t[1]?.toLowerCase() === targetHex)) {
          activeFollowers.push(auth);
        }
      }
      setRealFollowerHexes(activeFollowers);
    };
    if (localFollowers.length) computeFollowers(localFollowers);

    const followerTimer = setTimeout(() => {
      if (cancelled) return;
      void relayPool
        .queryProgressive(
          { kinds: [3], '#p': [targetHex], limit: 120 },
          undefined,
          { timeoutMs: 3200, earlyCount: 0, priority: 'low', skipStore: true }
        )
        .then((followerEvs) => {
          if (cancelled) return;
          computeFollowers([...localFollowers, ...followerEvs]);
        })
        .catch(() => {
          // ignore follow graph query error
        })
        .finally(() => {
          if (!cancelled) setLoadingFollowGraph(false);
        });
    }, 350);

    return () => {
      cancelled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      clearTimeout(followerTimer);
    };
  }, [identity.hex, profileCache, refreshSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleLoadOlderNotes = async () => {
    if (!identity.hex || loadingOlder) return;
    const oldestTs = notes.length
      ? Math.min(...notes.map((n) => n.created_at)) - 1
      : Math.floor(Date.now() / 1000);
    setLoadingOlder(true);
    try {
      const targetHex = identity.hex.toLowerCase();
      let res = await relayPool.queryOutbox({
        authors: [targetHex],
        kinds: [1],
        until: oldestTs,
        limitPerRelay: 30,
        timeoutMs: 3800,
        extraRelays: identity.relays,
      });
      const existingIds = new Set(notes.map((n) => n.id));
      let added = res.filter((ev) => !existingIds.has(ev.id));
      if (!added.length) {
        const srvOlder = await fetchVerifiedAuthorNotesFromServer(targetHex, {
          limit: 30,
          until: oldestTs,
          extraRelays: identity.relays,
        });
        added = srvOlder.filter((ev) => !existingIds.has(ev.id));
        if (srvOlder.length) res = srvOlder;
      }
      if (!added.length) {
        setHasMoreOlder(false);
      } else {
        setNotes((prev) => {
          const map = new Map<string, NostrEvent>();
          for (const p of prev) map.set(p.id, p);
          for (const a of added) map.set(a.id, a);
          return Array.from(map.values()).sort((a, b) => b.created_at - a.created_at);
        });
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  // Hydrate Kind-0 metadata for listed accounts when Following/Followers modal opens (batched)
  useEffect(() => {
    if (!followGraphModal) return;
    const list = followGraphModal === 'following' ? realFollowingHexes : realFollowerHexes;
    const missing = list.filter((h) => !profileCache.has(h)).slice(0, 60);
    if (!missing.length) return;
    let cancelled = false;
    void relayPool.hydrateAuthors(missing).then((metaMap) => {
      if (cancelled || !metaMap.size) return;
      for (const [k, v] of metaMap.entries()) {
        profileCache.set(k.toLowerCase(), v);
      }
      setGraphMetaTick((t) => t + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [followGraphModal, profileCache, realFollowerHexes, realFollowingHexes]);

  if (!identity.npub || !identity.hex) {
    return (
      <div className="p-8 text-center">
        <ShieldAlert className="w-10 h-10 text-[var(--danger)] mx-auto mb-3" />
        <h3 className="text-base font-bold">{identity.query}</h3>
        <p className="text-sm text-[var(--text-secondary)] mt-1">
          {identity.verificationDetail}
        </p>
      </div>
    );
  }

  const isFollowed = followingNpubs.has(npub.toLowerCase());
  const isPublicFollowed = publicFollowingNpubs.has(npub.toLowerCase());
  const isMuted = mutedPubkeys.has(hex);

  const effectiveDomain = identity.domain || meta.domain || null;
  const effectiveNip05 = identity.nip05 || meta.nip05 || null;
  const displayName =
    meta.display_name || meta.name || effectiveDomain || shortenNpub(npub);
  const handle = effectiveNip05
    ? effectiveNip05.toLowerCase()
    : effectiveDomain
      ? `@${effectiveDomain}`
      : `@${shortenNpub(npub)}`;

  const coverUrl =
    (editing && isOwn && editBg.trim() ? sanitizeExternalHttpUrl(editBg) : '') ||
    (meta.banner ? sanitizeExternalHttpUrl(meta.banner) : '') ||
    identity.txtFields.bg ||
    '';
  const avatarUrl =
    (editing && isOwn && editPicture.trim() ? sanitizeExternalHttpUrl(editPicture) : '') ||
    (meta.picture ? sanitizeExternalHttpUrl(meta.picture) : '') ||
    identity.txtFields.pfp ||
    '';

  const { domain: followDomain, nip05: followNip05 } = resolveFollowParams(identity, meta);
  const rootNotesCount = notes.filter((n) => !isReplyNote(n)).length;
  const repliesCount = notes.filter((n) => isReplyNote(n)).length;
  const filteredNotes = notes.filter((n) => {
    const reply = isReplyNote(n);
    return tab === 'replies' ? reply : !reply;
  });

  const applyVerifiedTxtToProfile = (
    res: ResolvedIdentity,
    opts: { domain?: string | null; nip05?: string | null }
  ) => {
    const pfpUrl = res.txtFields.pfp;
    const bgUrl = res.txtFields.bg;
    const lnVal = res.txtFields.ln;
    if (pfpUrl) setEditPicture(pfpUrl);
    if (bgUrl) setEditBg(bgUrl);
    if (lnVal) setEditLud16(lnVal);

    const nextDomain = opts.domain ?? res.domain ?? identity.domain;
    const nextNip05 = opts.nip05 ?? identity.nip05;
    const ensVal = nextDomain && nextDomain.endsWith('.eth') ? nextDomain : null;

    saveVerifiedIdentity(npub, {
      domain: nextDomain || null,
      ens: ensVal,
      nip05: nextNip05 || null,
    });

    const nextMeta = { ...meta };
    if (pfpUrl) nextMeta.picture = pfpUrl;
    if (bgUrl) nextMeta.banner = bgUrl;
    if (lnVal) nextMeta.lud16 = lnVal;
    profileCache.set(hex, nextMeta);
    setMeta(nextMeta);

    onIdentityUpdated({
      ...identity,
      domain: nextDomain || null,
      ensName: ensVal || identity.ensName || null,
      nip05: nextNip05 || null,
      txtFields: res.txtFields.rawRecords.length ? res.txtFields : identity.txtFields,
      verificationStatus: res.verificationStatus,
      verificationDetail: res.verificationDetail,
    });
  };

  // Verify Domain & fetch TXT records (pfp, bg, ln, socials, wallets)
  const handleVerifyDomain = async () => {
    const d = editDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0];
    if (!d) {
      setDomainCheckMsg({ ok: false, text: 'Enter a domain name first' });
      return;
    }
    setVerifyingDomain(true);
    setDomainCheckMsg({ ok: true, text: 'Checking DNS / HNS TXT records…' });
    try {
      clearDomainCache(d);
      const res = await resolveIdentity(d);
      if (res.npub && res.npub.toLowerCase() === npub.toLowerCase()) {
        applyVerifiedTxtToProfile(res, { domain: d });
        const extras: string[] = [];
        if (res.txtFields.pfp) extras.push('avatar');
        if (res.txtFields.bg) extras.push('banner');
        if (res.txtFields.ln) extras.push('lightning');
        if (res.txtFields.socials.length) extras.push(`${res.txtFields.socials.length} socials`);
        if (res.txtFields.wallets.length) extras.push(`${res.txtFields.wallets.length} wallets`);
        setDomainCheckMsg({
          ok: true,
          text: extras.length
            ? `Verified ${d} — imported ${extras.join(', ')}`
            : `Verified — matches ${d}`,
        });
      } else {
        setDomainCheckMsg({
          ok: false,
          text: res.npub ? 'Domain resolves to a different npub' : 'No matching Nostr TXT record',
        });
      }
    } finally {
      setVerifyingDomain(false);
    }
  };

  // Verify NIP-05 (checks .well-known/nostr.json HTTPS/HTTP and TXT records on domain)
  const handleVerifyNip05 = async () => {
    const raw = editNip05.trim().toLowerCase();
    if (!raw.includes('@')) {
      setNip05CheckMsg({ ok: false, text: 'Enter user@domain format' });
      return;
    }
    const nipDomain = raw.split('@').pop() || '';
    setVerifyingNip05(true);
    setNip05CheckMsg({ ok: true, text: 'Verifying NIP-05…' });
    try {
      clearDomainCache(raw);
      clearDomainCache(nipDomain);
      const res = await resolveIdentity(raw);
      if (res.npub && res.npub.toLowerCase() === npub.toLowerCase()) {
        const useDomainFromTxt =
          editDomain.trim()
            ? undefined
            : res.verificationStatus === 'verified_dns_txt'
              ? res.domain || nipDomain
              : null;
        applyVerifiedTxtToProfile(res, {
          nip05: raw,
          domain: useDomainFromTxt,
        });
        if (!editDomain.trim() && res.verificationStatus === 'verified_dns_txt' && (res.domain || nipDomain)) {
          setEditDomain(res.domain || nipDomain);
        }
        const extras: string[] = [];
        if (res.txtFields.pfp) extras.push('avatar');
        if (res.txtFields.bg) extras.push('banner');
        if (res.txtFields.ln) extras.push('lightning');
        if (res.txtFields.socials.length) extras.push(`${res.txtFields.socials.length} socials`);
        if (res.txtFields.wallets.length) extras.push(`${res.txtFields.wallets.length} wallets`);
        setNip05CheckMsg({
          ok: true,
          text: extras.length
            ? `Verified ${raw} — loaded ${extras.join(', ')}`
            : `Verified ${raw}`,
        });
      } else {
        setNip05CheckMsg({
          ok: false,
          text: res.npub
            ? 'NIP-05 resolves to a different npub'
            : 'Could not verify NIP-05',
        });
      }
    } finally {
      setVerifyingNip05(false);
    }
  };

  // Validate Lightning Address (format + live LNURL-pay endpoint)
  const handleVerifyLightning = async () => {
    const raw = editLud16.trim();
    if (!raw) {
      setLnCheckMsg({ ok: false, text: 'Enter a Lightning address first' });
      return;
    }
    if (!isValidLightningAddress(raw)) {
      setLnCheckMsg({ ok: false, text: 'Invalid Lightning address format (expected user@domain)' });
      return;
    }
    setVerifyingLn(true);
    setLnCheckMsg({ ok: true, text: 'Checking Lightning wallet LNURL-pay endpoint…' });
    try {
      const check = await checkLightningAddressRemote(raw);
      if (check.valid) {
        const minSats = check.minSendable ? Math.ceil(check.minSendable / 1000) : 1;
        setLnCheckMsg({
          ok: true,
          text: check.allowsNostr
            ? `Valid Lightning wallet (NIP-57 zaps supported, min ${minSats} sats)`
            : `Valid LNURL-pay wallet (min ${minSats} sats)`,
        });
      } else {
        setLnCheckMsg({
          ok: false,
          text: check.error || 'Could not reach Lightning wallet endpoint',
        });
      }
    } finally {
      setVerifyingLn(false);
    }
  };

  const handleSaveProfile = async () => {
    if (!signer || signer.pubHex !== hex) return;
    const cleanLud16Input = editLud16.trim();
    if (cleanLud16Input && !isValidLightningAddress(cleanLud16Input)) {
      onNotify('error', 'Enter a valid Lightning address (e.g. name@wallet.com)');
      return;
    }

    setSaving(true);
    try {
      const cleanDomain = editDomain
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .split('/')[0];
      const cleanNip05 = editNip05.trim().toLowerCase();

      let domainVerified = false;
      let nip05Verified = false;
      let resolvedTxt = identity.txtFields;
      let nextPictureInput = editPicture.trim();
      let nextBgInput = editBg.trim();
      let nextLud16Input = cleanLud16Input;

      if (cleanDomain) {
        clearDomainCache(cleanDomain);
        const res = await resolveIdentity(cleanDomain).catch(() => null);
        if (res?.npub && res.npub.toLowerCase() === npub.toLowerCase()) {
          domainVerified = true;
          if (res.txtFields.rawRecords.length) resolvedTxt = res.txtFields;
          if (res.txtFields.pfp) {
            nextPictureInput = res.txtFields.pfp;
            setEditPicture(res.txtFields.pfp);
          }
          if (res.txtFields.bg) {
            nextBgInput = res.txtFields.bg;
            setEditBg(res.txtFields.bg);
          }
          if (res.txtFields.ln && !nextLud16Input) {
            nextLud16Input = res.txtFields.ln;
            setEditLud16(res.txtFields.ln);
          }
        }
      }
      if (cleanNip05) {
        clearDomainCache(cleanNip05);
        const res = await resolveIdentity(cleanNip05).catch(() => null);
        if (res?.npub && res.npub.toLowerCase() === npub.toLowerCase()) {
          nip05Verified = res.verificationStatus === 'verified_nip05';
          if (res.verificationStatus === 'verified_dns_txt') domainVerified = true;
          if (res.txtFields.rawRecords.length && !resolvedTxt.rawRecords.length) {
            resolvedTxt = res.txtFields;
          }
          if (res.txtFields.pfp && !nextPictureInput) {
            nextPictureInput = res.txtFields.pfp;
            setEditPicture(res.txtFields.pfp);
          }
          if (res.txtFields.bg && !nextBgInput) {
            nextBgInput = res.txtFields.bg;
            setEditBg(res.txtFields.bg);
          }
          if (res.txtFields.ln && !nextLud16Input) {
            nextLud16Input = res.txtFields.ln;
            setEditLud16(res.txtFields.ln);
          }
        }
      }

      const ensVal = cleanDomain.endsWith('.eth') ? cleanDomain : null;
      saveVerifiedIdentity(npub, {
        domain: cleanDomain || null,
        ens: ensVal,
        nip05: cleanNip05 || null,
      });

      const finalPicture = nextPictureInput ? sanitizeExternalHttpUrl(nextPictureInput) : '';
      const finalBg = nextBgInput ? sanitizeExternalHttpUrl(nextBgInput) : '';

      const nextMeta: ProfileMetadata = {
        ...meta,
        name: editName.trim(),
        display_name: editName.trim(),
        about: editAbout.trim(),
        picture: finalPicture,
      };
      if (finalBg) {
        nextMeta.banner = finalBg;
      } else {
        delete nextMeta.banner;
      }
      if (cleanNip05) {
        nextMeta.nip05 = cleanNip05;
      } else {
        delete nextMeta.nip05;
      }
      if (nextLud16Input) {
        nextMeta.lud16 = nextLud16Input;
      } else {
        delete nextMeta.lud16;
      }
      if (cleanDomain) {
        nextMeta.domain = cleanDomain;
        if (!nextMeta.website) {
          nextMeta.website = `https://${cleanDomain}`;
        }
      } else {
        delete nextMeta.domain;
      }

      // Publish verified domain via NIP-39 `i` tag alongside Kind 0 JSON so it persists online across devices
      const kind0Tags: string[][] = [];
      if (cleanDomain) {
        kind0Tags.push(['i', `dns:${cleanDomain}`, '']);
      }

      const signed = await signer.signEvent({
        kind: 0,
        created_at: Math.floor(Date.now() / 1000),
        tags: kind0Tags,
        content: JSON.stringify(nextMeta),
      });
      const result = await relayPool.publish(signed);
      profileCache.set(hex, nextMeta);
      setMeta(nextMeta);
      onIdentityUpdated({
        ...identity,
        domain: cleanDomain || null,
        ensName: ensVal,
        nip05: cleanNip05 || null,
        txtFields: resolvedTxt,
        verificationStatus: nip05Verified
          ? 'verified_nip05'
          : domainVerified
            ? cleanDomain.endsWith('.eth')
              ? 'verified_ens_txt'
              : 'verified_dns_txt'
            : identity.verificationStatus,
      });
      setEditing(false);
      onNotify(
        'success',
        `Profile saved & published online to ${result.acceptedRelays.length} relay(s)`
      );
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  const isVerifiedBadge =
    identity.verificationStatus === 'verified_nip05' ||
    identity.verificationStatus === 'verified_dns_txt' ||
    identity.verificationStatus === 'verified_ens_txt';

  return (
    <div className="relative">
      {/* Cover banner */}
      <div
        className="h-44 bg-gradient-to-br from-[#1d9bf0] to-[#6366f1] bg-cover bg-center"
        style={coverUrl ? { backgroundImage: `url("${coverUrl}")` } : undefined}
      />

      <div className="px-4 pb-4 border-b border-[var(--border)]">
        {/* Avatar overlaps cover banner; action buttons stay cleanly below the banner */}
        <div className="flex items-start justify-between mb-3 gap-3">
          <div className="-mt-14 w-28 h-28 rounded-full border-4 border-[var(--bg)] bg-[var(--bg-secondary)] overflow-hidden flex items-center justify-center text-3xl font-bold shrink-0">
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <NostrLogo className="w-16 h-14 text-[var(--text)]" />
            )}
          </div>

          <div className="pt-2.5 flex items-center gap-2 flex-wrap justify-end">
            <button
              type="button"
              onClick={() => {
                nativeHaptic();
                const webShareUrl = buildShareableProfileUrl(
                  {
                    kind: identity.kind,
                    domain: effectiveDomain,
                    ensName: identity.ensName,
                    nip05: effectiveNip05,
                    npub,
                  },
                  canonicalOrigin
                );
                const target =
                  webShareUrl || effectiveDomain || effectiveNip05 || `nostr:${npub}`;
                void nativeShare(`${displayName} on Cosa Nostr`, target).then((shared) => {
                  if (!shared) onCopy(target);
                });
              }}
              className="p-2.5 rounded-full border border-[var(--border)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title="Share Profile Link"
              aria-label="Share Profile"
            >
              <Share2 className="w-4 h-4" />
            </button>

            {isOwn ? (
              <button
                type="button"
                onClick={() => {
                  setEditName(meta.display_name || meta.name || '');
                  setEditAbout(meta.about || '');
                  setEditPicture(meta.picture || identity.txtFields.pfp || '');
                  setEditBg(meta.banner || identity.txtFields.bg || '');
                  setEditNip05(effectiveNip05 || '');
                  setEditDomain(effectiveDomain || identity.ensName || '');
                  setEditLud16(String(meta.lud16 || identity.txtFields.ln || ''));
                  setDomainCheckMsg(null);
                  setNip05CheckMsg(null);
                  setLnCheckMsg(null);
                  setEditing((v) => !v);
                }}
                className="px-4 py-2 rounded-full border border-[var(--border)] text-sm font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                {editing ? 'Close Editor' : 'Edit Profile'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onMuteToggle(hex)}
                  className={`p-2.5 rounded-full border cursor-pointer ${
                    isMuted
                      ? 'border-[var(--danger)] text-[var(--danger)]'
                      : 'border-[var(--border)] hover:bg-[var(--bg-hover)]'
                  }`}
                  title={isMuted ? 'Unmute user' : 'Mute user'}
                >
                  <VolumeX className="w-4 h-4" />
                </button>
                {signer && (
                  <button
                    type="button"
                    onClick={() =>
                      onPublicFollowToggle(npub, followDomain, followNip05)
                    }
                    className={`p-2.5 rounded-full border cursor-pointer transition-colors ${
                      isPublicFollowed
                        ? 'bg-[var(--accent)] border-[var(--accent)] text-white'
                        : 'border-[var(--border)] text-[var(--text)] hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]'
                    }`}
                    title={
                      isPublicFollowed
                        ? 'Following publicly on Nostr (Kind 3) — click to unfollow on-protocol'
                        : 'Follow publicly on Nostr protocol (Kind 3)'
                    }
                    aria-label="Follow publicly on Nostr protocol"
                  >
                    <Link2 className="w-4 h-4" />
                  </button>
                )}
                {/* Private Message icon directly to the left of Follow / Following */}
                <button
                  type="button"
                  onClick={() => onOpenDm(hex)}
                  className="p-2.5 rounded-full border border-[var(--border)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  title="Send Encrypted DM"
                  aria-label="Send Encrypted DM"
                >
                  <Mail className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onFollowToggle(npub, followDomain, followNip05)
                  }
                  title={
                    isFollowed
                      ? 'Following locally (private) — click to unfollow'
                      : 'Private local follow (stored only on this device)'
                  }
                  className={`px-5 py-2 rounded-full text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    isFollowed
                      ? 'border border-[var(--border)] text-[var(--text)] hover:bg-[var(--bg-hover)]'
                      : 'bg-[var(--accent)] text-white hover:bg-[var(--accent-hover)]'
                  }`}
                >
                  {isFollowed ? (
                    <>
                      <UserMinus className="w-4 h-4" />
                      Following
                    </>
                  ) : (
                    <>
                      <UserPlus className="w-4 h-4" />
                      Follow
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <h1 className="text-xl font-extrabold text-[var(--text)]">{displayName}</h1>
          {isVerifiedBadge && (
            <span
              className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--success)]"
              title={identity.verificationDetail}
            >
              <ShieldCheck className="w-4 h-4" />
              {identity.verificationStatus === 'verified_nip05'
                ? 'NIP-05 Verified'
                : identity.verificationStatus === 'verified_ens_txt'
                  ? 'ENS Verified'
                  : 'DNS/HNS Verified'}
            </span>
          )}
        </div>

        <div className="text-sm text-[var(--text-secondary)] font-mono-tabular mt-0.5 break-all">
          {handle}
          {identity.ensName && !handle.includes(identity.ensName)
            ? ` · ${identity.ensName}`
            : ''}
        </div>

        <div className="flex items-center gap-2 mt-2.5 min-w-0">
          <button
            type="button"
            onClick={() => onCopy(npub)}
            className="flex-1 min-w-0 text-left px-3 py-1.5 rounded-lg bg-[var(--bg-secondary)] border border-[var(--border)] font-mono-tabular text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] flex items-center justify-between gap-2 cursor-pointer"
            title={npub}
          >
            <span className="truncate">{shortenNpub(npub)}</span>
            <Copy className="w-3.5 h-3.5 shrink-0" />
          </button>
          <button
            type="button"
            onClick={() =>
              onOpenQr({
                name: displayName,
                picture: avatarUrl || meta.picture,
                npub,
                domain: effectiveDomain,
                nip05: effectiveNip05,
                ensName: identity.ensName,
                canonicalOrigin,
                txtFields: identity.txtFields,
              })
            }
            className="p-2 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] hover:border-[var(--accent)] text-[var(--text)] cursor-pointer shrink-0"
            title="Show Profile & Wallet QR Codes"
          >
            <QrCode className="w-4 h-4" />
          </button>
        </div>

        {meta.about && (
          <p className="text-sm leading-relaxed mt-3 whitespace-pre-wrap break-words text-[var(--text)]">
            {renderBioWithLinks(String(meta.about))}
          </p>
        )}

        {(meta.lud16 || identity.txtFields.ln) && (
          <div className="mt-2.5 flex items-center gap-2 flex-wrap max-w-full min-w-0">
            <button
              type="button"
              onClick={() => {
                const lnTarget = String(meta.lud16 || identity.txtFields.ln || '');
                if (lnTarget) {
                  onZap({
                    id: '',
                    pubkey: hex,
                    created_at: Math.floor(Date.now() / 1000),
                    kind: 0,
                    tags: [],
                    content: '',
                    sig: '',
                  });
                }
              }}
              className="max-w-full min-w-0 px-3 py-1 rounded-full border border-amber-500/40 bg-amber-500/10 text-[var(--zap)] text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-amber-500/20 cursor-pointer overflow-hidden"
              title={`Send Lightning Zap (${String(meta.lud16 || identity.txtFields.ln)})`}
            >
              <Zap className="w-3.5 h-3.5 shrink-0" />
              <span className="font-mono-tabular truncate">
                {formatLightningAddressShort(String(meta.lud16 || identity.txtFields.ln), 13)}
              </span>
            </button>
          </div>
        )}

        {/* Real Nostr Kind-3 Following & Followers Stats */}
        <div className="mt-3 flex items-center gap-4 text-xs">
          <button
            type="button"
            onClick={() => setFollowGraphModal('following')}
            className="hover:underline cursor-pointer inline-flex items-center gap-1"
          >
            <span className="font-bold font-mono-tabular text-[var(--text)]">
              {loadingFollowGraph && realFollowingHexes.length === 0 ? '…' : realFollowingHexes.length}
            </span>
            <span className="text-[var(--text-secondary)]">Following</span>
          </button>
          <span className="text-[var(--text-secondary)]">·</span>
          <button
            type="button"
            onClick={() => setFollowGraphModal('followers')}
            className="hover:underline cursor-pointer inline-flex items-center gap-1"
          >
            <span className="font-bold font-mono-tabular text-[var(--text)]">
              {loadingFollowGraph && realFollowerHexes.length === 0 ? '…' : realFollowerHexes.length}
            </span>
            <span className="text-[var(--text-secondary)]">Followers</span>
          </button>
          {isPublicFollowed && (
            <>
              <span className="text-[var(--text-secondary)]">·</span>
              <span className="inline-flex items-center gap-1 text-[var(--accent)] font-semibold">
                <Link2 className="w-3 h-3" />
                On-Nostr Follow
              </span>
            </>
          )}
        </div>

        {/* Socials, Communications & Wallets from HNS / DNS / ENS TXT records */}
        {(identity.txtFields.socials.length > 0 ||
          identity.txtFields.wallets.length > 0) && (
          <div className="mt-4 space-y-2.5">
            {identity.txtFields.socials.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-[var(--text-secondary)] min-w-[54px]">
                  Socials
                </span>
                {identity.txtFields.socials.map((s) => (
                  <a
                    key={s.key}
                    href={s.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`${s.label}: ${s.value}`}
                    className="w-8 h-8 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--accent)] hover:text-white hover:border-[var(--accent)] text-[var(--text)] flex items-center justify-center transition-colors"
                  >
                    <BrandIcon name={s.key} size={15} />
                  </a>
                ))}
              </div>
            )}

            {identity.txtFields.wallets.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-[var(--text-secondary)] min-w-[54px]">
                  Wallets
                </span>
                {identity.txtFields.wallets.map((w) => (
                  <button
                    key={w.key}
                    type="button"
                    onClick={() => onCopy(w.value)}
                    title={`${w.label}: ${w.value} (click to copy)`}
                    className="w-8 h-8 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] hover:bg-[var(--accent)] hover:text-white hover:border-[var(--accent)] text-[var(--text)] flex items-center justify-center transition-colors cursor-pointer"
                  >
                    <BrandIcon name={w.key} size={15} />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Inline Edit Profile Form */}
        {editing && isOwn && (
          <div className="mt-4 p-4 rounded-2xl border border-[var(--border)] bg-[var(--bg-secondary)] space-y-2.5">
            <h3 className="text-sm font-bold">Edit Profile (Kind 0)</h3>
            <input
              type="text"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              placeholder="Display name"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
            />
            <textarea
              rows={3}
              value={editAbout}
              onChange={(e) => setEditAbout(e.target.value)}
              placeholder="Bio"
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
            />
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-[var(--text-secondary)]">
                Avatar image URL (auto-filled from TXT pfp: / pfp=)
              </label>
              <input
                type="text"
                value={editPicture}
                onChange={(e) => setEditPicture(e.target.value)}
                placeholder="https://…/avatar.png"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-[var(--text-secondary)]">
                Profile background image URL (auto-filled from TXT bg: / bg=)
              </label>
              <input
                type="text"
                value={editBg}
                onChange={(e) => setEditBg(e.target.value)}
                placeholder="https://…/banner.jpg"
                className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-[var(--text-secondary)]">
                HNS / DNS / ENS Domain (saved online via Kind 0 + NIP-39 &amp; TXT import)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={editDomain}
                  onChange={(e) => setEditDomain(e.target.value)}
                  placeholder="alice.hns, example.com, or alice.eth"
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
                />
                <button
                  type="button"
                  disabled={verifyingDomain}
                  onClick={() => void handleVerifyDomain()}
                  className="px-3.5 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {verifyingDomain ? 'Checking…' : 'Verify'}
                </button>
              </div>
              {domainCheckMsg && (
                <div
                  className={`text-xs flex items-center gap-1 pt-0.5 ${
                    domainCheckMsg.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{domainCheckMsg.text}</span>
                </div>
              )}
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-[var(--text-secondary)]">
                NIP-05 (saved online in Kind 0)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={editNip05}
                  onChange={(e) => setEditNip05(e.target.value)}
                  placeholder="alice@domain.com"
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm"
                />
                <button
                  type="button"
                  disabled={verifyingNip05}
                  onClick={() => void handleVerifyNip05()}
                  className="px-3.5 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {verifyingNip05 ? 'Checking…' : 'Verify'}
                </button>
              </div>
              {nip05CheckMsg && (
                <div
                  className={`text-xs flex items-center gap-1 pt-0.5 ${
                    nip05CheckMsg.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{nip05CheckMsg.text}</span>
                </div>
              )}
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-[var(--text-secondary)]">
                Lightning Address (lud16 — auto-filled from TXT ln: / ln=)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={editLud16}
                  onChange={(e) => {
                    setEditLud16(e.target.value);
                    setLnCheckMsg(null);
                  }}
                  placeholder="alice@getalby.com"
                  className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-sm font-mono-tabular"
                />
                <button
                  type="button"
                  disabled={verifyingLn}
                  onClick={() => void handleVerifyLightning()}
                  className="px-3.5 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {verifyingLn ? 'Checking…' : 'Check Wallet'}
                </button>
              </div>
              {lnCheckMsg && (
                <div
                  className={`text-xs flex items-center gap-1 pt-0.5 ${
                    lnCheckMsg.ok ? 'text-[var(--success)]' : 'text-[var(--danger)]'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{lnCheckMsg.text}</span>
                </div>
              )}
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveProfile()}
                className="px-5 py-2 rounded-full bg-[var(--accent)] text-white text-xs font-bold hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                {saving ? 'Verifying & Publishing…' : 'Save & Publish'}
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="px-4 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Tabs: Notes / Replies + Refresh */}
      <div className="flex items-center border-b border-[var(--border)] text-sm font-semibold">
        {(
          [
            ['notes', rootNotesCount > 0 ? `Notes (${rootNotesCount})` : 'Notes'],
            ['replies', repliesCount > 0 ? `Replies (${repliesCount})` : 'Replies'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`flex-1 py-3 text-center border-b-2 transition-colors cursor-pointer ${
              tab === id
                ? 'border-[var(--accent)] text-[var(--text)]'
                : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setRefreshSeq((s) => s + 1)}
          disabled={loadingNotes}
          title="Refresh notes from outbox relays"
          aria-label="Refresh notes"
          className="px-3.5 py-3 text-[var(--text-secondary)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${loadingNotes ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {loadingNotes && filteredNotes.length === 0 ? (
        <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
          Querying author&apos;s outbox relays…
        </div>
      ) : filteredNotes.length === 0 ? (
        <div className="py-10 text-center space-y-2">
          <p className="text-xs text-[var(--text-secondary)]">
            {tab === 'notes' && repliesCount > 0
              ? `No standalone notes yet — this profile has ${repliesCount} replies.`
              : `No ${tab} found yet for this profile.`}
          </p>
          <div className="flex items-center justify-center gap-2">
            {tab === 'notes' && repliesCount > 0 && (
              <button
                type="button"
                onClick={() => setTab('replies')}
                className="px-4 py-1.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
              >
                View {repliesCount} replies
              </button>
            )}
            <button
              type="button"
              onClick={() => setRefreshSeq((s) => s + 1)}
              className="px-4 py-1.5 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              Retry Outbox Relays
            </button>
          </div>
        </div>
      ) : (
        <>
          {filteredNotes.map((ev) => (
            <NoteCard
              key={ev.id}
              event={ev}
              authorMeta={meta}
              counts={countsMap.get(ev.id)}
              onSelectAuthor={onSelectAuthor}
              onOpenThread={onOpenThread}
              onReply={onOpenThread}
              onRepost={onRepost}
              onQuote={onQuote}
              onLike={onLike}
              onZap={onZap}
              onToggleBookmark={onToggleBookmark}
            />
          ))}
          {hasMoreOlder && (
            <div className="py-5 text-center border-t border-[var(--border)]">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={() => void handleLoadOlderNotes()}
                className="px-5 py-2 rounded-full border border-[var(--border)] text-xs font-semibold hover:bg-[var(--bg-hover)] disabled:opacity-50 cursor-pointer"
              >
                {loadingOlder ? 'Loading older notes…' : 'Load older notes'}
              </button>
            </div>
          )}
        </>
      )}

      {/* Twitter-style bottom-right New Post (+) FAB */}
      {onOpenComposer && (
        <button
          type="button"
          onClick={() => {
            nativeHaptic();
            onOpenComposer();
          }}
          aria-label="Write a post"
          title="Write a post"
          className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-6 right-5 z-30 w-14 h-14 rounded-full bg-[var(--accent)] text-white shadow-lg hover:bg-[var(--accent-hover)] active:scale-95 transition-transform flex items-center justify-center cursor-pointer"
        >
          <Plus className="w-6 h-6" />
        </button>
      )}

      {/* Real Following / Followers List Modal */}
      {followGraphModal && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setFollowGraphModal(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--bg)] flex flex-col max-h-[88dvh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
              <div className="flex items-center gap-2 font-bold text-sm">
                <Link2 className="w-4 h-4 text-[var(--accent)]" />
                {followGraphModal === 'following'
                  ? `Following (${realFollowingHexes.length})`
                  : `Followers (${realFollowerHexes.length})`}
              </div>
              <button
                type="button"
                onClick={() => setFollowGraphModal(null)}
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                aria-label="Close list"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto divide-y divide-[var(--border)]">
              {(() => {
                const list =
                  followGraphModal === 'following'
                    ? realFollowingHexes
                    : realFollowerHexes;
                if (list.length === 0) {
                  return (
                    <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                      {loadingFollowGraph
                        ? 'Querying Kind-3 contact lists from relays…'
                        : `No public Kind-3 ${followGraphModal} found on connected relays.`}
                    </div>
                  );
                }
                return list.slice(0, 120).map((pubHex) => {
                  const pm = profileCache.get(pubHex);
                  const pubNpub = hexToNpub(pubHex) || pubHex;
                  const pName =
                    pm?.display_name || pm?.name || shortenNpub(pubNpub);
                  const pAvatar = pm?.picture
                    ? sanitizeExternalHttpUrl(pm.picture)
                    : '';
                  return (
                    <button
                      key={pubHex}
                      type="button"
                      onClick={() => {
                        setFollowGraphModal(null);
                        onSelectAuthor(pubNpub);
                      }}
                      className="w-full px-4 py-3 flex items-center gap-3 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                    >
                      <div className="w-9 h-9 rounded-full bg-[var(--bg-secondary)] border border-[var(--border)] overflow-hidden flex items-center justify-center shrink-0">
                        {pAvatar ? (
                          <img
                            src={pAvatar}
                            alt=""
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <NostrLogo className="w-5 h-5 text-[var(--text)]" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-bold text-[var(--text)] truncate">
                          {pName}
                        </div>
                        <div className="text-xs font-mono-tabular text-[var(--text-secondary)] truncate">
                          {pm?.nip05 ? pm.nip05 : shortenNpub(pubNpub)}
                        </div>
                      </div>
                    </button>
                  );
                });
              })()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
