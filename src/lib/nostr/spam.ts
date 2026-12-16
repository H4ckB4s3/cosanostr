import type { NostrEvent, SpamFilterConfig } from '../types.ts';

const SPAM_WORDS = [
  'free crypto',
  'airdrop',
  'giveaway',
  'double your',
  'click here to claim',
  'telegram.me/+',
  't.me/+',
  'dm me to earn',
  'guaranteed profit',
  '1000x',
  '100x gem',
  'pump signal',
  'presale',
  'whitelist spot',
  'onlyfans',
  'escort',
  'casino bonus',
  'betting tips',
  'forex signals',
];

const URL_RE = /https?:\/\/[^\s]+/gi;
const BASE64_CHARS = /[A-Za-z0-9+/=]/;
const CONFUSABLES: Record<string, string> = {
  'а': 'a',
  'е': 'e',
  'о': 'o',
  'р': 'p',
  'с': 'c',
  'х': 'x',
  'і': 'i',
};

const LANG_HINTS: Record<string, string[]> = {
  en: ['the', 'and', 'is', 'to', 'of', 'you', 'in', 'it', 'that', 'this'],
  de: ['der', 'die', 'und', 'ist', 'nicht', 'ich', 'das', 'mit', 'ein', 'zu'],
  fr: ['le', 'la', 'et', 'les', 'des', 'est', 'une', 'pour', 'dans', 'que'],
  es: ['el', 'la', 'y', 'es', 'que', 'un', 'una', 'los', 'por', 'para'],
  it: ['il', 'la', 'e', 'che', 'non', 'di', 'un', 'una', 'per', 'con'],
  pt: ['o', 'a', 'e', 'que', 'um', 'uma', 'não', 'para', 'com', 'por'],
  nl: ['de', 'het', 'een', 'en', 'van', 'is', 'dat', 'niet', 'ik', 'op'],
};

export const EXPLORE_FILTER_STORAGE_KEY = 'cosanostr-explore-filter';

export const DEFAULT_EXPLORE_FILTER: SpamFilterConfig = {
  spam: true,
  hideBlobs: true,
  hideNoNaturalLanguage: true,
  hideCode: false,
  hideNoText: false,
  keywords: [],
  keywordsSubstring: false,
  langs: [],
};

export function normalizeText(text: string): string {
  let t = (text || '').toLowerCase();
  t = t.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '');
  t = t.replace(/[аеорсхі]/g, (ch) => CONFUSABLES[ch] || ch);
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

export function looksLikeEncodedBlob(text: string): boolean {
  if (!text || text.length < 180) return false;
  const trimmed = text.trim();

  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
    const noWs = trimmed.replace(/\s+/g, '');
    if (noWs.length >= 180) {
      let b64 = 0;
      for (const ch of noWs) if (BASE64_CHARS.test(ch)) b64++;
      const ratio = b64 / noWs.length;
      const wordMatches = noWs.match(/[A-Za-z]{3,}/g) || [];
      const bigWords = wordMatches.filter((w) => /[aeiouAEIOU]/.test(w) && w.length >= 4);
      if (ratio > 0.95 && bigWords.length <= Math.floor(noWs.length / 200)) {
        return true;
      }
    }
  }

  const lines = trimmed.split(/\s+/).filter(Boolean);
  if (lines.length >= 3) {
    const longLines = lines.filter((l) => l.length >= 60 && /^[A-Za-z0-9+/=]+$/.test(l));
    if (
      longLines.length >= 3 &&
      longLines.join('').length / trimmed.replace(/\s+/g, '').length > 0.8
    ) {
      return true;
    }
  }

  if (/^\{.*\}$/.test(trimmed) && trimmed.length > 120) {
    const inner = trimmed.replace(/[{}[\]":,]/g, ' ');
    const words = inner.match(/[A-Za-z]{4,}/g) || [];
    if (words.length < 6) return true;
  }

  return false;
}

export function looksLikeNoNaturalLanguage(text: string): boolean {
  if (!text || text.length < 40) return false;
  const stripped = text.replace(/https?:\/\/\S+/g, '').trim();
  if (stripped.length < 40) return false;
  const letters = stripped.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF]/g) || [];
  const vowels = stripped.match(/[aeiouAEIOU\u00C0-\u024F\u0400-\u04FF]/g) || [];
  if (letters.length === 0) return true;
  const vowelRatio = vowels.length / letters.length;
  if (letters.length >= 30 && vowelRatio < 0.12) return true;
  return false;
}

export function looksLikeCode(text: string): boolean {
  if (!text) return false;
  const t = text.trim();
  if (t.startsWith('```') && t.endsWith('```')) return true;
  const lines = t.split('\n');
  if (lines.length >= 4) {
    const codeish = lines.filter((l) =>
      /[{};]|=>|function\s|def\s|class\s|<\w+|#include|import\s|return\s/.test(l)
    ).length;
    if (codeish / lines.length >= 0.4) return true;
  }
  return false;
}

