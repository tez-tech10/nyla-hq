import { Bot, InlineKeyboard, type Context } from "grammy";
import type { Message } from "grammy/types";
import { config } from "./config.js";
import { query } from "./db.js";
import { agentForBotUsername, groupChatIds, groupKeyForChat, groups, mentionFor, getAgent } from "./agents.js";
import { routeQuestion } from "./router.js";
import {
  decide,
  execute,
  getApproval,
  markCardUpdated,
  markPosted,
  reviewedSincePosted,
  unpostedApprovals,
  type ApprovalRow,
} from "./approvals.js";

type Log = { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

const OPEN_ROUND_WINDOW_MIN = 10;

function senderOf(msg: Message, botId: number): string {
  const from = msg.from;
  if (!from) return "other";
  if (String(from.id) === config.nylaTgId) return "nyla";
  if (String(from.id) === config.adminTgId) return "tez";
  if (from.id === botId) return "hq";
  if (from.is_bot) return agentForBotUsername(from.username) ?? "other";
  return "other";
}

function textOf(msg: Message): string {
  return msg.text ?? msg.caption ?? "";
}

/** True when the message is addressed to a specific bot, so the router must stay out. */
function addressedToBot(msg: Message): boolean {
  const text = textOf(msg).trimStart();
  if (text.startsWith("/")) return true;
  const entities = msg.entities ?? msg.caption_entities ?? [];
  const leadingMention = entities.find((e) => e.offset === 0 && (e.type === "mention" || e.type === "text_mention"));
  if (leadingMention) return true;
  const replyFrom = msg.reply_to_message?.from;
  return Boolean(replyFrom?.is_bot);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function approvalText(row: ApprovalRow): string {
  const agent = getAgent(row.agent)?.name ?? row.agent;
  const payload = JSON.stringify(row.payload ?? {}, null, 1);
  const status =
    row.status === "pending"
      ? "Waiting for Nyla or Tez"
      : `${row.status.toUpperCase()}${row.decided_by ? ` by ${row.decided_by}` : ""}`;
  const review = row.review_status
    ? `<b>Audrey:</b> ${{ approved: "✅ looks right", changes: "✏️ needs changes", blocked: "⛔ do not approve" }[row.review_status]}` +
      (row.review_notes ? ` — ${escapeHtml(row.review_notes.slice(0, 600))}` : "") +
      "\n"
    : row.status === "pending"
      ? "<b>Audrey:</b> not reviewed yet\n"
      : "";
  const result = row.result ? `\n<b>Result:</b> <code>${escapeHtml(JSON.stringify(row.result).slice(0, 600))}</code>` : "";
  return (
    `<b>Approval #${row.id}</b> · ${escapeHtml(agent)}\n` +
    `${escapeHtml(row.summary)}\n` +
    `<b>Action:</b> <code>${escapeHtml(row.action)}</code>\n` +
    (payload !== "{}" ? `<b>Details:</b> <code>${escapeHtml(payload.slice(0, 1200))}</code>\n` : "") +
    review +
    `<b>Status:</b> ${escapeHtml(status)}${result}`
  );
}

export function startHqBot(log: Log): { stop: () => Promise<void> } | undefined {
  if (!config.hqBotToken) {
    log.info({}, "TG_HQ_TOKEN not set: HQ bot disabled");
    return undefined;
  }
  const bot = new Bot(config.hqBotToken);
  const botId = Number(config.hqBotToken.split(":")[0]);
  const approverIds = new Set([config.nylaTgId, config.adminTgId]);

  async function record(msg: Message, sender: string, roundId: string | null) {
    await query(
      `INSERT INTO room_messages (group_chat_id, tg_message_id, sender, reply_to, text, round_id)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (group_chat_id, tg_message_id) DO NOTHING`,
      [String(msg.chat.id), msg.message_id, sender, msg.reply_to_message?.message_id ?? null, textOf(msg).slice(0, 8000), roundId],
    );
  }

  async function openRoundFor(chatId: string, agentId: string): Promise<{ id: string; expected_agents: string[] } | undefined> {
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
    const [round] = await query<{ expected_agents: string[]; status: string; question_msg_id: string }>(
      `UPDATE rounds SET status = 'summarizing' WHERE id = $1 AND status = 'open'
       RETURNING expected_agents, status, question_msg_id`,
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
      // Atlas' reply closes it; otherwise the sweeper closes it later.
    } else {
      await query(`UPDATE rounds SET status = 'closed', closed_at = now() WHERE id = $1`, [roundId]);
      if (answered.length === 0) {
        await bot.api.sendMessage(chatId, `No agent answered round #${roundId}. Tez: check the hermes service logs.`);
      }
    }
  }

  // ── Group messages: record, route, track rounds ─────────────────────
  bot.on(["message", "edited_message"], async (ctx: Context) => {
    const msg = ctx.message ?? ctx.editedMessage;
    if (!msg) return;
    const chatId = String(msg.chat.id);
    const groupKey = groupKeyForChat(chatId);
    if (!groupKey) return; // only the configured groups are handled
    const sender = senderOf(msg, botId);

    // An agent answering inside an open round.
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

    // Route Nyla's (or Tez's) plain questions in field groups.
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

  // ── Approve / Deny buttons ──────────────────────────────────────────
  bot.callbackQuery(/^ap:(\d+):(yes|no)$/, async (ctx) => {
    const [, id, verdict] = ctx.match as RegExpMatchArray;
    const userId = String(ctx.from.id);
    if (!approverIds.has(userId)) {
      return ctx.answerCallbackQuery({ text: "Only Nyla or Tez can decide approvals.", show_alert: true });
    }
    const by = userId === config.nylaTgId ? "Nyla" : "Tez";
    const decided = await decide(id, verdict === "yes", by);
    if (!decided) {
      const current = await getApproval(id);
      return ctx.answerCallbackQuery({ text: `Already ${current?.status ?? "handled"}.` });
    }
    await ctx.answerCallbackQuery({ text: verdict === "yes" ? "Approved" : "Denied" });
    const final = verdict === "yes" ? await execute(decided) : decided;
    await ctx.editMessageText(approvalText(final), { parse_mode: "HTML" }).catch(() => undefined);
  });

  bot.catch((err) => log.error({ err: err.error }, "hq bot error"));

  // ── Timers: post new approvals, close timed-out rounds ──────────────
  const execChat = groupChatIds.exec;
  const approvalTimer = setInterval(async () => {
    if (!execChat) return;
    try {
      for (const row of await unpostedApprovals()) {
        const keyboard = new InlineKeyboard().text("✅ Approve", `ap:${row.id}:yes`).text("❌ Deny", `ap:${row.id}:no`);
        const sent = await bot.api.sendMessage(execChat, approvalText(row), { parse_mode: "HTML", reply_markup: keyboard });
        await markPosted(row.id, execChat, sent.message_id);
      }
    } catch (err) {
      log.error({ err }, "posting approvals failed");
    }
  }, 5_000);

  // Audrey's verdicts land after a card is posted: refresh those cards in place.
  const reviewTimer = setInterval(async () => {
    try {
      for (const row of await reviewedSincePosted()) {
        const keyboard = new InlineKeyboard().text("✅ Approve", `ap:${row.id}:yes`).text("❌ Deny", `ap:${row.id}:no`);
        await bot.api
          .editMessageText(String(row.tg_chat_id), Number(row.tg_message_id), approvalText(row), {
            parse_mode: "HTML",
            reply_markup: keyboard,
          })
          .catch((err) => log.error({ err, id: row.id }, "approval card refresh failed"));
        await markCardUpdated(row.id);
      }
    } catch (err) {
      log.error({ err }, "review refresh failed");
    }
  }, 15_000);

  // Monday training report from Cara Academy results (posted by the HQ bot, no LLM cost).
  const teamChat = groupChatIds.team;
  const trainingTimer = setInterval(async () => {
    if (!teamChat) return;
    try {
      const [due] = await query<{ week: string }>(
        `SELECT to_char(date_trunc('week', now() AT TIME ZONE $1), 'YYYY-MM-DD') AS week
          WHERE extract(isodow FROM now() AT TIME ZONE $1) = 1 AND extract(hour FROM now() AT TIME ZONE $1) >= 10
            AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'training_report_week'
                             AND value = to_char(date_trunc('week', now() AT TIME ZONE $1), 'YYYY-MM-DD'))`,
        [config.timezone],
      );
      if (!due) return;
      await query(
        `INSERT INTO settings (key, value) VALUES ('training_report_week', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [due.week],
      );
      const rows = await query<{ name: string; sessions: number; avg: string; best: number; last: number; refreshers: number; assessments: number }>(
        `SELECT name, COUNT(*)::int AS sessions, ROUND(AVG(score)) AS avg, MAX(score) AS best,
                (ARRAY_AGG(score ORDER BY created_at DESC))[1] AS last,
                COUNT(*) FILTER (WHERE refresher_assigned)::int AS refreshers,
                COUNT(*) FILTER (WHERE kind = 'assessment')::int AS assessments
           FROM training_sessions WHERE created_at >= now() - interval '7 days'
          GROUP BY name ORDER BY avg DESC`,
      );
      const lines = rows.length
        ? rows.map(
            (r) =>
              `• ${escapeHtml(r.name)}: ${r.sessions} session${r.sessions === 1 ? "" : "s"}, avg ${r.avg}, last ${r.last}` +
              (r.assessments ? `, ${r.assessments} assessment` : "") +
              (r.refreshers ? ` — refresher assigned` : ""),
          )
        : ["No practice sessions this week."];
      await bot.api.sendMessage(teamChat, `<b>Cara Academy — last 7 days</b>\n${lines.join("\n")}`, { parse_mode: "HTML" });
    } catch (err) {
      log.error({ err }, "training report failed");
    }
  }, 10 * 60_000);

  const roundTimer = setInterval(async () => {
    try {
      const due = await query<{ id: string; chat_id: string }>(
        `SELECT id, chat_id FROM rounds WHERE status = 'open' AND created_at < now() - ($1 || ' seconds')::interval`,
        [String(config.roundTimeoutSec)],
      );
      for (const r of due) await finalizeRound(r.id, r.chat_id);
      await query(
        `UPDATE rounds SET status = 'closed', closed_at = now()
          WHERE status = 'summarizing' AND created_at < now() - interval '15 minutes'`,
      );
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
      clearInterval(approvalTimer);
      clearInterval(roundTimer);
      clearInterval(reviewTimer);
      clearInterval(trainingTimer);
      await bot.stop();
    },
  };
}
