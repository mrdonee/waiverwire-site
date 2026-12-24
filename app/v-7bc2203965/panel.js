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

const READABLE = /^\d{1,15}$/;       // ESPN's league IDs, or WaiverWire's own for a Sleeper league (14-15 digits)
const SLEEPER_OURS = /^\d{14,15}$/;  // WaiverWire's own (backend/sleeper.py; ESPN's have at most 12)
const SLEEPER_ID = /^\d{16,20}$/;    // Sleeper's own ID, always kept as text (a number would round it): the open
                                     // league has one only while it isn't in WaiverWire yet (takeTabLeague)

// The league codes: the open league can't be used yet, and the prompt card says what to do about it.
const LEAGUE_CODES = ["join_required", "not_synced", "not_synced_sleeper"];

// ---- what's on screen: one state (view), drawn by one function (render) ----
// Everything that decides what shows is in `view`. The server's replies and the buttons only change it (change(),
// openView()), and render() draws all of it each time, so the screen is never a mix of two states. Nothing is read
// back from the page except what a person typed or picked. (What's inside Chat, Trades and League is drawn by their
// own functions; render() decides whether they show.)

// The part that belongs to the open league: all of it starts over when another one opens.
const emptyLeague = () => ({
  league: "",         // the open league's ID, or "" for none
  why: "",            // how it came to be open: "kept" (remembered here from last time), "yours" (from your list),
                      // "tab" (its page is open) or "asked" (pasted, joined, added or undone); the last two stay open
                      // even if the league isn't one of yours yet
  status: null,       // its status reply, once in (only a member gets one)
  code: "",           // or why there's none: one of LEAGUE_CODES
  answered: false,    // the status has answered, either way
  inPlace: false,     // it opened over another screen's tabs: they stay while it loads (mode "switching")
  waited: false,      // no answer for 10 seconds: stop saying "Loading…"
  roster: null,       // its teams and names: the reply to "trades" with no team
  rosterFailed: false,
  team: "",           // "My team" here (kept in this browser for each league)
  later: false,       // "Which one are you?" got Not now here
  changing: false,    // it's open from the Account tab (Change, or Pick your name)
  limit: null,        // a question refused because the league's free ones are used up: the Upgrade card
  refused: false,     // Join was refused: the message says why, not the Join button again
  updating: false,    // Update now was asked of the server, and the update isn't in yet
  rechecking: null,   // the current wait for a server update (recheckTimes)
  leaving: false,     // "Leave this league?" is open
  invite: null,       // the invite link made: {url, about}
  planNote: "",       // the line under the plan ("Checkout opened in a new tab.")
  watching: null,     // the current watch for a plan change (openStripe)
});
// The part that belongs to the account: starts over when it signs out.
const emptyAccount = () => ({
  ...emptyLeague(),
  account: null,       // who's signed in ({email}), or null; undefined until it's known
  leagues: null,       // the account's leagues [{league, name}], or null until known
  listAnswered: false, // that list has answered, either way
  adding: "",          // the league being added now, until its current season is in
  sync: {},            // the extension's sync, or the last word on one: {running, text, error}
  typed: null,         // what's typed in the join box, or null: then it shows the league a prompt is about
  message: null,       // the message line: {text, error, action: {label, run, league}}
  deleting: false,     // "Delete your account?" is open
  busy: new Set(),     // the buttons whose action is running (whileBusy)
});
const view = {
  ...emptyAccount(),
  account: undefined,
  tab: "tab-chat",  // the tab last chosen
  notice: null,     // the news line: {id, text, link}
  opened: 0,        // counts leagues opened (and sign-outs): what a reply has to match to still count
};

// Changes the state and redraws. `at` is view.opened from when a reply was asked for: if another league has opened
// since (or this one opened again, or the account signed out), the reply is about a screen that's gone and is dropped
// here, the one place that decides it. -> whether it counted
function change(changes, at = view.opened) {
  if (at !== view.opened) return false;
  Object.assign(view, changes);
  render();
  return true;
}

// The league on screen is now this one ("": none), with nothing known about it yet. openLeague() also loads it.
function openView(league, why) {
  const inPlace = ["switching", "no-league", "outside", "usable"].includes(mode());
  const notAdded = SLEEPER_ID.test(league);  // nothing to ask the server: it isn't in WaiverWire
  Object.assign(view, emptyLeague(), {
    league, why, inPlace, opened: view.opened + 1,
    code: notAdded ? "not_synced_sleeper" : "", answered: notAdded || !league,
    sync: view.sync.running ? view.sync : {},  // a finished sync's last word was about the league before
    typed: view.typed || null,
  });
  clearContent();
  render();
}

// While a button's action runs it's off (render), and on again after, whatever happened.
async function whileBusy(id, action) {
  view.busy.add(id);
  render();
  try {
    return await action();
  } finally {
    view.busy.delete(id);
    render();
  }
}

const listed = (id) => (view.leagues || []).find((l) => l.league === id);
const isMine = () => !view.code && (!view.leagues || !!listed(view.league) || !!view.status);
const pastSeasons = () => view.status?.history;
const historyLoading = () => !!pastSeasons() && pastSeasons().done < pastSeasons().want;  // past seasons still loading
const onServer = () => view.status?.synced_by === "server";
// Update now and Fix a season go to the server for these; the extension does them itself for the rest (ESPN leagues).
const serverSynced = () => WEB || view.status?.platform === "sleeper";
// The extension's own first sync adds this league (the rest are added by the server).
const extensionAdds = (id) => !WEB && READABLE.test(id) && !SLEEPER_OURS.test(id);

// What the screen is about:
//   starting    who's signed in isn't known yet
//   signed-out  the sign-in card
//   adding      the open league is being added: its note, nothing else
//   loading     "Loading…", until it's clear which of the next ones it is (opening the panel)
//   switching   the same, when another league was on screen: the tabs stay where they are, and only what's about the
//               league waits (blank, its buttons off), so changing leagues doesn't blink the whole page
//   no-league   signed in but in no league: just the Account tab, with the join box
//   must-pick   "Which one are you?" has to be answered first
//   outside     the open league isn't yours, or isn't in WaiverWire: its prompt, and no "My team"
//   usable      a league of yours
function mode() {
  if (!view.account) return view.account === null ? "signed-out" : "starting";
  if (view.adding && view.adding === view.league) return "adding";
  // a league that can't be used waits for the account's list too: with others, one of them may open instead
  const known = view.league ? view.answered && (view.status || view.listAnswered) : view.listAnswered;
  if (!known && !view.waited) return view.inPlace ? "switching" : "loading";
  if (view.leagues && !view.leagues.length && !view.status) return "no-league";
  if (whoCard()?.required) return "must-pick";
  return view.code ? "outside" : "usable";
}

