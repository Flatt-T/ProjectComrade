// The browser's side of the API.
//
// The access token is held in memory only — never in localStorage, where any script on the
// page could read it. The long-lived refresh token lives in an httpOnly cookie the page
// cannot touch, so a reload calls /api/auth/refresh to get a new access token and carries on.
import type {
  AdBreak, BarterOffer, ConsentState, Entitlements, HistoryPage, InvoiceSummary, MatchRecord, Me, MmoAwayReport,
  MmoNotification, MmoNotificationPrefs, MmoNotifyChannel, PackPrice, PlanPrice, PlayDecision,
  PlayKind, PlayerRecord, ProposalPage, ReleaseInfo, SubscriptionState, Tier, TierPlan,
} from '@comrade/contracts';

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

let accessToken = '';
let expiresAt = 0;
const tokenListeners = new Set<(token: string) => void>();

export function currentToken(): string { return accessToken; }

/** Tell interested parties (the room socket) that who we are has changed. */
export function onToken(listener: (token: string) => void): () => void {
  tokenListeners.add(listener);
  return () => tokenListeners.delete(listener);
}

function setToken(token: string, expiresIn = 0) {
  accessToken = token;
  // Refresh a minute early so a request never goes out with a token about to expire.
  expiresAt = token ? Date.now() + Math.max(0, expiresIn - 60) * 1000 : 0;
  for (const listener of tokenListeners) listener(token);
}

interface Options { method?: string; body?: unknown; raw?: Blob; auth?: boolean; retry?: boolean }

async function request<T>(path: string, options: Options = {}): Promise<T> {
  const { method = 'GET', body, raw, auth = true, retry = true } = options;
  if (auth && accessToken && expiresAt && Date.now() > expiresAt) await refresh().catch(() => undefined);
  const headers: Record<string, string> = {};
  if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (raw) headers['Content-Type'] = raw.type;
  else if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(path, {
    method,
    headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    credentials: 'same-origin',
  });

  if (response.status === 401 && auth && retry && accessToken) {
    // The token expired mid-flight: refresh once, then replay the request.
    const refreshed = await refresh().catch(() => false);
    if (refreshed) return request<T>(path, { ...options, retry: false });
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const payload: unknown = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const error = payload as { error?: string; code?: string };
    throw new ApiError(response.status, error.error || `Request failed (${response.status})`, error.code);
  }
  return payload as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body });
const patchJson = <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body });
const remove = <T>(path: string, body?: unknown) => request<T>(path, { method: 'DELETE', body });

export interface SessionResponse { accessToken: string; idToken: string; expiresIn: number; me: Me }

/** Exchange the session cookie for an access token. Resolves false when there is no session. */
export async function refresh(): Promise<boolean> {
  try {
    const session = await request<SessionResponse>('/api/auth/refresh', { method: 'POST', auth: false, retry: false });
    setToken(session.accessToken, session.expiresIn);
    return true;
  } catch {
    // A failed cookie refresh must not wipe a still-valid access token — that is what
    // dumped signed-in commanders onto the login screen while they clicked around.
    if (!accessToken || (expiresAt && Date.now() > expiresAt)) setToken('');
    return false;
  }
}

export interface TierTable {
  tiers: TierPlan[];
  termsVersion: string;
  authEnabled: boolean;
  billingEnabled: boolean;
  /** True when a third-party network is wired; drives the legal pages' wording. */
  adsConfigured: boolean;
}

export interface MeResponse {
  profile: Me['profile'] | null;
  entitlements: Entitlements;
  consent: ConsentState | null;
  open?: boolean;
}

