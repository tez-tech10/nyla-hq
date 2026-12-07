// Nyla HQ owner dashboard. Plain ES modules, no build step.
const $ = (sel, root = document) => root.querySelector(sel);
const view = $("#view");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (n, digits = 0) =>
  n === null || n === undefined || Number.isNaN(Number(n)) ? "—" : Number(n).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: digits, minimumFractionDigits: digits });
const pct = (n) => (n === null || n === undefined ? "—" : `${Number(n) > 0 ? "+" : ""}${Number(n).toFixed(1)}%`);
const when = (d) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const day = (d) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "—");

let state = { ws: localStorage.getItem("hq-ws") || "nyla", workspaces: [] };

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), 2800);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: opts.body ? { "content-type": "application/json" } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    showLogin();
    throw new Error("login required");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function showLogin() {
  document.body.innerHTML = `<div class="login card">
    <h2 style="justify-content:center">Nyla HQ</h2>
    <p>Send <code>/dashboard</code> to the HQ bot in a private Telegram chat. It replies with a login link that works once, for 10 minutes.</p>
    <p class="muted">Only Nyla and Tez can sign in.</p></div>`;
}

// ── Charts (inline SVG, no library) ─────────────────────────────────────
function lineChart(points, { target, height = 180, money = true } = {}) {
  if (!points.length) return `<div class="empty">No data yet</div>`;
  if (points.length < 2) return `<div class="empty">One day so far (${esc(points[0].label)}: ${money ? usd(points[0].y) : esc(points[0].y)}). The trend appears after a few days.</div>`;
  const W = 640, H = height, L = 48, R = 12, T = 12, B = 24;
  const ys = points.map((p) => Number(p.y) || 0);
  const max = Math.max(1, ...ys, target ?? 0) * 1.1;
  const x = (i) => L + (i * (W - L - R)) / Math.max(1, points.length - 1);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  const path = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(Number(p.y) || 0).toFixed(1)}`).join(" ");
  const area = `${path} L${x(points.length - 1)},${H - B} L${L},${H - B} Z`;
  const ticks = [0, 0.5, 1].map((f) => max * f);
  const fmt = (v) => (money ? (v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${Math.round(v)}`) : Math.round(v));
  const every = Math.ceil(points.length / 6);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img">
    ${ticks.map((t) => `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/><text class="label" x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`).join("")}
    ${target ? `<line class="target" x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}"/><text class="label" x="${W - R}" y="${y(target) - 4}" text-anchor="end">target ${fmt(target)}</text>` : ""}
    <path class="area" d="${area}"/><path class="line" d="${path}"/>
    ${points.map((p, i) => (i % every === 0 || i === points.length - 1 ? `<text class="label" x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(p.label)}</text>` : "")).join("")}
  </svg>`;
}

function bars(items, { money = true } = {}) {
  if (!items.length) return `<div class="empty">No data yet</div>`;
  const max = Math.max(...items.map((i) => Number(i.value) || 0), 0.0001);
  return `<div class="grid" style="gap:8px">${items
    .map(
      (i) => `<div><div class="row-flex" style="justify-content:space-between"><span>${esc(i.label)}</span><span class="mono">${money ? usd(i.value, 2) : esc(i.value)}</span></div>
      <div class="bar"><span style="width:${Math.max(2, (Number(i.value) / max) * 100)}%"></span></div></div>`,
    )
    .join("")}</div>`;
}

const scoreClass = (s) => (s === null || s === undefined ? "" : s >= 75 ? "ok" : s >= 60 ? "warn" : "bad");
const paceClass = (st) => ({ on_track: "ok", slightly_behind: "warn", behind: "bad" })[st] || "";

// ── Pages ────────────────────────────────────────────────────────────────
const pages = {
  async overview() {
    const [o, series] = await Promise.all([api("/api/overview"), api(`/api/revenue?ws=${state.ws}&days=30`)]);
    $("#asof").textContent = `As of ${when(o.as_of)}`;
    setBadge("approvals", o.pending_approvals);
    setBadge("alerts", o.open_alerts);
    const ws = o.workspaces.find((w) => w.id === state.ws) || o.workspaces[0];
    const syncOld = o.sync?.oldest_ok && Date.now() - new Date(o.sync.oldest_ok).getTime() > 3 * 3600_000;
    $("#banner").innerHTML = [
      o.paused.length ? `<div class="bad"><span>⏸ Paused: ${o.paused.map((p) => esc(p.scope)).join(", ")} (by ${esc(o.paused[0].paused_by)})</span><button class="small" data-resume="all">Resume all</button></div>` : "",
      syncOld || o.sync?.errors ? `<div class="warn">OnlyMonster data is ${o.sync?.errors ? "reporting errors" : "more than 3 hours old"}: numbers may be out of date.</div>` : "",
    ].join("");
    if (!ws) return (view.innerHTML = `<div class="empty">No workspaces yet.</div>`);
    const target = ws.pace?.target_usd;
    view.innerHTML = `
      <div class="grid k4">
        <div class="card kpi"><div class="label">Revenue today</div><div class="value">${usd(ws.revenue_today_usd)}</div><div class="sub">${esc(ws.name)}</div></div>
        <div class="card kpi"><div class="label">Last 7 days</div><div class="value">${usd(ws.revenue_7d_usd)}</div><div class="sub ${ws.revenue_7d_change_pct >= 0 ? "up" : "down"}">${pct(ws.revenue_7d_change_pct)} vs previous 7 days</div></div>
        <div class="card kpi"><div class="label">Month projection</div><div class="value">${usd(ws.pace?.projected_month_usd)}</div>
          <div class="sub">${target ? `${ws.pace.pace_pct}% of ${usd(target)} <span class="pill ${paceClass(ws.pace.status)}">${esc(ws.pace.status.replace(/_/g, " "))}</span>` : "No target set (Settings)"}</div></div>
        <div class="card kpi"><div class="label">Health</div><div class="value">${ws.health?.score ?? "—"}<span class="muted" style="font-size:14px">/100</span></div><div class="sub">${ws.health ? `last saved ${day(ws.health.day)} · coverage ${ws.health.coverage_pct}% · <a href="#/health">live</a>` : `Saved daily · <a href="#/health">see live</a>`}</div></div>
      </div>
      <div class="grid k2 section">
        <div class="card"><h2>Revenue per day, last 30 days <span class="muted">full days only · refunds excluded</span></h2>${lineChart(series.slice(0, -1).map((p) => ({ y: p.usd, label: day(p.day) })), { target: target ? target / 30 : undefined })}</div>
        <div class="card"><h2>Needs you</h2>
          <table><tbody>
            <tr><td>Approvals waiting</td><td class="num"><a href="#/approvals">${o.pending_approvals}</a></td></tr>
            <tr><td>Open alerts</td><td class="num"><a href="#/alerts">${o.open_alerts}</a></td></tr>
            <tr><td>Open tasks (${esc(ws.name)})</td><td class="num"><a href="#/tasks">${ws.tasks.open}</a></td></tr>
            <tr><td>Overdue tasks</td><td class="num ${ws.tasks.overdue ? "down" : ""}">${ws.tasks.overdue}</td></tr>
            <tr><td>AI spend today / 30 days</td><td class="num">${usd(o.ai_spend_usd.today, 2)} / ${usd(o.ai_spend_usd.last_30d, 2)}</td></tr>
          </tbody></table>
        </div>
      </div>
      <div class="section"><h2>All workspaces</h2><div class="card table-wrap"><table>
        <thead><tr><th>Workspace</th><th>Status</th><th class="num">Today</th><th class="num">7 days</th><th class="num">Projection</th><th>Pace</th><th class="num">Health</th><th class="num">Overdue</th></tr></thead>
        <tbody>${o.workspaces
          .map(
            (w) => `<tr><td><a href="#/overview" data-ws="${esc(w.id)}">${esc(w.name)}</a> <span class="muted">${esc(w.kind)}</span></td><td><span class="pill">${esc(w.status)}</span></td>
          <td class="num">${usd(w.revenue_today_usd)}</td><td class="num">${usd(w.revenue_7d_usd)}</td><td class="num">${usd(w.pace?.projected_month_usd)}</td>
          <td>${w.pace?.target_usd ? `<span class="pill ${paceClass(w.pace.status)}">${w.pace.pace_pct}%</span>` : `<span class="muted">no target</span>`}</td>
          <td class="num"><span class="pill ${scoreClass(w.health?.score)}">${w.health?.score ?? "—"}</span></td><td class="num">${w.tasks.overdue}</td></tr>`,
          )
          .join("")}</tbody></table></div></div>`;
  },

  async approvals() {
    const status = new URLSearchParams(location.hash.split("?")[1] || "").get("status") || "pending";
    const rows = await api(`/api/approvals?status=${status}`);
    setBadge("approvals", status === "pending" ? rows.length : undefined);
    view.innerHTML = `<div class="row-flex" style="margin-bottom:14px">${["pending", "changes_requested", "approved", "executed", "denied", "expired", "all"]
      .map((s) => `<a class="pill ${s === status ? "accent" : ""}" href="#/approvals?status=${s}">${s.replace("_", " ")}</a>`)
      .join("")}</div>
      <div class="grid">${rows.length ? rows.map(approvalCard).join("") : `<div class="card empty">Nothing here.</div>`}</div>`;
  },

  async tasks() {
    const [tasks, history] = await Promise.all([api(`/api/tasks?ws=${state.ws}`), api("/api/tasks/history")]);
    view.innerHTML = `<div class="card table-wrap"><h2>Ranked by business impact <span class="muted">security, compliance and hard deadlines first</span></h2>
      ${tasks.length ? `<table><thead><tr><th class="num">#</th><th>Task</th><th>Owner</th><th>Due</th><th class="num">Priority</th><th>Why</th><th></th></tr></thead><tbody>
      ${tasks
        .map(
          (t, i) => `<tr><td class="num muted">${i + 1}</td><td><strong>${esc(t.title)}</strong><div class="muted">${esc(t.kind)}${t.depends_on?.length ? ` · after #${t.depends_on.join(", #")}` : ""}</div></td>
        <td>${esc(t.owner ?? "—")}</td><td class="${t.due_at && new Date(t.due_at) < new Date() ? "down" : ""}">${when(t.due_at)}</td>
        <td class="num mono">${Number(t.priority).toFixed(0)}${t.pinned_priority !== null ? ' <span class="pill accent">pinned</span>' : ""}</td><td class="muted">${esc(t.priority_reason)}</td>
        <td class="actions"><button class="small" data-pin="${t.id}" data-pinned="${t.pinned_priority !== null}">${t.pinned_priority !== null ? "Unpin" : "Pin to top"}</button><button class="small" data-done="${t.id}">Done</button></td></tr>`,
        )
        .join("")}</tbody></table>` : `<div class="empty">No open tasks.</div>`}</div>
      <div class="section card table-wrap"><h2>Recent priority changes</h2>${history.length ? `<table><thead><tr><th>When</th><th>Task</th><th class="num">From</th><th class="num">To</th><th>Why</th><th>By</th></tr></thead><tbody>${history
        .map((h) => `<tr><td>${when(h.at)}</td><td>${esc(h.title)}</td><td class="num">${Number(h.old_priority ?? 0).toFixed(0)}</td><td class="num">${Number(h.new_priority).toFixed(0)}</td><td class="muted">${esc(h.reason)}</td><td class="muted">${esc(h.changed_by)}</td></tr>`)
        .join("")}</tbody></table>` : `<div class="empty">No changes yet.</div>`}</div>`;
  },

  async alerts() {
    const d = await api("/api/triggers");
    setBadge("alerts", d.events.filter((e) => e.status === "open").length);
    const preview = (id) => d.preview.filter((p) => p.trigger_id === id);
    view.innerHTML = `<div class="actions" style="margin-bottom:14px"><button class="primary" id="run-triggers">Check now</button><span class="muted">Rules run every 15 minutes. No AI cost.</span></div>
      <div class="card table-wrap"><h2>Rules</h2><table><thead><tr><th>Rule</th><th>Thresholds</th><th>Owners</th><th class="num">Cooldown</th><th>Right now</th><th>On</th></tr></thead><tbody>
      ${d.rules
        .map(
          (r) => `<tr><td><strong>${esc(r.name)}</strong><div class="muted mono">${esc(r.kind)}</div></td>
        <td><input type="text" class="mono" style="width:220px" data-params="${r.id}" value='${esc(JSON.stringify(r.params))}'/></td>
        <td>${esc(r.owner_agents.join(", "))} → ${esc(r.escalate_to)}</td>
        <td class="num"><input type="number" min="1" max="720" style="width:70px" data-cooldown="${r.id}" value="${r.cooldown_hours}"/> h</td>
        <td>${preview(r.id)
          .map((p) => `<div>${esc(p.workspace)}: ${p.skipped ? `<span class="muted">${esc(p.skipped)}</span>` : p.would_fire ? `<span class="pill bad">would alert</span> ${esc(p.summary)}` : `<span class="pill ok">fine</span> <span class="muted">${esc(p.summary ?? "")}</span>`}</div>`)
          .join("") || '<span class="muted">—</span>'}</td>
        <td><label class="toggle"><input type="checkbox" data-enabled="${r.id}" ${r.enabled ? "checked" : ""}/></label> <button class="small" data-save-rule="${r.id}">Save</button></td></tr>`,
        )
        .join("")}</tbody></table></div>
      <div class="section card table-wrap"><h2>Recent alerts</h2>${d.events.length ? `<table><thead><tr><th>When</th><th>Rule</th><th>Workspace</th><th>What it saw</th><th>Task</th><th>Status</th><th></th></tr></thead><tbody>${d.events
        .map(
          (e) => `<tr><td>${when(e.fired_at)}</td><td>${esc(e.name)}</td><td>${esc(e.workspace_id)}</td><td>${esc(e.evidence?.summary)}</td><td>#${e.task_id ?? "—"}</td>
        <td><span class="pill ${e.status === "open" ? "warn" : "ok"}">${esc(e.status)}</span></td>
        <td>${e.status === "open" ? `<button class="small" data-event="${e.id}" data-status="resolved">Resolved</button> <button class="small" data-event="${e.id}" data-status="dismissed">Dismiss</button>` : `<span class="muted">${esc(e.outcome ?? "")}</span>`}</td></tr>`,
        )
        .join("")}</tbody></table>` : `<div class="empty">No alerts yet.</div>`}</div>`;
  },

  async health() {
    const h = await api(`/api/health?ws=${state.ws}`);
    view.innerHTML = `<div class="grid k3">
      <div class="card kpi"><div class="label">Health score</div><div class="value">${h.score ?? "—"}<span class="muted" style="font-size:14px">/100</span></div><div class="sub">Coverage ${h.coverage_pct}% of the weights</div></div>
      <div class="card" style="grid-column: span 2"><h2>Trend, last 90 days</h2>${lineChart(h.trend.map((t) => ({ y: t.score, label: day(t.day) })), { money: false, height: 140 })}</div></div>
      <div class="section card table-wrap"><h2>Components <button class="small" id="snapshot">Recalculate and save</button></h2><table><thead><tr><th>Component</th><th>Score</th><th class="num">Weight</th><th>Based on</th></tr></thead><tbody>
      ${h.components_order
        .map((k) => {
          const c = h.components[k];
          return `<tr><td><strong>${esc(k)}</strong></td><td style="width:220px">${c.score === null ? `<span class="muted">no data</span>` : `<div class="row-flex"><div class="bar ${scoreClass(c.score)}" style="flex:1"><span style="width:${c.score}%"></span></div><span class="mono">${c.score}</span></div>`}${c.stale ? ' <span class="pill warn">stale</span>' : ""}</td>
          <td class="num">${c.weight}</td><td class="muted">${esc(c.note)}</td></tr>`;
        })
        .join("")}</tbody></table>
      ${h.warnings.length ? `<details style="margin-top:10px"><summary>${h.warnings.length} note${h.warnings.length > 1 ? "s" : ""} on missing or stale data</summary><ul>${h.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : ""}
      <p class="muted" style="margin-bottom:0">Change the weights in Settings. Never use this score alone for staff or major money decisions.</p></div>`;
  },

  async costs() {
    const c = await api("/api/costs?days=30");
    const byAgent = {};
    c.by_agent.forEach((r) => (byAgent[r.agent] = (byAgent[r.agent] || 0) + Number(r.usd)));
    view.innerHTML = `<div class="grid k2">
      <div class="card"><h2>AI spend per day, last 30 days</h2>${lineChart(c.by_day.map((d) => ({ y: d.usd, label: day(d.day) })), { height: 160 })}</div>
      <div class="card"><h2>By agent, last 30 days</h2>${bars(Object.entries(byAgent).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => ({ label: k, value: v })))}</div></div>
      <div class="section card table-wrap"><h2>Daily caps <span class="muted">an agent pauses for the day at its cap; you get a warning at 80%</span></h2><table><thead><tr><th>Agent</th><th class="num">Spent (30 d)</th><th class="num">Daily cap</th><th>On</th><th></th></tr></thead><tbody>
      ${c.budgets
        .map(
          (b) => `<tr><td>${esc(b.name)}</td><td class="num">${usd(byAgent[b.agent] || 0, 2)}</td>
        <td class="num">$<input type="number" step="0.25" min="0" max="100" style="width:80px" data-cap="${b.agent}" value="${b.cap_usd}"/></td>
        <td><input type="checkbox" data-cap-on="${b.agent}" ${b.enabled ? "checked" : ""}/></td><td><button class="small" data-save-cap="${b.agent}">Save</button></td></tr>`,
        )
        .join("")}</tbody></table></div>`;
  },

  async agents() {
    const d = await api("/api/agents");
    view.innerHTML = `<div class="card table-wrap"><h2>Agents <span class="muted">model changes and schedule edits restart the agents (about a minute)</span></h2><table><thead><tr><th>Agent</th><th>Model</th><th>Status</th><th>Scheduled reports</th></tr></thead><tbody>
      ${d.agents
        .map(
          (a) => `<tr><td><strong>${esc(a.name)}</strong><div class="muted">${esc(a.title)}</div></td>
        <td>${a.switchable ? `<select data-model="${a.id}"><option value="haiku" ${a.model === "haiku" ? "selected" : ""}>Haiku</option><option value="grok" ${a.model === "grok" ? "selected" : ""}>Grok</option></select>` : esc(a.model)}</td>
        <td>${a.paused || d.all_paused ? `<span class="pill bad">paused</span> <button class="small" data-resume="${d.all_paused ? "all" : a.id}">Resume</button>` : `<span class="pill ok">active</span> <button class="small" data-pause="${a.id}">Pause</button>`}</td>
        <td>${a.schedules.length ? a.schedules
          .map(
            (s) => `<div class="row-flex" style="margin-bottom:4px"><label class="toggle"><input type="checkbox" data-sched-on="${a.id}:${s.id}" ${s.enabled ? "checked" : ""}/> ${esc(s.name)}</label>
          <input type="text" class="mono" style="width:120px" data-sched="${a.id}:${s.id}" value="${esc(s.cron)}" title="cron, HQ timezone"/><button class="small" data-save-sched="${a.id}:${s.id}">Save</button></div>`,
          )
          .join("") : '<span class="muted">—</span>'}</td></tr>`,
        )
        .join("")}</tbody></table><p class="muted" style="margin-bottom:0">Schedule format: minute hour day month weekday, e.g. <span class="mono">0 9 * * *</span> = every day at 09:00.</p></div>`;
  },

  async preferences() {
    const rows = await api("/api/preferences");
    view.innerHTML = `<div class="card"><h2>Add a preference</h2>
      <div class="row-flex"><select id="pref-cat">${["communication", "reporting", "risk", "quality", "decisions", "instructions", "other"].map((c) => `<option>${c}</option>`).join("")}</select>
      <input type="text" id="pref-text" style="flex:1;min-width:240px" placeholder="e.g. Keep the morning briefing under 10 lines"/>
      <select id="pref-ws"><option value="">All workspaces</option>${state.workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("")}</select>
      <button class="primary" id="pref-add">Add</button></div>
      <p class="muted" style="margin-bottom:0">Agents read these before reports and recommendations. A preference never counts as approval.</p></div>
      <div class="section card table-wrap"><h2>What the agents follow</h2>${rows.length ? `<table><thead><tr><th>Preference</th><th>Type</th><th>Source</th><th>Version</th><th></th></tr></thead><tbody>${rows
        .map(
          (p) => `<tr><td><span class="pill">${esc(p.category)}</span> ${esc(p.text)}${p.workspace_id ? ` <span class="muted">(${esc(p.workspace_id)})</span>` : ""}</td>
        <td>${p.status === "needs_confirmation" ? `<span class="pill warn">suggested · ${Math.round(p.confidence * 100)}%</span>` : `<span class="pill ok">${esc(p.kind)}</span>`}</td>
        <td class="muted">${esc(p.source)}<br/>${when(p.updated_at)}</td><td class="num">v${p.version}</td>
        <td class="actions">${p.status === "needs_confirmation" ? `<button class="small accent" data-pref="${p.id}" data-act="confirm">Confirm</button>` : ""}<button class="small" data-pref="${p.id}" data-act="edit">Edit</button><button class="small" data-pref="${p.id}" data-act="remove">Remove</button></td></tr>`,
        )
        .join("")}</tbody></table>` : `<div class="empty">No preferences yet. Atlas suggests some as he learns; you confirm them here.</div>`}</div>`;
  },

  async settings() {
    const [s, wss, perms] = await Promise.all([api("/api/settings"), api("/api/workspaces"), api("/api/permissions")]);
    const num = (k, label, hint = "") => `<label class="row-flex" style="justify-content:space-between"><span>${label} ${hint ? `<span class="muted">${hint}</span>` : ""}</span><input type="number" data-setting="${k}" value="${esc(s[k] ?? "")}" style="width:110px"/></label>`;
    const json = (k, label) => `<label style="display:block"><span>${label}</span><input type="text" class="mono" data-setting="${k}" value='${esc(s[k] ?? "")}' style="width:100%;margin-top:4px"/></label>`;
    view.innerHTML = `<div class="grid k2">
      <div class="card"><h2>Targets and workspaces</h2><table><thead><tr><th>Workspace</th><th class="num">Monthly target</th><th>Status</th><th></th></tr></thead><tbody>
        ${wss
          .map(
            (w) => `<tr><td>${esc(w.name)} <span class="muted">${esc(w.kind)}</span></td><td class="num">$<input type="number" min="0" style="width:110px" data-target="${esc(w.id)}" value="${w.targets?.monthly_revenue_usd ?? ""}"/></td>
          <td><select data-wstatus="${esc(w.id)}">${["active", "paused", "offboarded", "onboarding"].map((st) => `<option ${st === w.status ? "selected" : ""} ${st === "onboarding" ? "disabled" : ""}>${st}</option>`).join("")}</select></td>
          <td><button class="small" data-save-ws="${esc(w.id)}">Save</button></td></tr>`,
          )
          .join("")}</tbody></table></div>
      <div class="card"><h2>Cara's score bands</h2><div class="grid" style="gap:8px">
        ${num("cara_band_excellent", "Excellent from")}${num("cara_band_pass", "Pass from")}${num("cara_band_retrain", "Retrain from", "(below = fail)")}
        ${num("cara_repeat_fail_count", "Escalate after fails")}${num("cara_repeat_fail_days", "…within days")}</div></div>
      <div class="card"><h2>Money</h2><div class="grid" style="gap:8px">
        ${num("global_daily_cap_usd", "Total AI budget per day ($)", "all agents; 2 ≈ $60/month")}
        ${num("agency_commission_pct", "Agency commission %")}${num("vip_threshold_cents", "VIP from (cents)", "50000 = $500")}${num("high_spender_threshold_cents", "High spender from (cents)")}</div></div>
      <div class="card"><h2>Ranking and health</h2><div class="grid" style="gap:10px">
        ${json("rank_weights", "Task ranking weights")}${json("health_weights", "Health score weights")}${num("health_alert_below", "Alert Atlas when health is below")}</div></div>
      </div>
      <div class="actions section"><button class="primary" id="save-settings">Save settings</button></div>
      <div class="section card table-wrap"><h2>Standing permissions</h2>${perms.length ? `<table><thead><tr><th>#</th><th>Agent</th><th>Action</th><th>Limits</th><th>Until</th><th></th></tr></thead><tbody>${perms
        .map((p) => `<tr><td>${p.id}</td><td>${esc(p.agent)}</td><td class="mono">${esc(p.action)}</td><td class="mono">${esc(JSON.stringify(p.limits))}</td><td>${day(p.expires_at)}</td><td><button class="small" data-revoke="${p.id}">Revoke</button></td></tr>`)
        .join("")}</tbody></table>` : `<div class="empty">None. Every external action needs an approval.</div>`}</div>`;
  },

  async audit() {
    const actor = new URLSearchParams(location.hash.split("?")[1] || "").get("actor") || "";
    const rows = await api(`/api/audit?limit=200${actor ? `&actor=${encodeURIComponent(actor)}` : ""}`);
    view.innerHTML = `<div class="row-flex" style="margin-bottom:12px"><input type="text" id="audit-actor" placeholder="Filter by agent or owner:…" value="${esc(actor)}"/><button id="audit-go">Filter</button></div>
      <div class="card table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Workspace</th><th>Result</th><th>Input</th></tr></thead><tbody>${rows
        .map(
          (r) => `<tr><td>${when(r.at)}</td><td>${esc(r.actor)}</td><td class="mono">${esc(r.action)}</td><td>${esc(r.workspace_id ?? "")}</td>
        <td><span class="pill ${r.outcome === "ok" ? "ok" : r.outcome === "denied" ? "warn" : "bad"}">${esc(r.outcome)}</span>${r.error ? `<div class="muted">${esc(r.error)}</div>` : ""}</td>
        <td><details><summary class="muted">view</summary><pre class="mono" style="white-space:pre-wrap">${esc(JSON.stringify(r.input, null, 1))}</pre></details></td></tr>`,
        )
        .join("")}</tbody></table></div>`;
  },
};

