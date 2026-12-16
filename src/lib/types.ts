export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
  _relays?: string[];
}

export interface UnsignedNostrEvent {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
  pubkey?: string;
}

export interface ProfileMetadata {
  name?: string;
  display_name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  nip05?: string;
  domain?: string;
  lud16?: string;
  lud06?: string;
  website?: string;
  [key: string]: unknown;
}

export type RelayStatus = 'online' | 'connecting' | 'offline';
export type DnssecStatus = 'verified' | 'ad_authenticated' | 'unsigned' | 'failed';

export type RelayRole = 'home' | 'outbox' | 'indexer' | 'personal';
export type Nip66RelayStatus = 'healthy' | 'degraded' | 'dead';

export interface Nip11Limitation {
  max_message_length?: number;
  max_subscriptions?: number;
  max_filters?: number;
  max_limit?: number;
  max_subid_length?: number;
  auth_required?: boolean;
  payment_required?: boolean;
  min_pow_difficulty?: number;
  restricted_writes?: boolean;
}

export interface Nip11Info {
  name?: string;
  description?: string;
  pubkey?: string;
  contact?: string;
  supported_nips?: number[];
  software?: string;
  version?: string;
  limitation?: Nip11Limitation;
  fetchedAt?: number;
}

export interface PersonalRelayConfig {
  enabled: boolean;
  url: string;
  preferFirst: boolean;
}

export interface RelayConfig {
  url: string;
  read: boolean;
  write: boolean;
}

export interface RelayRuntimeState extends RelayConfig {
  status: RelayStatus;
  latencyMs: number | null;
  eventsReceived: number;
  lastError: string | null;
  failureCount: number;
  nextRetryAt: number;
  dnssecStatus?: DnssecStatus;
  resolvedIp?: string;
  viaDnsProxy?: boolean;
  daneActive?: boolean;
  role?: RelayRole;
  activeSubs?: number;
  queuedReqs?: number;
  rateLimitedUntil?: number;
  rateLimitHits?: number;
  maxSubs?: number;
  reqsPerSec?: number;
  nip11?: Nip11Info;
  authRequired?: boolean;
  authAuthenticated?: boolean;
  score?: number;
  nip66Status?: Nip66RelayStatus;
}

export interface DnsServerConfig {
  ip: string;
  label: string;
}

export interface ResolverSettings {
  activeDnsIp: string;
  dnssecEnabled: boolean;
  useCustomDnsForRelays: boolean;
  allowLocalDns: boolean;
  dohFallbackEnabled: boolean;
}

export type FollowVisibility = 'private' | 'public';

export interface FollowEntry {
  npub: string;
  domain: string | null;
  nip05: string | null;
  type: 'domain' | 'nip05' | 'npub';
  visibility?: FollowVisibility;
  addedAt: number;
  relayHint?: string;
  petname?: string;
}

export interface SpamFilterConfig {
  spam: boolean;
  hideBlobs: boolean;
  hideNoNaturalLanguage: boolean;
  hideCode: boolean;
  hideNoText: boolean;
  keywords: string[];
  keywordsSubstring: boolean;
  langs: string[];
}

export interface AppDirectoryEntry {
  id?: string;
  name: string;
  description: string;
  image: string;
  domain: string;
  github: string;
  icon: string;
  category: string;
  install: boolean;
  installUrl?: string;
  featured?: boolean;
  developer?: string;
}

export type AuthMethod = 'local' | 'nip07' | 'nip46' | 'nip55';

export interface EncryptedKeyVault {
  salt: string;
  iv: string;
  data: string;
  pubHex?: string;
  npub?: string;
}

export interface PinHashRecord {
  salt: string;
  hash: string;
  iterations: number;
  updatedAt: number;
}

export interface SignerSession {
  method: AuthMethod;
  pubHex: string;
  npub: string;
  bunkerUri?: string;
  nip55Package?: string;
}

export type IdentityKind =
  | 'npub'
  | 'nprofile'
  | 'nevent'
  | 'note'
  | 'hex'
  | 'nip05'
  | 'ens'
  | 'hns_tld'
  | 'hns_sld'
  | 'icann';

export type VerificationStatus =
  | 'verified_nip05'
  | 'verified_dns_txt'
  | 'verified_ens_txt'
  | 'claimed_unverified'
  | 'mismatch'
  | 'not_found';

export type ThemePreference = 'system' | 'light' | 'dark';

export interface TxtProfileFields {
  pfp?: string;
  bg?: string;
  ln?: string;
  socials: Array<{ key: string; label: string; value: string; href: string }>;
  wallets: Array<{ key: string; label: string; value: string }>;
  rawRecords: string[];
}

export interface ResolvedIdentity {
  query: string;
  kind: IdentityKind;
  npub: string | null;
  hex: string | null;
  domain: string | null;
  nip05: string | null;
  ensName?: string | null;
  ethAddress?: string | null;
  verificationStatus: VerificationStatus;
  verificationDetail: string;
  relays: string[];
  txtFields: TxtProfileFields;
  cachedAt: number;
}

export interface NotificationItem {
  id: string;
  type: 'reply' | 'mention' | 'reaction' | 'repost' | 'zap';
  event: NostrEvent;
  targetEventId?: string;
  created_at: number;
  read: boolean;
}

export interface DirectMessageItem {
  id: string;
  senderPubHex: string;
  recipientPubHex: string;
  content: string;
  created_at: number;
  protocol: 'nip17' | 'nip04';
}

export interface PublishResult {
  event: NostrEvent;
  acceptedRelays: string[];
  rejectedRelays: Array<{ url: string; reason: string }>;
}

export type NavView =
  | 'home'
  | 'explore'
  | 'notifications'
  | 'messages'
  | 'following'
  | 'bookmarks'
  | 'profile'
  | 'apps'
  | 'settings';

export type WalletType = 'nwc' | 'nip60' | 'clinkdeb' | 'webln' | 'lnaddress';

export interface WalletConnection {
  id: string;
  type: WalletType;
  label: string;
  uriOrEndpoint: string;
  mintUrl?: string;
  lud16?: string;
  active: boolean;
  connectedAt: number;
  lastBalanceSats?: number | null;
}

export interface DmPolicy {
  blockAll: boolean;
  blocked: string[];
  whitelist: string[];
}
