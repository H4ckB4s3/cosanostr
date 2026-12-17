import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Ban,
  CheckSquare,
  Lock,
  Mail,
  Plus,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  ActiveSigner,
  hexToNpub,
  shortenNpub,
} from '../lib/nostr/crypto.ts';
import { resolveIdentity, sanitizeExternalHttpUrl } from '../lib/identity/resolver.ts';
import { nativeHaptic } from '../lib/native/androidBridge.ts';
import {
  clearDeletedDmThread,
  isPeerAllowedForDm,
  loadDeletedDmThreads,
  markDmThreadsDeleted,
  normalizeDmRuleEntry,
  resolveDmPolicyEntries,
} from '../lib/nostr/dmPolicy.ts';
import { eventStore } from '../lib/nostr/eventStore.ts';
import { relayPool } from '../lib/nostr/relays.ts';
import type {
  DirectMessageItem,
  DmPolicy,
  NostrEvent,
  ProfileMetadata,
} from '../lib/types.ts';

interface MessagesViewProps {
  signer: ActiveSigner | null;
  profileCache: Map<string, ProfileMetadata>;
  initialPeerHex?: string | null;
  dmPolicy: DmPolicy;
  onUpdateDmPolicy: (next: DmPolicy) => void;
  onOpenLogin: () => void;
  onNotify: (type: 'success' | 'error' | 'info', text: string) => void;
}

export function mergeDirectMessage(
  prev: DirectMessageItem[],
  item: DirectMessageItem
): DirectMessageItem[] {
  if (prev.some((m) => m.id === item.id)) {
    return prev;
  }
  // Guard against duplicate echo when timestamp/id differs slightly across relays
  const nearDup = prev.some(
    (m) =>
      m.senderPubHex === item.senderPubHex &&
      m.recipientPubHex === item.recipientPubHex &&
      m.protocol === item.protocol &&
      m.content === item.content &&
      Math.abs(m.created_at - item.created_at) <= 5
  );
  if (nearDup) return prev;
  return [...prev, item];
}

