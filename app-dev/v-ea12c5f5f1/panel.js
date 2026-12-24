// The panel, for both the extension's side panel and the phone web app (WEB). It only sends chrome.runtime messages
// and shows the results; the work happens behind them: background.js in the extension, web/app.js on the web (with
// web/shim.js standing in for chrome.*). Everything from the server is put on the page with textContent only, never
// as HTML.
import {DEFAULT_LEAGUE, EMAIL_SIGN_IN, GOOGLE_SIGN_IN, WEB_APP_URL} from "./config.js";
import {leagueFromUrl, sleeperFromUrl} from "./league_url.js";

const WEB = document.body.classList.contains("web");  // the phone web app (web/build.py), not the extension

const $ = (id) => document.getElementById(id);
const CHAT_KEEP = 30;  // questions kept in the chat history (this browser only)
const FOLLOW_UP_TURNS = 3;  // earlier turns sent with each question, for follow-ups (server cap: 3)

async function send(type, extra = {}) {
  const reply = await chrome.runtime.sendMessage({type, ...extra});
  if (!reply?.ok) {
    const err = new Error(reply?.error || "something went wrong");
    err.code = reply?.code;
    err.details = reply?.details;  // "upgrade": the limit's numbers, for the Upgrade card
    throw err;
  }
  return reply.result;
}

// "Dec 30" (or "Dec 30, 2027" in another year), from epoch seconds or a "2027-12-30" day.
function day(value) {
  const d = typeof value === "number" ? new Date(value * 1000) : new Date(`${value}T12:00:00Z`);
  const opts = {month: "short", day: "numeric", timeZone: typeof value === "number" ? undefined : "UTC"};
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString([], opts);
}

// The prompt card at the top: what to do next, with one button, for the states that stop everything else.
// code -> [text (or a function of the error), button label, action]; no label: just the text
const PROMPTS = {
  no_league: [() => WEB ? "You're not in a league yet. Paste an invite link, or your league's link or ID, below."
    : "Open your league's page on ESPN or Sleeper, or paste an invite link or your league's link below.", "", ""],
  not_synced_sleeper: ["This league isn't in WaiverWire yet.", "Add league", "add-sleeper"],
  not_synced: ["This league isn't in WaiverWire yet.", "Add league", "add"],
  join_required: ["You're not in this league yet.", "Join", "join"],
  // A free league's questions are used up (the numbers come from the server, so changing a limit needs no update)
  upgrade: [(e) => {
    const d = e?.details || {};
    return `This league has used its ${d.limit ?? ""} questions. More on ${d.retry_at ? day(d.retry_at) : "a later day"}`
      + (d.paid_limit ? `, or get ${d.paid_limit} every 30 days.` : ".");
  }, "Upgrade", "upgrade"],
};  // (a member's once-a-season proof, "reprove", never gets here: sync.js redoes it quietly with the ESPN login)

// The open league's ID, as its page's address has it: ESPN's, or for a Sleeper league Sleeper's own (if this panel
// saw it), else WaiverWire's. The league prompts put it in the Account tab's join box, so it's clear which league
// they mean (with several pages open, or no league picker, nothing else says).
function openId() {
  const v = $("league").value.trim();
  if (/^\d{14,15}$/.test(v)) return [...sleeperIds].find(([, ours]) => ours === v)?.[0] || v;
  return v;
}
let joinFilled = "";  // what the prompt put in the join box (taken out again with the prompt, unless it was edited)

let myLeagues = null;  // this account's leagues, null until /ext/leagues?mine answers
let syncing = false;  // a sync or refresh is running (showSync)
let syncText = "";  // the running sync's progress (the adding note shows it)
let notMember = false;  // the open league is in WaiverWire but this account isn't in it (loadSeasons)
let historyLoading = false;  // past seasons are still loading (showHistory)

function showPrompt(code, e) {
  // "Open your league's page" waits until the account's leagues are known: with any, loadLeagues opens one.
  if (code === "no_league" && myLeagues === null) code = undefined;
  const p = PROMPTS[code];
  $("join-bar").classList.toggle("hidden", !p);
  const forLeague = ["not_synced", "not_synced_sleeper", "join_required"].includes(code);
  if ($("join-url").value === joinFilled) $("join-url").value = forLeague ? openId() : "";  // (not over typing)
  joinFilled = forLeague ? $("join-url").value : "";
  if (!p) return;
  $("join-text").textContent = typeof p[0] === "function" ? p[0](e) : p[0];
  $("join").textContent = p[1];
  $("join").dataset.action = p[2];
  $("join").classList.toggle("hidden", !p[1]);
}

// ---- the message line under the header: a note goes by itself after a few seconds; an error, or a note with an
// action (Undo), stays until it's tapped or replaced ----
let sayTimer = null;
let msgLeague = null;  // the league the message's action is about ("You left … Undo"): it goes once you're back in
function say(text, error = false, action = null) {
  clearTimeout(sayTimer);
  msgLeague = (text && action?.league) || null;
  const el = $("msg");
  el.textContent = text || "";
  if (text && action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "link";
    b.textContent = action.label;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      say();
      action.run();
    });
    el.append(" ", b);
  }
  el.classList.toggle("error", !!error);
  el.classList.toggle("hidden", !text);
  el.title = error ? "Tap to close" : "";
  if (text && !error && !action) sayTimer = setTimeout(() => say(), 4000);
}
$("msg").addEventListener("click", () => say());
globalThis.appSay = say;  // the web app's own notes (web/app.js: an invite link opened, a sign-in that failed)

// "Loading your league…" instead of the tabs until the open league's status is in, so nothing shows before
// "Which one are you?" when it's needed (showMe ends it). A safety timer lets it go if no answer comes.
let loadingTimer = null;
function loading(on) {
  clearTimeout(loadingTimer);
  document.body.classList.toggle("loading-league", on);
  if (on) loadingTimer = setTimeout(() => loading(false), 10_000);
}

function showError(e) {
  if (e?.code === "pick_owner") return;  // "Which one are you?" is already asking (showMe)
  // A state with a next step (no league, not added yet, not a member) gets the prompt card, not a raw message.
  showPrompt(e?.code, e);
  $("join-bar").dataset.code = e?.code || "";  // loadTeams clears the prompt once the league is readable
  if (e && !PROMPTS[e.code]) say(e.message || String(e), true);
  else if ($("msg").classList.contains("error")) say();  // an old error goes; a note (or an Undo) stays
}

// ESPN's league IDs, or WaiverWire's own for a Sleeper league (backend/sleeper.py: 14-15 digits, exact in JavaScript).
function league() {
  const v = $("league").value.trim();
  if (/^\d{16,20}$/.test(v)) {  // a Sleeper league's own ID: not in WaiverWire yet (takeTabLeague), so add it first
    const err = new Error("This league isn't in WaiverWire yet.");
    err.code = "not_synced_sleeper";
    throw err;
  }
  if (!/^\d{1,15}$/.test(v)) {
    const err = new Error("Open your league's page on ESPN or Sleeper, or paste its link in the Account tab.");
    err.code = "no_league";
    throw err;
  }
  return v;
}

