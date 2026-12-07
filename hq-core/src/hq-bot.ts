import { Bot, InlineKeyboard, type Context } from "grammy";
import type { Message } from "grammy/types";
import { config } from "./config.js";
import { pool, query } from "./db.js";
import { agents, agentForBotUsername, groupChatIds, groupKeyForChat, groups, mentionFor, getAgent } from "./agents.js";
import { routeQuestion } from "./router.js";
import {
  cardsToRefresh,
  decide,
  execute,
  expireStale,
  getApproval,
  markCardUpdated,
  markPosted,
  requestChanges,
  revokePermission,
  unpostedApprovals,
  type ApprovalRow,
} from "./approvals.js";
import { audit, clearPauseCache, notify } from "./guard.js";
import { setAgentModel, agentModelOverrides, redeployHermes } from "./models.js";
import { createLoginLink } from "./dashboard.js";

type Log = { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

const OPEN_ROUND_WINDOW_MIN = 10;

const ownerIds = () => new Set(config.ownerTgIds.length ? config.ownerTgIds : [config.nylaTgId, config.adminTgId]);
const ownerName = (id: string) => (id === config.nylaTgId ? "Nyla" : id === config.adminTgId ? "Tez" : `owner ${id}`);

function senderOf(msg: Message, botId: number): string {
  const from = msg.from;
  if (!from) return "other";
  if (String(from.id) === config.nylaTgId) return "nyla";
  if (String(from.id) === config.adminTgId) return "tez";
  if (from.id === botId) return "hq";
  if (from.is_bot) return agentForBotUsername(from.username) ?? "other";
  return "other";
}

const textOf = (msg: Message) => msg.text ?? msg.caption ?? "";

/** True when the message is addressed to a specific bot, so the router must stay out. */
function addressedToBot(msg: Message): boolean {
  const text = textOf(msg).trimStart();
  if (text.startsWith("/")) return true;
  const entities = msg.entities ?? msg.caption_entities ?? [];
  if (entities.find((e) => e.offset === 0 && (e.type === "mention" || e.type === "text_mention"))) return true;
  return Boolean(msg.reply_to_message?.from?.is_bot);
}

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const STATUS_LABEL: Record<string, string> = {
  pending: "Waiting for a decision",
  approved: "APPROVED",
  denied: "DENIED",
  changes_requested: "CHANGES REQUESTED",
  expired: "EXPIRED (no answer, nothing was done)",
  executed: "DONE",
  failed: "FAILED",
};

export function approvalText(row: ApprovalRow): string {
  const agent = getAgent(row.agent)?.name ?? row.agent;
  const d = row.details ?? {};
  const payload = JSON.stringify(row.payload ?? {}, null, 1);
  const who = row.level === 2 ? "Atlas, Nyla or Tez" : "Nyla or Tez";
  const lines: string[] = [
    `<b>Approval #${row.id}</b> · ${escapeHtml(agent)} · ${escapeHtml(row.workspace_id ?? "")} · level ${row.level}`,
    escapeHtml(row.summary),
  ];
  if (d.rationale) lines.push(`<b>Why:</b> ${escapeHtml(String(d.rationale).slice(0, 500))}`);
  if (d.evidence) lines.push(`<b>Evidence:</b> ${escapeHtml(String(d.evidence).slice(0, 500))}`);
  if (d.cost_usd !== undefined) lines.push(`<b>Cost:</b> $${Number(d.cost_usd).toFixed(2)}`);
  if (d.risk) lines.push(`<b>Risk:</b> ${escapeHtml(String(d.risk).slice(0, 300))}`);
  if (d.alternatives) lines.push(`<b>Alternatives:</b> ${escapeHtml(String(d.alternatives).slice(0, 300))}`);
  if (d.recommendation) lines.push(`<b>Recommendation:</b> ${escapeHtml(String(d.recommendation).slice(0, 300))}`);
  lines.push(`<b>Action:</b> <code>${escapeHtml(row.action)}</code>`);
  if (payload !== "{}") lines.push(`<b>Exact details:</b> <code>${escapeHtml(payload.slice(0, 1000))}</code>`);
  if (row.review_status) {
    const v = { approved: "✅ looks right", changes: "✏️ needs changes", blocked: "⛔ do not approve" }[row.review_status];
    lines.push(`<b>Audrey:</b> ${v}${row.review_notes ? ` — ${escapeHtml(row.review_notes.slice(0, 500))}` : ""}`);
  } else if (row.status === "pending") {
    lines.push("<b>Audrey:</b> not reviewed yet");
  }
  if (row.standing_permission_id) lines.push(`<b>Pre-approved</b> by standing permission #${row.standing_permission_id}`);
  if (row.changes_notes) lines.push(`<b>Changes asked:</b> ${escapeHtml(row.changes_notes.slice(0, 500))}`);
  const status = row.status === "pending" ? `${STATUS_LABEL.pending} from ${who}` : STATUS_LABEL[row.status] ?? row.status;
  lines.push(`<b>Status:</b> ${status}${row.decided_by && row.status !== "pending" ? ` · ${escapeHtml(row.decided_by)}` : ""}`);
  if (row.status === "pending" && row.expires_at) {
    lines.push(`<i>Expires ${new Date(row.expires_at).toISOString().slice(0, 16).replace("T", " ")} UTC — no answer means no.</i>`);
  }
  if (row.result) lines.push(`<b>Result:</b> <code>${escapeHtml(JSON.stringify(row.result).slice(0, 500))}</code>`);
  return lines.join("\n");
}

const approvalKeyboard = (id: string) =>
  new InlineKeyboard().text("✅ Approve", `ap:${id}:yes`).text("✏️ Changes", `ap:${id}:chg`).text("❌ Deny", `ap:${id}:no`);

/** Tell the requesting agent what happened, in its home group, so it can carry on. */
async function tellAgent(row: ApprovalRow) {
  const agent = getAgent(row.agent);
  if (!agent) return;
  const verdict =
    row.status === "executed" || row.status === "approved"
      ? `approved${row.status === "executed" ? " and done" : ""}. Go ahead with exactly what was approved.`
      : row.status === "changes_requested"
        ? `sent back for changes: "${row.changes_notes}". Revise and request a new approval.`
        : row.status === "expired"
          ? "expired with no answer. Do not do it; ask again only if it still matters."
          : row.status === "failed"
            ? `approved but failed: ${JSON.stringify(row.result).slice(0, 300)}`
            : "denied. Do not do it.";
  await notify(agent.home, `${mentionFor(agent.id)} approval #${row.id} (${row.summary.slice(0, 120)}) was ${verdict}`);
}

export function startHqBot(log: Log): { stop: () => Promise<void> } | undefined {
  if (!config.hqBotToken) {
    log.info({}, "TG_HQ_TOKEN not set: HQ bot disabled");
    return undefined;
  }
  const bot = new Bot(config.hqBotToken);
  const botId = Number(config.hqBotToken.split(":")[0]);
  /** Telegram message id of a "reply with changes" prompt → approval id. */
  const changePrompts = new Map<number, string>();
  /** Approval ids Audrey blocked that the owner tapped once (second tap within 60 s overrides). */
  const overrideArmed = new Map<string, number>();

  async function record(msg: Message, sender: string, roundId: string | null) {
    await query(
      `INSERT INTO room_messages (group_chat_id, tg_message_id, sender, reply_to, text, round_id)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (group_chat_id, tg_message_id) DO NOTHING`,
      [String(msg.chat.id), msg.message_id, sender, msg.reply_to_message?.message_id ?? null, textOf(msg).slice(0, 8000), roundId],
    );
  }

  async function openRoundFor(chatId: string, agentId: string) {
    const [row] = await query<{ id: string; expected_agents: string[] }>(
      `SELECT id, expected_agents FROM rounds
        WHERE chat_id = $1 AND status = 'open' AND $2 = ANY(expected_agents)
          AND created_at > now() - ($3 || ' minutes')::interval
        ORDER BY created_at DESC LIMIT 1`,
      [chatId, agentId, String(OPEN_ROUND_WINDOW_MIN)],
    );
    return row;
  }

  async function finalizeRound(roundId: string, chatId: string) {
    const [round] = await query<{ expected_agents: string[]; question_msg_id: string }>(
      `UPDATE rounds SET status = 'summarizing' WHERE id = $1 AND status = 'open' RETURNING expected_agents, question_msg_id`,
      [roundId],
    );
    if (!round) return;
    const answered = await query<{ sender: string }>(
      `SELECT DISTINCT sender FROM room_messages WHERE round_id = $1 AND sender = ANY($2::text[])`,
      [roundId, round.expected_agents],
    );
    if (round.expected_agents.length >= 2 && answered.length >= 2) {
      const names = answered.map((a) => getAgent(a.sender)?.name ?? a.sender).join(", ");
      await bot.api.sendMessage(
        chatId,
        `${mentionFor("atlas")} round #${roundId} is in (${answered.length} of ${round.expected_agents.length}: ${names}). ` +
          `Read it with hq_room_round (round_id ${roundId}) and give Nyla the summary.`,
        { reply_parameters: { message_id: Number(round.question_msg_id), allow_sending_without_reply: true } },
      );
    } else {
      await query(`UPDATE rounds SET status = 'closed', closed_at = now() WHERE id = $1`, [roundId]);
      if (answered.length === 0) await bot.api.sendMessage(chatId, `No agent answered round #${roundId}. Tez: check the hermes logs.`);
    }
  }

  const isOwner = (ctx: Context) => ownerIds().has(String(ctx.from?.id ?? ""));

  // ── Owner commands ──────────────────────────────────────────────────
  bot.command("pause", async (ctx) => {
    if (!isOwner(ctx)) return;
    const [scopeRaw, ...rest] = (ctx.match ?? "").trim().split(/\s+/);
    const scope = (scopeRaw || "all").toLowerCase();
    if (scope !== "all" && !getAgent(scope)) return ctx.reply(`Unknown agent "${scope}". Use /pause all or /pause <agent id>.`);
    await query(`INSERT INTO pauses (scope, reason, paused_by) VALUES ($1,$2,$3)`, [scope, rest.join(" ") || null, ownerName(String(ctx.from!.id))]);
    clearPauseCache();
    await audit({ actor: `owner:${ctx.from!.id}`, action: "pause", input: { scope }, outcome: "ok" });
    await ctx.reply(
      scope === "all"
        ? "⏸ Everything is paused. Agents can't use tools or AI until /resume all."
        : `⏸ ${getAgent(scope)!.name} is paused until /resume ${scope}.`,
    );
  });

  bot.command("resume", async (ctx) => {
    if (!isOwner(ctx)) return;
    const scope = ((ctx.match ?? "").trim().split(/\s+/)[0] || "all").toLowerCase();
    const rows = await query(
      `UPDATE pauses SET resumed_at = now(), resumed_by = $2 WHERE resumed_at IS NULL AND ($1 = 'all' OR scope = $1) RETURNING id`,
      [scope, ownerName(String(ctx.from!.id))],
    );
    clearPauseCache();
    await audit({ actor: `owner:${ctx.from!.id}`, action: "resume", input: { scope }, outcome: "ok" });
    await ctx.reply(rows.length ? `▶️ Resumed (${scope}).` : "Nothing was paused.");
  });

  bot.command("ai", async (ctx) => {
    if (!isOwner(ctx)) return;
    const overrides = await agentModelOverrides();
    const kb = new InlineKeyboard();
    agents
      .filter((a) => a.model_switchable)
      .forEach((a, i) => {
        const m = overrides[a.id] ?? a.model;
        kb.text(`${a.name}: ${m === "grok" ? "Grok" : "Haiku"}`, `ai:${a.id}`);
        if (i % 2 === 1) kb.row();
      });
    await ctx.reply("Tap an agent to switch it between Haiku (cheaper) and Grok. Changes apply after hermes restarts.", {
      reply_markup: kb,
    });
  });

  bot.callbackQuery(/^ai:([a-z-]+)$/, async (ctx) => {
    if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Only the owner can switch models.", show_alert: true });
    const agent = getAgent(ctx.match![1]!);
    if (!agent?.model_switchable) return ctx.answerCallbackQuery({ text: "Not switchable." });
    const overrides = await agentModelOverrides();
    const next = (overrides[agent.id] ?? agent.model) === "grok" ? "haiku" : "grok";
    await setAgentModel(agent.id, next, ownerName(String(ctx.from.id)));
    const restarted = await redeployHermes().catch((err) => (log.error({ err }, "hermes redeploy failed"), false));
    await ctx.answerCallbackQuery({ text: `${agent.name} → ${next === "grok" ? "Grok" : "Haiku"}` });
    await ctx.reply(
      `${agent.name} now uses ${next === "grok" ? "Grok" : "Haiku"}. ` +
        (restarted ? "Restarting the agents (about a minute)." : "It applies the next time hermes restarts (Railway → hermes → Redeploy)."),
    );
  });

  bot.command("dashboard", async (ctx) => {
    if (!isOwner(ctx)) return;
    if (ctx.chat?.type !== "private") {
      return ctx.reply("Open a private chat with me and send /dashboard there: login links are never posted in groups.");
    }
    const link = await createLoginLink(String(ctx.from!.id));
    if (!link) return ctx.reply("The dashboard address (PUBLIC_URL) is not set yet. Tez needs to add it in Railway.");
    await audit({ actor: `owner:${ctx.from!.id}`, action: "dashboard.link", outcome: "ok" });
    await ctx.reply(`Your login link (works once, for 10 minutes):\n${link}\n\nDon't forward it.`, { link_preview_options: { is_disabled: true } });
  });

  bot.command("permissions", async (ctx) => {
    if (!isOwner(ctx)) return;
    const rows = await query<{ id: string; workspace_id: string; agent: string; action: string; limits: unknown; expires_at: Date }>(
      `SELECT id, workspace_id, agent, action, limits, expires_at FROM standing_permissions
        WHERE revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 20`,
    );
    if (!rows.length) return ctx.reply("No standing permissions. Every external action needs an approval.");
    for (const r of rows) {
      await ctx.reply(
        `#${r.id} · ${getAgent(r.agent)?.name ?? r.agent} · ${r.workspace_id}\n${r.action} within ${JSON.stringify(r.limits)}\nuntil ${r.expires_at.toISOString().slice(0, 10)}`,
        { reply_markup: new InlineKeyboard().text("Revoke", `sp:${r.id}:revoke`) },
      );
    }
  });

  bot.callbackQuery(/^sp:(\d+):revoke$/, async (ctx) => {
    if (!isOwner(ctx)) return ctx.answerCallbackQuery({ text: "Only the owner can revoke.", show_alert: true });
    const row = await revokePermission(ctx.match![1]!, ownerName(String(ctx.from.id)));
    await audit({ actor: `owner:${ctx.from.id}`, action: "standing.revoke", input: { id: ctx.match![1] }, outcome: row ? "ok" : "error" });
    await ctx.answerCallbackQuery({ text: row ? "Revoked" : "Already revoked" });
    await ctx.editMessageText(`${ctx.callbackQuery.message?.text ?? ""}\n\nREVOKED`).catch(() => undefined);
  });

  bot.command("approvals", async (ctx) => {
    if (!isOwner(ctx)) return;
    const rows = await query<{ id: string; agent: string; summary: string; level: number }>(
      `SELECT id, agent, summary, level FROM approvals WHERE status = 'pending' AND expires_at > now() ORDER BY level DESC, requested_at`,
    );
    await ctx.reply(
      rows.length
        ? rows.map((r) => `#${r.id} (L${r.level}) ${getAgent(r.agent)?.name ?? r.agent}: ${r.summary.slice(0, 100)}`).join("\n")
        : "Nothing waiting for you.",
    );
  });

  // ── Group messages: changes replies, record, route, rounds ───────────
  bot.on(["message", "edited_message"], async (ctx: Context) => {
    const msg = ctx.message ?? ctx.editedMessage;
    if (!msg) return;

    // Owner replying to a "what should change?" prompt.
    const promptId = msg.reply_to_message?.message_id;
    if (ctx.message && promptId && changePrompts.has(promptId) && isOwner(ctx)) {
      const id = changePrompts.get(promptId)!;
      changePrompts.delete(promptId);
      const row = await requestChanges(id, textOf(msg) || "(no notes)", ownerName(String(ctx.from!.id)));
      await audit({ actor: `owner:${ctx.from!.id}`, action: "approval.changes", approvalId: id, outcome: row ? "ok" : "error" });
      if (!row) return void (await ctx.reply(`#${id} can no longer be changed (already decided or expired).`));
      await tellAgent(row);
      await ctx.reply(`Sent back to ${getAgent(row.agent)?.name ?? row.agent}.`);
      return;
    }

    const chatId = String(msg.chat.id);
    const groupKey = groupKeyForChat(chatId);
    if (!groupKey) return;
    const sender = senderOf(msg, botId);

    if (getAgent(sender)) {
      if (sender === "atlas") {
        const [summarizing] = await query<{ id: string }>(
          `UPDATE rounds SET status = 'closed', closed_at = now()
            WHERE id = (SELECT id FROM rounds WHERE chat_id = $1 AND status = 'summarizing' ORDER BY created_at DESC LIMIT 1)
            RETURNING id`,
          [chatId],
        );
        if (summarizing) return record(msg, sender, summarizing.id);
      }
      const round = await openRoundFor(chatId, sender);
      await record(msg, sender, round?.id ?? null);
      if (round) {
        const [{ n }] = await query<{ n: number }>(
          `SELECT COUNT(DISTINCT sender)::int AS n FROM room_messages WHERE round_id = $1 AND sender = ANY($2::text[])`,
          [round.id, round.expected_agents],
        );
        if (n >= round.expected_agents.length) await finalizeRound(round.id, chatId);
      }
      return;
    }

    await record(msg, sender, null);

    if (!ctx.message || !groups[groupKey]?.router) return;
    if (sender !== "nyla" && sender !== "tez") return;
    const text = textOf(msg).trim();
    if (!text || addressedToBot(msg)) return;

    const decision = await routeQuestion(groupKey, text);
    const mentions = decision.agents.map(mentionFor).join(" ");
    const who = sender === "nyla" ? "Nyla" : "Tez";
    const routed = await ctx.reply(`${mentions} — ${who} asks:\n\n${text.slice(0, 3500)}`, {
      reply_parameters: { message_id: msg.message_id },
    });
    const [round] = await query<{ id: string }>(
      `INSERT INTO rounds (chat_id, question_msg_id, question, asked_by, expected_agents, routed_msg_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [chatId, msg.message_id, text.slice(0, 8000), sender, decision.agents, routed.message_id],
    );
    await record(routed, "hq", round.id);
    log.info({ round: round.id, agents: decision.agents, reason: decision.reason }, "routed question");
  });

  // ── Approve / Changes / Deny ────────────────────────────────────────
  bot.callbackQuery(/^ap:(\d+):(yes|no|chg)$/, async (ctx) => {
    const [, id, verdict] = ctx.match as RegExpMatchArray;
    const userId = String(ctx.from.id);
    if (!ownerIds().has(userId)) {
      return ctx.answerCallbackQuery({ text: "Only the owner can decide approvals.", show_alert: true });
    }
    const by = ownerName(userId);
    if (verdict === "chg") {
      const current = await getApproval(id!);
      if (current?.status !== "pending") return ctx.answerCallbackQuery({ text: `Already ${current?.status ?? "handled"}.` });
      await ctx.answerCallbackQuery();
      const prompt = await ctx.reply(`What should change on #${id}? Reply to this message.`, {
        reply_markup: { force_reply: true, selective: true },
      });
      changePrompts.set(prompt.message_id, id!);
      return;
    }
    if (verdict === "yes") {
      const current = await getApproval(id!);
      if (current?.review_status === "blocked" && (overrideArmed.get(id!) ?? 0) < Date.now() - 60_000) {
        overrideArmed.set(id!, Date.now());
        return ctx.answerCallbackQuery({
          text: "Audrey blocked this (see her note). Tap Approve again within 60 seconds only if you are sure it is lawful and within platform rules.",
          show_alert: true,
        });
      }
      overrideArmed.delete(id!);
    }
    const decided = await decide(id!, verdict === "yes", by);
    await audit({ actor: `owner:${userId}`, action: `approval.${verdict === "yes" ? "approve" : "deny"}`, approvalId: id, outcome: decided ? "ok" : "error" });
    if (!decided) {
      const current = await getApproval(id!);
      return ctx.answerCallbackQuery({ text: `Already ${current?.status ?? "handled"}.` });
    }
    await ctx.answerCallbackQuery({ text: verdict === "yes" ? "Approved" : "Denied" });
    const final = verdict === "yes" ? await execute(decided) : decided;
    await ctx.editMessageText(approvalText(final), { parse_mode: "HTML" }).catch(() => undefined);
    await markCardUpdated(final.id);
    await tellAgent(final);
  });

  bot.catch((err) => log.error({ err: err.error }, "hq bot error"));

  // ── Timers ──────────────────────────────────────────────────────────
  const execChat = groupChatIds.exec;

  const approvalTimer = setInterval(async () => {
    try {
      // Expire silence, run pre-approved (standing permission) actions, post new cards.
      for (const row of await expireStale()) await tellAgent(row);
      const auto = await query<ApprovalRow>(
        `SELECT * FROM approvals WHERE status = 'approved' AND standing_permission_id IS NOT NULL AND executed_at IS NULL LIMIT 10`,
      );
      for (const row of auto) await tellAgent(await execute(row));
      if (!execChat) return;
      for (const row of await unpostedApprovals()) {
        const sent = await bot.api.sendMessage(execChat, approvalText(row), { parse_mode: "HTML", reply_markup: approvalKeyboard(row.id) });
        await markPosted(row.id, execChat, sent.message_id);
      }
    } catch (err) {
      log.error({ err }, "approval timer failed");
    }
  }, 5_000);

  const cardTimer = setInterval(async () => {
    try {
      for (const row of await cardsToRefresh()) {
        await bot.api
          .editMessageText(String(row.tg_chat_id), Number(row.tg_message_id), approvalText(row), {
            parse_mode: "HTML",
            ...(row.status === "pending" ? { reply_markup: approvalKeyboard(row.id) } : {}),
          })
          .catch((err) => log.error({ err, id: row.id }, "approval card refresh failed"));
        await markCardUpdated(row.id);
      }
    } catch (err) {
      log.error({ err }, "card refresh failed");
    }
  }, 15_000);

  // Notifications outbox: anything hq-core wants said in Telegram.
  const notifyTimer = setInterval(async () => {
    try {
      const { rows } = await pool.query<{ id: string; chat_key: string; text: string }>(
        `SELECT id, chat_key, text FROM notifications WHERE sent_at IS NULL AND error IS NULL
          ORDER BY (priority = 'urgent') DESC, created_at LIMIT 20`,
      );
      for (const n of rows) {
        const chat = n.chat_key.startsWith("dm:") ? n.chat_key.slice(3) : groupChatIds[n.chat_key];
        if (!chat) {
          await pool.query(`UPDATE notifications SET error = 'no chat configured' WHERE id = $1`, [n.id]);
          continue;
        }
        try {
          await bot.api.sendMessage(chat, n.text);
          await pool.query(`UPDATE notifications SET sent_at = now() WHERE id = $1`, [n.id]);
        } catch (err) {
          await pool.query(`UPDATE notifications SET error = $2 WHERE id = $1`, [n.id, String((err as Error).message).slice(0, 500)]);
        }
      }
    } catch (err) {
      log.error({ err }, "notification delivery failed");
    }
  }, 4_000);

  const roundTimer = setInterval(async () => {
    try {
      const due = await query<{ id: string; chat_id: string }>(
        `SELECT id, chat_id FROM rounds WHERE status = 'open' AND created_at < now() - ($1 || ' seconds')::interval`,
        [String(config.roundTimeoutSec)],
      );
      for (const r of due) await finalizeRound(r.id, r.chat_id);
      await query(`UPDATE rounds SET status = 'closed', closed_at = now() WHERE status = 'summarizing' AND created_at < now() - interval '15 minutes'`);
    } catch (err) {
      log.error({ err }, "round sweeper failed");
    }
  }, 10_000);

  bot
    .start({
      allowed_updates: ["message", "edited_message", "callback_query"],
      onStart: (me) => log.info({ username: me.username }, "HQ bot started"),
    })
    .catch((err) => log.error({ err }, "HQ bot stopped"));

  return {
    stop: async () => {
      [approvalTimer, cardTimer, notifyTimer, roundTimer].forEach(clearInterval);
      await bot.stop();
    },
  };
}
