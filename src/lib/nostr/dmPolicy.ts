import { getVerifiedIdentity, resolveIdentity } from '../identity/resolver.ts';
import { hexToNpub, npubToHex } from './crypto.ts';
import type { DmPolicy, ProfileMetadata } from '../types.ts';

export const DM_POLICY_KEY = 'cosanostr-dm-policy';
export const DM_DELETED_THREADS_KEY = 'cosanostr-dm-deleted-threads';

export const DEFAULT_DM_POLICY: DmPolicy = {
  blockAll: false,
  blocked: [],
  whitelist: [],
};

export function normalizeDmRuleEntry(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^nostr:/i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function loadDmPolicy(): DmPolicy {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_DM_POLICY };
    const raw = localStorage.getItem(DM_POLICY_KEY);
    if (!raw) return { ...DEFAULT_DM_POLICY };
    const parsed = JSON.parse(raw) as Partial<DmPolicy>;
    return {
      blockAll: Boolean(parsed.blockAll),
      blocked: Array.isArray(parsed.blocked)
        ? [...new Set(parsed.blocked.map((x) => normalizeDmRuleEntry(String(x))).filter(Boolean))]
        : [],
      whitelist: Array.isArray(parsed.whitelist)
        ? [...new Set(parsed.whitelist.map((x) => normalizeDmRuleEntry(String(x))).filter(Boolean))]
        : [],
    };
  } catch {
    return { ...DEFAULT_DM_POLICY };
  }
}

export function saveDmPolicy(policy: DmPolicy): DmPolicy {
  const clean: DmPolicy = {
    blockAll: Boolean(policy.blockAll),
    blocked: [...new Set(policy.blocked.map((x) => normalizeDmRuleEntry(x)).filter(Boolean))],
    whitelist: [...new Set(policy.whitelist.map((x) => normalizeDmRuleEntry(x)).filter(Boolean))],
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DM_POLICY_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore
  }
  return clean;
}

export function loadDeletedDmThreads(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const parsed = JSON.parse(localStorage.getItem(DM_DELETED_THREADS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function saveDeletedDmThreads(map: Record<string, number>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(DM_DELETED_THREADS_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function markDmThreadsDeleted(peerHexes: string[], timestampSec?: number): Record<string, number> {
  const current = loadDeletedDmThreads();
  const ts = timestampSec ?? Math.floor(Date.now() / 1000);
  for (const hex of peerHexes) {
    const lower = hex.toLowerCase();
    current[lower] = Math.max(current[lower] || 0, ts);
  }
  saveDeletedDmThreads(current);
  return current;
}

export function clearDeletedDmThread(peerHex: string): void {
  const current = loadDeletedDmThreads();
  const lower = peerHex.toLowerCase();
  if (lower in current) {
    delete current[lower];
    saveDeletedDmThreads(current);
  }
}

export function matchesPeerRule(
  ruleRaw: string,
  peerHex: string,
  profileCache: Map<string, ProfileMetadata>,
  resolvedHexMap?: Record<string, string>
): boolean {
  const rule = normalizeDmRuleEntry(ruleRaw);
  const targetHex = peerHex.toLowerCase();
  if (!rule || !targetHex) return false;

  // 1. Direct hex match
  if (/^[0-9a-f]{64}$/.test(rule)) {
    return rule === targetHex;
  }

  // 2. Direct npub / nprofile match
  if (rule.startsWith('npub1') || rule.startsWith('nprofile1')) {
    const decoded = npubToHex(rule);
    return decoded === targetHex;
  }

  // 3. Pre-resolved map match (domain / nip05 -> hex)
  if (resolvedHexMap && resolvedHexMap[rule]?.toLowerCase() === targetHex) {
    return true;
  }

  // 4. Match against peer profile metadata & locally verified identities
  const meta = profileCache.get(targetHex);
  const npub = hexToNpub(targetHex);
  const verified = npub ? getVerifiedIdentity(npub) : {};
  const metaNip05 = String(meta?.nip05 || verified?.nip05 || '').trim().toLowerCase();
  const metaDomain = String(meta?.domain || verified?.domain || verified?.ens || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const metaNip05Domain = metaNip05.includes('@') ? metaNip05.split('@').pop() || '' : '';

  if (rule.includes('@')) {
    return metaNip05 === rule;
  }

  // Domain rule (matches exact domain or NIP-05 domain suffix)
  return (
    metaDomain === rule ||
    metaNip05Domain === rule ||
    (metaDomain.endsWith(`.${rule}`) && metaDomain.length > rule.length + 1)
  );
}

export function isPeerAllowedForDm(
  peerHex: string,
  policy: DmPolicy,
  profileCache: Map<string, ProfileMetadata>,
  resolvedHexMap?: Record<string, string>
): boolean {
  if (!peerHex) return false;
  if (policy.blockAll) {
    return policy.whitelist.some((rule) =>
      matchesPeerRule(rule, peerHex, profileCache, resolvedHexMap)
    );
  }
  return !policy.blocked.some((rule) =>
    matchesPeerRule(rule, peerHex, profileCache, resolvedHexMap)
  );
}

export async function resolveDmPolicyEntries(
  entries: string[]
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const unique = [...new Set(entries.map((e) => normalizeDmRuleEntry(e)).filter(Boolean))];
  await Promise.all(
    unique.map(async (entry) => {
      if (/^[0-9a-f]{64}$/.test(entry)) {
        out[entry] = entry;
        return;
      }
      if (entry.startsWith('npub1') || entry.startsWith('nprofile1')) {
        const hex = npubToHex(entry);
        if (hex) out[entry] = hex;
        return;
      }
      try {
        const res = await resolveIdentity(entry);
        if (res.hex) out[entry] = res.hex.toLowerCase();
      } catch {
        // ignore unresolvable entries
      }
    })
  );
  return out;
}