function ago(ms) {
  if (!ms) return "never";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} hour${h === 1 ? "" : "s"} ago` : new Date(ms).toLocaleString();
}

// ---- tabs (arrow keys move between them) ----
const TABS = ["tab-chat", "tab-trades", "tab-facts", "tab-sync"];

function selectTab(id, focus = false) {
  for (const t of TABS) {
    const on = t === id;
    const tab = $(t);
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(tab.getAttribute("aria-controls")).classList.toggle("hidden", !on);
    if (on && focus) tab.focus();
  }
  if (id === "tab-facts") showFacts().catch(showError);
  if (id === "tab-trades") showTrades().catch(showError);
  if (id === "tab-sync") recheckPlan();
}

for (const t of TABS) {
  $(t).addEventListener("click", () => selectTab(t));
  $(t).addEventListener("keydown", (e) => {
    const i = TABS.indexOf(t);
    if (e.key === "ArrowRight") selectTab(TABS[(i + 1) % TABS.length], true);
    else if (e.key === "ArrowLeft") selectTab(TABS[(i + TABS.length - 1) % TABS.length], true);
    else return;
    e.preventDefault();
  });
}

// ---- sign-in ----
async function render() {
  const me = await send("who");
  for (const id of ["signed-out", "signed-out-head"]) $(id).classList.toggle("hidden", !!me);
  for (const id of ["signed-in", "signed-in-head", "sign-out", "team-bar"]) $(id).classList.toggle("hidden", !me);
  if (!me) for (const id of ["league-bar", "join-bar", "history-note"]) $(id).classList.add("hidden");
  if (!me) loading(false);
  if (me) {
    if ($("league").value.trim()) loading(true);  // until the league's status is in (showMe ends it)
    $("email").textContent = me.email || "(unknown)";
    send("panel-opened").catch(() => {});  // the extension decides: full sync, player refresh, or nothing
    const asked = $("league").value.trim();
    loadTeams().catch((e) => { if (e.code && $("league").value.trim() === asked) showError(e); });  // (not late)
    loadLeagues().catch(() => {});
    loadSeasons().catch(() => {});
  }
}

for (const [id, provider] of [["sign-in-google", "Google"], ["sign-in", null]]) {
  $(id).addEventListener("click", async () => {
    showError();
    // Sign-out emptied the league: take it from the tab again (e.g. you're on your league's page), then load.
    try { await send("sign-in", {provider}); await takeTabLeague().catch(() => {}); await render(); }
    catch (e) { showError(e); }
  });
}
// A stage without Google sign-in (stack output GoogleSignIn) shows only the email sign-in, as the main button.
if (!GOOGLE_SIGN_IN) {
  $("sign-in-google").classList.add("hidden");
  $("sign-in").className = "primary";
  $("sign-in").textContent = "Sign in";
}
// Prod: Google only (no email accounts can sign in there).
if (!EMAIL_SIGN_IN) $("sign-in").parentElement.classList.add("hidden");

$("sign-out").addEventListener("click", async () => {
  showError();
  try { await send("sign-out"); resetPanel(); await render(); } catch (e) { showError(e); }
});

// Delete my account, after a confirm step in the panel. Then it's signed out, like sign-out.
$("delete-account").addEventListener("click", () => $("delete-confirm").classList.remove("hidden"));
$("delete-no").addEventListener("click", () => $("delete-confirm").classList.add("hidden"));
$("delete-yes").addEventListener("click", async () => {
  showError();
  $("delete-yes").disabled = true;
  try {
    await send("delete-account");
    $("delete-confirm").classList.add("hidden");
    resetPanel();
    await render();
  } catch (e) {
    showError(e);
  } finally {
    $("delete-yes").disabled = false;
  }
});

// After sign-out: nothing of the previous account stays on screen (its stored settings are gone too: background.js
// in the extension, web/app.js on the web).
function resetPanel() {
  syncing = false;
  myLeagues = null;
  hideMe();
  showMeLine(null);
  say();
  loading(false);
  addingLeague = null;
  showAdding();
  document.body.classList.remove("no-league");
  clearLeagueView();
  $("league").value = "";
  $("league-pick").textContent = "";
  for (const id of ["sync-status", "last-sync"]) $(id).textContent = "";
  $("league-bar").classList.add("hidden");
  for (const el of [...$("messages").children]) if (el.id !== "chat-empty") el.remove();
  $("chat-empty").classList.remove("hidden");
}

// ---- chat ----
// cellClass(row, column) -> extra CSS class for a cell (e.g. "up" / "down"), or "".
// Plain column headers: the query's names (luck_wins, nfl_week) say more about the internals than a reader needs.
const LABELS = {nfl_week: "Week", year: "Season", first_week: "Week", owner: "Owner", opponent: "Opponent"};
const label = (c) => LABELS[c] || (c.charAt(0).toUpperCase() + c.slice(1)).replaceAll("_", " ");

function table(columns, rows, cellClass = () => "") {
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const t = document.createElement("table");
  const head = t.createTHead().insertRow();
  for (const c of columns) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label(c);
    head.appendChild(th);
  }
  const body = t.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    row.forEach((v, i) => {
      const td = tr.insertCell();
      td.textContent = v === null ? "" : String(v);
      const cls = cellClass(row, i);
      if (cls) td.className = cls;
    });
  }
  wrap.appendChild(t);
  return wrap;
}

// Answers are plain text. If the model still wrote a markdown table (the rows are drawn as a real table below
// it), drop the table lines, and drop ** bold markers.
function plainAnswer(text) {
  return String(text || "").split("\n").filter((l) => !/^\s*\|.*\|\s*$/.test(l)).join("\n")
    .replace(/\*\*(.+?)\*\*/g, "$1").replace(/\n{3,}/g, "\n\n").trim();
}

// The latest answer's question count. Near the end of a free league's questions it says how many are left and
// until when, so the Upgrade link beside it comes before the limit is hit, not only after.
const NEAR_LIMIT = 2;

function quotaText(q) {
  const left = Math.max(q.limit - q.used, 0);
  if (!q.upgrade || left > NEAR_LIMIT) return `${q.used}/${q.limit} questions used`;
  const until = q.window_ends ? ` until ${day(q.window_ends)}` : "";
  return left ? `${left} question${left === 1 ? "" : "s"} left${until}` : `No questions left${until}`;
}

function addMessage(m) {
  $("chat-empty").classList.add("hidden");
  const q = document.createElement("div");
  q.className = "q";
  q.textContent = m.question;
  const a = document.createElement("div");
  a.className = "a";
  const p = document.createElement("p");
  p.textContent = m.error ? `Couldn't answer: ${m.error}` : plainAnswer(m.answer);
  if (m.error) p.classList.add("error");
  a.appendChild(p);
  if (m.rows?.length > 1) a.appendChild(table(m.columns, m.rows));
  if (m.note) {
    const note = document.createElement("p");
    note.className = "meta";
    note.textContent = m.note;
    a.appendChild(note);
  }
  if (m.quota) {  // only the latest answer shows the count: older ones would be out of date
    for (const el of document.querySelectorAll(".quota-line")) el.hidden = true;
    const meta = document.createElement("p");
    meta.className = "meta quota-line";
    meta.textContent = quotaText(m.quota);
    if (m.quota.upgrade) {  // asked in a free league, with payments on; hidden once the league is paid (showPlan)
      const up = document.createElement("span");
      up.className = "upgrade-link";
      up.hidden = !!plan?.paid;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "link";
      button.textContent = "Upgrade";
      button.addEventListener("click", () => upgrade());
      up.append(" · ", button);
      meta.append(up);
    }
    a.appendChild(meta);
  }
  $("messages").append(q, a);
  a.scrollIntoView({block: "end"});
  return a;
}

// Chat is kept per league: a person in many leagues gets a separate history for each.
const chatKey = () => `chat:${$("league").value.trim()}`;

async function loadChat() {
  for (const el of [...$("messages").children]) if (el.id !== "chat-empty") el.remove();
  $("chat-empty").classList.remove("hidden");
  const key = chatKey();
  for (const m of (await chrome.storage.local.get(key))[key] || []) addMessage(m);
}

async function saveMessage(m) {
  const key = chatKey();
  const chat = (await chrome.storage.local.get(key))[key] || [];
  await chrome.storage.local.set({[key]: [...chat, m].slice(-CHAT_KEEP)});
}

// The last few answered turns, sent along so follow-ups ("what about 2022?") work. The server keeps none.
async function history() {
  const chat = (await chrome.storage.local.get(chatKey()))[chatKey()] || [];
  return chat.filter((m) => m.answer && !m.error)
    .slice(-FOLLOW_UP_TURNS).map((m) => ({question: m.question, answer: m.answer, sql: m.sql || ""}));
}

$("new-chat").addEventListener("click", async () => {
  await chrome.storage.local.remove(chatKey());
  for (const el of [...$("messages").children]) if (el.id !== "chat-empty") el.remove();
  $("chat-empty").classList.remove("hidden");
  $("question").focus();
});

$("ask-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  showError();
  const question = $("question").value.trim();
  if (!question) return;
  $("ask").disabled = true;
  $("question").value = "";  // it's in the chat now; put back below only if asking fails
  $("question").style.height = "";
  const pending = addMessage({question, answer: "Thinking..."});
  try {
    const r = await send("ask", {question, league: league(), history: await history(), team: await myTeam()});
    const m = {question, answer: r.answer, sql: r.sql, columns: r.columns, rows: r.rows?.slice(0, 50),
               quota: r.quota, note: r.note};
    pending.previousSibling.remove();
    pending.remove();
    addMessage(m);
    await saveMessage(m);
  } catch (err) {
    pending.previousSibling.remove();
    pending.remove();
    addMessage({question, error: err.message});
    if (err.code === "upgrade") showError(err);  // the card with the Upgrade button
    if (!$("question").value) $("question").value = question;  // to retry without retyping
  } finally {
    $("ask").disabled = false;
  }
});

$("question").addEventListener("keydown", (e) => {  // Enter asks; Shift+Enter makes a new line
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("ask-form").requestSubmit();
  }
});