// The prompt card: what to do next, with one button, for the states that stop everything else, and for a free league
// out of questions. -> a key of PROMPTS, or ""
function prompt(now) {
  if (!["no-league", "outside", "usable"].includes(now)) return "";
  if (view.limit && !view.status?.plan?.paid) return "upgrade";
  if (now === "no-league" && !view.league) return "no_league";
  return view.refused ? "" : view.code;
}

// "Which one are you?": whether it's asking, and how. Everyone is asked once per league, in both apps. Those the
// server requires it of (me.required: they joined without an ESPN check) must answer first; the rest can say Not now
// (a co-manager, whose team's name is the primary owner's, can't pick it) and pick later from the Account tab.
// A member whose owner left the league (me.removal) sees a warning, in case they switched accounts.
function whoCard() {
  const me = view.status?.me;
  if (!me) return null;
  const ask = !me.owner;
  const required = ask && !!me.required;
  if (!view.changing && !me.removal && (!ask || (view.later && !required))) return null;
  return {
    ask, required, cancel: view.changing ? "Cancel" : ask && !required ? "Not now" : "",
    text: required ? "Which one are you? Pick your name to use this league. It keeps you in it each season."
      : ask ? "Which one are you? Picking your name keeps you in this league each season."
      : view.changing ? "Which one are you?"
      : `${me.owner} isn't in this league's latest season, so you'll be removed on ` +
        `${new Date(me.removal).toLocaleDateString([], {month: "short", day: "numeric"})}. ` +
        "Switched accounts? Pick your name again.",
  };
}

// The open league's ID, as its page's address has it: ESPN's, or for a Sleeper league Sleeper's own (if this panel
// saw it), else WaiverWire's. The league prompts put it in the Account tab's join box, so it's clear which league
// they mean (with several pages open, or no league picker, nothing else says).
const openId = () => [...sleeperIds].find(([, ours]) => ours === view.league)?.[0] || view.league;

const show = (id, on) => $(id).classList.toggle("hidden", !on);
const drawn = {};  // what's in the parts below that are rebuilt only when they change (an open menu, a focused button)

// A menu's options [{value, text, disabled, team}]. `value` is the one selected; without it, the person's own pick
// stays while it's still there, else `prefer`.
function fill(id, options, value, prefer = "") {
  const el = $(id);
  let want = value ?? el.value;
  const key = JSON.stringify(options);
  if (drawn[id] !== key) {
    drawn[id] = key;
    if (value === undefined && !want) want = prefer;
    el.textContent = "";
    for (const o of options) {
      const option = new Option(o.text, o.value);
      option.disabled = !!o.disabled;
      if (o.team !== undefined) option.dataset.team = o.team;
      el.add(option);
    }
  }
  if (!options.some((o) => o.value === want && !o.disabled)) want = options[0]?.value ?? "";
  if (el.value !== want) el.value = want;
}

function render() {
  const now = mode();
  const signedIn = !!view.account;
  const switching = now === "switching";
  const inTabs = ["switching", "no-league", "outside", "usable"].includes(now);
  const alone = now === "no-league" || (switching && !!view.leagues && !view.leagues.length);  // just the Account tab
  const {status} = view;

  // the header, and the sign-in card
  for (const id of ["signed-out", "signed-out-head"]) show(id, now === "signed-out");
  for (const id of ["signed-in-head", "sign-out"]) show(id, signedIn);
  $("email").textContent = signedIn ? view.account.email || "(unknown)" : "";
  for (const [name, on] of [["loading-league", now === "loading" || switching], ["adding-league", now === "adding"],
                            ["must-pick", now === "must-pick"], ["no-league", alone]]) {
    document.body.classList.toggle(name, on);  // (no-league hides the other tabs and more: panel.html)
  }
  // switching: these keep their place, blank, until the new league's are in (their old text isn't redrawn)
  for (const id of ["join-text", "join", "last-sync", "sync-note", "plan-text", "plan-actions", "plan-status", "me-text"]) {
    $(id).classList.toggle("waiting", switching);
  }
  drawNotice();
  drawMessage();
  show("loading-note", now === "loading");
  show("adding-note", now === "adding");
  // the extension's own first sync (an ESPN league) says how far it is; the server's adding, how long it takes
  $("adding-note").textContent = now !== "adding" ? ""
    : extensionAdds(view.adding) && view.sync.running && view.sync.text
      ? `Adding your league… ${view.sync.text.replace(/\n/g, " · ")}` : ADDING;

  // the prompt card, and the league it's about in the join box (not over what's typed there)
  const code = prompt(now);
  if (!switching) {
    const [words, button, action] = PROMPTS[code] || ["", "", ""];
    show("join-bar", !!code);
    $("join-text").textContent = typeof words === "function" ? words(view.limit) : words;
    $("join").textContent = button;
    $("join").dataset.action = action;
    show("join", !!button);
  }
  const inBox = view.typed ?? (view.code ? openId() : "");
  if ($("join-url").value !== inBox) $("join-url").value = inBox;

  drawWhoCard(now);
  drawLeagues(now);

  // "My team": the header's picker, used by Chat and Trades
  const teams = view.roster?.teams || [];
  if (!switching) show("team-bar", now === "usable" && !!view.league && !(view.rosterFailed && !view.roster));
  fill("my-team", !signedIn || !view.league ? []
    : !view.roster ? [{value: "", text: "Loading…"}]  // not a blank menu while the teams come
    : [...(teams.some((t) => String(t.team_id) === view.team) ? []  // once one's picked, there's no going back to none
         : [{value: "", text: teams.length ? "Pick your team" : "No teams yet"}]),
       ...teams.map((t) => ({value: String(t.team_id), text: t.owner}))], view.team);
  $("team-bar").classList.toggle("unset", !$("my-team").value);

  // While a new league's past seasons load (newest first), say so. Only while a sync runs: one that stopped says why
  // on the Account tab. Seasons ESPN won't show don't count.
  show("history-note", now === "usable" && historyLoading() && !!view.sync.running);
  if (historyLoading()) $("history-note").textContent = `Loading past seasons (${status.history.done} of ${status.history.want})…`;

  // the tabs: in no league, just the Account tab, so it's the open one
  show("signed-in", inTabs);
  const tab = alone ? "tab-sync" : view.tab;
  for (const t of TABS) {
    $(t).setAttribute("aria-selected", String(t === tab));
    $(t).tabIndex = t === tab ? 0 : -1;
    show($(t).getAttribute("aria-controls"), t === tab);
  }
  drawAccountTab(switching);
  $("league").value = view.league;  // (for the browser tests, and to see in dev tools; the panel never reads it)
}