export const MessagesView: React.FC<MessagesViewProps> = ({
  signer,
  profileCache,
  initialPeerHex,
  dmPolicy,
  onUpdateDmPolicy,
  onOpenLogin,
  onNotify,
}) => {
  const [messages, setMessages] = useState<DirectMessageItem[]>([]);
  const [activePeer, setActivePeer] = useState<string | null>(initialPeerHex || null);
  const [newPeerInput, setNewPeerInput] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [resolvingPeer, setResolvingPeer] = useState(false);
  const [protocol, setProtocol] = useState<'nip17' | 'nip04'>('nip17');
  const [, setMetaTick] = useState(0);
  const fetchedPeersRef = useRef<Set<string>>(new Set());

  // Conversation deletion & multi-select (>= 1.5s hold) + right-swipe confirmation
  const [deletedThreads, setDeletedThreads] = useState<Record<string, number>>(() =>
    loadDeletedDmThreads()
  );
  const [swipeConfirmPeer, setSwipeConfirmPeer] = useState<string | null>(null);
  const [swipeDrag, setSwipeDrag] = useState<{ peer: string; offset: number } | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedPeers, setSelectedPeers] = useState<Set<string>>(new Set());

  const rowGestureRef = useRef<{
    peer: string;
    startX: number;
    startY: number;
    timer: ReturnType<typeof setTimeout> | null;
    triggeredHold: boolean;
    swiped: boolean;
  } | null>(null);
  const suppressRowClickRef = useRef(false);

  // Hold user header inside conversation to block / unblock
  const [peerActionMenuOpen, setPeerActionMenuOpen] = useState(false);
  const peerHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [resolvedRuleMap, setResolvedRuleMap] = useState<Record<string, string>>({});

  useEffect(() => {
    if (initialPeerHex) setActivePeer(initialPeerHex.toLowerCase());
  }, [initialPeerHex]);

  useEffect(() => {
    setPeerActionMenuOpen(false);
  }, [activePeer]);

  // Resolve any domain / nip05 rules in DM block/whitelist
  useEffect(() => {
    const entries = [...dmPolicy.blocked, ...dmPolicy.whitelist];
    if (!entries.length) {
      setResolvedRuleMap({});
      return;
    }
    let cancelled = false;
    void resolveDmPolicyEntries(entries).then((map) => {
      if (!cancelled) setResolvedRuleMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [dmPolicy]);

  useEffect(() => {
    if (!signer) {
      setMessages([]);
      return;
    }
    let active = true;

    const processEvent = async (ev: NostrEvent) => {
      if (ev.kind === 1059) {
        const rumor = await signer.unwrapGiftWrap(ev);
        if (!rumor || !active) return;
        const recipientTag = rumor.tags.find((t) => t[0] === 'p')?.[1]?.toLowerCase();
        const item: DirectMessageItem = {
          id: rumor.id || ev.id,
          senderPubHex: rumor.pubkey,
          recipientPubHex: recipientTag || signer.pubHex,
          content: rumor.content,
          created_at: rumor.created_at,
          protocol: 'nip17',
        };
        setMessages((prev) => mergeDirectMessage(prev, item));
      } else if (ev.kind === 4) {
        const isIncoming = ev.pubkey.toLowerCase() !== signer.pubHex;
        const peerHex = isIncoming
          ? ev.pubkey.toLowerCase()
          : ev.tags.find((t) => t[0] === 'p')?.[1]?.toLowerCase() || '';
        if (!peerHex) return;
        try {
          const plain = await signer.nip04Decrypt(peerHex, ev.content);
          if (!active) return;
          const item: DirectMessageItem = {
            id: ev.id,
            senderPubHex: ev.pubkey.toLowerCase(),
            recipientPubHex: isIncoming ? signer.pubHex : peerHex,
            content: plain,
            created_at: ev.created_at,
            protocol: 'nip04',
          };
          setMessages((prev) => mergeDirectMessage(prev, item));
        } catch {
          // ignore events encrypted for other keys or malformed ciphertexts
        }
      }
    };

    // Seed cached encrypted DM events from local store immediately
    const localDms = eventStore.queryLocalSync([
      { kinds: [1059], '#p': [signer.pubHex], limit: 60 },
      { kinds: [4], '#p': [signer.pubHex], limit: 40 },
      { kinds: [4], authors: [signer.pubHex], limit: 40 },
    ]);
    if (localDms.length) {
      localDms.forEach((ev) => void processEvent(ev));
    }

    const sinceNow = Math.floor(Date.now() / 1000);
    void relayPool
      .query(
        [
          { kinds: [1059], '#p': [signer.pubHex], limit: 60 },
          { kinds: [4], '#p': [signer.pubHex], limit: 40 },
          { kinds: [4], authors: [signer.pubHex], limit: 40 },
        ],
        4500
      )
      .then((evs) => {
        evs.forEach((ev) => void processEvent(ev));
      });

    const unsub = relayPool.subscribe(
      [
        { kinds: [1059], '#p': [signer.pubHex], since: sinceNow - 120 },
        { kinds: [4], '#p': [signer.pubHex], since: sinceNow },
        { kinds: [4], authors: [signer.pubHex], since: sinceNow },
      ],
      (ev) => void processEvent(ev),
      undefined,
      { persistent: true, priority: 'normal' }
    );

    return () => {
      active = false;
      unsub();
    };
  }, [signer]);

  // Hydrate Kind 0 metadata for DM peers (batched & debounced)
  useEffect(() => {
    if (!signer) return;
    const peers = new Set<string>();
    if (activePeer) peers.add(activePeer.toLowerCase());
    for (const m of messages) {
      const peer =
        m.senderPubHex === signer.pubHex ? m.recipientPubHex : m.senderPubHex;
      if (peer) peers.add(peer.toLowerCase());
    }
    const missing = Array.from(peers).filter(
      (p) => !profileCache.has(p) && !fetchedPeersRef.current.has(p)
    );
    if (!missing.length) return;
    missing.forEach((p) => fetchedPeersRef.current.add(p));
    void relayPool.hydrateAuthors(missing.slice(0, 40)).then((metaMap) => {
      let changed = false;
      for (const [k, v] of metaMap.entries()) {
        profileCache.set(k.toLowerCase(), v);
        changed = true;
      }
      if (changed) setMetaTick((v) => v + 1);
    });
  }, [activePeer, messages, profileCache, signer]);

  const threads = useMemo(() => {
    if (!signer) return [];
    const map = new Map<string, DirectMessageItem[]>();
    for (const m of messages) {
      const peer = (
        m.senderPubHex === signer.pubHex ? m.recipientPubHex : m.senderPubHex
      )?.toLowerCase();
      if (!peer) continue;
      const deletedAt = deletedThreads[peer];
      if (deletedAt && m.created_at <= deletedAt) continue;
      if (!isPeerAllowedForDm(peer, dmPolicy, profileCache, resolvedRuleMap)) continue;
      const list = map.get(peer) || [];
      list.push(m);
      map.set(peer, list);
    }
    return Array.from(map.entries())
      .map(([peer, list]) => {
        list.sort((a, b) => a.created_at - b.created_at);
        return { peer, list, last: list[list.length - 1] };
      })
      .sort((a, b) => b.last.created_at - a.last.created_at);
  }, [deletedThreads, dmPolicy, messages, profileCache, resolvedRuleMap, signer]);

  const activeMessages = useMemo(() => {
    if (!activePeer || !signer) return [];
    const deletedAt = deletedThreads[activePeer.toLowerCase()];
    return messages
      .filter((m) => {
        const matchesPair =
          (m.senderPubHex === signer.pubHex && m.recipientPubHex === activePeer) ||
          (m.senderPubHex === activePeer && m.recipientPubHex === signer.pubHex);
        if (!matchesPair) return false;
        if (deletedAt && m.created_at <= deletedAt) return false;
        return true;
      })
      .sort((a, b) => a.created_at - b.created_at);
  }, [activePeer, deletedThreads, messages, signer]);

  if (!signer) {
    return (
      <div className="p-8 text-center">
        <Mail className="w-10 h-10 text-[var(--accent)] mx-auto mb-3" />
        <h3 className="text-base font-bold">Encrypted Direct Messages</h3>
        <p className="text-sm text-[var(--text-secondary)] mt-1 mb-4">
          Private NIP-17 gift-wrapped messaging and legacy NIP-04 encrypted chats.
        </p>
        <button
          type="button"
          onClick={onOpenLogin}
          className="px-5 py-2.5 rounded-full bg-[var(--accent)] text-white text-sm font-semibold hover:bg-[var(--accent-hover)] cursor-pointer"
        >
          Unlock or Sign In
        </button>
      </div>
    );
  }

  const handleDeleteThreads = (peers: string[]) => {
    const clean = peers.map((p) => p.toLowerCase()).filter(Boolean);
    if (!clean.length) return;
    const nextDeleted = markDmThreadsDeleted(clean);
    setDeletedThreads(nextDeleted);
    setSwipeConfirmPeer(null);
    setSelectionMode(false);
    setSelectedPeers(new Set());
    if (activePeer && clean.includes(activePeer.toLowerCase())) {
      setActivePeer(null);
    }
    onNotify(
      'info',
      clean.length === 1 ? 'Conversation deleted' : `Deleted ${clean.length} conversations`
    );
  };

  const togglePeerSelection = (peer: string) => {
    const lower = peer.toLowerCase();
    setSelectedPeers((prev) => {
      const next = new Set(prev);
      if (next.has(lower)) {
        next.delete(lower);
      } else {
        next.add(lower);
      }
      if (next.size === 0) {
        setSelectionMode(false);
      }
      return next;
    });
  };

  const handleBlockOrUnblockPeer = (peerHex: string) => {
    const lower = peerHex.toLowerCase();
    const npubRule = normalizeDmRuleEntry(hexToNpub(lower) || lower);
    const isCurrentlyAllowed = isPeerAllowedForDm(
      lower,
      dmPolicy,
      profileCache,
      resolvedRuleMap
    );
    const meta = profileCache.get(lower);
    const label = meta?.display_name || meta?.name || shortenNpub(hexToNpub(lower) || lower);

    if (dmPolicy.blockAll) {
      // Under Block-All mode, toggle presence in whitelist
      if (isCurrentlyAllowed) {
        onUpdateDmPolicy({
          ...dmPolicy,
          whitelist: dmPolicy.whitelist.filter((r) => r !== npubRule && r !== lower),
        });
        onNotify('info', `Removed ${label} from DM whitelist`);
      } else {
        onUpdateDmPolicy({
          ...dmPolicy,
          whitelist: Array.from(new Set([...dmPolicy.whitelist, npubRule])),
        });
        onNotify('success', `Whitelisted ${label} for DMs`);
      }
    } else if (isCurrentlyAllowed) {
      onUpdateDmPolicy({
        ...dmPolicy,
        blocked: Array.from(new Set([...dmPolicy.blocked, npubRule])),
      });
      onNotify('info', `Blocked ${label} from messaging you`);
      setActivePeer(null);
    } else {
      onUpdateDmPolicy({
        ...dmPolicy,
        blocked: dmPolicy.blocked.filter(
          (r) =>
            r !== npubRule &&
            r !== lower &&
            resolvedRuleMap[r]?.toLowerCase() !== lower
        ),
      });
      onNotify('success', `Unblocked ${label}`);
    }
    setPeerActionMenuOpen(false);
  };

  const startConversation = async () => {
    const q = newPeerInput.trim();
    if (!q) return;
    setResolvingPeer(true);
    try {
      const res = await resolveIdentity(q);
      if (!res.hex) {
        onNotify('error', `Could not resolve "${q}" to a Nostr pubkey`);
        return;
      }
      clearDeletedDmThread(res.hex.toLowerCase());
      setDeletedThreads(loadDeletedDmThreads());
      setActivePeer(res.hex.toLowerCase());
      setNewPeerInput('');
    } finally {
      setResolvingPeer(false);
    }
  };

  const handleSend = async () => {
    if (!activePeer || !draft.trim()) return;
    const text = draft.trim();
    setSending(true);
    try {
      const peerLower = activePeer.toLowerCase();
      if (protocol === 'nip17') {
        const { wraps, rumorId, createdAt } = await signer.createGiftWrappedDms(
          peerLower,
          text
        );
        const [recipientWrap, selfWrap] = wraps;
        await Promise.all([
          recipientWrap
            ? relayPool.publishOutbox(recipientWrap, {
                targetReadPubkeys: [peerLower],
                dmRelays: true,
              })
            : Promise.resolve(),
          selfWrap
            ? relayPool.publishOutbox(selfWrap, {
                targetReadPubkeys: [signer.pubHex],
                dmRelays: true,
              })
            : Promise.resolve(),
        ]);
        if (deletedThreads[peerLower] && createdAt <= deletedThreads[peerLower]) {
          clearDeletedDmThread(peerLower);
          setDeletedThreads(loadDeletedDmThreads());
        }
        setMessages((prev) =>
          mergeDirectMessage(prev, {
            id: rumorId,
            senderPubHex: signer.pubHex,
            recipientPubHex: peerLower,
            content: text,
            created_at: createdAt,
            protocol: 'nip17',
          })
        );
      } else {
        const encrypted = await signer.nip04Encrypt(peerLower, text);
        const signed = await signer.signEvent({
          kind: 4,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['p', peerLower]],
          content: encrypted,
        });
        await relayPool.publishOutbox(signed, {
          targetReadPubkeys: [peerLower],
          dmRelays: true,
        });
        if (deletedThreads[peerLower] && signed.created_at <= deletedThreads[peerLower]) {
          clearDeletedDmThread(peerLower);
          setDeletedThreads(loadDeletedDmThreads());
        }
        setMessages((prev) =>
          mergeDirectMessage(prev, {
            id: signed.id,
            senderPubHex: signer.pubHex,
            recipientPubHex: peerLower,
            content: text,
            created_at: signed.created_at,
            protocol: 'nip04',
          })
        );
      }
      setDraft('');
    } catch (e) {
      onNotify('error', e instanceof Error ? e.message : 'Failed to send encrypted DM');
    } finally {
      setSending(false);
    }
  };

  const clearRowTimer = () => {
    if (rowGestureRef.current?.timer) {
      clearTimeout(rowGestureRef.current.timer);
      rowGestureRef.current.timer = null;
    }
  };

  const peerMeta = activePeer ? profileCache.get(activePeer) : undefined;
  const peerNpub = activePeer ? hexToNpub(activePeer) || activePeer : '';
  const peerTitle = peerMeta?.display_name || peerMeta?.name || shortenNpub(peerNpub);
  const peerPic = peerMeta?.picture ? sanitizeExternalHttpUrl(peerMeta.picture) : '';
  const isPeerAllowed = activePeer
    ? isPeerAllowedForDm(activePeer, dmPolicy, profileCache, resolvedRuleMap)
    : true;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="p-3 border-b border-[var(--border)] flex gap-2 shrink-0">
        <input
          type="text"
          value={newPeerInput}
          onChange={(e) => setNewPeerInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void startConversation();
          }}
          placeholder="Start DM: npub, NIP-05, HNS domain, or .eth…"
          className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] text-xs focus:outline-none focus:border-[var(--accent)]"
        />
        <button
          type="button"
          disabled={resolvingPeer || !newPeerInput.trim()}
          onClick={() => void startConversation()}
          className="px-3.5 py-2 rounded-xl bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          New
        </button>
      </div>

      {/* Multi-select batch deletion toolbar */}
      {selectionMode && (
        <div className="px-3 py-2 border-b border-[var(--border)] bg-[var(--accent)]/10 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 text-xs font-bold text-[var(--text)]">
            <CheckSquare className="w-4 h-4 text-[var(--accent)]" />
            <span>{selectedPeers.size} selected</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={selectedPeers.size === 0}
              onClick={() => handleDeleteThreads(Array.from(selectedPeers))}
              className="px-3 py-1.5 rounded-full bg-[var(--danger)] text-white text-xs font-bold inline-flex items-center gap-1.5 hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete ({selectedPeers.size})
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectionMode(false);
                setSelectedPeers(new Set());
              }}
              className="px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-semibold hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Conversation list: 100% width by default, slides smoothly to 50% on md+ when a thread opens (hidden on mobile while viewing thread) */}
        <div
          className={`${
            activePeer
              ? 'hidden md:flex md:w-1/2 md:border-r md:border-[var(--border)]'
              : 'flex w-full'
          } flex-col min-h-0 min-w-0 overflow-y-auto divide-y divide-[var(--border)] shrink-0 transition-[width] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none`}
        >
          {threads.length === 0 ? (
            <div className="py-12 px-4 text-center text-xs text-[var(--text-secondary)]">
              <Lock className="w-6 h-6 mx-auto mb-2 text-[var(--accent)]" />
              {dmPolicy.blockAll
                ? 'Block-All DM filter is active. Only whitelisted users appear here.'
                : 'No encrypted messages yet. Enter an npub, NIP-05, HNS domain, or .eth above to start a NIP-17 private chat.'}
            </div>
          ) : (
            threads.map(({ peer, last }) => {
              const pm = profileCache.get(peer);
              const np = hexToNpub(peer) || peer;
              const name = pm?.display_name || pm?.name || shortenNpub(np);
              const pic = pm?.picture ? sanitizeExternalHttpUrl(pm.picture) : '';
              const isSelected = activePeer === peer;
              const isChecked = selectedPeers.has(peer);
              const isConfirmDelete = swipeConfirmPeer === peer;
              const dragOffset = swipeDrag?.peer === peer ? swipeDrag.offset : 0;

              return (
                <div
                  key={peer}
                  className="relative overflow-hidden touch-pan-y"
                  onPointerDown={(e) => {
                    if (e.button !== 0 && e.pointerType === 'mouse') return;
                    clearRowTimer();
                    const timer = setTimeout(() => {
                      if (!rowGestureRef.current) return;
                      rowGestureRef.current.triggeredHold = true;
                      suppressRowClickRef.current = true;
                      nativeHaptic();
                      setSwipeConfirmPeer(null);
                      setSelectionMode(true);
                      setSelectedPeers((prev) => {
                        const next = new Set(prev);
                        next.add(peer);
                        return next;
                      });
                    }, 1500);

                    rowGestureRef.current = {
                      peer,
                      startX: e.clientX,
                      startY: e.clientY,
                      timer,
                      triggeredHold: false,
                      swiped: false,
                    };
                  }}
                  onPointerMove={(e) => {
                    const g = rowGestureRef.current;
                    if (!g || g.peer !== peer) return;
                    const dx = e.clientX - g.startX;
                    const dy = e.clientY - g.startY;
                    if (Math.hypot(dx, dy) > 8) {
                      clearRowTimer();
                    }
                    if (!selectionMode && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
                      g.swiped = true;
                      if (dx > 0) {
                        setSwipeDrag({ peer, offset: Math.min(96, dx) });
                        if (dx >= 56) {
                          setSwipeConfirmPeer(peer);
                        }
                      } else if (dx < -32 && swipeConfirmPeer === peer) {
                        setSwipeConfirmPeer(null);
                        setSwipeDrag(null);
                      }
                    }
                  }}
                  onPointerUp={() => {
                    const g = rowGestureRef.current;
                    clearRowTimer();
                    if (g?.swiped || g?.triggeredHold) {
                      suppressRowClickRef.current = true;
                      setTimeout(() => {
                        suppressRowClickRef.current = false;
                      }, 120);
                    }
                    rowGestureRef.current = null;
                    setSwipeDrag(null);
                  }}
                  onPointerCancel={() => {
                    clearRowTimer();
                    rowGestureRef.current = null;
                    setSwipeDrag(null);
                  }}
                >
                  <div
                    className={`w-full p-3.5 text-left hover:bg-[var(--bg-hover)] flex items-center justify-between gap-2.5 transition-transform ${
                      isChecked
                        ? 'bg-[var(--accent)]/12 border-l-2 border-l-[var(--accent)]'
                        : isSelected
                          ? 'bg-[var(--bg-secondary)] border-l-2 border-l-[var(--accent)]'
                          : ''
                    }`}
                    style={dragOffset > 0 ? { transform: `translateX(${dragOffset}px)` } : undefined}
                    onClick={() => {
                      if (suppressRowClickRef.current) return;
                      if (selectionMode) {
                        togglePeerSelection(peer);
                        return;
                      }
                      if (isConfirmDelete) {
                        setSwipeConfirmPeer(null);
                        return;
                      }
                      setActivePeer(peer);
                    }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                      {selectionMode && (
                        <span className="shrink-0 text-[var(--accent)]">
                          {isChecked ? (
                            <CheckSquare className="w-4 h-4" />
                          ) : (
                            <Square className="w-4 h-4 text-[var(--text-secondary)]" />
                          )}
                        </span>
                      )}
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
                      <div className="min-w-0 flex-1">
                        <div className="font-bold text-sm truncate">{name}</div>
                        <div className="text-xs text-[var(--text-secondary)] truncate mt-0.5">
                          {last.senderPubHex === signer.pubHex ? 'You: ' : ''}
                          {last.content}
                        </div>
                      </div>
                    </div>

                    {isConfirmDelete ? (
                      <div
                        className="flex items-center gap-1.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => handleDeleteThreads([peer])}
                          className="px-2.5 py-1.5 rounded-full bg-[var(--danger)] text-white text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                          title="Confirm delete conversation"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setSwipeConfirmPeer(null)}
                          className="p-1.5 rounded-full border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                          aria-label="Cancel delete"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <span className="text-[10px] font-mono-tabular text-[var(--text-secondary)] shrink-0">
                        {last.protocol.toUpperCase()} ·{' '}
                        {new Date(last.created_at * 1000).toLocaleDateString(undefined, {
                          month: 'short',
                          day: 'numeric',
                        })}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Active Thread Pane: slides in smoothly on the right 50% on md+ */}
        <div
          aria-hidden={!activePeer}
          className={`${
            activePeer
              ? 'flex w-full md:w-1/2 opacity-100 translate-x-0'
              : 'hidden md:flex md:w-0 opacity-0 translate-x-6 pointer-events-none'
          } flex-col min-w-0 min-h-0 shrink-0 overflow-hidden transition-[width,opacity,transform] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none`}
        >
          {activePeer && (
            <div className="flex-1 flex flex-col min-w-0 min-h-0">
              <div className="px-3 py-2.5 border-b border-[var(--border)] flex flex-col gap-2 bg-[var(--bg-secondary)]/50 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <div
                  className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer select-none"
                  title="Click and hold on user to Block / Unblock"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setPeerActionMenuOpen((v) => !v);
                  }}
                  onPointerDown={() => {
                    if (peerHoldTimerRef.current) clearTimeout(peerHoldTimerRef.current);
                    peerHoldTimerRef.current = setTimeout(() => {
                      nativeHaptic();
                      setPeerActionMenuOpen(true);
                    }, 700);
                  }}
                  onPointerUp={() => {
                    if (peerHoldTimerRef.current) clearTimeout(peerHoldTimerRef.current);
                  }}
                  onPointerLeave={() => {
                    if (peerHoldTimerRef.current) clearTimeout(peerHoldTimerRef.current);
                  }}
                  onPointerCancel={() => {
                    if (peerHoldTimerRef.current) clearTimeout(peerHoldTimerRef.current);
                  }}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActivePeer(null);
                    }}
                    className="md:hidden p-2 -ml-1 rounded-full hover:bg-[var(--bg-hover)] text-[var(--text)] cursor-pointer shrink-0"
                    aria-label="All Chats"
                  >
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                  <div className="w-9 h-9 rounded-full bg-[var(--bg-secondary)] border border-[var(--border)] overflow-hidden flex items-center justify-center font-bold text-xs shrink-0">
                    {peerPic ? (
                      <img
                        src={peerPic}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      peerTitle.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-bold truncate flex items-center gap-1.5">
                      <span className="truncate">{peerTitle}</span>
                      {!isPeerAllowed && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--danger)]/15 text-[var(--danger)] text-[10px] font-bold shrink-0">
                          Blocked
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono-tabular text-[var(--text-secondary)] truncate">
                      {protocol === 'nip17'
                        ? 'NIP-17 E2EE · Hold user for options'
                        : 'NIP-04 · Hold user for options'}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <div className="inline-flex rounded-full border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11px] font-semibold">
                    <button
                      type="button"
                      onClick={() => setProtocol('nip17')}
                      className={`px-2.5 py-1 rounded-full cursor-pointer ${
                        protocol === 'nip17'
                          ? 'bg-[var(--accent)] text-white'
                          : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      NIP-17
                    </button>
                    <button
                      type="button"
                      onClick={() => setProtocol('nip04')}
                      className={`px-2.5 py-1 rounded-full cursor-pointer ${
                        protocol === 'nip04'
                          ? 'bg-[var(--accent)] text-white'
                          : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      NIP-04
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActivePeer(null)}
                    className="hidden md:inline-flex p-1.5 rounded-full hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
                    aria-label="Close conversation"
                    title="Close conversation"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {peerActionMenuOpen && (
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--bg)] text-xs">
                  <span className="text-[var(--text-secondary)] truncate">
                    {dmPolicy.blockAll
                      ? isPeerAllowed
                        ? 'User is whitelisted for DMs'
                        : 'User is blocked (Block-All active)'
                      : isPeerAllowed
                        ? 'DM access allowed'
                        : 'User is blocked from DMs'}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleBlockOrUnblockPeer(activePeer)}
                      className={`px-3 py-1 rounded-full text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer ${
                        isPeerAllowed
                          ? 'bg-[var(--danger)] text-white hover:opacity-90'
                          : 'bg-[var(--success)] text-white hover:opacity-90'
                      }`}
                    >
                      {isPeerAllowed ? (
                        <>
                          <Ban className="w-3.5 h-3.5" />
                          {dmPolicy.blockAll ? 'Remove Whitelist' : 'Block User'}
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="w-3.5 h-3.5" />
                          {dmPolicy.blockAll ? 'Whitelist User' : 'Unblock User'}
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPeerActionMenuOpen(false)}
                      className="p-1 rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      aria-label="Close user actions"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-2.5">
              {activeMessages.length === 0 ? (
                <div className="text-center text-xs text-[var(--text-secondary)] py-8">
                  Send an encrypted message to start this thread.
                </div>
              ) : (
                activeMessages.map((m) => {
                  const mine = m.senderPubHex === signer.pubHex;
                  return (
                    <div
                      key={m.id}
                      className={`flex ${mine ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        className={`max-w-[82%] px-3.5 py-2 rounded-2xl text-sm whitespace-pre-wrap break-words ${
                          mine
                            ? 'bg-[var(--accent)] text-white rounded-br-sm'
                            : 'bg-[var(--bg-secondary)] border border-[var(--border)] text-[var(--text)] rounded-bl-sm'
                        }`}
                      >
                        {m.content}
                        <div
                          className={`text-[10px] font-mono-tabular mt-1 ${
                            mine ? 'text-white/75' : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {m.protocol.toUpperCase()} ·{' '}
                          {new Date(m.created_at * 1000).toLocaleTimeString()}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-2.5 border-t border-[var(--border)] flex gap-2 shrink-0 bg-[var(--bg)]">
              <input
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSend();
                }}
                placeholder={`Write ${protocol.toUpperCase()} encrypted message…`}
                className="flex-1 min-w-0 px-3.5 py-2.5 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] text-sm focus:outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={sending || !draft.trim()}
                onClick={() => void handleSend()}
                className="px-4 py-2.5 rounded-full bg-[var(--accent)] text-white text-xs font-semibold hover:bg-[var(--accent-hover)] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                Send
              </button>
            </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
