import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  ExternalLink,
  Heart,
  MessageCircle,
  Quote,
  Repeat2,
  Share2,
  ShieldAlert,
  Zap,
} from 'lucide-react';
import { nip19 } from 'nostr-tools';
import {
  decodeNip19Entity,
  hexToNpub,
  shortenNpub,
} from '../lib/nostr/crypto.ts';
import { sanitizeExternalHttpUrl } from '../lib/identity/resolver.ts';
import { nativeApiFetch, nativeHaptic, nativeShare } from '../lib/native/androidBridge.ts';
import type { NostrEvent, ProfileMetadata } from '../lib/types.ts';

export interface NoteCounts {
  replies: number;
  reposts: number;
  likes: number;
  likedByMe?: boolean;
  repostedByMe?: boolean;
  bookmarked?: boolean;
}

interface NoteCardProps {
  event: NostrEvent;
  authorMeta?: ProfileMetadata;
  counts?: NoteCounts;
  onSelectAuthor: (identifier: string) => void;
  onOpenThread: (event: NostrEvent) => void;
  onReply: (event: NostrEvent) => void;
  onRepost: (event: NostrEvent) => void;
  onQuote: (event: NostrEvent) => void;
  onLike: (event: NostrEvent) => void;
  onZap: (event: NostrEvent) => void;
  onToggleBookmark: (event: NostrEvent) => void;
  onSearchTag?: (tag: string) => void;
  focused?: boolean;
}

function looksLikeImageUrl(url: string): boolean {
  if (!url) return false;
  if (/\.(?:jpg|jpeg|png|gif|webp|avif|bmp|svg)(?:\?[^\s]*)?$/i.test(url)) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    const imageHosts = [
      'nostr.build',
      'image.nostr.build',
      'void.cat',
      'primal.net',
      'blossom.primal.net',
      'media.nostr.band',
      'i.imgur.com',
      'imgur.com',
      'pbs.twimg.com',
      'files.catbox.moe',
      'i.ibb.co',
    ];
    return imageHosts.some((h) => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

function looksLikeVideoUrl(url: string): boolean {
  return /\.(?:mp4|webm|mov)(?:\?[^\s]*)?$/i.test(url);
}

function extractYouTubeId(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host.endsWith('.youtube.com')) {
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v');
        return v && /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null;
      }
      const m = u.pathname.match(/^\/(shorts|embed|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[2];
    }
  } catch {
    // ignore
  }
  return null;
}

export function splitNoteContent(raw: string): {
  text: string;
  images: string[];
  videos: string[];
  youtube: string | null;
  links: string[];
} {
  if (!raw) return { text: '', images: [], videos: [], youtube: null, links: [] };
  const urls = raw.match(/https?:\/\/[^\s<>"'`]+/g);
  if (!urls) return { text: raw, images: [], videos: [], youtube: null, links: [] };

  let text = raw;
  const images: string[] = [];
  const videos: string[] = [];
  const links: string[] = [];
  const seenLinks = new Set<string>();
  let youtube: string | null = null;

  for (const u of urls) {
    const clean = u.replace(/[),.;:!?]+$/, '');
    if (!youtube) {
      const yt = extractYouTubeId(clean);
      if (yt) {
        youtube = yt;
        text = text.replace(u, '').trim();
        continue;
      }
    }
    if (looksLikeVideoUrl(clean)) {
      const safe = sanitizeExternalHttpUrl(clean);
      if (safe && videos.length < 2) videos.push(safe);
      text = text.replace(u, '').trim();
      continue;
    }
    if (looksLikeImageUrl(clean)) {
      const safe = sanitizeExternalHttpUrl(clean);
      if (safe && images.length < 4) images.push(safe);
      text = text.replace(u, '').trim();
      continue;
    }
    const safeLink = sanitizeExternalHttpUrl(clean);
    if (safeLink && !seenLinks.has(safeLink) && links.length < 2) {
      seenLinks.add(safeLink);
      links.push(safeLink);
    }
  }

  return { text, images, videos, youtube, links };
}

interface LinkPreviewPayload {
  url: string;
  hostname: string;
  title: string;
  description: string;
  image: string | null;
  siteName: string;
  identifier?: string;
  isCosanostrProfile?: boolean;
}

const LINK_PREVIEW_CACHE = new Map<string, LinkPreviewPayload | null>();
const LINK_PREVIEW_INFLIGHT = new Map<string, Promise<LinkPreviewPayload | null>>();
let activePreviewFetches = 0;
const previewQueue: Array<() => void> = [];

function schedulePreviewTask<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const run = () => {
      activePreviewFetches += 1;
      fn()
        .then(resolve, reject)
        .finally(() => {
          activePreviewFetches = Math.max(0, activePreviewFetches - 1);
          const next = previewQueue.shift();
          if (next) next();
        });
    };
    if (activePreviewFetches < 4) {
      run();
    } else {
      previewQueue.push(run);
    }
  });
}

