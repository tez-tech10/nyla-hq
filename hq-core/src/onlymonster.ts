import { config } from "./config.js";

/**
 * OnlyMonster API client (https://omapi.onlymonster.ai, header x-om-auth-token).
 *
 * Every call goes through one spacing limiter that respects the documented limits:
 * 25 req/s per token, 15 req/s per endpoint, and 1 req/s per creator account on the
 * fans, chat-message and /proxy/ endpoints. 429s are retried after Retry-After.
 *
 * Only the endpoints Nyla HQ is allowed to use are implemented here. Sending messages,
 * mass messages, campaigns, subscribing fans and anything payout-related is never wrapped.
 */

const INTERVAL_MS = { token: 40, endpoint: 67, account: 1000 } as const;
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

type Query = Record<string, string | number | boolean | undefined>;

interface CallOptions {
  method?: "GET" | "POST" | "DELETE";
  endpointKey: string;
  accountKey?: string;
  query?: Query;
  body?: unknown;
}

async function call<T>(path: string, opts: CallOptions): Promise<T> {
  if (!config.omToken) throw new OnlyMonsterError(503, "NOT_CONFIGURED", "OM_API_TOKEN is not set in hq-core.");
  const url = new URL(path, config.omBaseUrl);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));

  const keys: Array<[string, number]> = [
    ["token", INTERVAL_MS.token],
    [`endpoint:${opts.endpointKey}`, INTERVAL_MS.endpoint],
  ];
  if (opts.accountKey) keys.push([`account:${opts.accountKey}`, INTERVAL_MS.account]);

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
  id: string;
  platform_account_id: string;
  platform: Platform;
  name?: string;
  username?: string;
  subscribe_price?: number;
  subscription_expiration_date?: string;
  custom_label?: string;
  [k: string]: unknown;
}

export const om = {
  accounts: (q: { limit?: number; cursor?: string; withExpiredSubscriptions?: boolean } = {}) =>
    call<{ accounts: OmAccount[]; nextCursor?: string }>("/api/v0/accounts", { endpointKey: "accounts", query: q }),

  account: (accountId: string) =>
    call<OmAccount>(`/api/v0/accounts/${encodeURIComponent(accountId)}`, { endpointKey: "account" }),

  /** Fan ids that exchanged messages in the last 2 days (OnlyMonster limit). */
  recentFans: (accountId: string, limit?: number) =>
    call<{ fan_ids: string[] }>(`/api/v0/accounts/${encodeURIComponent(accountId)}/fans`, {
      endpointKey: "fans",
      accountKey: accountId,
      query: { limit },
    }),

  transactions: (
    platform: Platform,
    platformAccountId: string,
    q: { start: string; end: string; limit?: number; cursor?: string },
  ) =>
    call<{ items: unknown[]; cursor?: string }>(
      `/api/v0/platforms/${platform}/accounts/${encodeURIComponent(platformAccountId)}/transactions`,
      { endpointKey: "transactions", query: q },
    ),

  subscriptions: (platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: unknown[]; cursor?: string }>(
      `/api/v0/platforms/onlyfans/accounts/${encodeURIComponent(platformAccountId)}/subscriptions`,
      { endpointKey: "subscriptions", query: q },
    ),

  overview: (
    platform: Platform,
    platformAccountId: string,
    q: { from: string; to: string; earnings_type?: "net" | "gross"; include_subscription_revenue: boolean },
  ) =>
    call<Record<string, unknown>>(
      `/api/v0/platforms/${platform}/accounts/${encodeURIComponent(platformAccountId)}/overview-metrics`,
      { endpointKey: `overview:${platform}`, query: q },
    ),

  trackingLinks: (platformAccountId: string, q: { start: string; end: string; limit?: number; cursor?: string }) =>
    call<{ items: unknown[]; cursor?: string }>(
      `/api/v0/platforms/onlyfans/accounts/${encodeURIComponent(platformAccountId)}/tracking-links`,
      { endpointKey: "tracking-links", query: q },
    ),

  /** Write: only ever called by the approvals executor after Nyla or Tez approved it. */
  createTrackingLink: (platformAccountId: string, body: Record<string, unknown>) =>
    call<Record<string, unknown>>(
      `/api/v0/platforms/onlyfans/accounts/${encodeURIComponent(platformAccountId)}/tracking-links`,
      { method: "POST", endpointKey: "links-write", accountKey: `links:${platformAccountId}`, body },
    ),

  /** Write: only ever called by the approvals executor after Nyla or Tez approved it. */
  createTrialLink: (platformAccountId: string, body: Record<string, unknown>) =>
    call<Record<string, unknown>>(
      `/api/v0/platforms/onlyfans/accounts/${encodeURIComponent(platformAccountId)}/trial-links`,
      { method: "POST", endpointKey: "links-write", accountKey: `links:${platformAccountId}`, body },
    ),
};