function approvalCard(a) {
  const d = a.details || {};
  const review = a.review_status ? { approved: ["ok", "Audrey: looks right"], changes: ["warn", "Audrey: needs changes"], blocked: ["bad", "Audrey: do not approve"] }[a.review_status] : ["", "Not reviewed yet"];
  const rows = [
    ["Why", d.rationale], ["Evidence", d.evidence], ["Cost", d.cost_usd !== undefined ? usd(d.cost_usd, 2) : null], ["Risk", d.risk], ["Alternatives", d.alternatives], ["Recommendation", d.recommendation],
    ["Audrey's note", a.review_notes], ["Changes asked", a.changes_notes],
  ].filter(([, v]) => v);
  const live = a.status === "pending" && new Date(a.expires_at) > new Date();
  return `<div class="card approval">
    <div class="meta"><span class="mono">#${a.id}</span><span>${esc(a.agent)}</span><span>${esc(a.workspace_id)}</span><span class="pill">level ${a.level}</span><span class="pill ${review[0]}">${review[1]}</span>
      <span class="pill ${a.status === "pending" ? "accent" : a.status === "executed" || a.status === "approved" ? "ok" : a.status === "failed" || a.status === "denied" ? "bad" : ""}">${esc(a.status.replace("_", " "))}</span>
      ${live ? `<span>expires ${when(a.expires_at)}</span>` : ""}</div>
    <div class="summary">${esc(a.summary)}</div>
    ${rows.length ? `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : ""}
    <details><summary>Exact details (${esc(a.action)})</summary><pre>${esc(JSON.stringify(a.payload, null, 2))}</pre></details>
    ${a.result ? `<details><summary>Result</summary><pre>${esc(JSON.stringify(a.result, null, 2))}</pre></details>` : ""}
    ${live ? `<div class="actions"><button class="primary" data-ap="${a.id}" data-v="approve">Approve</button><button data-ap="${a.id}" data-v="changes">Ask for changes</button><button data-ap="${a.id}" data-v="deny">Deny</button></div>` : ""}
  </div>`;
}

function setBadge(name, n) {
  const b = $(`#badge-${name}`);
  if (!b || n === undefined) return;
  b.hidden = !n;
  b.textContent = n;
}