$("question").addEventListener("input", () => {  // grow with the text, up to the CSS max-height
  const q = $("question");
  q.style.height = "auto";
  q.style.height = `${q.scrollHeight}px`;
});

for (const chip of document.querySelectorAll(".chip")) {  // starter questions
  chip.addEventListener("click", () => {
    $("question").value = chip.textContent;
    $("ask-form").requestSubmit();
  });
}

// ---- fun facts ----
// Kept per league until a sync finishes or the league changes; facts only change when a week's games sync.
const cache = {facts: new Map(), trades: new Map(), league: new Map()};

function clearCache() {
  cache.facts.clear();
  cache.trades.clear();
  cache.league.clear();
}

// The League tab: fun facts, power rankings and records. Until both answers are in, each says "Loading…" (never
// "None yet" for something that just hasn't arrived), and they fill in together.
async function showFacts() {
  const list = $("facts");
  const key = league();
  if (!cache.facts.has(key) || !cache.league.has(key)) {
    list.textContent = "";
    const li = document.createElement("li");
    li.textContent = "Loading…";
    list.appendChild(li);
    $("power").textContent = "Loading…";
    $("records").textContent = "Loading…";
    $("power-key").hidden = true;
    const [facts, page] = await Promise.all([
      cache.facts.has(key) ? cache.facts.get(key) : send("funfacts", {league: key}),
      cache.league.has(key) ? cache.league.get(key) : send("league", {league: key}),
    ]);
    cache.facts.set(key, facts);
    cache.league.set(key, page);
    if (league() !== key) return;  // another league opened meanwhile: its own call fills these
  }
  const r = cache.facts.get(key);
  list.textContent = "";
  $("facts-week").textContent = r.week ? `${r.year} week ${r.week}` : "This week";
  const none = historyLoading
    ? "Fun facts start once past seasons finish loading."
    : "None yet. Check back after this week's games.";
  const items = r.facts?.length ? r.facts.map((f) => f.text) : [none];
  for (const text of items) {
    const li = document.createElement("li");
    li.textContent = text;
    list.appendChild(li);
  }
  await showLeague(key);
}

const STANDING_GAP = 2;  // places between power rank and standing before it's marked ▲ or ▼
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");

// The League tab's power rankings (from the latest projections) and all-time records (stored at sync).
async function showLeague(key) {
  if (!cache.league.has(key)) cache.league.set(key, await send("league", {league: key}));
  const {power, records} = cache.league.get(key);
  const teams = power?.teams || [];
  $("power-title").textContent = power?.preseason
    ? `Preseason power rankings${power.year ? ` ${power.year}` : ""}`
    : power?.year ? `Power rankings ${power.year}` : "Power rankings";
  $("power").textContent = "";
  let arrows = false;
  for (const t of teams) {  // already in rank order
    const li = document.createElement("li");
    li.append(t.owner);
    if (t.record) {  // older servers send only the owner
      const sub = document.createElement("span");
      sub.className = "who standing";
      sub.textContent = t.standing ? `${t.record} · ${ordinal(t.standing)} in standings` : t.record;
      // 2+ places apart: better (▲) or worse (▼) than the record shows
      if (Math.abs(t.gap || 0) >= STANDING_GAP) {
        arrows = true;
        const mark = document.createElement("span");
        mark.className = t.gap > 0 ? "gap up" : "gap down";
        mark.textContent = `${t.gap > 0 ? "▲" : "▼"} ${Math.abs(t.gap)}`;
        mark.title = t.gap > 0 ? "Better than their record shows" : "Worse than their record shows";
        sub.append(" ", mark);
      }
      li.append(sub);
    }
    $("power").appendChild(li);
  }
  $("power-key").hidden = !arrows;
  if (!teams.length) {
    $("power").textContent = power?.preseason ? "They appear after your draft." : "None yet. They come after a sync.";
  }
  const dl = $("records");
  dl.textContent = "";
  for (const r of records || []) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = r.label;
    dd.textContent = r.text;
    row.append(dt, dd);
    dl.appendChild(row);
  }
  if (!records?.length) dl.textContent = "Records appear once every past season is loaded.";
  // preseason: last season's awards stay on top until the first game
  showRecap(cache.league.get(key).recap, power?.preseason ? null : power?.year);
}

// ---- season recap: the write-up and awards ----
const STORE_URL = "https://chromewebstore.google.com/detail/bllmjokpcnnapgmimiphfeekhfklpmok";
let recapShown = null;  // the awards on screen, for Copy

// Plain text for the league's group chat.
function recapText(r) {
  const lines = [`🏆 ${r.league_name ? `${r.league_name}: ` : ""}${r.year} season recap`, ""];
  if (r.write_up) lines.push(r.write_up, "");
  for (const a of r.awards) lines.push(`${a.icon} ${a.label}: ${a.text}`);
  lines.push("", `Made with WaiverWire: ${STORE_URL}`);
  return lines.join("\n");
}

// The latest finished season's awards: at the top and open once the current season has ended (latestYear is the
// power rankings' season), else at the bottom, closed, as last season's.
function showRecap(recap, latestYear) {
  const box = $("recap-section");
  recapShown = recap?.awards?.length ? recap : null;
  box.hidden = !recapShown;
  $("recap").textContent = "";
  $("recap-status").textContent = "";
  $("recap-write-up").textContent = recapShown?.write_up || "";
  $("recap-write-up").hidden = !recapShown?.write_up;
  if (!recapShown) return;
  const fresh = !latestYear || recap.year >= latestYear;
  $("recap-title").textContent = `${recap.year} season recap`;
  box.open = fresh;
  if (fresh) $("facts-panel").prepend(box);
  else $("facts-panel").append(box);
  for (const a of recap.awards) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = `${a.icon} ${a.label}`;
    dd.textContent = a.text;
    row.append(dt, dd);
    $("recap").appendChild(row);
  }
}

$("copy-recap").addEventListener("click", async () => {
  if (!recapShown) return;
  try {
    await navigator.clipboard.writeText(recapText(recapShown));
    $("recap-status").textContent = "Copied";
  } catch {
    $("recap-status").textContent = "Couldn't copy. Try again.";
  }
});

// ---- trades ----
const names = (ps) => ps.map((p) => `${p.player} (${p.position})`).join(" + ");

// "My team" for each league, kept in this browser: league id -> team id
async function savedTeams() {
  return (await chrome.storage.local.get("myTeams")).myTeams || {};
}

async function saveTeam(league, team) {
  await chrome.storage.local.set({myTeams: {...await savedTeams(), [league]: String(team)}});
}

async function myTeam() {
  return (await savedTeams())[league()];
}

$("my-team").addEventListener("change", async () => {
  await saveTeam(league(), $("my-team").value);
  $("team-bar").classList.toggle("unset", !$("my-team").value);
  if (!$("trades-panel").classList.contains("hidden")) showTrades().catch(showError);
});

// The header's "My team" picker, used by Chat and Trades. The team list comes from /trades (no team given).
async function loadTeams() {
  const key = `${league()}||`;
  if (!cache.trades.has(key)) {
    const select = $("my-team");
    if (!select.options.length) select.add(new Option("Loading…", ""));  // not a blank menu while the teams come
    let r;
    try {
      r = await send("trades", {league: league()});
    } catch (e) {
      if (select.options.length === 1 && select.options[0].textContent === "Loading…") select.textContent = "";
      throw e;
    }
    if (!r.teams?.length) return fillTeams([]);  // not in yet (a first sync): not cached, so the next try asks again
    cache.trades.set(key, r);
  }
  // The league is readable now (e.g. the first sync just claimed it): clear any Join prompt or "not synced" note.
  if (!$("join-bar").classList.contains("hidden") || PROMPTS[$("join-bar").dataset.code]) showError();
  return fillTeams(cache.trades.get(key).teams || []);
}

async function fillTeams(teams) {
  const team = await myTeam();
  const select = $("my-team");
  select.textContent = "";
  select.add(new Option(teams.length ? "Pick your team" : "No teams yet", ""));
  for (const t of teams) select.add(new Option(t.owner, String(t.team_id)));
  select.value = team && teams.some((t) => String(t.team_id) === String(team)) ? String(team) : "";
  $("team-bar").classList.toggle("unset", !select.value);
}

$("want").addEventListener("change", () => showTrades().catch(showError));

let tradesShown = null;  // the league|team|position of the ideas on screen