// The notice line: news for everyone from the server, until this browser dismisses that notice (by its id).
function drawNotice() {
  const {notice} = view;
  show("notice", !!notice);
  if (!notice) return;
  $("notice-text").textContent = notice.text;
  const link = $("notice-link");
  link.hidden = !notice.link?.startsWith("https://");
  if (!link.hidden) link.href = notice.link;
}

function drawMessage() {
  const {message} = view;
  if (drawn.message === message) return;
  drawn.message = message;
  const el = $("msg");
  el.textContent = message?.text || "";
  if (message?.action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "link";
    b.textContent = message.action.label;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      say();
      message.action.run();
    });
    el.append(" ", b);
  }
  el.classList.toggle("error", !!message?.error);
  el.title = message?.error ? "Tap to close" : "";
  show("msg", !!message);
}

function drawWhoCard(now) {
  const card = ["usable", "must-pick"].includes(now) ? whoCard() : null;
  const me = view.status?.me;
  show("who-card", !!card);
  if (now === "switching") return;
  show("me-section", !!me);
  $("me-line").textContent = me?.owner ? `You are ${me.owner}` : me ? "You haven't picked your name yet" : "";
  $("me-change").textContent = me?.owner ? "Change" : "Pick your name";
  $("me-action").hidden = !!card;  // Change (or Pick your name) only while the card isn't already asking
  $("who-save").disabled = true;  // until there's a name to save (below)
  if (!card) return fill("who-pick", []);
  $("who-text").textContent = card.text;
  show("who-hint", card.ask);
  show("who-cancel", !!card.cancel);
  $("who-cancel").textContent = card.cancel;
  if (!view.roster) return fill("who-pick", [{value: "", text: "Loading names…"}]);
  // every name, co-managers included (an older server: one per team, by team id)
  const names = view.roster.names ||
    (view.roster.teams || []).map((t) => ({team_id: t.team_id, owner_id: null, owner: t.owner}));
  const takenOwners = new Set(me.taken_owners || []);
  const takenTeams = new Set((me.taken || []).map(String));
  const options = names.map((n) => {  // another member picked it: first pick wins
    const taken = n.owner_id ? takenOwners.has(n.owner_id) : takenTeams.has(String(n.team_id));
    return {value: JSON.stringify([n.team_id, n.owner_id]), text: taken ? `${n.owner} (taken)` : n.owner,
            disabled: taken, team: String(n.team_id)};
  });
  fill("who-pick", [{value: "", text: names.length ? "Pick your name" : "No names yet", disabled: true}, ...options],
       undefined, options.find((o) => o.text === me.owner && !o.disabled)?.value);
  $("who-save").disabled = view.busy.has("who-save") || !$("who-pick").value;
}

// The league picker: the leagues this account has joined, hidden when there's one or none. An open league that isn't
// on the list says what it is, rather than showing the first league's name over it, and keeps the picker up so one of
// theirs can be chosen.
function drawLeagues(now) {
  const options = view.account ? (view.leagues || []).map((l) => ({value: l.league, text: l.name || `League ${l.league}`})) : [];
  if (options.length && view.league && !listed(view.league)) {
    options.unshift({value: view.league, text: view.status ? view.status.name || `League ${view.league}`  // just joined
      : view.code ? "Not one of your leagues" : "Loading…"});
  }
  fill("league-pick", options, view.league);
  show("league-bar", options.length > 1 && ["loading", "switching", "must-pick", "outside", "usable"].includes(now));
}

// The Status card's note: a league the server syncs says so (both apps); on the web app, one the extension syncs
// says where syncing runs.
const SERVER_NOTE = "WaiverWire keeps this league up to date by itself: a full update every Tuesday morning, and " +
  "player updates before Thursday, Sunday and Monday games during the season.";

function drawSyncNote() {
  const kind = onServer() ? "server" : WEB && view.status ? "extension" : "";
  show("sync-note", !!kind);
  if (drawn.syncNote === kind) return;
  drawn.syncNote = kind;
  const note = $("sync-note");
  note.textContent = kind === "server" ? SERVER_NOTE : "";
  if (kind !== "extension") return;
  const a = document.createElement("a");
  a.href = STORE_URL;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = "WaiverWire Chrome extension";
  note.append("Syncing runs in the ", a, " on a computer, with a league member's own ESPN login, so ESPN logins " +
    "never reach our servers. Anyone in the league can sync, and everyone sees it here.");
}

// Answers asked while the league was free carry an Upgrade link: only while it's still free.
const hideUpgradeLinks = () => !!view.status?.plan && (view.status.plan.paid || !view.status.plan.payments);

// The Account tab. Its buttons act on the open league, so each is on only where it applies. A league not in WaiverWire
// yet: an ESPN one can still be synced (that's how it's added); a Sleeper one is added with the prompt's Add league.
// A league this account isn't in: nothing but the prompt's Join.
function drawAccountTab(switching) {
  const {status, code, busy} = view;
  const syncing = !!view.sync.running;
  $("join").disabled = busy.has("join");  // (the prompt card's: it stays, off, while its action runs)
  $("join-go").disabled = busy.has("join-go");
  $("leave-yes").disabled = busy.has("leave-yes");
  $("sync-status").textContent = view.sync.text || "";
  $("sync-status").classList.toggle("error", !!view.sync.error);
  show("invite-result", !!view.invite);
  show("leave-confirm", view.leaving);
  show("delete-confirm", view.deleting);
  $("delete-yes").disabled = busy.has("delete-yes");
  if (switching) {  // the rest stays as it was, off, until the new league's status says what applies
    for (const id of ["update-now", "invite-make", "leave", "resync"]) $(id).disabled = true;
    return;
  }

  // Status. One time for people: the latest of the full sync (scores, history) and the player refresh (rosters,
  // injuries, projections); both, separately, on hover. A league the server just started syncing has no time yet:
  // it's being updated now (takeStatus asks again until the first sync is in).
  const latest = latestUpdate(status);
  $("last-sync").textContent = !status ? ""
    : view.updating || (!latest && onServer()) ? "Updating now…" : `Updated ${ago(latest)}`;
  $("last-sync").title = status ? `Full sync ${ago(Date.parse(status.synced_at || 0))} · players ` +
    ago(Date.parse(status.refreshed_at || 0)) : "";
  drawSyncNote();
  // The web app syncs nothing itself: only leagues the server syncs have Update now and Fix a season there.
  const canSync = !WEB || onServer();
  $("update-now").closest(".row").classList.toggle("hidden", !canSync);
  $("update-now").disabled = syncing || ["join_required", "not_synced_sleeper"].includes(code) || busy.has("update-now");

  // Plan
  const plan = status?.plan;
  show("plan-section", !!plan && (plan.paid || plan.payments));
  if (plan) {
    $("plan-text").textContent = plan.paid && plan.payer
      ? `Paid until ${day(plan.paid_until)} · ${plan.renews ? "renews each year" : "won't renew"}`
      : plan.paid && plan.stripe ? `Paid by a league member until ${day(plan.paid_until)}`
      : plan.paid ? `Paid until ${day(plan.paid_until)}` : "Free league";
  }
  const upgradable = !!plan && !plan.paid && !!plan.payments;
  const manageable = !!plan?.paid && !!plan.payer;
  show("upgrade", upgradable);
  show("manage", manageable);
  show("plan-actions", upgradable || manageable);
  $("plan-status").textContent = view.planNote;
  for (const el of document.querySelectorAll(".upgrade-link")) el.hidden = hideUpgradeLinks();

  // Your leagues: inviting, leaving
  $("invite-make").disabled = !isMine() || busy.has("invite-make");
  $("invite-url").value = view.invite?.url || "";
  $("invite-about").textContent = view.invite?.about || "";
  show("invite-share", !!navigator.share);
  $("leave").disabled = !isMine();
  $("leave-text").textContent = view.leaving
    ? `Leave ${listed(view.league)?.name || status?.name || `league ${view.league}`}? You can rejoin later.` : "";

  // Fix a season: only the seasons this league has (from the server), newest first. The extension reloads an ESPN
  // league's season itself; a league the server syncs has the server reload it.
  const fix = $("resync-year").closest(".card");
  for (const el of [fix, fix.previousElementSibling]) el.classList.toggle("hidden", !canSync);
  const seasons = (status?.seasons || []).map(String);
  fill("resync-year", seasons.length ? seasons.map((y) => ({value: y, text: y})) : [{value: "", text:
    code === "join_required" ? "Join first" : code === "not_synced_sleeper" ? "Add the league first" : "Sync first"}]);
  $("resync").disabled = syncing || !isMine() || !seasons.length || busy.has("resync");
}