function fetchLinkPreviewCached(url: string): Promise<LinkPreviewPayload | null> {
  if (LINK_PREVIEW_CACHE.has(url)) {
    return Promise.resolve(LINK_PREVIEW_CACHE.get(url) ?? null);
  }
  const existing = LINK_PREVIEW_INFLIGHT.get(url);
  if (existing) return existing;

  const p = schedulePreviewTask(async (): Promise<LinkPreviewPayload | null> => {
    try {
      const resp = await nativeApiFetch(
        `/api/og/link-preview?url=${encodeURIComponent(url)}`
      );
      if (!resp.ok) {
        LINK_PREVIEW_CACHE.set(url, null);
        return null;
      }
      const data = (await resp.json()) as LinkPreviewPayload;
      if (!data || (!data.title && !data.image && !data.description)) {
        LINK_PREVIEW_CACHE.set(url, null);
        return null;
      }
      LINK_PREVIEW_CACHE.set(url, data);
      return data;
    } catch {
      LINK_PREVIEW_CACHE.set(url, null);
      return null;
    } finally {
      LINK_PREVIEW_INFLIGHT.delete(url);
    }
  });

  LINK_PREVIEW_INFLIGHT.set(url, p);
  return p;
}

function safePreviewImageSrc(raw: string | null | undefined): string {
  if (!raw) return '';
  if (raw.startsWith('/api/og/')) return raw;
  return sanitizeExternalHttpUrl(raw);
}