async function showTrades() {
  const team = await myTeam();
  const position = $("want").value;
  const key = `${league()}|${team || ""}|${position}`;
  if (!cache.trades.has(key)) {
    // After a player refresh the same ideas stay on screen until the new ones are in (no flash of "Looking…").
    const refreshing = key === tradesShown;
    if (!refreshing) {
      $("ideas").textContent = team ? "Looking…" : "";
      $("strengths").textContent = "";
    }
    try {
      cache.trades.set(key, await send("trades", {league: league(), team, position}));
    } catch (e) {
      if (!refreshing) $("ideas").textContent = "";  // not left on "Looking…": the error says what's wrong
      throw e;
    }
  }
  $("strengths").textContent = "";
  const r = cache.trades.get(key);
  tradesShown = key;
  if (r.message) {
    $("trades-about").textContent = r.message;
    $("ideas").textContent = "";
    return;
  }
  $("trades-about").textContent = r.weeks
    ? `Weeks ${r.weeks[0]}–${r.weeks[1]} · projections ${ago(Date.parse(r.fetched_at))}` : "";
  if (!r.team) {
    $("ideas").textContent = "Pick your team above.";
    return;
  }
  $("strengths").appendChild(table(["Spot", "Avg / week", "League avg", "Diff"],
    r.strengths.map((s) => [s.slot, s.yours.toFixed(2), s.league_avg.toFixed(2),
                            `${s.diff >= 0 ? "+" : ""}${s.diff.toFixed(2)}`]),
    (row, col) => (col === 3 ? (row[3].startsWith("+") ? "up" : "down") : "")));
  const ideas = $("ideas");
  ideas.textContent = "";
  if (!r.ideas.length) {
    ideas.textContent = `No ${$("want").value ? $("want").value + " " : ""}trade helps your lineup.`;
    return;
  }
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const signed = (n) => `${n >= 0 ? "+" : ""}${n}`;
  for (const d of r.ideas) {
    const card = el("div", "idea");
    const head = el("div", "idea-head");
    head.append(el("strong", "", `With ${d.partner}`), el("span", "meta", `${d.give.length}-for-${d.get.length}`));
    const swap = el("div", "swap");
    swap.append(el("span", "k", "You give"), el("span", "", names(d.give)),
                el("span", "k", "You get"), el("span", "", names(d.get)));
    if (d.you_drop.length) swap.append(el("span", "k", "You drop"), el("span", "", d.you_drop.join(", ")));
    if (d.they_drop.length) swap.append(el("span", "k", "They drop"), el("span", "", d.they_drop.join(", ")));
    const gains = el("div", "gains");
    gains.append(el("span", `badge ${d.my_gain >= 0 ? "good" : "bad"}`, `You ${signed(d.my_gain)} pts`),
                 el("span", `badge ${d.their_gain >= 0 ? "good" : "bad"}`, `Them ${signed(d.their_gain)} pts`));
    card.append(head, swap, gains);
    ideas.appendChild(card);
  }
}

// ---- sync ----
function showSync(state) {
  // No state: nothing running. A quiet stop (an automatic sync of a league you're not in) or sign-out removes it,
  // and the last text ("Checking…") must not stay on screen as if still going.
  state = state || {running: false, text: ""};
  const was = syncing;
  syncing = !!state.running;
  syncText = state.running ? state.text : "";
  if (was !== syncing) showHistory(lastStatus);  // the history note says "loading" only while a sync runs
  $("sync-status").textContent = state.text;
  $("sync-status").classList.toggle("error", !!state.error);
  applyControls();
  if (addingLeague) {
    showAdding();  // its progress
    if (!state.running && state.error) stopAdding(addingLeague, state.text).catch(() => {});  // it stopped: why
  }
}

// The open league's last full sync and player refresh, by any member (from /leagues). Blank for a league this
// account isn't in: the server won't say.
// One time for people: the latest of the full sync (scores, history) and the player refresh (rosters, injuries,
// projections). Both, separately, on hover.
function showTimes(status) {
  const ms = (iso) => (iso ? Date.parse(iso) : null);
  const full = ms(status?.synced_at);
  const players = ms(status?.refreshed_at);
  const latest = Math.max(full || 0, players || 0) || null;
  // a league the server just started syncing (added a moment ago) has no time yet: it's being updated now, and
  // the status is asked again until the first sync is in
  const first = !latest && status?.synced_by === "server";
  $("last-sync").textContent = status ? (first ? "Updating now…" : `Updated ${ago(latest)}`) : "";
  if (first) recheckTimes(String(status.league), 0);
  $("last-sync").title = status ? `Full sync ${ago(full)} · players ${ago(players)}` : "";
}

// The panel's waits for the server (a first update, a league being added, a payment): every 5 seconds, up to `times`
// tries, while keepGoing() holds, until check() returns true. A check that throws is a passing failure: try again.
async function every5s(times, keepGoing, check) {
  for (let i = 0; i < times; i++) {
    await new Promise((ok) => setTimeout(ok, 5000));
    if (!keepGoing()) return;
    try {
      if (await check()) return;
    } catch { /* not yet */ }
  }
}

// "Updating now…": the status again every 5 seconds, for up to 5 minutes, while that league stays open, until it
// was updated after `since` (ms; 0: ever). Then the line says "Updated just now".
let rechecking = null;
const latestUpdate = (status) => Math.max(Date.parse(status?.synced_at || 0) || 0,
                                          Date.parse(status?.refreshed_at || 0) || 0);
async function recheckTimes(id, since) {
  if (rechecking === id) return;
  rechecking = id;
  try {
    await every5s(60, () => $("league").value.trim() === id, async () => {
      const status = await send("status", {league: id});
      if (latestUpdate(status) <= since) return false;
      showTimes(status);
      return true;
    });
  } finally {
    rechecking = null;
  }
}

// Everything shown for one league, emptied (a switch, a leave, or sign-out), so nothing of the last one lingers.
function clearLeagueView() {
  clearCache();
  notMember = false;  // until this league's status says otherwise
  document.body.classList.remove("outside-league");
  showHistory(null);
  for (const id of ["my-team", "facts", "power", "records", "recap", "recap-write-up", "strengths", "ideas"]) {
    $(id).textContent = "";
  }
  $("recap-section").hidden = true;
  recapShown = null;
  $("invite-result").classList.add("hidden");  // a link is for one league
  $("invite-url").value = "";
  $("leave-confirm").classList.add("hidden");  // its "Leave <league>?" names the league it was opened for
  tradesShown = null;
  for (const id of ["trades-about", "last-sync"]) $(id).textContent = "";
  $("join-bar").classList.add("hidden");
  $("team-bar").classList.add("unset");
  $("power-title").textContent = "Power rankings";
  $("facts-week").textContent = "This week";
}

// The open league changed: clear the old one's view, then load this one's (a league this account isn't in shows
// the Join prompt, from loadTeams' join_required).
function leagueChanged() {
  clearLeagueView();
  if (showAdding()) return;  // the league being added: its note until it's in (watchAdding opens it then)
  loading(true);  // until its status is in (showMe ends it)
  showUpdate(null);
  watching = null;
  $("plan-status").textContent = "";
  showPlan(null);
  loadChat().catch(showError);
  loadLeagues().catch(() => {});
  reloadLeague({teamErrors: true});
}

// The open league's data again (after a switch, or a sync's news): its status and seasons, its teams, and the
// League or Trades tab if one is open. facts: false leaves the League tab as it is. teamErrors: a team list that
// can't be read shows why (e.g. the Join prompt).
function reloadLeague({facts = true, teamErrors = false} = {}) {
  loadSeasons().catch(() => {});
  loadTeams().catch((e) => { if (teamErrors && e.code) showError(e); });
  if (facts && !$("facts-panel").classList.contains("hidden")) showFacts().catch(() => {});
  if (!$("trades-panel").classList.contains("hidden")) showTrades().catch(() => {});
}