// ---- the message line under the header: a note goes by itself after a few seconds; an error, or a note with an
// action (Undo), stays until it's tapped or replaced ----
// action: {label, run, league}: the league it's about ("You left … Undo"), so it goes once you're back in (takeLeagues)
function say(text, error = false, action = null) {
  const message = text ? {text, error: !!error, action} : null;
  change({message});
  if (message && !error && !action) {
    setTimeout(() => { if (view.message === message) change({message: null}); }, 4000);
  }
}
$("msg").addEventListener("click", () => say());
globalThis.appSay = say;  // the web app's own notes (web/app.js: an invite link opened, a sign-in that failed)

// Shows what went wrong. With no error (an action starts): the last one's goes; a note (or an Undo) stays.
function showError(e) {
  if (!e) return change({limit: null, message: view.message?.error ? null : view.message});
  if (e.code === "pick_owner" || e.code === "no_league") return;  // "Which one are you?", or the start, is asking
  if (e.code === "upgrade") return change({limit: e});
  if (LEAGUE_CODES.includes(e.code)) {  // the league's own state: its status decides the prompt
    loadStatus();
    if (!view.status) return;
  }
  say(e.message || String(e), true);
}

// The open league's ID, for an action on it. Throws if there's none, or it isn't in WaiverWire yet.
function league() {
  if (READABLE.test(view.league)) return view.league;
  const err = new Error(view.league ? "This league isn't in WaiverWire yet."
    : "Open your league's page on ESPN or Sleeper, or paste its link in the Account tab.");
  err.code = view.league ? "not_synced_sleeper" : "no_league";
  throw err;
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
  change({tab: id});
  if (focus) $(id).focus();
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
// Who's signed in, then their league. (The panel opening, and after signing in or out.)
async function start() {
  const account = await send("who");
  change({account: account || null});
  if (!account) return;
  send("panel-opened").catch(() => {});  // the extension decides: full sync, player refresh, or nothing
  load();
  if (view.adding) resumeAdding().catch(() => {});
}

for (const [id, provider] of [["sign-in-google", "Google"], ["sign-in", null]]) {
  $(id).addEventListener("click", async () => {
    showError();
    // Sign-out emptied the league: take it from the tab again (e.g. you're on your league's page), then load.
    try { await send("sign-in", {provider}); await takeTabLeague().catch(() => {}); await start(); }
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
  try { await send("sign-out"); forgetAccount(); await start(); } catch (e) { showError(e); }
});

// Delete my account, after a confirm step in the panel. Then it's signed out, like sign-out.
$("delete-account").addEventListener("click", () => change({deleting: true}));
$("delete-no").addEventListener("click", () => change({deleting: false}));
$("delete-yes").addEventListener("click", () => {
  showError();
  return whileBusy("delete-yes", async () => {
    await send("delete-account");
    forgetAccount();
    await start();
  }).catch(showError);
});

// After sign-out: nothing of the previous account stays on screen (its stored settings are gone too: background.js
// in the extension, web/app.js on the web), and no reply still on its way counts.
function forgetAccount() {
  listAsked++;
  Object.assign(view, emptyAccount(), {opened: view.opened + 1});
  clearContent();
  clearChat();
  render();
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
      up.hidden = hideUpgradeLinks();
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
const chatKey = () => `chat:${view.league}`;

function clearChat() {
  for (const el of [...$("messages").children]) if (el.id !== "chat-empty") el.remove();
  $("chat-empty").classList.remove("hidden");
}

async function loadChat() {
  const at = view.opened;
  const key = chatKey();
  const saved = (await chrome.storage.local.get(key))[key] || [];
  if (at !== view.opened) return;
  clearChat();
  for (const m of saved) addMessage(m);
}

async function saveMessage(m, key) {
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
  clearChat();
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
  const at = view.opened;  // the answer belongs to this league's chat, even if another one opens meanwhile
  const key = chatKey();
  const donePending = () => {
    pending.previousSibling?.remove();
    pending.remove();
  };
  try {
    const r = await send("ask", {question, league: league(), history: await history(), team: await myTeam()});
    const m = {question, answer: r.answer, sql: r.sql, columns: r.columns, rows: r.rows?.slice(0, 50),
               quota: r.quota, note: r.note};
    donePending();
    if (at === view.opened) addMessage(m);
    await saveMessage(m, key);
  } catch (err) {
    donePending();
    if (at !== view.opened) return;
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
let factsShown = null;  // the league whose facts are on screen
async function showFacts() {
  const list = $("facts");
  const key = league();
  const at = view.opened;
  const instead = (text) => {  // one line in place of each part
    list.textContent = "";
    const li = document.createElement("li");
    li.textContent = text;
    list.appendChild(li);
    $("power").textContent = text;
    $("records").textContent = text;
    $("power-key").hidden = true;
  };
  if (!cache.facts.has(key) || !cache.league.has(key)) {
    // After a sync the same facts stay on screen until the new ones are in (no flash of "Loading…").
    const refreshing = factsShown === key;
    if (!refreshing) instead("Loading…");
    try {
      const [facts, page] = await Promise.all([
        cache.facts.has(key) ? cache.facts.get(key) : send("funfacts", {league: key}),
        cache.league.has(key) ? cache.league.get(key) : send("league", {league: key}),
      ]);
      if (at !== view.opened) return;  // another league opened meanwhile: its own call fills these
      cache.facts.set(key, facts);
      cache.league.set(key, page);
    } catch (e) {
      if (at !== view.opened) return;
      if (!refreshing) instead("Couldn't load. Open this tab again to retry.");  // not left on "Loading…"
      throw e;
    }
  }
  factsShown = key;
  const r = cache.facts.get(key);
  list.textContent = "";
  $("facts-week").textContent = r.week ? `${r.year} week ${r.week}` : "This week";
  const none = historyLoading()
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
  const same = recapShown && recapShown.year === recap?.year;  // a refresh: open or closed, as the person left it
  recapShown = recap?.awards?.length ? recap : null;
  box.hidden = !recapShown;
  $("recap").textContent = "";
  $("recap-status").textContent = "";
  $("recap-write-up").textContent = recapShown?.write_up || "";
  $("recap-write-up").hidden = !recapShown?.write_up;
  if (!recapShown) return;
  const fresh = !latestYear || recap.year >= latestYear;
  $("recap-title").textContent = `${recap.year} season recap`;
  if (!same) box.open = fresh;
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
  const team = $("my-team").value;
  change({team});
  await saveTeam(league(), team);
  if (view.tab === "tab-trades") showTrades().catch(showError);
});

// The open league's teams and names, for "My team" and "Which one are you?": the answer to /trades with no team.
// sayWhy: say why if they can't be read (a league this account isn't in says so by its prompt).
async function loadTeams(sayWhy = false) {
  const at = view.opened;
  const {league} = view;
  try {
    const roster = await send("trades", {league});
    if (at !== view.opened) return;
    if (roster.teams?.length) cache.trades.set(`${league}||`, roster);  // (none yet, in a first sync: ask again)
    const saved = (await savedTeams())[league];
    change({roster, rosterFailed: false, team: saved || view.team}, at);
  } catch (e) {
    if (change({rosterFailed: true}, at) && sayWhy && e.code && !LEAGUE_CODES.includes(e.code)) showError(e);
  }
}

$("want").addEventListener("change", () => showTrades().catch(showError));

let tradesShown = null;  // the league|team|position of the ideas on screen

async function showTrades() {
  const at = view.opened;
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
      const r = await send("trades", {league: league(), team, position});
      if (at !== view.opened) return;  // another league opened meanwhile: its own call fills these
      cache.trades.set(key, r);
    } catch (e) {
      if (at !== view.opened) return;
      if (!refreshing) $("ideas").textContent = "";  // not left on "Looking…": the error says what's wrong
      throw e;
    }
  }
  if (at !== view.opened || position !== $("want").value) return;  // (or another position was picked)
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

// ---- the open league's status, teams and seasons ----
const latestUpdate = (status) => Math.max(Date.parse(status?.synced_at || 0) || 0,
                                          Date.parse(status?.refreshed_at || 0) || 0);

async function loadStatus() {
  const at = view.opened;
  const {league} = view;
  if (!READABLE.test(league)) return;
  try {
    await takeStatus(await send("status", {league}), at);
  } catch (e) {
    // Not one of yours, or not in WaiverWire: its prompt. Anything else (a passing failure) leaves what's known.
    change({answered: true, ...(LEAGUE_CODES.includes(e.code) ? {status: null, code: e.code, changing: false} : {})}, at);
  }
}

// A status reply, with what this browser keeps about that league, all shown at once.
async function takeStatus(status, at) {
  if (at !== view.opened) return;
  const {league} = view;
  const {myTeams = {}, pickLater = {}, noticeDismissed} =
    await chrome.storage.local.get(["myTeams", "pickLater", "noticeDismissed"]);
  if (at !== view.opened) return;
  // "My team" is kept per device; who you are is on the server. On a device where My team was never set for this
  // league (the name was picked elsewhere), start it at your own team. A team chosen here is never overwritten.
  let team = myTeams[league] || "";
  if (!team && status.me?.team) {
    team = String(status.me.team);
    await saveTeam(league, team);
  }
  const moved = team !== view.team;
  const {notice} = status;  // (undefined: an older server; leave it as it is)
  const counted = change({
    status, code: "", answered: true, team, later: !!pickLater[league],
    ...(notice === undefined ? {} : {notice: notice?.text && notice.id !== noticeDismissed ? notice : null}),
  }, at);
  if (!counted) return;
  if (moved && view.tab === "tab-trades") showTrades().catch(() => {});
  // a league the server just started syncing (added a moment ago): ask again until the first sync is in
  if (onServer() && !latestUpdate(status) && !view.rechecking) recheckTimes(0).catch(() => {});
}

$("notice-close").addEventListener("click", async () => {
  const id = view.notice?.id;
  change({notice: null});
  if (id) await chrome.storage.local.set({noticeDismissed: id});
});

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
async function recheckTimes(since) {
  const at = view.opened;
  const {league} = view;
  const mine = view.rechecking = Symbol(league);
  const current = () => at === view.opened && view.rechecking === mine;
  await every5s(60, current, async () => {
    const status = await send("status", {league});
    if (latestUpdate(status) <= since) return false;
    if (current()) await takeStatus(status, at);
    return true;
  });
  if (current()) change({updating: false, rechecking: null}, at);
}

// What's drawn inside the tabs for one league, emptied (a switch, a leave, or sign-out): nothing of the last lingers.
function clearContent() {
  clearCache();
  for (const id of ["facts", "power", "records", "recap", "recap-write-up", "strengths", "ideas", "trades-about"]) {
    $(id).textContent = "";
  }
  $("recap-section").hidden = true;
  recapShown = null;
  tradesShown = null;
  factsShown = null;
  $("power-title").textContent = "Power rankings";
  $("facts-week").textContent = "This week";
}

// Loads what the open league needs, and the account's leagues (openLeague, or signing in).
let waitTimer = null;
function load() {
  if (!view.account) return;
  const at = view.opened;
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => change({waited: true}, at), 10_000);
  loadChat().catch(showError);
  loadLeagues();
  // (a league being added has nothing to read until it's in: addingDone opens it again then)
  if (READABLE.test(view.league) && view.adding !== view.league) reload({sayWhy: true});
}

// The open league's data again (or a sync's news): its status and seasons, its teams, and the League or Trades tab if
// one is open. facts: false leaves the League tab as it is.
function reload({facts = true, sayWhy = false} = {}) {
  loadStatus();
  loadTeams(sayWhy);
  if (facts && view.tab === "tab-facts") showFacts().catch(() => {});
  if (view.tab === "tab-trades") showTrades().catch(() => {});
}

// Opens a league ("": none), the one to keep synced from now on. why: see emptyLeague.
async function openLeague(id, why) {
  openView(id, why);
  load();
  if (!id) await chrome.storage.local.remove("league");
  else if (READABLE.test(id)) await chrome.storage.local.set({league: id});  // (one not added yet can't be synced)
}

// ---- the account's leagues ----
let listAsked = 0;  // the latest ask wins: an earlier list (from before a leave, a join or a sign-out) is dropped
async function loadLeagues() {
  const asked = ++listAsked;
  let leagues = null;
  try {
    ({leagues} = await send("my-leagues"));
  } catch { /* the open league still works without the list */ }
  if (asked !== listAsked) return;
  if (leagues) takeLeagues(leagues);
  else change({listAnswered: true});
}

function takeLeagues(leagues) {
  view.leagues = leagues.map((l) => ({league: String(l.league), name: l.name}));
  view.listAnswered = true;
  // back in a league you'd left (Join, an invite, its link): its "You left … Undo" has nothing left to undo
  if (listed(view.message?.action?.league)) view.message = null;
  if (!leagues.length && !view.status) view.tab = "tab-sync";  // the only tab; still the open one once a league's in
  // An open league that's only remembered (one left since, here or on another device) gives way to one of yours, or
  // with none, to the start. So does no league at all (signed in away from ESPN, or left it).
  const {league, why} = view;
  const stays = listed(league) || view.status || view.adding === league || why === "tab" || why === "asked";
  if (league ? !stays : leagues.length) openLeague(view.leagues[0]?.league || "", "yours").catch(() => {});
  else render();
}

$("league-pick").addEventListener("change", () => openLeague($("league-pick").value, "yours"));

// ---- Join or add a league (the Account tab's box), the same in the extension and the web app ----
// An invite link joins its league; a Sleeper link or ID adds or joins that league (the server syncs it: sync step
// add_public); an ESPN link or ID opens that league here in the extension (Join, or Add league if it's new: the
// extension syncs it), and on the web app is added or joined if it's public on ESPN (add_public).
const INVITE_RE = /(?:invite=)?([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/;
const ASK_PASTE = "Paste an invite link from a league mate, or your ESPN or Sleeper league's link or ID.";

async function joinPasted() {
  const text = $("join-url").value.trim();
  const sleeper = sleeperFromUrl(text) || (SLEEPER_ID.test(text) ? text : null);
  const espn = sleeper ? null : leagueFromUrl(text) || (/^\d{1,12}$/.test(text) ? text : null);
  const invite = espn || sleeper ? null : INVITE_RE.exec(text);
  if (!espn && !sleeper && !invite) return say(ASK_PASTE, true);
  showError();
  await whileBusy("join-go", async () => {
    try {
      if (invite) await joinInvite(invite[1]);
      else if (sleeper || WEB) await addPublic(sleeper || Number(espn));
      else await openEspn(String(espn));
      change({typed: null});
    } catch (e) {
      say(e.message, true);
    }
  });
}

$("join-go").addEventListener("click", () => joinPasted());
$("join-url").addEventListener("keydown", (e) => { if (e.key === "Enter") joinPasted(); });
$("join-url").addEventListener("input", () => { view.typed = $("join-url").value; });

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
  await openLeague(id, "asked");
  if (code === "join_required") await joinOpen();
}

async function joinInvite(token) {
  const r = await send("join-invite", {token});
  await openLeague(String(r.league), "asked");  // (it opening is the confirmation)
}

// A Sleeper league (its ID as text), or on the web app an ESPN one: the server adds it, or joins it if it's
// already in WaiverWire, and syncs it itself. A new one opens once its current season is in (watchAdding).
async function addPublic(id) {
  const r = await send("add-public", {league: id});
  const league = String(r.league);
  if (SLEEPER_ID.test(id)) sleeperIds.set(id, league);  // (its page is this league now, not one to add)
  await (r.adding ? startAdding(league) : openLeague(league, "asked"));
}

const ADDING = "Adding your league… This usually takes under a minute, then past seasons fill in.";

// The league being added: its note shows, instead of the tabs, while it's the open one.
async function startAdding(league) {
  const already = view.adding === league;
  view.adding = league;
  const opening = openLeague(league, "asked");
  if (!already) watchAdding(league).catch(() => {});
  await chrome.storage.local.set({adding: league});
  await opening;
}

// Checks every 5 seconds until the league's status answers, for about 8 minutes (then the next open tries again:
// "adding" is kept until it's in). It opens then if it's still the open league.
async function watchAdding(league) {
  await every5s(100, () => view.adding === league, () => addingDone(league));  // (stopAdding ends it early)
}

// Whether the league being added is in now (its status answers): then the note goes and it opens, if still open.
async function addingDone(league) {
  await send("status", {league});  // throws until it's in
  if (view.adding !== league) return true;  // (already done)
  view.adding = "";
  await chrome.storage.local.remove("adding");
  if (view.league === league) await openLeague(league, "asked");
  else loadLeagues();  // on the list, for when they go back to it
  return true;
}

// The extension's first sync of an ESPN league (Add league, or a pasted one nobody has added): it claims the league
// for this account and loads it, with the same "Adding your league…" note as a league the server adds.
async function addByExtension(id) {
  await startAdding(id);
  try {
    await send("sync", {league: id});
  } catch (e) {
    await stopAdding(id, e.message);
  }
}

// An add that failed (the first sync stopped: e.g. ESPN won't show this login the league, or it's a categories
// league): the note goes, the league's own prompt is back (or the league opens, if the sync got it in after all),
// and the reason stays on the message line under it.
async function stopAdding(id, reason) {
  if (view.adding !== id) return;
  view.adding = "";
  await chrome.storage.local.remove("adding");
  if (view.league !== id) return render();
  if (reason) say(reason, true);
  await openLeague(id, "asked");
}

// A league still being added when the panel (or the app) closed: open it if it's in, else keep watching it. The
// extension's own first sync may have stopped meanwhile (it failed, or Chrome closed): then it has to be added again.
async function resumeAdding() {
  const id = view.adding;
  try {
    if (await addingDone(id)) return;
  } catch { /* not in yet */ }
  if (extensionAdds(id) && !view.sync.running) return stopAdding(id, view.sync.error ? view.sync.text : "");
  await watchAdding(id);
}

// ---- undo a leave: "You left … Undo", for the hour the server allows it (members.can_rejoin) ----
async function rejoin(id) {
  try {
    await send("rejoin", {league: id});
    await openLeague(id, "asked");  // (it opening is the confirmation)
  } catch (e) {
    say(e.message, true);
  }
}

// ---- the league on the open page ----
// The league from the active tab's URL (league_url.js): an ESPN league's ID, or for a Sleeper league page,
// WaiverWire's ID for that league (Sleeper's own, if it isn't in WaiverWire yet: Add league adds it). Convenience
// only, not proof of anything: the server decides who may use a league (see access.py). Chrome only shows this
// extension the URLs of fantasy.espn.com and sleeper.com tabs (its host permissions), so no other browsing is visible
// to it; nothing on the pages themselves is read.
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
  return sleeperIds.get(sid) || sid;
}

// Opens the active tab's league, if it has one and it isn't open already.
let tabAsked = 0;
async function takeTabLeague() {
  const asked = ++tabAsked;
  const at = view.opened;
  const id = await tabLeague();
  if (!id || asked !== tabAsked || at !== view.opened) return;  // (another tab, or league, opened meanwhile)
  if (id === view.league) view.why = "tab";
  else await openLeague(id, "tab");
}

chrome.tabs.onActivated.addListener(() => takeTabLeague().catch(() => {}));
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url) takeTabLeague().catch(() => {}); });

