import { config } from "./config.js";

/**
 * OnlyMonster API client (https://omapi.onlymonster.ai, header x-om-auth-token).
 *
 * Every call goes through one spacing limiter that respects the documented limits:
 * 25 req/s per token, 15 req/s per endpoint (lower where documented), and 1 req/s per
 * creator account on fan endpoints. 429s are retried after Retry-After.
 *
 * Only read endpoints plus the two link-creation writes are wrapped. Sending or unsending
 * messages, mass messages, campaigns, subscribing fans, uploads and payouts are never wrapped.
 * Chat messages are deliberately left out too: reading a chat through the API marks it as
 * read on OnlyFans, which would hide new messages from the chatters.
 */

const nextFree = new Map<string, number>();

async function acquire(keys: Array<[string, number]>): Promise<void> {
  const now = Date.now();
  const start = Math.max(now, ...keys.map(([k]) => nextFree.get(k) ?? 0));
  for (const [k, interval] of keys) nextFree.set(k, start + interval);
  if (start > now) await new Promise((r) => setTimeout(r, start - now));
}

export class OnlyMonsterError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

type QueryValue = string | number | boolean | undefined | Array<string | number>;
type Query = Record<string, QueryValue>;

interface CallOptions {
  method?: "GET" | "POST";
  endpointKey: string;
  /** Requests per second allowed for this endpoint (default 15). */
  perSecond?: number;
  accountKey?: string;
  query?: Query;
  body?: unknown;
}