// ---- Join or add a league (the Account tab's box), the same in the extension and the web app ----
// An invite link joins its league; a Sleeper link or ID adds or joins that league (the server syncs it: sync step
// add_public); an ESPN link or ID opens that league here in the extension (Join, or Add league if it's new: the
// extension syncs it), and on the web app is added or joined if it's public on ESPN (add_public).
const INVITE_RE = /(?:invite=)?([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/;
const ASK_PASTE = "Paste an invite link from a league mate, or your ESPN or Sleeper league's link or ID.";

async function joinPasted() {
  const text = $("join-url").value.trim();
  // Sleeper's IDs (16-20 digits) stay text: a JavaScript number would round them. WaiverWire's own are 14-15.
  const sleeper = sleeperFromUrl(text) || (/^\d{16,20}$/.test(text) ? text : null);
  const espn = sleeper ? null : leagueFromUrl(text) || (/^\d{1,12}$/.test(text) ? text : null);
  const invite = espn || sleeper ? null : INVITE_RE.exec(text);
  if (!espn && !sleeper && !invite) return say(ASK_PASTE, true);
  showError();
  $("join-go").disabled = true;
  try {
    if (invite) await joinInvite(invite[1]);
    else if (sleeper || WEB) await addPublic(sleeper || Number(espn));
    else await openEspn(String(espn));
    $("join-url").value = "";
  } catch (e) {
    say(e.message, true);
  } finally {
    $("join-go").disabled = false;
  }
}

$("join-go").addEventListener("click", () => joinPasted());
$("join-url").addEventListener("keydown", (e) => { if (e.key === "Enter") joinPasted(); });

// Opens a league: the one to keep synced from now on, then its tabs (or its Join / Add prompt).
let askedFor = null;  // a league opened on purpose (the join box): kept open even if it isn't one of yours yet
async function openLeague(id) {
  askedFor = id;
  $("league").value = id;
  await chrome.storage.local.set({league: id});
  leagueChanged();
}

// An ESPN league pasted in the extension: joined (the ESPN check) or added (its first sync) in one go, the same as
// a Sleeper link; one of yours, or one whose status says something else, just opens.
async function openEspn(id) {
  let code = null;
  try {
    await send("status", {league: id});
  } catch (e) {
    code = e.code;
  }
  if (code === "not_synced") return addByExtension(id);
  await openLeague(id);
  if (code === "join_required") await joinOpen();
}

async function joinInvite(token) {
  const r = await send("join-invite", {token});
  await openLeague(String(r.league));  // (it opening is the confirmation)
}

// A Sleeper league (its ID as text), or on the web app an ESPN one: the server adds it, or joins it if it's
// already in WaiverWire, and syncs it itself. A new one opens once its current season is in (watchAdding).
async function addPublic(id) {
  const r = await send("add-public", {league: id});
  const league = String(r.league);
  $("league").value = league;
  await chrome.storage.local.set({league, ...(r.adding ? {adding: league} : {})});
  if (r.adding) watchAdding(league).catch(() => {});
  else leagueChanged();
}

const ADDING = "Adding your league… This usually takes under a minute, then past seasons fill in.";
let addingLeague = null;  // the league the server is adding now, until its current season is in

// The adding note belongs to the league being added: shown (instead of the tabs) while it's open, gone while
// another league is.
function showAdding() {
  const here = !!addingLeague && $("league").value.trim() === addingLeague;
  // the extension's own first sync (an ESPN league) says how far it is; the server's adding, how long it takes
  const progress = syncing && syncText ? `Adding your league… ${syncText.replace(/\n/g, " · ")}` : ADDING;
  $("adding-note").textContent = here ? progress : "";
  $("adding-note").classList.toggle("hidden", !here);
  document.body.classList.toggle("adding-league", here);
  return here;
}

// Checks every 5 seconds until the league's status answers, for about 8 minutes (then the next open tries again:
// "adding" is kept until it's in). It opens then if it's still the open league.
async function watchAdding(league) {
  if (addingLeague === league) return;
  addingLeague = league;
  clearLeagueView();
  loading(false);
  showAdding();
  await every5s(100, () => addingLeague === league, () => addingDone(league));  // (stopAdding ends it early)
}

// Whether the league being added is in now (its status answers): then the note goes and it opens, if still open.
async function addingDone(league) {
  await send("status", {league});  // throws until it's in
  if (addingLeague !== league) return true;  // (already done)
  await chrome.storage.local.remove("adding");
  addingLeague = null;
  showAdding();
  if ($("league").value.trim() === league) leagueChanged();
  return true;
}

// The extension's first sync of an ESPN league (Add league, or a pasted one nobody has added): it claims the league
// for this account and loads it, with the same "Adding your league…" note as a league the server adds.
async function addByExtension(id) {
  askedFor = id;
  $("league").value = id;
  await chrome.storage.local.set({league: id, adding: id});  // (the league to keep synced from now on, too)
  try {
    await send("sync", {league: id});
  } catch (e) {
    return stopAdding(id, e.message);
  }
  watchAdding(id).catch(() => {});
}

// An add that failed (the first sync stopped: e.g. ESPN won't show this login the league, or it's a categories
// league): the note goes, the league's own prompt is back (or the league opens, if the sync got it in after all),
// and the reason stays on the message line under it.
async function stopAdding(id, reason) {
  await chrome.storage.local.remove("adding");
  addingLeague = null;
  showAdding();
  if ($("league").value.trim() !== id) return;
  try {
    await send("status", {league: id});
    leagueChanged();
  } catch (e) {
    showError({code: e.code, message: e.message});  // its prompt (Add league, or Join)
  }
  if (reason) say(reason, true);
}

// ---- undo a leave: "You left … Undo", for the hour the server allows it (members.can_rejoin) ----
async function rejoin(id) {
  try {
    await send("rejoin", {league: id});
    await openLeague(id);  // (it opening is the confirmation)
  } catch (e) {
    say(e.message, true);
  }
}

// The league from the active tab's URL (league_url.js): an ESPN league's ID, or for a Sleeper league page,
// WaiverWire's ID for that league. Convenience only, not proof of anything: the server decides who may use a
// league (see access.py). Chrome only shows this extension the URLs of fantasy.espn.com and sleeper.com tabs (its
// host permissions), so no other browsing is visible to it; nothing on the pages themselves is read.
let tabSleeper = null;  // the open Sleeper page's league when it isn't in WaiverWire yet (its Add league adds it)
const sleeperIds = new Map();  // Sleeper league ID -> WaiverWire's ID, once known

async function tabLeague() {
  const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  if (!tab?.url) return null;
  const sid = sleeperFromUrl(tab.url);
  if (!sid) return leagueFromUrl(tab.url);
  if (!sleeperIds.get(sid)) {
    try {
      const r = await send("sleeper-league", {sleeper: sid});
      if (r.league) sleeperIds.set(sid, String(r.league));
    } catch {
      return null;
    }
  }
  return sleeperIds.get(sid) || `sleeper:${sid}`;
}

// Sets the open league from the active tab: true if it changed (the caller then loads it).
async function takeTabLeague() {
  let id = await tabLeague();
  if (id?.startsWith("sleeper:")) {  // a Sleeper league not in WaiverWire yet: offer to add it
    if (tabSleeper !== id.slice(8)) {
      tabSleeper = id.slice(8);
      $("league").value = tabSleeper;  // shown like an ESPN league's ID; not saved as the league to keep synced
      clearLeagueView();
      document.body.classList.add("outside-league");  // not in WaiverWire: no "My team" (as loadSeasons does)
      showPlan(null);  // nothing of the last league's (plan, seasons) stays on its Account tab
      $("resync-year").textContent = "";
      $("resync-year").add(new Option("Add the league first", ""));
      seasonCount = 0;
      applyControls();
      showError({code: "not_synced_sleeper", message: "This league isn't in WaiverWire yet."});
    }
    return false;
  }
  if (tabSleeper && id) tabSleeper = null;
  if (!id || id === $("league").value.trim()) return false;
  $("league").value = id;
  await chrome.storage.local.set({league: id});
  return true;
}

async function leagueFromTab() {
  if (await takeTabLeague()) leagueChanged();
}

chrome.tabs.onActivated.addListener(() => leagueFromTab().catch(() => {}));
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url) leagueFromTab().catch(() => {}); });

// Update now, one button for every league: an ESPN league syncs here (a full sync loads only what's new: a finished
// week if there is one, then this week's players); a league the server syncs (Sleeper, or any in the web app)
// asks the server (sync.update_now, at most once per league per 10 minutes).
let serverSynced = WEB;  // the open league's Update now goes to the server (always on the web: showUpdate)

// The Status card's note: a league the server syncs says so (both apps); on the web app, one the extension syncs
// says where syncing runs.
const SERVER_NOTE = "WaiverWire keeps this league up to date by itself: a full update every Tuesday morning, and " +
  "player updates before Thursday, Sunday and Monday games during the season.";

function showSyncNote(status) {
  const note = $("sync-note");
  note.textContent = "";
  if (status?.synced_by === "server") {
    note.textContent = SERVER_NOTE;
  } else if (WEB && status) {
    const a = document.createElement("a");
    a.href = STORE_URL;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "WaiverWire Chrome extension";
    note.append("Syncing runs in the ", a, " on a computer, with a league member's own ESPN login, so ESPN logins " +
      "never reach our servers. Anyone in the league can sync, and everyone sees it here.");
  }
  note.classList.toggle("hidden", !note.textContent);
}

