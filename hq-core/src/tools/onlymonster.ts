import { z } from "zod";
import { om } from "../onlymonster.js";
import { syncAccounts, listAccounts } from "../sync.js";
import { query } from "../db.js";
import { isoDate, limit, platform, type ToolSet } from "./common.js";

async function allMembers() {
  const out: Array<{ id: string; name: string }> = [];
  for (let offset = 0; offset < 1000; offset += 50) {
    const page = await om.members({ limit: 50, offset });
    const users = page.users ?? [];
    out.push(...users.map((u) => ({ id: String(u.id), name: u.customName || u.name || u.email || String(u.id) })));
    if (users.length < 50) break;
  }
  return out;
}

export const onlymonsterTools: ToolSet = {
  om_accounts: {
    description:
      "Nyla's connected OnlyFans and Fansly accounts: om_account_id, platform, platform_account_id, name, username. Other om_* tools take one of these ids.",
    input: { refresh: z.boolean().default(false).describe("true = fetch fresh from OnlyMonster") },
    run: async ({ refresh }) => {
      const cached = await listAccounts();
      return refresh || cached.length === 0 ? syncAccounts() : cached;
    },
  },
  om_overview: {
    description: "Live revenue overview from OnlyMonster for a period: totals, subs, tips, messages, posts, spenders, new fans, link revenue.",
    input: {
      platform,
      platform_account_id: z.string(),
      from: isoDate,
      to: isoDate,
      earnings_type: z.enum(["net", "gross"]).default("net"),
      include_subscription_revenue: z.boolean().default(true),
    },
    run: ({ platform, platform_account_id, ...q }) => om.overview(platform, platform_account_id, q),
  },
  om_transactions: {
    description: "Raw transactions straight from OnlyMonster (prefer hq_revenue_summary for totals). Page with cursor.",
    input: { platform, platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform, platform_account_id, ...q }) => om.transactions(platform, platform_account_id, q),
  },
  om_subscriptions: {
    description: "OnlyFans subscription records for a date range (new, renewed, expiry dates). Page with cursor.",
    input: { platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform_account_id, ...q }) => om.subscriptions(platform_account_id, q),
  },
  om_tracking_links: {
    description: "Tracking links created in a date range with clicks and subscribers.",
    input: { platform, platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform, platform_account_id, ...q }) => om.trackingLinks(platform, platform_account_id, q),
  },
  om_trial_links: {
    description: "Free-trial links created in a date range with clicks, claims and limits.",
    input: { platform, platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform, platform_account_id, ...q }) => om.trialLinks(platform, platform_account_id, q),
  },
  om_recent_fans: {
    description: "Fan ids that chatted with an account in the last 2 days (OnlyMonster account id).",
    input: { account_id: z.string(), limit: limit(10000) },
    run: ({ account_id, limit }) => om.recentFans(account_id, limit),
  },
  om_fan: {
    description: "A fan's username and custom name, plus Nyla's notes on him (OnlyFans notes only).",
    input: { account_id: z.string().describe("OnlyMonster account id"), fan_id: z.string(), with_notes: z.boolean().default(true) },
    run: async ({ account_id, fan_id, with_notes }) => {
      const fan = await om.fan(account_id, fan_id);
      const notes = with_notes ? await om.fanNotes(account_id, fan_id, { limit: 20 }).catch(() => ({ items: [] })) : undefined;
      const [stats] = await query(
        `SELECT f.segment, f.lifetime_spend_cents / 100.0 AS lifetime_usd, f.purchases, f.last_purchase_at, f.renews_at, f.sub_status
           FROM fans f JOIN platform_accounts p ON p.platform_account_id = f.platform_account_id
          WHERE p.om_account_id = $1 AND f.fan_id = $2`,
        [account_id, fan_id],
      );
      return { fan, stats: stats ?? null, notes: notes?.items };
    },
  },
  om_members: {
    description: "The OnlyMonster team members (chatters and managers): id and name.",
    input: {},
    run: () => allMembers(),
  },
  om_chatter_metrics: {
    description:
      "Per-chatter numbers for a period: chats, messages, paid messages sold, tips, posts. Names are matched from the team list.",
    input: { from: isoDate, to: isoDate },
    run: async ({ from, to }) => {
      const names = new Map((await allMembers()).map((m) => [m.id, m.name]));
      const rows: any[] = [];
      for (let offset = 0; offset < 1000; offset += 100) {
        const page = await om.userMetrics({ from, to, offset, limit: 100 });
        const items = (page.items ?? (page as any).users ?? []) as any[];
        rows.push(...items);
        if (items.length < 100) break;
      }
      return rows.map((r) => ({
        chatter: names.get(String(r.user_id)) ?? String(r.user_id),
        user_id: r.user_id,
        chats: r.chats_count,
        messages: r.messages_count,
        paid_messages_sent: r.paid_messages_count,
        paid_messages_sold: r.sold_messages_count,
        tips_usd: r.tips_amount_sum,
        posts: r.posts_count,
      }));
    },
  },
  om_vault_folders: {
    description: "Vault folders for an OnlyFans account (10 per page; use offset). Shows counts per media type.",
    input: { account_id: z.string().describe("OnlyMonster account id"), offset: z.number().int().min(0).default(0) },
    run: ({ account_id, offset }) => om.vaultFolders(account_id, { limit: 10, offset }),
  },
  om_vault_media: {
    description: "Media in one vault folder (10 per page; use offset). type: photo, video, audio, gif or all.",
    input: {
      account_id: z.string(),
      folder_id: z.string(),
      type: z.enum(["photo", "video", "audio", "gif", "all"]).default("all"),
      offset: z.number().int().min(0).default(0),
    },
    run: ({ account_id, folder_id, type, offset }) => om.vaultMedia(account_id, folder_id, { limit: 10, offset, type }),
  },
  om_vault_tags: {
    description: "The vault tags defined on an OnlyFans account.",
    input: { account_id: z.string() },
    run: ({ account_id }) => om.vaultTags(account_id),
  },
};
