import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  Bell,
  Globe,
  Heart,
  MessageCircle,
  Quote,
  Repeat2,
  Zap,
} from 'lucide-react';
import { decodeNip19Entity, hexToNpub, shortenNpub } from '../lib/nostr/crypto.ts';
import { eventStore } from '../lib/nostr/eventStore.ts';
import { relayPool } from '../lib/nostr/relays.ts';
import type { NostrEvent, ProfileMetadata } from '../lib/types.ts';

export interface IdentityMentionMatch {
  event: NostrEvent;
  matchType: 'nip05' | 'domain';
  matchedValue: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findIdentityMentionsInPosts(
  posts: NostrEvent[],
  opts: {
    myPubHex: string;
    domains: string[];
    nip05s: string[];
  }
): IdentityMentionMatch[] {
  const myHex = opts.myPubHex.toLowerCase();
  const cleanDomains = Array.from(
    new Set(
      opts.domains
        .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0])
        .filter((d) => d.length >= 2)
    )
  );
  const cleanNip05s = Array.from(
    new Set(
      opts.nip05s
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.includes('@') && n.length >= 4)
    )
  );

  if (!cleanDomains.length && !cleanNip05s.length) return [];

  const matches: IdentityMentionMatch[] = [];
  for (const ev of posts) {
    if (!ev?.content || ev.pubkey.toLowerCase() === myHex) continue;
    const lower = ev.content.toLowerCase();

    let hit: IdentityMentionMatch | null = null;
    for (const n05 of cleanNip05s) {
      const re = new RegExp(`(^|[^a-z0-9_.-])${escapeRegExp(n05)}($|[^a-z0-9_.-])`, 'i');
      if (re.test(lower)) {
        hit = { event: ev, matchType: 'nip05', matchedValue: n05 };
        break;
      }
    }

    if (!hit) {
      for (const dom of cleanDomains) {
        const re = new RegExp(
          `(^|[^a-z0-9_.-])${escapeRegExp(dom)}($|[^a-z0-9_.-])`,
          'i'
        );
        if (re.test(lower)) {
          hit = { event: ev, matchType: 'domain', matchedValue: dom };
          break;
        }
      }
    }

    if (hit) matches.push(hit);
  }
  return matches;
}

export function isQuoteNotificationEvent(
  ev: NostrEvent,
  myPubHex: string,
  myNoteIdSet: Set<string>
): boolean {
  if (ev.kind !== 1) return false;
  const myHex = myPubHex.toLowerCase();
  const qTag = ev.tags.find((t) => t[0] === 'q' && t[1]);
  if (qTag) {
    const qVal = qTag[1].toLowerCase();
    if (qVal === myHex || myNoteIdSet.has(qVal)) return true;
  }
  const refs = ev.content.match(/nostr:(note1[0-9a-z]+|nevent1[0-9a-z]+)/gi) || [];
  for (const r of refs) {
    const dec = decodeNip19Entity(r.replace(/^nostr:/i, ''));
    if (dec?.eventId && myNoteIdSet.has(dec.eventId.toLowerCase())) {
      return true;
    }
  }
  return false;
}