function showUpdate(status) {
  showSyncNote(status);
  serverSynced = WEB || status?.platform === "sleeper";
  // the web app syncs nothing itself: only leagues the server syncs have the button there
  $("update-now").closest(".row").classList.toggle("hidden", WEB && status?.synced_by !== "server");
  // Fix a season: the extension reloads an ESPN league's season itself; a league the server syncs (Sleeper, or any
  // in the web app) has the server reload it. The web app can't fix one the extension syncs.
  const fix = $("resync-year").closest(".card");
  const noFix = WEB && status?.synced_by !== "server";
  fix.classList.toggle("hidden", noFix);
  fix.previousElementSibling.classList.toggle("hidden", noFix);
}

$("update-now").addEventListener("click", async () => {
  showError();
  let id;
  try { id = league(); } catch (e) { return showError(e); }
  if (!serverSynced) {
    if ($("join-bar").dataset.code === "not_synced") return addByExtension(id);  // its first sync: Add league
    try { await send("sync", {league: id}); } catch (e) { showError(e); }
    return;
  }
  $("update-now").disabled = true;
  $("sync-status").classList.remove("error");
  $("sync-status").textContent = "";
  try {
    const before = latestUpdate(lastStatus);
    await send("update-now", {league: id});
    $("last-sync").textContent = "Updating now…";  // until the update lands: then "Updated just now"
    recheckTimes(id, before).catch(() => {});
  } catch (e) {
    $("sync-status").textContent = e.message;  // e.g. "Updated 4 min ago. You can update again in 6 min."
  } finally {
    applyControls();
  }
});

$("resync").addEventListener("click", async () => {
  showError();
  const year = $("resync-year").value;
  if (!serverSynced) {
    try { await send("resync", {league: league(), year}); } catch (e) { showError(e); }
    return;
  }
  $("resync").disabled = true;
  $("sync-status").classList.remove("error");
  try {  // the server reloads it (sync.fix_season): a few minutes, then the records and awards follow
    await send("fix-season", {league: league(), year});
    $("sync-status").textContent = `Reloading ${year}. It takes a few minutes.`;
  } catch (e) {
    $("sync-status").textContent = e.message;  // e.g. "2025 was reloaded in the last day. …"
  } finally {
    applyControls();
  }
});

// While a new league's past seasons load (newest first), say what works now. status: the /leagues reply, or null.
let lastStatus = null;  // the last /leagues reply shown, so the note can be redrawn when a sync starts or stops

function showHistory(status) {
  lastStatus = status;
  const h = status?.history;
  historyLoading = !!h && h.done < h.want;
  // Only while a sync runs: a sync that stopped says why on the Account tab. Seasons ESPN won't show don't count.
  $("history-note").classList.toggle("hidden", !(historyLoading && syncing));
  if (historyLoading) $("history-note").textContent = `Loading past seasons (${h.done} of ${h.want})…`;
}

// Fix a season's choices: only the seasons this league has on ESPN (from the server), newest first.
async function loadSeasons() {
  const select = $("resync-year");
  const keep = select.value;
  const asked = $("league").value.trim();
  let seasons = [];
  let status = null;
  let outside = false;  // not in this league, or nobody has added it: no teams of its own to pick from
  try {
    status = await send("status", {league: league()});
    seasons = status.seasons || [];
    notMember = false;
  } catch (e) {
    // join_required: a league others use that this account isn't in. not_synced (nobody has added it) still
    // allows Update now and the prompt's Add league: that's how a new league gets added.
    notMember = e.code === "join_required";
    outside = notMember || ["not_synced", "not_synced_sleeper", "no_league"].includes(e.code);  // (no_league: none
    // open, e.g. right after leaving your last one, before the league list says so)
  }
  if ($("league").value.trim() !== asked) return;  // another league opened meanwhile: its own call fills these
  document.body.classList.toggle("outside-league", outside);  // (hides "My team": panel.html)
  showMe(asked, status?.me).catch(() => {});
  showHistory(status);
  showTimes(status);
  showUpdate(status);
  showPlan(status?.plan);
  showNotice(status?.notice);
  applyControls();
  select.textContent = "";
  if (!seasons.length) select.add(new Option(notMember ? "Join first" : "Sync first", ""));
  for (const y of seasons) select.add(new Option(String(y), String(y)));
  if (seasons.map(String).includes(keep)) select.value = keep;
  seasonCount = seasons.length;
  applyControls();
}

// The notice line: news for everyone from the server, until this browser dismisses that notice (by its id).
let noticeShown = null;
async function showNotice(notice) {
  if (notice === undefined) return;  // the status couldn't be read: leave it as it is
  let dismissed = null;
  try {
    ({noticeDismissed: dismissed} = await chrome.storage.local.get("noticeDismissed"));
  } catch {}
  noticeShown = notice?.text && notice.id !== dismissed ? notice : null;
  $("notice").classList.toggle("hidden", !noticeShown);
  if (!noticeShown) return;
  $("notice-text").textContent = noticeShown.text;
  const link = $("notice-link");
  link.hidden = !noticeShown.link?.startsWith("https://");
  if (!link.hidden) link.href = noticeShown.link;
}

$("notice-close").addEventListener("click", async () => {
  $("notice").classList.add("hidden");
  if (noticeShown) await chrome.storage.local.set({noticeDismissed: noticeShown.id});
});

// The Account tab's actions: off while a sync runs, and for a league this account isn't in (Join first).
let seasonCount = 0;  // the open league's seasons for Fix a season (loadSeasons)

function applyControls() {
  // The Account tab's buttons act on the open league, so each is on only where it applies. A league not in WaiverWire
  // yet: an ESPN one can still be synced (that's how it's added); a Sleeper one (its own ID in the box) is added with
  // the prompt's Add league. A league this account isn't in: nothing but the prompt's Join.
  const open = $("league").value.trim();
  const sleeperNotAdded = /^\d{16,20}$/.test(open);
  const mine = !myLeagues || myLeagues.some((l) => String(l.league) === open);
  $("update-now").disabled = syncing || notMember || sleeperNotAdded;
  $("leave").disabled = $("invite-make").disabled = notMember || !mine;
  $("resync").disabled = syncing || notMember || !mine || !seasonCount;
}

// ---- "Which one are you?" ----
// Which owner a member is: it keeps them in the league each season while their owner still has a team
// (members.check_owners on the server). Everyone is asked once per league, in both apps; those the server requires
// it of (me.required: they joined without an ESPN check, e.g. a Sleeper league or an invite) must answer before
// using the league.
// Someone whose name isn't listed yet (joined in the off-season) waits until the new season is drafted and synced.
// It's not "My team", which anyone can switch to see another side. A member whose owner left the league sees a
// warning, with the picker in case they switched accounts.

let meLeague = null;  // the league the card is for
let meNow = null;  // that league's status "me"

function lock(on) {
  document.body.classList.toggle("must-pick", on);
}

// The Account tab's "You are …" line, with Change (or, not picked yet, "Pick your name").
function showMeLine(me) {
  $("me-section").classList.toggle("hidden", !me);
  $("me-line").textContent = me?.owner ? `You are ${me.owner}` : me ? "You haven't picked your name yet" : "";
  $("me-change").textContent = me?.owner ? "Change" : "Pick your name";
}

function hideMe() {
  lock(false);
  $("who-card").classList.add("hidden");
  showMeAction();
}

// Change (or Pick your name) only while the card isn't already asking
function showMeAction() {
  $("me-action").hidden = !$("who-card").classList.contains("hidden");
}