export const api = {
  tiers: () => get<TierTable>('/api/tiers'),
  me: () => get<MeResponse>('/api/me'),

  handleAvailable: (handle: string) => post<{ available: boolean; reason: string | null }>('/api/auth/handle', { handle }),
  register: (body: { handle: string; email: string; password: string; terms: boolean; personalisedAds: boolean; marketingEmail: boolean }) =>
    post<{ confirmRequired: boolean; handle: string }>('/api/auth/register', body),
  confirm: (email: string, code: string) => post<{ confirmed: boolean }>('/api/auth/confirm', { email, code }),
  resend: (email: string) => post<{ sent: boolean }>('/api/auth/resend', { email }),
  async signIn(email: string, password: string): Promise<Me> {
    const session = await request<SessionResponse>('/api/auth/login', { method: 'POST', body: { email, password }, auth: false });
    setToken(session.accessToken, session.expiresIn);
    return session.me;
  },
  async signOut(): Promise<void> {
    await post('/api/auth/logout').catch(() => undefined);
    setToken('');
  },
  forgot: (email: string) => post<{ sent: boolean }>('/api/auth/forgot', { email }),
  reset: (email: string, code: string, password: string) => post<{ reset: boolean }>('/api/auth/reset', { email, code, password }),

  updateProfile: (body: { displayName?: string; country?: string; favouriteFaction?: string }) => patchJson<Me>('/api/me', body),
  setConsent: (body: Partial<Pick<ConsentState, 'terms' | 'personalisedAds' | 'marketingEmail'>>) => post<ConsentState>('/api/me/consent', body),
  changePassword: (previous: string, proposed: string) => post<{ changed: boolean }>('/api/me/password', { previous, proposed }),
  changeEmail: (email: string) => post<{ pendingEmail: string }>('/api/me/email', { email }),
  confirmEmail: (code: string) => post<Me>('/api/me/email/confirm', { code }),
  cancelEmailChange: () => post<{ cancelled: boolean }>('/api/me/email/cancel'),
  uploadAvatar: (image: Blob) => request<Me>('/api/me/avatar', { method: 'PUT', raw: image }),
  removeAvatar: () => remove<Me>('/api/me/avatar'),
  eraseAccount: () => remove<{ erased: boolean }>('/api/me', { confirm: 'DELETE' }),

  plans: () => get<{ prices: PlanPrice[]; packs: PackPrice[]; currency: string; configured: boolean }>('/api/billing/plans'),
  checkout: (tier: Tier, voucher?: string) =>
    post<{ url: string }>('/api/billing/checkout', { tier, voucher: voucher || undefined }),
  checkoutPack: (returnPath?: string, voucher?: string) =>
    post<{ url: string }>('/api/billing/checkout', { pack: 'battle', returnPath, voucher: voucher || undefined }),
  portal: (returnPath?: string) => post<{ url: string }>('/api/billing/portal', { returnPath }),
  subscription: () => get<{ subscription: SubscriptionState | null; tier: Tier }>('/api/billing/subscription'),
  previewChange: (tier: Tier) => post<{ tier: Tier; amountDue: number | null; currency: string | null; immediate: boolean; nextRenewal: string | null }>('/api/billing/preview', { tier }),
  changeTier: (tier: Tier) => post<{ subscription: SubscriptionState | null; tier: Tier; direction: 'up' | 'down' }>('/api/billing/change', { tier }),
  cancelSubscription: (cancel: boolean) => post<{ subscription: SubscriptionState | null }>('/api/billing/cancel', { cancel }),
  invoices: () => get<{ invoices: InvoiceSummary[] }>('/api/billing/invoices'),
  syncBilling: (session?: string) => post<Me>('/api/billing/sync', session ? { session } : {}),

  playCheck: (style: string, map: string, personalised: boolean) =>
    get<PlayDecision>(`/api/play/check?style=${encodeURIComponent(style)}&map=${encodeURIComponent(map)}&personalised=${personalised}`),
  adImpression: (body: { token: string; provider: string; filled: boolean; seconds: number }) =>
    post<{ recorded: boolean }>('/api/ads/impression', body),
  startAdCredit: (kind: PlayKind, personalised: boolean) =>
    post<{ ad: AdBreak; kind: PlayKind; seconds: number }>('/api/play/ad-credit', { kind, personalised }),
  completeAdCredit: (token: string) =>
    post<{ granted: boolean; kind: PlayKind; entitlements: Entitlements }>('/api/play/ad-credit/complete', { token }),

  history: (cursor?: string) => get<HistoryPage>(`/api/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
  commander: (handle: string) => get<CommanderResponse>(`/api/players/${encodeURIComponent(handle)}`),
  match: (id: string) => get<MatchRecord>(`/api/matches/${encodeURIComponent(id)}`),
  reportResult: (id: string, body: Record<string, unknown>) =>
    post<MatchRecord>(`/api/matches/${encodeURIComponent(id)}/result`, body),

  proposals: () => get<ProposalPage>('/api/proposals'),
  vote: (id: string, value: 1 | -1) => post<ProposalPage>(`/api/proposals/${encodeURIComponent(id)}/vote`, { value }),
  unvote: (id: string) => remove<ProposalPage>(`/api/proposals/${encodeURIComponent(id)}/vote`),

  earlyAccess: () => get<{ items: Record<string, ReleaseInfo> }>('/api/content/early-access'),

  // Persistent world (PW25): notification prefs, inbox and the offline timeline.
  mmoNotifications: () => get<MmoNotificationsResponse>('/api/mmo/notifications'),
  mmoSetNotifyPref: (channel: MmoNotifyChannel, enabled: boolean) =>
    request<MmoNotificationsResponse>('/api/mmo/notifications/prefs', { method: 'PUT', body: { channel, enabled } }),
  mmoMarkNotificationsRead: (ids?: string[]) =>
    post<{ marked: number }>('/api/mmo/notifications/read', ids ? { ids } : {}),
  mmoAwayReport: () => get<MmoAwayReport>('/api/mmo/away-report'),
  mmoPushKey: () => get<{ publicKey: string; configured: boolean }>('/api/mmo/push-key'),
  mmoPushSubscribe: (endpoint: string, keys: unknown) =>
    post<{ subscribed: boolean }>('/api/mmo/push-subscriptions', { endpoint, keys }),
  mmoPushUnsubscribe: (endpoint: string) =>
    remove<{ subscribed: boolean }>('/api/mmo/push-subscriptions', { endpoint }),
  mmoProtection: () => get<MmoProtectionResponse>('/api/mmo/protection'),
  mmoTradeOffers: () => get<MmoTradeOffersResponse>('/api/mmo/trade-offers'),
  mmoPlayers: () => get<MmoPlayersResponse>('/api/mmo/players'),
  mmoRegions: () => get<MmoRegionsResponse>('/api/mmo/regions'),
  mmoTransfers: () => get<MmoTransfersResponse>('/api/mmo/transfers'),
  mmoWorldMap: (regionId: string) => get<MmoWorldMapResponse>(`/api/mmo/world/map?region=${encodeURIComponent(regionId)}`),
  mmoAlliance: () => get<MmoAllianceResponse>('/api/mmo/alliance'),
  mmoObjectives: () => get<MmoObjectivesResponse>('/api/mmo/objectives'),
  mmoLadder: (board: 'player' | 'alliance' = 'player', period: '30d' | 'all' = '30d') =>
    get<MmoLadderResponse>(`/api/mmo/ladder?board=${board}&period=${period}`),
  // PW28: the universal world's selectable sets per loadout slot.
  mmoLoadoutCatalogue: () => get<MmoLoadoutCatalogue>('/api/mmo/loadout-catalogue'),
  // ADR 015: bring-your-own Stellar wallet (503 while the bridge is off).
  mmoWallet: () => get<MmoWalletResponse>('/api/mmo/wallet'),
  mmoWalletChallenge: (address: string) =>
    post<{ ok: true; challengeId: string; message: string; expiresAt: string }>('/api/mmo/wallet/challenge', { address }),
  mmoWalletVerify: (challengeId: string, signature: string) =>
    post<{ linked: true; address: string; linkedAt: string }>('/api/mmo/wallet/verify', { challengeId, signature }),
  mmoWalletUnlink: () => remove<{ linked: false }>('/api/mmo/wallet'),
};

export interface MmoWalletResponse {
  link: { address: string; linkedAt: string } | null;
  exports: { exportId: string; credits: number; tokens: number; state: 'PENDING_DEBIT' | 'REJECTED' | 'DEBITED' | 'SUBMITTING' | 'COMPLETED' | 'PAYOUT_FAILED'; reason: string | null; txHash: string | null; createdAt: string }[];
  claimable: { importId: string; source: 'chain' | 'refund'; credits: number; tokens: number; createdAt: string }[];
  network: 'testnet' | 'public';
  asset: { code: string; issuer: string };
  limits: { creditsPerToken: number; minExportCredits: number; maxExportCredits: number; playerDailyExportCredits: number; globalDailyExportCredits: number; linkCooldownMs: number };
}

export interface MmoLoadoutChoice {
  key: string; packId: string; packName: string; factionIds: string[];
  label: string; blurb: string; count: number;
}
export interface MmoLoadoutCatalogue {
  slots: { id: string; label: string }[];
  choices: Record<string, MmoLoadoutChoice[]>;
}

export interface MmoLadderRow { board: string; subject_id: string; period: string; points: string }
export interface MmoLadderResponse { board: string; period: string; rows: MmoLadderRow[] }

export interface MmoObjectiveRow {
  objectiveId: string;
  kind: string;
  period: 'daily' | 'weekly';
  periodKey: string;
  title: string;
  target: number;
  progress: number;
  status: 'active' | 'claimed' | 'expired';
  rewardSeconds: number;
  claimedAt: string | null;
}
export interface MmoObjectivesResponse { objectives: MmoObjectiveRow[] }

export interface MmoPlayerRow {
  player_id: string;
  display_name: string;
  region_id: string | null;
}
export interface MmoPlayersResponse { self: string; players: MmoPlayerRow[] }

export interface MmoRegionRow {
  region_id: string;
  label: string;
  lifecycle: string;
  settled: boolean;
  players: number;
}
export interface MmoRegionsResponse { regions: MmoRegionRow[] }

/** THU-2943: tiles of the continuous world around a region; region ids only where the player has forces. */
export interface MmoWorldMapResponse {
  here: { x: number; y: number; kind: string } | null;
  tiles: { x: number; y: number; kind: string; regionId: string | null; home: boolean; present: boolean }[];
}

export interface MmoTransferRow {
  transferId: string;
  entityId: string;
  sourceRegionId: string;
  destRegionId: string;
  state: string;
  createdAt: string;
}
export interface MmoTransfersResponse { transfers: MmoTransferRow[] }

export interface MmoAllianceMember {
  playerId: string;
  role: 'leader' | 'officer' | 'member';
  permissions: { station: boolean; reinforce: boolean; trade: boolean; unitTransfer: boolean };
}
export interface MmoAllianceResponse {
  alliance: {
    allianceId: string; name: string;
    role: 'leader' | 'officer' | 'member'; maxMembers: number;
  } | null;
  members: MmoAllianceMember[];
  invites: { alliance_id: string; name: string; invited_by: string }[];
}

export interface MmoProtectionResponse {
  now: number;
  availableSeconds: number;
  nightlySeconds: number;
  earnedSeconds: number;
  compounds: {
    compoundId: string;
    regionId: string;
    state: string;
    record: {
      kind: string;
      status: 'armed' | 'active';
      armedSeconds: number;
      remainingSeconds: number | null;
      endsAt: string | null;
    } | null;
  }[];
}

export interface MmoNotificationsResponse {
  prefs: MmoNotificationPrefs;
  notifications: MmoNotification[];
  unread: number;
}

export interface MmoTradeOfferRow {
  offer_id: string;
  region_id: string;
  from_player_id: string;
  to_player_id: string;
  payload: BarterOffer;
  status: string;
  expires_at: string;
  created_at: string;
}

export interface MmoTradeOffersResponse {
  incoming: MmoTradeOfferRow[];
  outgoing: MmoTradeOfferRow[];
}

export interface CommanderResponse extends PlayerRecord {
  profile: {
    handle: string; displayName?: string; country?: string;
    hasAvatar: boolean; avatarVersion: number; memberSince: string;
  };
}

/** Money as Stripe reports it: minor units plus a currency code. */
export function money(minor: number | null | undefined, currency = 'gbp'): string {
  if (minor === null || minor === undefined) return '—';
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency: currency.toUpperCase() }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

export function avatarUrl(handle: string, version: number): string {
  return `/api/avatars/${encodeURIComponent(handle)}?v=${version}`;
}