export function hasOnlyLinkOrImage(text: string): boolean {
  const stripped = (text || '')
    .replace(URL_RE, '')
    .replace(/\s+/g, '')
    .trim();
  return stripped.length < 3;
}

export function guessLang(text: string): string | null {
  const t = (text || '').toLowerCase().replace(/[^\p{L}\s]/gu, ' ');
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < 4) return null;
  let best: string | null = null;
  let bestScore = 0;
  for (const [lang, hints] of Object.entries(LANG_HINTS)) {
    let s = 0;
    for (const w of words) if (hints.includes(w)) s++;
    const ratio = s / words.length;
    if (ratio > bestScore) {
      bestScore = ratio;
      best = lang;
    }
  }
  return bestScore >= 0.08 ? best : null;
}

export function scoreSpam(event: Pick<NostrEvent, 'content'>): number {
  if (!event || typeof event.content !== 'string') return 0;
  const raw = event.content;
  const t = normalizeText(raw);
  let s = 0;

  for (const w of SPAM_WORDS) {
    if (t.includes(w)) s += 3;
  }

  const urls = (raw.match(URL_RE) || []).length;
  if (urls >= 3) s += 2;
  if (urls >= 6) s += 3;

  const tags = (raw.match(/#[^\s#]+/g) || []).length;
  if (tags >= 6) s += 2;
  if (tags >= 12) s += 2;

  if (/(^|\s)\S{60,}(\s|$)/.test(raw)) s += 2;
  if (/(.)\1{7,}/.test(raw)) s += 2;

  if (urls >= 1 && raw.replace(URL_RE, '').trim().length < 12) s += 2;

  const letters = raw.replace(/[^A-Za-z]/g, '');
  if (letters.length > 20) {
    const upper = raw.replace(/[^A-Z]/g, '').length;
    if (upper / letters.length > 0.8) s += 1;
  }

  if (looksLikeEncodedBlob(raw)) s += 6;
  if (looksLikeNoNaturalLanguage(raw)) s += 4;
  if (looksLikeCode(raw)) s += 3;

  return s;
}

export function shouldHideSpam(event: Pick<NostrEvent, 'content'>): boolean {
  return scoreSpam(event) >= 5;
}

function matchKeywords(lower: string, cfg: SpamFilterConfig): boolean {
  if (!cfg.keywords || !cfg.keywords.length) return false;
  for (const k of cfg.keywords) {
    if (!k) continue;
    const kk = k.toLowerCase();
    if (cfg.keywordsSubstring) {
      if (lower.includes(kk)) return true;
    } else {
      const re = new RegExp(
        '(^|[^\\p{L}\\p{N}_])' +
          kk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
          '([^\\p{L}\\p{N}_]|$)',
        'u'
      );
      if (re.test(lower)) return true;
    }
  }
  return false;
}

export function shouldHideWithExploreConfig(
  event: Pick<NostrEvent, 'content'>,
  text: string,
  cfg: SpamFilterConfig
): boolean {
  if (!event) return false;
  const raw = text || event.content || '';

  if (cfg.hideBlobs && looksLikeEncodedBlob(raw)) return true;
  if (cfg.hideNoNaturalLanguage && looksLikeNoNaturalLanguage(raw)) return true;
  if (cfg.hideCode && looksLikeCode(raw)) return true;
  if (cfg.hideNoText && hasOnlyLinkOrImage(raw)) return true;

  if (cfg.spam && shouldHideSpam(event)) return true;

  const lower = normalizeText(raw);
  if (matchKeywords(lower, cfg)) return true;

  if (cfg.langs && cfg.langs.length) {
    const lang = guessLang(raw);
    if (lang && !cfg.langs.includes(lang)) return true;
  }

  return false;
}

export function loadExploreFilter(): SpamFilterConfig {
  try {
    const raw = localStorage.getItem(EXPLORE_FILTER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EXPLORE_FILTER };
    return { ...DEFAULT_EXPLORE_FILTER, ...(JSON.parse(raw) as Partial<SpamFilterConfig>) };
  } catch {
    return { ...DEFAULT_EXPLORE_FILTER };
  }
}

export function saveExploreFilter(cfg: SpamFilterConfig): void {
  try {
    localStorage.setItem(EXPLORE_FILTER_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
}

export const EXPLORE_WATCH_KEYWORDS_KEY = 'cosanostr-explore-watch-keywords';

export function loadExploreWatchKeywords(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(EXPLORE_WATCH_KEYWORDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((k) => String(k || '').trim().toLowerCase())
          .filter(Boolean)
      )
    );
  } catch {
    return [];
  }
}

export function saveExploreWatchKeywords(keywords: string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(EXPLORE_WATCH_KEYWORDS_KEY, JSON.stringify(keywords));
  } catch {
    // ignore storage errors
  }
}

export function matchesWatchKeywords(text: string, keywords: string[]): boolean {
  if (!keywords.length) return true;
  const normalized = normalizeText(text || '');
  if (!normalized) return false;
  return keywords.some((kw) => {
    const clean = kw.trim().toLowerCase();
    return clean.length > 0 && normalized.includes(clean);
  });
}