// ── Actions (event delegation) ──────────────────────────────────────────
document.addEventListener("click", async (e) => {
  const t = e.target.closest("button, a[data-ws]");
  if (!t) return;
  try {
    if (t.dataset.ws) {
      setWs(t.dataset.ws);
      return;
    }
    if (t.id === "pause-all") {
      const reason = prompt("Pause every agent now? They stop using tools and AI until you resume.\n\nReason (optional):");
      if (reason === null) return;
      await api("/api/pause", { method: "POST", body: { scope: "all", reason } });
      toast("Everything is paused");
    } else if (t.dataset.pause) {
      await api("/api/pause", { method: "POST", body: { scope: t.dataset.pause } });
      toast("Paused");
    } else if (t.dataset.resume) {
      await api("/api/resume", { method: "POST", body: { scope: t.dataset.resume } });
      toast("Resumed");
    } else if (t.dataset.ap) {
      const v = t.dataset.v;
      let notes;
      if (v === "changes") {
        notes = prompt("What should change?");
        if (!notes) return;
      }
      if (v === "deny" && !confirm("Deny this request?")) return;
      try {
        await api(`/api/approvals/${t.dataset.ap}`, { method: "POST", body: { verdict: v, notes } });
      } catch (err) {
        if (err.data?.needs_confirmation && confirm(`${err.message}\n\nApprove anyway?`)) {
          await api(`/api/approvals/${t.dataset.ap}`, { method: "POST", body: { verdict: v, confirm_blocked: true } });
        } else throw err;
      }
      toast(v === "approve" ? "Approved" : v === "deny" ? "Denied" : "Sent back for changes");
    } else if (t.dataset.pin) {
      await api(`/api/tasks/${t.dataset.pin}`, { method: "POST", body: { pin: t.dataset.pinned === "true" ? null : 999 } });
    } else if (t.dataset.done) {
      await api(`/api/tasks/${t.dataset.done}`, { method: "POST", body: { status: "done" } });
      toast("Marked done");
    } else if (t.id === "run-triggers") {
      const r = await api("/api/triggers/run", { method: "POST" });
      toast(`Checked ${r.checked} rule${r.checked === 1 ? "" : "s"}: ${r.fired} new alert${r.fired === 1 ? "" : "s"}`);
    } else if (t.dataset.saveRule) {
      const id = t.dataset.saveRule;
      let params;
      try {
        params = JSON.parse($(`[data-params="${id}"]`).value);
      } catch {
        return toast("Thresholds must be valid JSON");
      }
      await api(`/api/triggers/${id}`, { method: "PATCH", body: { params, cooldown_hours: Number($(`[data-cooldown="${id}"]`).value), enabled: $(`[data-enabled="${id}"]`).checked } });
      toast("Rule saved");
    } else if (t.dataset.event) {
      await api(`/api/trigger-events/${t.dataset.event}`, { method: "POST", body: { status: t.dataset.status } });
    } else if (t.id === "snapshot") {
      await api("/api/health/snapshot", { method: "POST", body: { ws: state.ws } });
      toast("Saved today's score");
    } else if (t.dataset.saveCap) {
      const a = t.dataset.saveCap;
      await api(`/api/budgets/${a}`, { method: "PATCH", body: { cap_usd: Number($(`[data-cap="${a}"]`).value), enabled: $(`[data-cap-on="${a}"]`).checked } });
      toast("Cap saved");
    } else if (t.dataset.saveSched) {
      const key = t.dataset.saveSched;
      const [agent, id] = key.split(":");
      const r = await api(`/api/schedules/${agent}/${id}`, { method: "PATCH", body: { cron: $(`[data-sched="${key}"]`).value, enabled: $(`[data-sched-on="${key}"]`).checked } });
      toast(r.restarted ? "Saved. Agents restarting." : "Saved. Applies after the next hermes restart.");
    } else if (t.id === "pref-add") {
      const text = $("#pref-text").value.trim();
      if (!text) return;
      await api("/api/preferences", { method: "POST", body: { category: $("#pref-cat").value, text, workspace_id: $("#pref-ws").value || null } });
      toast("Added");
    } else if (t.dataset.pref) {
      const act = t.dataset.act;
      let text;
      if (act === "edit") {
        text = prompt("New wording:");
        if (!text) return;
      }
      if (act === "remove" && !confirm("Remove this preference?")) return;
      await api(`/api/preferences/${t.dataset.pref}`, { method: "PATCH", body: { action: act, text } });
    } else if (t.id === "save-settings") {
      const body = {};
      document.querySelectorAll("[data-setting]").forEach((i) => {
        if (i.value !== "") body[i.dataset.setting] = i.value;
      });
      await api("/api/settings", { method: "PATCH", body });
      toast("Settings saved");
    } else if (t.dataset.saveWs) {
      const id = t.dataset.saveWs;
      const target = $(`[data-target="${id}"]`).value;
      const status = $(`[data-wstatus="${id}"]`).value;
      if (status === "offboarded" && !confirm("Offboard this workspace? Agents stop working for it.")) return;
      await api(`/api/workspaces/${id}`, { method: "PATCH", body: { monthly_revenue_usd: target === "" ? null : Number(target), status } });
      toast("Saved");
    } else if (t.dataset.revoke) {
      if (!confirm("Revoke this permission? Future requests will need your approval again.")) return;
      await api(`/api/permissions/${t.dataset.revoke}/revoke`, { method: "POST" });
      toast("Revoked");
    } else if (t.id === "audit-go") {
      location.hash = `#/audit?actor=${encodeURIComponent($("#audit-actor").value)}`;
      return;
    } else return;
    route();
  } catch (err) {
    if (err.message !== "login required") toast(err.message);
  }
});