async function showMe(league, me, changing = false) {
  if ($("league").value.trim() !== league) return;
  loading(false);
  if (!me) {  // not a member of this one (or it can't be read): nothing to pick
    hideMe();
    showMeLine(null);
    return;
  }
  meLeague = league;
  meNow = me;
  showMeLine(me);
  fillMyTeam(league, me.team);
  const card = $("who-card");
  // Everyone is asked once per league, in both apps. Those the server requires it of (me.required: they joined
  // without an ESPN check) must answer first; the rest can say Not now (a co-manager, whose team's name is the
  // primary owner's, can't pick it) and pick later from the Account tab.
  const ask = !me.owner;
  const required = ask && !!me.required;
  const {pickLater = {}} = await chrome.storage.local.get("pickLater");
  if ($("league").value.trim() !== league) return;
  if (!changing && !me.removal && (!ask || (!required && pickLater[league]))) {
    hideMe();
    return;
  }
  lock(required);
  $("who-text").textContent = required
    ? "Which one are you? Pick your name to use this league. It keeps you in it each season."
    : ask ? "Which one are you? Picking your name keeps you in this league each season."
    : changing ? "Which one are you?"
    : `${me.owner} isn't in this league's latest season, so you'll be removed on ` +
      `${new Date(me.removal).toLocaleDateString([], {month: "short", day: "numeric"})}. ` +
      "Switched accounts? Pick your name again.";
  $("who-hint").classList.toggle("hidden", !ask);
  $("who-cancel").classList.toggle("hidden", !changing && !(ask && !required));
  $("who-cancel").textContent = changing ? "Cancel" : "Not now";
  const select = $("who-pick");
  select.textContent = "";
  select.add(new Option("Loading names…", ""));
  card.classList.remove("hidden");
  showMeAction();
  if (changing) card.scrollIntoView({block: "nearest"});
  const reply = await send("trades", {league});
  if ($("league").value.trim() !== league) return;
  // every name, co-managers included (an older server: one per team, by team id)
  const names = reply.names || (reply.teams || []).map((t) => ({team_id: t.team_id, owner_id: null, owner: t.owner}));
  const takenOwners = new Set(me.taken_owners || []);
  const takenTeams = new Set((me.taken || []).map(String));
  const taken = (n) => (n.owner_id ? takenOwners.has(n.owner_id) : takenTeams.has(String(n.team_id)));
  select.textContent = "";
  select.add(new Option(names.length ? "Pick your name" : "No names yet", ""));
  for (const n of names) {
    const o = new Option(taken(n) ? `${n.owner} (taken)` : n.owner, JSON.stringify([n.team_id, n.owner_id]));
    o.disabled = taken(n);  // another member picked it: first pick wins
    o.dataset.team = String(n.team_id);
    select.add(o);
  }
  const mine = [...select.options].find((o) => o.textContent === me.owner && !o.disabled);
  if (mine) select.value = mine.value;
}

// "My team" is kept per device; who you are is on the server. On a device where My team was never set for this
// league (the name was picked elsewhere), start it at your own team. A team chosen here is never overwritten.
async function fillMyTeam(league, team) {
  if (!team || (await savedTeams())[league]) return;
  await saveTeam(league, team);
  const select = $("my-team");
  if ($("league").value.trim() === league && !select.value &&
      [...select.options].some((o) => o.value === String(team))) {
    select.value = String(team);
    select.dispatchEvent(new Event("change"));  // saves it and loads that team's view
  }
}

async function saveMe() {
  const league = meLeague;
  if (!league || !$("who-pick").value) return;
  const [teamId, owner] = JSON.parse($("who-pick").value);  // the team, and which of its managers
  const team = String(teamId);
  $("who-save").disabled = true;
  try {
    const r = await send("owner", {league, team, ...(owner ? {owner} : {})});
    if ($("msg").classList.contains("error")) say();  // an earlier try's error ("… was just picked") goes
    // "My team" starts as the pick, so nobody picks twice; it can still be switched to see another team's side.
    // A later Change moves it only if it was still on the old pick (a switch on purpose stays).
    const before = (await savedTeams())[league];
    if (!before || String(before) === String(meNow?.team)) await saveTeam(league, team);
    if (document.body.classList.contains("must-pick")) {  // the first pick: load the league from the top
      hideMe();
      if (WEB) location.reload();
      else leagueChanged();
      return;
    }
    hideMe();
    meNow = {...meNow, ...r};
    showMeLine(meNow);
    if ($("my-team").value !== team && [...$("my-team").options].some((o) => o.value === team)) {
      if ((await savedTeams())[league] === team) {
        $("my-team").value = team;  // show it now, the way the panel does when "My team" changes
        $("my-team").dispatchEvent(new Event("change"));
      }
    }
  } catch (e) {
    say(e.message, true);
  } finally {
    $("who-save").disabled = false;
  }
}

$("who-save").addEventListener("click", saveMe);
$("who-cancel").addEventListener("click", async () => {
  if (meLeague && !meNow?.owner) {  // Not now: not asked again here (Account → Pick your name)
    const {pickLater = {}} = await chrome.storage.local.get("pickLater");
    await chrome.storage.local.set({pickLater: {...pickLater, [meLeague]: true}});
  }
  hideMe();
});
$("me-change").addEventListener("click", () => {
  if (meLeague && meNow) showMe(meLeague, meNow, true).catch((e) => showError(e));
});

// ---- invite links: league mates join with the link and use WaiverWire on their phone (the web app) ----
$("invite-make").addEventListener("click", async () => {
  showError();
  let id;
  try { id = league(); } catch (e) { return showError(e); }
  $("invite-make").disabled = true;
  try {
    const r = await send("invite", {league: id});
    $("invite-url").value = `${WEB_APP_URL}?invite=${encodeURIComponent(r.token)}`;
    $("invite-about").textContent = `Works until ${day(r.expires)}, for up to ${r.uses} people.`;
    $("invite-result").classList.remove("hidden");
    $("invite-share").classList.toggle("hidden", !navigator.share);
  } catch (e) {
    showError(e);
  } finally {
    $("invite-make").disabled = notMember;
  }
});

$("invite-share").addEventListener("click", () => {
  navigator.share({title: "WaiverWire", text: "Join our league on WaiverWire:", url: $("invite-url").value})
    .catch(() => {});  // closed the share sheet
});

$("invite-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("invite-url").value);
    $("invite-copy").textContent = "Copied";
    setTimeout(() => { $("invite-copy").textContent = "Copy"; }, 2000);
  } catch {
    $("invite-url").select();
  }
});

$("join").addEventListener("click", async () => {
  const action = $("join").dataset.action;
  if (action === "upgrade") return upgrade();
  if (action === "add-sleeper") {  // the open Sleeper page's league: the server adds it from Sleeper
    const sid = tabSleeper || $("league").value.trim();
    tabSleeper = null;
    showError();
    return addPublic(sid).catch((e) => say(e.message, true));
  }
  if (action === "add" && WEB) {  // the web app syncs nothing itself: the server adds it if it's public on ESPN
    showError();
    return addPublic(Number(league())).catch((e) => say(e.message, true));
  }
  if (action === "add") {  // the league's first sync, by this extension
    let id;
    try { id = league(); } catch (e) { return showError(e); }
    showError();
    return addByExtension(id);
  }
  return joinOpen();
});

// Join the open league (the prompt's Join, or a pasted ESPN league others use).
async function joinOpen() {
  showError();
  $("join").disabled = true;
  try {
    // A Sleeper league (WaiverWire's IDs for them are 14-15 digits; ESPN's at most 12), or any league on the web
    // app, is joined through add_public, with no ESPN check (a private ESPN one says to ask for an invite link).
    // The extension joins an ESPN league with the ESPN check (sync.js joinLeague).
    const r = WEB || /^\d{14,15}$/.test(league()) ? await send("add-public", {league: Number(league())})
      : await send("join", {league: league()});
    $("join-bar").classList.add("hidden");
    if (r.new) await addByExtension(league());  // nobody had added it after all: this is its first sync
    else {
      await chrome.storage.local.set({league: league()});  // joined: this is the league to autosync again
      leagueChanged();
    }
  } catch (e) {
    showError(e.code ? new Error(e.message) : e);  // a refused join shows its reason, not the join button again
  } finally {
    $("join").disabled = false;
  }
}

// ---- plan: free or paid, Upgrade and Manage (Stripe's own pages, opened in a new tab by background.js or app.js) ----
let plan = null;  // the open league's plan, from /leagues (billing.status on the server)
let watching = null;  // the current watch for a plan change, after Upgrade or Manage (openStripe)

function showPlan(p) {
  plan = p || null;
  // Answers asked while the league was free carry an Upgrade link: only while it's still free.
  for (const el of document.querySelectorAll(".upgrade-link")) el.hidden = !!p?.paid || (!!p && !p.payments);
  const show = !!p && (p.paid || p.payments);
  $("plan-section").classList.toggle("hidden", !show);
  if (!show) return;
  let text = "Free league";
  if (p.paid && p.payer) text = `Paid until ${day(p.paid_until)} · ${p.renews ? "renews each year" : "won't renew"}`;
  else if (p.paid && p.stripe) text = `Paid by a league member until ${day(p.paid_until)}`;
  else if (p.paid) text = `Paid until ${day(p.paid_until)}`;
  $("plan-text").textContent = text;
  $("upgrade").classList.toggle("hidden", p.paid || !p.payments || notMember);
  $("manage").classList.toggle("hidden", !(p.paid && p.payer));
  $("plan-actions").classList.toggle("hidden", $("upgrade").classList.contains("hidden")
                                              && $("manage").classList.contains("hidden"));
  if (p.paid && $("join").dataset.action === "upgrade") showError();  // paid now: the limit card goes
}