// ---- Update now and Fix a season ----
// One button for every league: an ESPN league syncs here (a full sync loads only what's new: a finished week if there
// is one, then this week's players); a league the server syncs (Sleeper, or any in the web app) asks the server
// (sync.update_now, at most once per league per 10 minutes).
$("update-now").addEventListener("click", async () => {
  showError();
  let id;
  try { id = league(); } catch (e) { return showError(e); }
  if (!serverSynced()) {
    if (view.code === "not_synced") return addByExtension(id);  // its first sync: Add league
    try { await send("sync", {league: id}); } catch (e) { showError(e); }
    return;
  }
  const at = view.opened;
  const before = latestUpdate(view.status);
  change({sync: {}});
  await whileBusy("update-now", async () => {
    try {
      await send("update-now", {league: id});
      // "Updating now…" until the update lands: then "Updated just now"
      if (change({updating: true}, at)) recheckTimes(before).catch(() => {});
    } catch (e) {
      change({sync: {text: e.message}}, at);  // e.g. "Updated 4 min ago. You can update again in 6 min."
    }
  });
});

$("resync").addEventListener("click", async () => {
  showError();
  const year = $("resync-year").value;
  let id;
  try { id = league(); } catch (e) { return showError(e); }
  if (!serverSynced()) {
    try { await send("resync", {league: id, year}); } catch (e) { showError(e); }
    return;
  }
  const at = view.opened;
  await whileBusy("resync", async () => {
    try {  // the server reloads it (sync.fix_season): a few minutes, then the records and awards follow
      await send("fix-season", {league: id, year});
      change({sync: {text: `Reloading ${year}. It takes a few minutes.`}}, at);
    } catch (e) {
      change({sync: {text: e.message}}, at);  // e.g. "2025 was reloaded in the last day. …"
    }
  });
});