document.addEventListener("change", async (e) => {
  const s = e.target.closest("select[data-model]");
  if (!s) return;
  try {
    const r = await api(`/api/agents/${s.dataset.model}/model`, { method: "POST", body: { model: s.value } });
    toast(r.restarted ? "Switched. Agents restarting." : "Switched. Applies after the next hermes restart.");
  } catch (err) {
    toast(err.message);
  }
});

function setWs(id) {
  state.ws = id;
  localStorage.setItem("hq-ws", id);
  $("#ws").value = id;
  route();
}

async function route() {
  const page = (location.hash.replace(/^#\//, "").split("?")[0] || "overview").toLowerCase();
  const fn = pages[page] || pages.overview;
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.page === page));
  $("#title").textContent = $(`#nav a[data-page="${page}"]`)?.childNodes[0]?.textContent.trim() || "Overview";
  if (page !== "overview") $("#banner").innerHTML = "";
  view.innerHTML = `<div class="empty">Loading…</div>`;
  try {
    await fn();
  } catch (err) {
    if (err.message !== "login required") view.innerHTML = `<div class="card empty">Couldn't load this page: ${esc(err.message)}</div>`;
  }
}

async function boot() {
  try {
    const me = await api("/api/me");
    $("#me").textContent = `Signed in as ${me.name}`;
    state.workspaces = await api("/api/workspaces");
    const active = state.workspaces.filter((w) => w.status !== "offboarded");
    if (!active.some((w) => w.id === state.ws)) state.ws = active[0]?.id ?? "nyla";
    $("#ws").innerHTML = active.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("");
    $("#ws").value = state.ws;
    $("#ws").addEventListener("change", (e) => setWs(e.target.value));
    window.addEventListener("hashchange", route);
    await route();
    setInterval(() => {
      if (!document.hidden && (location.hash === "" || location.hash.startsWith("#/overview"))) route();
    }, 60_000);
  } catch {
    /* showLogin already rendered */
  }
}
boot();