const LinkPreviewCard: React.FC<{
  url: string;
}> = ({ url }) => {
  const [preview, setPreview] = useState<LinkPreviewPayload | null | undefined>(() =>
    LINK_PREVIEW_CACHE.has(url) ? LINK_PREVIEW_CACHE.get(url) : undefined
  );
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    if (LINK_PREVIEW_CACHE.has(url)) {
      setPreview(LINK_PREVIEW_CACHE.get(url) ?? null);
      return;
    }
    let cancelled = false;
    void fetchLinkPreviewCached(url).then((res) => {
      if (!cancelled) setPreview(res);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (!preview) return null;

  const imgSrc = !imgFailed ? safePreviewImageSrc(preview.image) : '';
  const safeHref = sanitizeExternalHttpUrl(preview.url || url) || url;
  const domainLabel = preview.siteName || preview.hostname;
  const isNpubDesc = /^npub1[a-z0-9]+$/i.test((preview.description || '').trim());

  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="mt-2.5 block rounded-2xl overflow-hidden border border-[var(--border)] bg-[var(--bg-secondary)]/60 hover:bg-[var(--bg-hover)]/70 transition-colors"
    >
      {imgSrc && (
        <div className="w-full bg-[var(--bg)] border-b border-[var(--border)] overflow-hidden">
          <img
            src={imgSrc}
            alt={preview.title || domainLabel}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-full max-h-64 object-cover"
          />
        </div>
      )}
      <div className="px-3.5 py-2.5 space-y-1">
        <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular text-[var(--text-secondary)]">
          <span className="truncate">{domainLabel}</span>
          <ExternalLink className="w-3 h-3 shrink-0 opacity-70" />
        </div>
        {preview.title && (
          <div className="text-sm font-semibold text-[var(--text)] leading-snug line-clamp-2">
            {preview.title}
          </div>
        )}
        {preview.description && (
          <div
            className={
              isNpubDesc || preview.isCosanostrProfile
                ? 'text-xs font-mono-tabular text-[var(--text-secondary)] leading-relaxed break-all'
                : 'text-xs text-[var(--text-secondary)] leading-relaxed line-clamp-2'
            }
          >
            {preview.description}
          </div>
        )}
      </div>
    </a>
  );
};

function formatRelativeTime(unixSec: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  return new Date(unixSec * 1000).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

export const NoteCard: React.FC<NoteCardProps> = ({
  event,
  authorMeta,
  counts,
  onSelectAuthor,
  onOpenThread,
  onReply,
  onRepost,
  onQuote,
  onLike,
  onZap,
  onToggleBookmark,
  onSearchTag,
  focused = false,
}) => {
  const cwTag = event.tags.find((t) => t[0] === 'content-warning');
  const [revealed, setRevealed] = useState(!cwTag);
  const [showRepostMenu, setShowRepostMenu] = useState(false);

  const npub = hexToNpub(event.pubkey) || '';
  const displayName =
    authorMeta?.display_name || authorMeta?.name || shortenNpub(npub) || 'anon';
  const handle = authorMeta?.nip05
    ? authorMeta.nip05
    : `@${shortenNpub(npub)}`;
  const avatarUrl = authorMeta?.picture
    ? sanitizeExternalHttpUrl(authorMeta.picture)
    : '';

  const { text, images, videos, youtube, links } = splitNoteContent(event.content || '');
  const isReply = event.tags.some((t) => t[0] === 'e');

  const renderRichText = (input: string) => {
    const tokenRe =
      /(https?:\/\/[^\s]+|nostr:(?:npub1|nprofile1|nevent1|note1)[a-z0-9]+|#[a-zA-Z0-9_]{2,40})/gi;
    const parts: React.ReactNode[] = [];
    let lastIdx = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenRe.exec(input)) !== null) {
      if (match.index > lastIdx) {
        parts.push(input.slice(lastIdx, match.index));
      }
      const token = match[0];
      const tokenLower = token.toLowerCase();
      if (tokenLower.startsWith('http://') || tokenLower.startsWith('https://')) {
        const cleanUrl = sanitizeExternalHttpUrl(token.replace(/[),.;:!?]+$/, ''));
        if (cleanUrl) {
          parts.push(
            <a
              key={`${match.index}-u`}
              href={cleanUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-[var(--accent)] hover:underline break-all"
            >
              {token}
            </a>
          );
        } else {
          parts.push(token);
        }
      } else if (token.toLowerCase().startsWith('nostr:')) {
        const entity = token.slice(6);
        const decoded = decodeNip19Entity(entity);
        parts.push(
          <button
            key={`${match.index}-n`}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (decoded?.pubHex) {
                onSelectAuthor(hexToNpub(decoded.pubHex) || entity);
              } else {
                onOpenThread(event);
              }
            }}
            className="text-[var(--accent)] hover:underline font-mono-tabular text-[0.9em] cursor-pointer"
          >
            @{entity.slice(0, 14)}…
          </button>
        );
      } else if (token.startsWith('#')) {
        const tag = token.slice(1).toLowerCase();
        parts.push(
          <button
            key={`${match.index}-t`}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSearchTag?.(tag);
            }}
            className="text-[var(--accent)] hover:underline cursor-pointer"
          >
            {token}
          </button>
        );
      }
      lastIdx = match.index + token.length;
    }

    if (lastIdx < input.length) {
      parts.push(input.slice(lastIdx));
    }
    return parts;
  };

  return (
    <article
      data-id={event.id}
      data-pubkey={event.pubkey}
      onClick={(e) => {
        const sel = window.getSelection?.();
        if (sel && sel.toString().length > 0) return;
        if ((e.target as HTMLElement).closest('button, a, video, iframe')) return;
        onOpenThread(event);
      }}
      className={`border-b border-[var(--border)] px-4 py-3.5 flex gap-3 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]/60 ${
        focused ? 'bg-[var(--accent)]/10' : ''
      }`}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onSelectAuthor(npub || event.pubkey);
        }}
        className="w-11 h-11 rounded-full bg-[var(--bg-secondary)] border border-[var(--border)] shrink-0 overflow-hidden flex items-center justify-center font-bold text-sm text-[var(--text)] cursor-pointer"
        aria-label={`View profile for ${displayName}`}
      >
        {avatarUrl ? (
          <img
            src={avatarUrl}
            alt=""
            className="w-full h-full object-cover"
            loading="lazy"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = 'none';
            }}
          />
        ) : (
          displayName.slice(0, 1).toUpperCase()
        )}
      </button>

      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-1.5 flex-wrap text-sm">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAuthor(npub || event.pubkey);
            }}
            className="font-semibold text-[var(--text)] hover:underline truncate max-w-[180px] cursor-pointer"
          >
            {displayName}
          </button>
          <span className="text-[var(--text-secondary)] truncate max-w-[180px] font-mono-tabular text-xs">
            {handle}
          </span>
          <span className="text-[var(--text-secondary)] text-xs font-mono-tabular">
            · {formatRelativeTime(event.created_at)}
          </span>
        </div>

        {isReply && (
          <div className="text-xs text-[var(--text-secondary)] mt-0.5">
            Replying in thread
          </div>
        )}

        {cwTag && !revealed ? (
          <div className="mt-2 p-3 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <ShieldAlert className="w-4 h-4 text-[var(--zap)] shrink-0" />
              <span>Content warning: {cwTag[1] || 'Sensitive content'}</span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setRevealed(true);
              }}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-[var(--border)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              Show
            </button>
          </div>
        ) : (
          <>
            {text && (
              <div className="mt-1 text-[15px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text)]">
                {renderRichText(text)}
              </div>
            )}

            {youtube && (
              <div
                className="mt-2.5 rounded-2xl overflow-hidden border border-[var(--border)] aspect-video bg-black"
                onClick={(e) => e.stopPropagation()}
              >
                <iframe
                  src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(youtube)}`}
                  title="YouTube video"
                  loading="lazy"
                  className="w-full h-full border-0"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              </div>
            )}

            {images.length > 0 && (
              <div
                className={`mt-2.5 grid gap-1.5 ${
                  images.length > 1 ? 'grid-cols-2' : 'grid-cols-1'
                }`}
              >
                {images.map((src, idx) => (
                  <a
                    key={idx}
                    href={src}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="block rounded-2xl overflow-hidden border border-[var(--border)] bg-[var(--bg-secondary)]"
                  >
                    <img
                      src={src}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="w-full max-h-[420px] object-contain"
                    />
                  </a>
                ))}
              </div>
            )}

            {videos.map((src, idx) => (
              <div
                key={idx}
                className="mt-2.5 rounded-2xl overflow-hidden border border-[var(--border)] bg-black"
                onClick={(e) => e.stopPropagation()}
              >
                <video src={src} controls preload="metadata" className="w-full max-h-[420px]" />
              </div>
            ))}

            {links.map((linkUrl) => (
              <LinkPreviewCard key={linkUrl} url={linkUrl} />
            ))}
          </>
        )}

        <div className="flex items-center justify-between max-w-md mt-2.5 -ml-2 text-[var(--text-secondary)]">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onReply(event);
            }}
            className="min-h-[38px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs hover:text-[var(--accent)] hover:bg-[var(--accent)]/10 transition-colors cursor-pointer"
            title="Reply"
          >
            <MessageCircle className="w-4 h-4" />
            {counts && counts.replies > 0 && (
              <span className="font-mono-tabular">{counts.replies}</span>
            )}
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowRepostMenu((s) => !s);
              }}
              className={`min-h-[38px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
                counts?.repostedByMe
                  ? 'text-[var(--repost)]'
                  : 'hover:text-[var(--repost)] hover:bg-[var(--repost)]/10'
              }`}
              title="Repost or Quote"
            >
              <Repeat2 className="w-4 h-4" />
              {counts && counts.reposts > 0 && (
                <span className="font-mono-tabular">{counts.reposts}</span>
              )}
            </button>
            {showRepostMenu && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-0 mb-1 w-36 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] shadow-xl py-1 z-20"
              >
                <button
                  type="button"
                  onClick={() => {
                    setShowRepostMenu(false);
                    onRepost(event);
                  }}
                  className="w-full px-3 py-2 text-left text-xs font-medium hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <Repeat2 className="w-3.5 h-3.5 text-[var(--repost)]" />
                  Repost
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowRepostMenu(false);
                    onQuote(event);
                  }}
                  className="w-full px-3 py-2 text-left text-xs font-medium hover:bg-[var(--bg-hover)] flex items-center gap-2 cursor-pointer"
                >
                  <Quote className="w-3.5 h-3.5 text-[var(--accent)]" />
                  Quote Note
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              nativeHaptic();
              onLike(event);
            }}
            className={`min-h-[40px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
              counts?.likedByMe
                ? 'text-[var(--like)]'
                : 'hover:text-[var(--like)] hover:bg-[var(--like)]/10'
            }`}
            title="Like (NIP-25)"
          >
            <Heart
              className="w-4 h-4"
              fill={counts?.likedByMe ? 'currentColor' : 'none'}
            />
            {counts && counts.likes > 0 && (
              <span className="font-mono-tabular">{counts.likes}</span>
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onZap(event);
            }}
            className="min-h-[40px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs hover:text-[var(--zap)] hover:bg-[var(--zap)]/10 transition-colors cursor-pointer"
            title="Zap / Lightning Tip"
          >
            <Zap className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              nativeHaptic();
              onToggleBookmark(event);
            }}
            className={`min-h-[40px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
              counts?.bookmarked
                ? 'text-[var(--accent)]'
                : 'hover:text-[var(--accent)] hover:bg-[var(--accent)]/10'
            }`}
            title="Bookmark"
          >
            <Bookmark
              className="w-4 h-4"
              fill={counts?.bookmarked ? 'currentColor' : 'none'}
            />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const noteRef = `nostr:${nip19.noteEncode(event.id)}`;
              void nativeShare(
                `${displayName} on Cosa Nostr`,
                event.content ? `${event.content.slice(0, 180)}\n\n${noteRef}` : noteRef
              ).then((shared) => {
                if (!shared && navigator.clipboard) {
                  void navigator.clipboard.writeText(noteRef);
                }
              });
            }}
            className="min-h-[40px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-xs hover:text-[var(--accent)] hover:bg-[var(--accent)]/10 transition-colors cursor-pointer"
            title="Share note"
          >
            <Share2 className="w-4 h-4" />
          </button>
        </div>
      </div>
    </article>
  );
};