// ---- "Which one are you?" (whoCard, drawWhoCard) ----
// Which owner a member is: it keeps them in the league each season while their owner still has a team
// (members.check_owners on the server). Someone whose name isn't listed yet (joined in the off-season) waits until the
// new season is drafted and synced. It's not "My team", which anyone can switch to see another side.
async function saveMe() {
  const {league, opened: at} = view;
  if (!league || !$("who-pick").value) return;
  const [teamId, owner] = JSON.parse($("who-pick").value);  // the team, and which of its managers
  const team = String(teamId);
  const required = !!whoCard()?.required;
  const before = view.status?.me?.team;
  await whileBusy("who-save", async () => {
    try {
      const r = await send("owner", {league, team, ...(owner ? {owner} : {})});
      if (view.message?.error) say();  // an earlier try's error ("… was just picked") goes
      // "My team" starts as the pick, so nobody picks twice; it can still be switched to see another team's side.
      // A later Change moves it only if it was still on the old pick (a switch on purpose stays).
      const saved = (await savedTeams())[league];
      const follows = !saved || String(saved) === String(before);
      if (follows) await saveTeam(league, team);
      if (at !== view.opened) return;
      if (required) {  // the first pick: load the league from the top
        await openLeague(league, view.why);
        return;
      }
      change({status: {...view.status, me: {...view.status?.me, ...r, removal: null}}, changing: false,
              ...(follows ? {team} : {})}, at);
      if (view.tab === "tab-trades") showTrades().catch(showError);
    } catch (e) {
      say(e.message, true);
    }
  });
}