interface NotificationsViewProps {
  myPubHex: string | null;
  myDomains: string[];
  myNip05s: string[];
  privateFollowedNotes: NostrEvent[];
  myNoteIds: string[];
  profileCache: Map<string, ProfileMetadata>;
  onSelectAuthor: (id: string) => void;
  onOpenEventId: (eventId: string) => void;
  onOpenLogin: () => void;
}

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  myPubHex,
  myDomains,
  myNip05s,
  privateFollowedNotes,
  myNoteIds,
  profileCache,
  onSelectAuthor,
  onOpenEventId,
  onOpenLogin,
}) => {
  const [events, setEvents] = useState<NostrEvent[]>([]);
  const [fetchedMyNoteIds, setFetchedMyNoteIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<
    'all' | 'mentions' | 'quotes' | 'likes' | 'reposts'
  >('all');

  const myNoteIdsRef = useRef<string[]>(myNoteIds);
  myNoteIdsRef.current = myNoteIds;

  const combinedMyNoteIdSet = useMemo(
    () =>
      new Set([
        ...myNoteIds.map((id) => id.toLowerCase()),
        ...fetchedMyNoteIds.map((id) => id.toLowerCase()),
      ]),
    [fetchedMyNoteIds, myNoteIds]
  );

  useEffect(() => {
    if (!myPubHex) {
      setEvents([]);
      setFetchedMyNoteIds([]);
      return;
    }
    let active = true;
    const myHex = myPubHex.toLowerCase();

    // Seed immediately from local eventStore
    const localHits = eventStore.queryLocalSync([
      { kinds: [1, 6, 7, 9735], '#p': [myHex], limit: 80 },
      { kinds: [1], '#q': [myHex], limit: 30 },
    ]);
    if (localHits.length) {
      setEvents(
        localHits
          .filter((ev) => ev.pubkey.toLowerCase() !== myHex)
          .sort((a, b) => b.created_at - a.created_at)
      );
    }

    setLoading(true);

    const loadAll = async () => {
      try {
        // Merge initial 3 queries into a single multi-filter query to slash REQs
        const initialRes = await relayPool.queryProgressive(
          [
            { kinds: [1, 6, 7, 9735], '#p': [myHex], limit: 80 },
            { kinds: [1], '#q': [myHex], limit: 30 },
            { authors: [myHex], kinds: [1], limit: 40 },
          ],
          undefined,
          { timeoutMs: 4000, earlyCount: 0, priority: 'normal' }
        );
        if (!active) return;

        const ownNotes = initialRes.filter(
          (ev) => ev.kind === 1 && ev.pubkey.toLowerCase() === myHex
        );
        const ownIds = Array.from(
          new Set([
            ...myNoteIdsRef.current.map((id) => id.toLowerCase()),
            ...ownNotes.map((n) => n.id.toLowerCase()),
          ])
        );
        if (ownNotes.length) {
          setFetchedMyNoteIds(ownNotes.map((n) => n.id.toLowerCase()));
        }

        let noteInteractions: NostrEvent[] = [];
        if (ownIds.length > 0) {
          const sliceIds = ownIds.slice(0, 40);
          noteInteractions = await relayPool.queryProgressive(
            [
              { kinds: [1, 6, 7, 9735], '#e': sliceIds, limit: 80 },
              { kinds: [1], '#q': sliceIds, limit: 40 },
            ],
            undefined,
            { timeoutMs: 3600, earlyCount: 0, priority: 'low' }
          );
        }
        if (!active) return;

        const merged = new Map<string, NostrEvent>();
        for (const ev of [...localHits, ...initialRes, ...noteInteractions]) {
          if (ev.pubkey.toLowerCase() === myHex) continue;
          merged.set(ev.id, ev);
        }
        setEvents(
          Array.from(merged.values()).sort((a, b) => b.created_at - a.created_at)
        );
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadAll();

    const unsub = relayPool.subscribe(
      { kinds: [1, 6, 7, 9735], '#p': [myHex], since: Math.floor(Date.now() / 1000) },
      (ev) => {
        if (!active || ev.pubkey.toLowerCase() === myHex) return;
        setEvents((prev) => {
          if (prev.some((x) => x.id === ev.id)) return prev;
          return [ev, ...prev];
        });
      },
      undefined,
      { persistent: true, priority: 'low' }
    );

    return () => {
      active = false;
      unsub();
    };
  }, [myPubHex]);

  // Check private follows' posts for mentions of user's domain (HNS/ENS/DNS) or NIP-05
  const identityMentionsMap = useMemo(() => {
    const map = new Map<string, IdentityMentionMatch>();
    if (!myPubHex) return map;
    const found = findIdentityMentionsInPosts(privateFollowedNotes, {
      myPubHex,
      domains: myDomains,
      nip05s: myNip05s,
    });
    for (const item of found) {
      map.set(item.event.id, item);
    }
    return map;
  }, [myDomains, myNip05s, myPubHex, privateFollowedNotes]);

  const combinedEvents = useMemo(() => {
    const map = new Map<string, NostrEvent>();
    for (const ev of events) {
      map.set(ev.id, ev);
    }
    for (const match of identityMentionsMap.values()) {
      if (!map.has(match.event.id)) {
        map.set(match.event.id, match.event);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.created_at - a.created_at);
  }, [events, identityMentionsMap]);

  const visible = useMemo(() => {
    if (!myPubHex) return [];
    return combinedEvents.filter((ev) => {
      if (filter === 'mentions') {
        return ev.kind === 1 && !isQuoteNotificationEvent(ev, myPubHex, combinedMyNoteIdSet);
      }
      if (filter === 'quotes') {
        return isQuoteNotificationEvent(ev, myPubHex, combinedMyNoteIdSet);
      }
      if (filter === 'likes') return ev.kind === 7;
      if (filter === 'reposts') return ev.kind === 6;
      return true;
    });
  }, [combinedEvents, combinedMyNoteIdSet, filter, myPubHex]);

  if (!myPubHex) {
    return (
      <div className="p-8 text-center">
        <Bell className="w-10 h-10 text-[var(--accent)] mx-auto mb-3" />
        <h3 className="text-base font-bold">Notifications</h3>
        <p className="text-sm text-[var(--text-secondary)] mt-1 mb-4">
          Sign in to see replies, quotes, likes, reposts, and domain or NIP-05 mentions from your private follows.
        </p>
        <button
          type="button"
          onClick={onOpenLogin}
          className="px-5 py-2.5 rounded-full bg-[var(--accent)] text-white text-sm font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
        >
          Sign In
        </button>
      </div>
    );
  }

  return (
    <div>
      <div className="flex border-b border-[var(--border)] text-xs font-semibold overflow-x-auto">
        {(
          [
            ['all', 'All'],
            ['mentions', 'Mentions'],
            ['quotes', 'Quotes'],
            ['likes', 'Likes'],
            ['reposts', 'Reposts'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`flex-1 py-3 px-2 whitespace-nowrap border-b-2 transition-colors cursor-pointer ${
              filter === key
                ? 'border-[var(--accent)] text-[var(--text)]'
                : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {loading && visible.length === 0 ? (
        <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
          Checking relays &amp; private follows for activity…
        </div>
      ) : visible.length === 0 ? (
        <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
          No notifications yet.
        </div>
      ) : (
        <div className="divide-y divide-[var(--border)]">
          {visible.map((ev) => {
            const meta = profileCache.get(ev.pubkey);
            const authorNpub = hexToNpub(ev.pubkey) || ev.pubkey;
            const authorName =
              meta?.display_name || meta?.name || shortenNpub(authorNpub);
            const targetNoteId = ev.tags.find((t) => t[0] === 'e' || t[0] === 'q')?.[1];
            const idMatch = identityMentionsMap.get(ev.id);
            const isQuote = isQuoteNotificationEvent(ev, myPubHex, combinedMyNoteIdSet);
            const isReplyToMine =
              ev.kind === 1 &&
              ev.tags.some(
                (t) => t[0] === 'e' && t[1] && combinedMyNoteIdSet.has(t[1].toLowerCase())
              );

            let icon = <MessageCircle className="w-4 h-4 text-[var(--accent)]" />;
            let actionText = 'mentioned you';

            if (ev.kind === 7) {
              icon = <Heart className="w-4 h-4 text-[var(--like)]" fill="currentColor" />;
              actionText =
                ev.content && ev.content !== '+'
                  ? `reacted ${ev.content} to your post`
                  : 'liked your post';
            } else if (ev.kind === 6) {
              icon = <Repeat2 className="w-4 h-4 text-[var(--repost)]" />;
              actionText = 'reposted your post';
            } else if (ev.kind === 9735) {
              icon = <Zap className="w-4 h-4 text-[var(--zap)]" />;
              actionText = 'zapped your post';
            } else if (isQuote) {
              icon = <Quote className="w-4 h-4 text-[var(--accent)]" />;
              actionText = 'quoted your post';
            } else if (idMatch) {
              icon =
                idMatch.matchType === 'nip05' ? (
                  <AtSign className="w-4 h-4 text-[var(--success)]" />
                ) : (
                  <Globe className="w-4 h-4 text-[var(--success)]" />
                );
              actionText =
                idMatch.matchType === 'nip05'
                  ? `mentioned your NIP-05 (${idMatch.matchedValue})`
                  : `mentioned your domain (${idMatch.matchedValue})`;
            } else if (isReplyToMine || ev.tags.some((t) => t[0] === 'e')) {
              actionText = 'replied to your post';
            }

            return (
              <div
                key={ev.id}
                onClick={() => {
                  if (ev.kind === 1) onOpenEventId(ev.id);
                  else if (targetNoteId) onOpenEventId(targetNoteId);
                  else onSelectAuthor(authorNpub);
                }}
                className="p-4 flex gap-3 hover:bg-[var(--bg-hover)]/60 cursor-pointer transition-colors"
              >
                <div className="mt-0.5 shrink-0">{icon}</div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectAuthor(authorNpub);
                      }}
                      className="font-bold hover:underline cursor-pointer"
                    >
                      {authorName}
                    </button>{' '}
                    <span className="text-[var(--text-secondary)]">{actionText}</span>
                    <span className="text-[var(--text-secondary)] text-xs font-mono-tabular ml-1.5">
                      · {new Date(ev.created_at * 1000).toLocaleDateString()}
                    </span>
                  </div>
                  {ev.kind === 1 && ev.content && (
                    <p className="text-sm text-[var(--text-secondary)] mt-1 line-clamp-3">
                      {ev.content}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