async function call<T>(path: string, opts: CallOptions): Promise<T> {
  if (!config.omToken) throw new OnlyMonsterError(503, "NOT_CONFIGURED", "OM_API_TOKEN is not set in hq-core.");
  const url = new URL(path, config.omBaseUrl);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined || v === "") continue;
    if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, String(item)));
    else url.searchParams.set(k, String(v));
  }

  const keys: Array<[string, number]> = [
    ["token", 40],
    [`endpoint:${opts.endpointKey}`, Math.ceil(1000 / (opts.perSecond ?? 15))],
  ];
  if (opts.accountKey) keys.push([`account:${opts.accountKey}`, 1000]);

  const method = opts.method ?? "GET";
  for (let attempt = 1; ; attempt++) {
    await acquire(keys);
    const res = await fetch(url, {
      method,
      headers: {
        "x-om-auth-token": config.omToken,
        accept: "application/json",
        ...(opts.body ? { "content-type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });

    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get("retry-after") ?? "1");
      await new Promise((r) => setTimeout(r, Math.min(30, Math.max(1, wait)) * 1000));
      continue;
    }
    // Retry GETs once on a gateway error; never retry writes (a 502/504 may still have succeeded).
    if (method === "GET" && (res.status === 502 || res.status === 503 || res.status === 504) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    const text = await res.text();
    let data: any = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const code = typeof data === "object" ? data?.code ?? data?.error?.code : undefined;
      const message = typeof data === "object" ? data?.message ?? data?.error?.message ?? text : text;
      throw new OnlyMonsterError(res.status, code, `OnlyMonster ${res.status}${code ? ` ${code}` : ""}: ${message}`);
    }
    return data as T;
  }
}

export type Platform = "onlyfans" | "fansly";

export interface OmAccount {
  id: string | number;
  platform_account_id: string | number;
  platform: Platform;
  name?: string;
  username?: string;
  subscribe_price?: number;
  custom_label?: string;
  [k: string]: unknown;
}

export interface OmTransaction {
  id: string | number;
  amount: number;
  fan?: { id?: string | number } | null;
  type?: string;
  status?: string;
  timestamp: string;
  [k: string]: unknown;
}

export interface OmSubscription {
  fan?: { id?: string | number } | null;
  price_gross?: number;
  type?: string;
  subscribed_at?: string;
  expires_at?: string;
  [k: string]: unknown;
}

const enc = encodeURIComponent;
const acct = (platform: Platform, id: string) => `/api/v0/platforms/${platform}/accounts/${enc(id)}`;

export const om = {
  // ── Accounts ──────────────────────────────────────────────────────────
  accounts: (q: { limit?: number; cursor?: string; withExpiredSubscriptions?: boolean } = {}) =>
    call<{ accounts: OmAccount[]; nextCursor?: string }>("/api/v0/accounts", { endpointKey: "accounts", query: q }),

  account: (accountId: string) =>
    call<{ account?: OmAccount } & Partial<OmAccount>>(`/api/v0/accounts/${enc(accountId)}`, { endpointKey: "account" }),

  // ── Money ─────────────────────────────────────────────────────────────
  transactions: (platform: Platform, platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: OmTransaction[]; cursor?: string | null }>(`${acct(platform, platformAccountId)}/transactions`, {
      endpointKey: "transactions",
      query: q,
    }),

  subscriptions: (platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: OmSubscription[]; cursor?: string | null }>(`${acct("onlyfans", platformAccountId)}/subscriptions`, {
      endpointKey: "subscriptions",
      query: q,
    }),

  overview: (
    platform: Platform,
    platformAccountId: string,
    q: { from: string; to: string; earnings_type?: "net" | "gross"; include_subscription_revenue: boolean },
  ) =>
    call<Record<string, unknown>>(`${acct(platform, platformAccountId)}/overview-metrics`, {
      endpointKey: `overview:${platform}`,
      query: q,
    }),

  // ── Links ─────────────────────────────────────────────────────────────
  trackingLinks: (platform: Platform, platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: unknown[]; cursor?: string | null }>(`${acct(platform, platformAccountId)}/tracking-links`, {
      endpointKey: "tracking-links",
      query: q,
    }),

  trialLinks: (platform: Platform, platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: unknown[]; cursor?: string | null }>(`${acct(platform, platformAccountId)}/trial-links`, {
      endpointKey: "trial-links",
      query: q,
    }),

  /** Write — only called by the approvals executor after Nyla or Tez approved it. Body: { name }. */
  createTrackingLink: (platform: Platform, platformAccountId: string, body: { name: string }) =>
    call<Record<string, unknown>>(`${acct(platform, platformAccountId)}/tracking-links`, {
      method: "POST",
      endpointKey: "links-write",
      perSecond: 5,
      accountKey: `links:${platformAccountId}`,
      body,
    }),

  /** Write — approvals executor only. Body: { duration_days, expiration_days, claims_limit, name? }. */
  createTrialLink: (
    platform: Platform,
    platformAccountId: string,
    body: { duration_days: number; expiration_days: number; claims_limit: number; name?: string },
  ) =>
    call<Record<string, unknown>>(`${acct(platform, platformAccountId)}/trial-links`, {
      method: "POST",
      endpointKey: "links-write",
      perSecond: 5,
      accountKey: `links:${platformAccountId}`,
      body,
    }),

  // ── Team ──────────────────────────────────────────────────────────────
  members: (q: { limit: number; offset: number }) =>
    call<{ users: Array<{ id: number | string; name?: string; customName?: string; email?: string; createdAt?: string }> }>(
      "/api/v0/members",
      { endpointKey: "members", query: q },
    ),

  userMetrics: (q: { from: string; to: string; offset: number; limit: number; creator_ids?: Array<string | number>; user_ids?: Array<string | number> }) =>
    call<{ items?: unknown[]; [k: string]: unknown }>("/api/v0/users/metrics", { endpointKey: "user-metrics", query: q }),

  // ── Fans ──────────────────────────────────────────────────────────────
  /** Fan ids that exchanged messages in the last 2 days. */
  recentFans: (accountId: string, limit?: number) =>
    call<{ fan_ids: Array<string | number> }>(`/api/v0/accounts/${enc(accountId)}/fans`, {
      endpointKey: "fans",
      accountKey: accountId,
      query: { limit },
    }),

  fan: (accountId: string, fanId: string) =>
    call<{ custom_name?: string | null; username?: string | null; [k: string]: unknown }>(
      `/api/v0/accounts/${enc(accountId)}/fans/${enc(fanId)}`,
      { endpointKey: "fan", accountKey: accountId },
    ),

  fanNotes: (accountId: string, fanId: string, q: { limit?: number; cursor?: string } = {}) =>
    call<{ items: unknown[]; next_cursor?: string | null }>(`/api/v0/accounts/${enc(accountId)}/fans/${enc(fanId)}/notes`, {
      endpointKey: "fan-notes",
      accountKey: accountId,
      query: q,
    }),

  // ── Vault (OnlyFans, read only) ──────────────────────────────────────
  vaultFolders: (accountId: string, q: { limit?: number; offset?: number } = {}) =>
    call<{ items: unknown[]; [k: string]: unknown }>(`/api/v0/accounts/${enc(accountId)}/vault/folders`, {
      endpointKey: "vault-folders",
      perSecond: 5,
      query: q,
    }),

  vaultMedia: (accountId: string, folderId: string, q: { limit?: number; offset?: number; type?: string } = {}) =>
    call<{ items: unknown[]; [k: string]: unknown }>(`/api/v0/accounts/${enc(accountId)}/vault/folders/${enc(folderId)}/medias`, {
      endpointKey: "vault-media",
      perSecond: 5,
      query: q,
    }),

  vaultTags: (accountId: string) =>
    call<{ items: Array<{ id: string | number; name: string }> }>(`/api/v0/accounts/${enc(accountId)}/vault/tags`, {
      endpointKey: "vault-tags",
      perSecond: 5,
    }),
};