$("who-pick").addEventListener("change", render);  // Save, once there's a name
$("who-save").addEventListener("click", saveMe);
$("who-cancel").addEventListener("click", async () => {
  const {league} = view;
  const notNow = !view.status?.me?.owner;  // not asked again here (Account → Pick your name)
  change({changing: false, later: notNow || view.later});
  if (!notNow) return;
  const {pickLater = {}} = await chrome.storage.local.get("pickLater");
  await chrome.storage.local.set({pickLater: {...pickLater, [league]: true}});
});
$("me-change").addEventListener("click", () => {
  change({changing: true});
  $("who-card").scrollIntoView({block: "nearest"});
});

// ---- invite links: league mates join with the link and use WaiverWire on their phone (the web app) ----
$("invite-make").addEventListener("click", async () => {
  showError();
  const at = view.opened;
  await whileBusy("invite-make", async () => {
    try {
      const r = await send("invite", {league: league()});
      change({invite: {url: `${WEB_APP_URL}?invite=${encodeURIComponent(r.token)}`,
                       about: `Works until ${day(r.expires)}, for up to ${r.uses} people.`}}, at);
    } catch (e) {
      showError(e);
    }
  });
});

$("invite-share").addEventListener("click", () => {
  navigator.share({title: "WaiverWire", text: "Join our league on WaiverWire:", url: view.invite.url})
    .catch(() => {});  // closed the share sheet
});

$("invite-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(view.invite.url);
    $("invite-copy").textContent = "Copied";
    setTimeout(() => { $("invite-copy").textContent = "Copy"; }, 2000);
  } catch {
    $("invite-url").select();
  }
});