// Open a Stripe page (checkout, or the payer's Manage page) in a new tab, then check every few seconds for 15
// minutes, so the panel shows a payment, a cancellation or an un-cancellation by itself, however many happen.
const planKey = (p) => JSON.stringify([p?.paid, p?.paid_until, p?.renews]);

async function openStripe(type, opening, opened) {
  showError();
  const id = league();
  let before = planKey(plan);
  $("plan-status").textContent = opening;
  try {
    await send(type, {league: id});
  } catch (e) {
    $("plan-status").textContent = "";
    return showError(e);
  }
  $("plan-status").textContent = opened;
  const me = watching = Symbol(id);
  await every5s(180, () => watching === me && $("league").value.trim() === id, async () => {  // 15 minutes
    const status = await send("status", {league: id});
    if (planKey(status.plan) !== before) {
      showPlan(status.plan);
      before = planKey(status.plan);
      $("plan-status").textContent = "";
    }
    return false;  // keep watching: on Stripe's page they may change it again
  });
  if (watching === me) {
    watching = null;
    $("plan-status").textContent = "";
  }
}

// Coming back to the panel (e.g. from a Stripe tab) or opening the Account tab re-reads the plan, at most every 10
// seconds, so a change made on Stripe's page shows even when no watch is running (the panel was reopened).
let planChecked = 0;
function recheckPlan() {
  let id;
  try { id = league(); } catch { return; }  // no league open (none yet): no plan to check
  if (!id || Date.now() - planChecked < 10_000) return;
  planChecked = Date.now();
  send("status", {league: id}).then((status) => { if (league() === id) showPlan(status.plan); }).catch(() => {});
}
window.addEventListener("focus", recheckPlan);

const upgrade = () => openStripe("checkout", "Opening the payment page…", "Checkout opened in a new tab.");
$("upgrade").addEventListener("click", () => upgrade());
$("manage").addEventListener("click", () => openStripe("manage", "Opening…", "Opened in a new tab."));

// Leave the open league, after a confirm step in the panel (the side panel has no confirm() dialog).
$("leave").addEventListener("click", () => {
  showError();
  let id;
  try { id = league(); } catch (e) { return showError(e); }
  const name = (myLeagues || []).find((l) => String(l.league) === id)?.name;  // one of yours, never the picker's label
  if (!name && !(myLeagues || []).some((l) => String(l.league) === id)) {
    return showError(new Error("You're not in this league."));
  }
  $("leave-text").textContent = `Leave ${name || `league ${id}`}? You can rejoin later.`;
  $("leave-confirm").classList.remove("hidden");
});
$("leave-no").addEventListener("click", () => $("leave-confirm").classList.add("hidden"));
$("leave-yes").addEventListener("click", async () => {
  $("leave-yes").disabled = true;
  try {
    const left = league();
    const name = (myLeagues || []).find((l) => String(l.league) === left)?.name;
    await send("leave", {league: left});  // (and it's no longer the league to keep synced: background.js, app.js)
    $("leave-confirm").classList.add("hidden");
    // Another league this account is still in, if any; else the start ("open your league's page", the join box).
    // Not a Join prompt for the league just left: "Undo" (below) is the way back. (Its page, opened again in the
    // tab, offers Join again then.)
    askedFor = null;  // (pasted earlier, maybe: no longer a league to keep open)
    const {leagues} = await send("my-leagues");
    const next = leagues[0] ? String(leagues[0].league) : "";
    $("league").value = next;
    if (next) await chrome.storage.local.set({league: next});
    else await chrome.storage.local.remove("league");
    leagueChanged();
    say(`You left ${name || "the league"}.`, false, {label: "Undo", run: () => rejoin(left), league: left});
  } catch (e) {
    showError(e);
  } finally {
    $("leave-yes").disabled = false;
  }
});

// The league picker: the leagues this account has joined. Hidden when there is one or none.
async function loadLeagues() {
  const {leagues} = await send("my-leagues");
  myLeagues = leagues;
  // back in a league you'd left (Join, an invite, its link): its "You left … Undo" has nothing left to undo
  if (msgLeague && leagues.some((l) => String(l.league) === msgLeague)) say();
  applyControls();  // Leave and invites follow whether the open league is one of these
  document.body.classList.toggle("no-league", !leagues.length);  // just the Account tab, with the join box
  if (!leagues.length) {
    loading(false);
    // the only tab left (the others are hidden): open it, whatever the prompt above says
    if ($("tab-sync").getAttribute("aria-selected") !== "true") selectTab("tab-sync");
  }
  const select = $("league-pick");
  select.textContent = "";
  for (const l of leagues) select.add(new Option(l.name || `League ${l.league}`, String(l.league)));
  let current = $("league").value.trim();
  let mine = leagues.some((l) => String(l.league) === current);
  const fromTab = current && !mine ? await tabLeague() : null;
  if (current && !mine && fromTab !== current && fromTab !== `sleeper:${current}` && current !== askedFor &&
      current !== addingLeague) {
    // only remembered (the last league open, since left here or on another device): open one of theirs instead,
    // or, with none, the "open your league's page" start
    current = "";
    mine = false;
    if (!leagues.length) {
      $("league").value = "";  // (its status, still on its way, is then ignored: loadSeasons)
      await chrome.storage.local.remove("league");
      clearLeagueView();
      loading(false);
    }
  }
  // An ESPN page's league this account hasn't joined (it gets the Join prompt): say so in the picker, rather than
  // show the first league's name over it, and keep the picker up so one of theirs can be chosen.
  if (current && !mine && leagues.length) select.add(new Option("Not one of your leagues", current), 0);
  if (current) select.value = current;
  $("league-bar").classList.toggle("hidden", leagues.length < (current && !mine ? 1 : 2));
  if (!current && leagues.length) {  // nothing open (signed in away from ESPN, or left it): open the first league
    $("league").value = String(leagues[0].league);
    await chrome.storage.local.set({league: $("league").value});
    leagueChanged();
  } else if (!current) {
    showPrompt("no_league");  // no leagues at all: now it's right to say "open your league's page"
  }
}

$("league-pick").addEventListener("change", async () => {
  const id = $("league-pick").value;
  $("league").value = id;
  await chrome.storage.local.set({league: id});
  leagueChanged();
});


chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.sync) showSync(changes.sync.newValue);
});
chrome.storage.local.onChanged.addListener((changes) => {
  // A sync's milestones (sync.js ready()): the teams, this season, then each past season.
  const ready = changes.syncReady?.newValue;
  if (ready && String(ready.league) === addingLeague) {  // the league being added: in now, don't wait for the check
    addingDone(addingLeague).catch(() => {});
  } else if (ready && String(ready.league) === $("league").value.trim()) {
    // a league's first sync claimed it for this account: it's one of theirs now (the picker, the tabs)
    if (!(myLeagues || []).some((l) => String(l.league) === String(ready.league))) loadLeagues().catch(() => {});
    // A past season changes only the season list and the "n of m loaded" note: trade ideas and rankings are
    // this season's, and the records wait for the whole history (they refresh when the sync finishes).
    if (ready.stage === "season") {
      loadSeasons().catch(() => {});
    } else {
      clearCache();
      reloadLeague();
    }
  }
  // A sync can bring new facts, projections and teams; a player refresh reloads rosters and projections (so open
  // trade ideas follow roster moves), not the League tab's facts.
  if (changes.lastSuccess || changes.lastRefreshOk) {
    clearCache();
    reloadLeague({facts: !!changes.lastSuccess});
  }
});

(async () => {
  const saved = await chrome.storage.local.get(["league", "chat"]);
  $("league").value = saved.league || DEFAULT_LEAGUE;
  if (saved.chat?.length) {  // the old single history belongs to the league that was open then
    await chrome.storage.local.set({[`chat:${$("league").value.trim()}`]: saved.chat});
    await chrome.storage.local.remove("chat");
  }
  await loadChat();
  showSync((await chrome.storage.session.get("sync")).sync);
  await leagueFromTab().catch(() => {});  // before render: opening the panel may start a sync for this league
  await render().catch(showError);
  // a league the server was still adding when the panel (or the app) closed: keep watching it
  const {adding} = await chrome.storage.local.get("adding");
  if (adding && $("league").value.trim() === String(adding)) watchAdding(String(adding)).catch(() => {});
})();