// ---- the prompt card's button ----
$("join").addEventListener("click", async () => {
  const {action} = $("join").dataset;
  if (action === "upgrade") return upgrade();
  if (action === "join") return joinOpen();
  showError();
  if (action === "add" && !WEB) return addByExtension(view.league);  // the league's first sync, by this extension
  // A Sleeper league, or on the web app (which syncs nothing itself) a public ESPN one: the server adds it.
  const id = action === "add-sleeper" ? view.league : Number(view.league);
  await whileBusy("join", () => addPublic(id)).catch((e) => say(e.message, true));
});

// Join the open league (the prompt's Join, or a pasted ESPN league others use).
async function joinOpen() {
  showError();
  const {league, opened: at} = view;
  await whileBusy("join", async () => {
    try {
      // A Sleeper league, or any league on the web app, is joined through add_public, with no ESPN check (a private
      // ESPN one says to ask for an invite link). The extension joins an ESPN league with the ESPN check (sync.js
      // joinLeague).
      const r = WEB || SLEEPER_OURS.test(league) ? await send("add-public", {league: Number(league)})
        : await send("join", {league});
      if (at !== view.opened) return loadLeagues();  // they've opened another meanwhile: this one's on the list now
      if (r.new) await addByExtension(league);  // nobody had added it after all: this is its first sync
      else await openLeague(league, "asked");
    } catch (e) {
      // refused: the reason, not the Join button again (a passing failure leaves it, to try again)
      if (change({refused: !!e.code}, at)) say(e.message, true);
    }
  });
}

// ---- plan: free or paid, Upgrade and Manage (Stripe's own pages, opened in a new tab by background.js or app.js) ----
// Open a Stripe page (checkout, or the payer's Manage page) in a new tab, then check every few seconds for 15
// minutes, so the panel shows a payment, a cancellation or an un-cancellation by itself, however many happen.
const planKey = (p) => JSON.stringify([p?.paid, p?.paid_until, p?.renews]);

async function openStripe(type, opening, opened) {
  showError();
  const id = league();
  const at = view.opened;
  let before = planKey(view.status?.plan);
  change({planNote: opening});
  try {
    await send(type, {league: id});
  } catch (e) {
    if (change({planNote: ""}, at)) showError(e);
    return;
  }
  const mine = Symbol(id);
  if (!change({planNote: opened, watching: mine}, at)) return;
  const current = () => at === view.opened && view.watching === mine;
  await every5s(180, current, async () => {  // 15 minutes
    const status = await send("status", {league: id});
    if (planKey(status.plan) !== before) {
      before = planKey(status.plan);
      await takeStatus(status, at);
      change({planNote: ""}, at);
    }
    return false;  // keep watching: on Stripe's page they may change it again
  });
  if (current()) change({watching: null, planNote: ""});
}

// Coming back to the panel (e.g. from a Stripe tab) or opening the Account tab re-reads the status, at most every 10
// seconds, so a change made on Stripe's page shows even when no watch is running (the panel was reopened).
let planChecked = 0;
function recheckPlan() {
  if (!view.status || Date.now() - planChecked < 10_000) return;
  planChecked = Date.now();
  loadStatus();
}
window.addEventListener("focus", recheckPlan);

const upgrade = () => openStripe("checkout", "Opening the payment page…", "Checkout opened in a new tab.");
$("upgrade").addEventListener("click", () => upgrade());
$("manage").addEventListener("click", () => openStripe("manage", "Opening…", "Opened in a new tab."));

// ---- leave the open league, after a confirm step in the panel (the side panel has no confirm() dialog) ----
$("leave").addEventListener("click", () => {
  showError();
  change({leaving: true});
});
$("leave-no").addEventListener("click", () => change({leaving: false}));
$("leave-yes").addEventListener("click", () => whileBusy("leave-yes", async () => {
  try {
    const left = league();
    const name = listed(left)?.name || view.status?.name;
    await send("leave", {league: left});  // (and it's no longer the league to keep synced: background.js, app.js)
    // Another league this account is still in, if any; else the start ("open your league's page", the join box).
    // Not a Join prompt for the league just left: "Undo" is the way back. (Its page, opened again in the tab, offers
    // Join again then.)
    view.leagues = (view.leagues || []).filter((l) => l.league !== left);  // (openLeague asks for the list again)
    say(`You left ${name || "the league"}.`, false, {label: "Undo", run: () => rejoin(left), league: left});
    await openLeague(view.leagues[0]?.league || "", "yours");
  } catch (e) {
    showError(e);
  }
}));

// ---- news from the extension's syncs (background.js) ----
chrome.storage.session.onChanged.addListener((changes) => {
  if (!changes.sync) return;
  // No state: nothing running. A quiet stop (an automatic sync of a league you're not in) or sign-out removes it,
  // and the last text ("Checking…") must not stay on screen as if still going.
  const sync = changes.sync.newValue || {};
  change({sync});
  if (extensionAdds(view.adding) && !sync.running && sync.error) {
    stopAdding(view.adding, sync.text).catch(() => {});  // the league's first sync stopped: why
  }
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (!view.account) return;
  // A sync's milestones (sync.js ready()): the teams, this season, then each past season.
  const ready = changes.syncReady?.newValue;
  const id = String(ready?.league);
  if (ready && id === view.adding) {  // the league being added: in now, don't wait for the check
    addingDone(id).catch(() => {});
  } else if (ready && id === view.league) {
    // a league's first sync claimed it for this account: it's one of theirs now (the picker, the tabs)
    if (!listed(id)) loadLeagues();
    // A past season changes only the season list and the "n of m loaded" note: trade ideas and rankings are
    // this season's, and the records wait for the whole history (they refresh when the sync finishes).
    if (ready.stage === "season") {
      loadStatus();
    } else {
      clearCache();
      reload();
    }
  }
  // A sync can bring new facts, projections and teams; a player refresh reloads rosters and projections (so open
  // trade ideas follow roster moves), not the League tab's facts.
  if ((changes.lastSuccess || changes.lastRefreshOk) && READABLE.test(view.league) && view.adding !== view.league) {
    clearCache();
    reload({facts: !!changes.lastSuccess});
  }
});

(async () => {
  const saved = await chrome.storage.local.get(["league", "chat", "adding"]);
  const league = String(saved.league || DEFAULT_LEAGUE || "");
  openView(READABLE.test(league) ? league : "", "kept");
  if (saved.chat?.length) {  // the old single history belongs to the league that was open then
    await chrome.storage.local.set({[chatKey()]: saved.chat});
    await chrome.storage.local.remove("chat");
  }
  if (saved.adding && String(saved.adding) === view.league) view.adding = view.league;
  change({sync: (await chrome.storage.session.get("sync")).sync || {}});
  await takeTabLeague().catch(() => {});  // first: opening the panel may start a sync for this league
  await start().catch(showError);
})();
