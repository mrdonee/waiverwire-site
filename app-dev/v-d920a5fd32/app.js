// The phone web app: the extension's panel (panel.js, unchanged) on a web page, behind shim.js, plus what only
// the web has: invite links, "Which one are you?", and an install tip. ESPN syncing stays in the extension.
import {callApi} from "./api.js";
import {finishSignIn, signIn, signOut, whoAmI} from "./auth.js";
import {APP_URL} from "./config.js";
import {leagueFromUrl, sleeperFromUrl} from "./league_url.js";
import {installChrome} from "./shim.js";
import {store} from "./store.js";

const $ = (id) => document.getElementById(id);
const DESKTOP = "Syncing runs in the WaiverWire Chrome extension on a computer. Anyone in the league can sync, " +
  "and everyone sees it here.";
// A public ESPN or Sleeper league: the server syncs it (server_sync.py; its schedule is in fantasy_stack.py).
const SERVER_NOTE = "WaiverWire keeps this league up to date by itself: a full update every Tuesday morning, and " +
  "player updates before Thursday, Sunday and Monday games during the season.";
// A public ESPN league can also be synced from the extension, any time (a Sleeper league only by the server).
const ALSO_EXTENSION = ' Anyone with the <a href="https://chromewebstore.google.com/detail/' +
  'bllmjokpcnnapgmimiphfeekhfklpmok" target="_blank" rel="noopener">WaiverWire Chrome extension</a> can also sync ' +
  "it any time.";
let desktopNote = null;  // the page's own note (synced with the extension), with its store link
function showSyncNote(status) {
  const el = $("desktop-note");
  desktopNote ??= el.innerHTML;
  if (status?.synced_by === "server") el.innerHTML = SERVER_NOTE + (status.platform === "espn" ? ALSO_EXTENSION : "");
  else el.innerHTML = desktopNote;
  $("update-row").classList.toggle("hidden", status?.synced_by !== "server");  // the server can sync it now
  $("update-status").textContent = "";
}

// "Update now" (a league the server syncs): the server updates it in the background, at most once per league
// per 30 minutes (sync.update_now; the answer says when it can go again).
async function updateNow() {
  const league = $("league").value.trim();
  $("update-now").disabled = true;
  $("update-status").textContent = "";
  try {
    await callApi("POST", "/ext/sync", {league: Number(league), step: "update_now"});
    $("update-status").textContent = "Updating. New data in about a minute.";
  } catch (e) {
    $("update-status").textContent = e.message;
  } finally {
    $("update-now").disabled = false;
  }
}
const NO_LEAGUE = "You're not in a league yet.";  // the paste box above says what to do
// Invite links always open in Safari, and the home-screen app keeps its own storage apart from Safari's, so an
// invite opened in Safari can't reach the app (Cameron, December 2026: added the app, then signed in there). So:
// opening a link says "sign in to join" right there, and anyone signed in without a league can paste the link.
const INVITE_RE = /(?:invite=)?([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/;
const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);  // iPads report a Mac
const isPhone = () => isIos() || (/Android/.test(navigator.userAgent) && matchMedia("(pointer: coarse)").matches);

function err(message, code) {
  const e = new Error(message);
  if (code) e.code = code;
  return e;
}

// ---- messages from panel.js (background.js's on the extension) ----

function forgetAccountHere() {
  for (const k of store.keys()) store.remove(k);  // tokens, league, chats, my team, dismissed notice
}

function isStripePage(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && ["checkout.stripe.com", "billing.stripe.com"].includes(u.hostname);
  } catch {
    return false;
  }
}

// Stripe's page in a new tab (opened right away, while the tap still counts, so it isn't blocked as a popup);
// if the browser won't open one, this page goes there instead.
function openStripe(path, league) {
  const tab = window.open("", "_blank");
  return callApi("POST", path, {league: Number(league)}).then(({url}) => {
    if (!isStripePage(url)) throw new Error("the payment page didn't open; try again later");
    if (tab) tab.location.href = url;
    else location.assign(url);
    return {};
  }, (e) => {
    tab?.close();
    throw e;
  });
}

const handlers = {
  "sign-in": (msg) => signIn(msg.provider),
  "sign-out": async () => {
    await signOut();
    forgetAccountHere();
  },
  "delete-account": async () => {
    const r = await callApi("POST", "/ext/sync", {step: "delete_account"});
    await signOut();
    forgetAccountHere();
    return r;
  },
  "who": () => whoAmI(),
  "panel-opened": () => ({ok: true}),
  "sync": () => { throw err(DESKTOP); },
  "resync": () => { throw err(DESKTOP); },
  "refresh": () => { throw err(DESKTOP); },
  "join": () => {
    throw err("To join from your phone, ask a league mate for an invite link. Or join with the WaiverWire " +
              "Chrome extension on a computer.");
  },
  "leave": async (msg) => {
    const name = [...$("league-pick").options].find((o) => o.value === String(msg.league))?.textContent;
    const r = await callApi("POST", "/ext/sync", {league: Number(msg.league), step: "leave"});
    if (store.get("league") === String(msg.league)) store.remove("league");
    if (r.left) showRejoin(String(msg.league), name);  // the undo, whichever league the panel opens next
    return r;
  },
  "my-leagues": async () => {
    const r = await callApi("GET", "/ext/leagues?mine=1");
    if (!r.leagues?.length) loading(false);  // no league to load: the panel says what to do
    inLeague = !!r.leagues?.length;
    $("paste-card").classList.toggle("hidden", inLeague);  // no league yet: paste an invite link here
    // ...and no Chat, Trades or League tabs: with no league they'd only say to open ESPN or enter a league ID
    document.body.classList.toggle("no-league", !inLeague);
    if (!inLeague) $("tab-sync").click();  // Account (sign out, delete account) is all there is to use
    showInstallTip();  // only now: join first (in this browser), then add to the home screen
    return r;
  },
  "invite": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "invite"}),
  "ask": (msg) => callApi("POST", "/ext/ask", {question: msg.question, league: Number(msg.league),
                                              history: Array.isArray(msg.history) ? msg.history.slice(-3) : [],
                                              ...(msg.team ? {team: Number(msg.team)} : {})}),
  "status": async (msg) => {
    let r;
    try {
      r = await callApi("GET", `/ext/leagues?league=${encodeURIComponent(msg.league)}`);
    } catch (e) {
      loading(false);
      hideMe();  // not a member of this one (or it can't be read): nothing to pick
      showMeLine(null);
      throw e;
    }
    showSyncNote(r);
    if (String(msg.league) === rejoinLeague) hideRejoin();  // a member again
    showMe(String(msg.league), r.me).catch(() => {});
    return r;
  },
  "checkout": (msg) => openStripe("/ext/billing/checkout", msg.league),
  "manage": (msg) => openStripe("/ext/billing/manage", msg.league),
  "funfacts": (msg) => callApi("GET", `/ext/funfacts?league=${encodeURIComponent(msg.league)}`),
  "league": (msg) => callApi("GET", `/ext/league?league=${encodeURIComponent(msg.league)}`),
  "trades": (msg) => {
    const r = callApi("GET", `/ext/trades?league=${encodeURIComponent(msg.league)}` +
                             (msg.team ? `&team=${encodeURIComponent(msg.team)}` : "") +
                             (msg.position ? `&position=${encodeURIComponent(msg.position)}` : ""));
    if (!msg.team && !msg.position) names.set(String(msg.league), r);  // "Which one are you?" reuses the list
    return r;
  },
};

// ---- the web's own notes (a line under the header) ----

// A note goes away by itself after a few seconds; an error stays until it's tapped (or the next note).
let sayTimer = null;
function say(text, error = false) {
  clearTimeout(sayTimer);
  $("web-msg").textContent = text || "";
  $("web-msg").classList.toggle("error", !!error);
  $("web-msg").classList.toggle("hidden", !text);
  $("web-msg").title = error ? "Tap to close" : "";
  if (text && !error) sayTimer = setTimeout(() => say(), 4000);
}

// ---- "Which one are you?" ----
// Required once per league before using it on the web: it keeps a member in the league each season while their
// ESPN owner still has a team (members.check_owners on the server). Someone whose name isn't listed yet (joined
// in the off-season) waits until the league's new season is drafted and synced. It's not "My team", which anyone
// can switch to see another side. A member whose owner left the league sees a warning, with the picker in case
// they switched ESPN accounts.

let meLeague = null;  // the league the card is for
const names = new Map();  // league -> the pending /trades reply with its team names (from the panel's own call)

function namesFor(league) {
  if (!names.has(league)) names.set(league, callApi("GET", `/ext/trades?league=${encodeURIComponent(league)}`));
  return names.get(league).catch((e) => { names.delete(league); throw e; });
}

// Until the open league's status is in, "Loading your league…" instead of its tabs, so nothing shows before
// "Which one are you?" when it's needed. A safety timer lets it go if no answer comes.
let loadingTimer = null;
function loading(on) {
  clearTimeout(loadingTimer);
  document.body.classList.toggle("loading-league", on);
  if (on) loadingTimer = setTimeout(() => loading(false), 10_000);
}
let meNow = null;  // that league's status "me"

function lock(on) {
  document.body.classList.toggle("must-pick", on);
}

// The Account tab's "You are …" line, with Change.
function showMeLine(me) {
  $("me-section").classList.toggle("hidden", !me?.owner);
  $("me-line").textContent = me?.owner ? `You are ${me.owner}` : "";
}

async function showMe(league, me, changing = false) {
  if ($("league").value.trim() !== league) return;
  loading(false);
  if (!me) return;
  meLeague = league;
  meNow = me;
  showMeLine(me);
  fillMyTeam(league, me.team);
  const card = $("who-card");
  const required = !me.owner;
  if (!required && !me.removal && !changing) {
    lock(false);
    card.classList.add("hidden");
    return;
  }
  lock(required);
  $("who-text").textContent = required
    ? "Which one are you? Pick your name to use this league. It keeps you in it each season."
    : changing ? "Which one are you?"
    : `${me.owner} isn't in this league's latest season, so you'll be removed on ` +
      `${new Date(me.removal).toLocaleDateString([], {month: "short", day: "numeric"})}. ` +
      "Switched accounts? Pick your name again.";
  $("who-hint").classList.toggle("hidden", !required);
  $("who-cancel").classList.toggle("hidden", !changing);
  const select = $("who-pick");
  select.textContent = "";
  select.add(new Option("Loading names…", ""));
  card.classList.remove("hidden");
  if (changing) card.scrollIntoView({block: "nearest"});
  const {teams = []} = await namesFor(league);
  if ($("league").value.trim() !== league) return;
  const taken = new Set((me.taken || []).map(String));
  select.textContent = "";
  select.add(new Option(teams.length ? "Pick your name" : "No names yet", ""));
  for (const t of teams) {
    const o = new Option(taken.has(String(t.team_id)) ? `${t.owner} (taken)` : t.owner, String(t.team_id));
    o.disabled = taken.has(String(t.team_id));  // another member picked it: first pick wins
    select.add(o);
  }
  if (me.team && !taken.has(String(me.team))) select.value = String(me.team);
}

// "My team" is kept per device; who you are is on the server. On a device where My team was never set for this
// league (the name was picked elsewhere), start it at your own team. A team chosen here is never overwritten.
function fillMyTeam(league, team) {
  if (!team) return;
  const myTeams = store.get("myTeams") || {};
  if (myTeams[league]) return;
  store.set("myTeams", {...myTeams, [league]: String(team)});
  const select = $("my-team");
  if ($("league").value.trim() === league && !select.value &&
      [...select.options].some((o) => o.value === String(team))) {
    select.value = String(team);
    select.dispatchEvent(new Event("change"));  // the panel saves it and loads that team's view
  }
}

function hideMe() {
  lock(false);
  $("who-card").classList.add("hidden");
}

async function saveMe() {
  const league = meLeague;
  const team = $("who-pick").value;
  if (!league || !team) return;
  $("who-save").disabled = true;
  try {
    const r = await callApi("POST", "/ext/sync", {league: Number(league), step: "owner", team: Number(team)});
    // "My team" starts as the pick, so nobody picks twice; it can still be switched to see another team's side.
    // A later Change moves it only if it was still on the old pick (a switch on purpose stays).
    const myTeams = store.get("myTeams") || {};
    const before = myTeams[league];
    if (!before || String(before) === String(meNow?.team)) store.set("myTeams", {...myTeams, [league]: team});
    if (document.body.classList.contains("must-pick")) {  // the first pick: load the league from the top
      location.reload();
      return;
    }
    hideMe();
    meNow = {...meNow, ...r};
    showMeLine(meNow);
    say(`Thanks, ${r.owner || "you're set"}.`);
    if (store.get("myTeams")?.[league] === team && $("my-team").value !== team &&
        [...$("my-team").options].some((o) => o.value === team)) {
      $("my-team").value = team;  // show it now, the way the panel does when "My team" changes
      $("my-team").dispatchEvent(new Event("change"));
    }
  } catch (e) {
    say(e.message, true);
  } finally {
    $("who-save").disabled = false;
  }
}

// ---- rejoin: undo a mistaken leave, right after it ----

let rejoinLeague = null;  // the league the Rejoin card is for

// Shown the moment a leave succeeds, whichever league the panel opens next; closing the app or picking another
// league ends it. The server allows the undo for an hour after the leave (members.can_rejoin).
function showRejoin(league, name) {
  rejoinLeague = league;
  $("rejoin-text").textContent = `You left ${name || "this league"}. Left by accident?`;
  $("rejoin-card").classList.remove("hidden");
}

function hideRejoin() {
  rejoinLeague = null;
  $("rejoin-card").classList.add("hidden");
}

async function doRejoin() {
  const league = rejoinLeague;
  if (!league) return;
  $("rejoin-go").disabled = true;
  try {
    await callApi("POST", "/ext/sync", {league: Number(league), step: "rejoin"});
    store.set("league", league);
    location.reload();  // load it from the top: "Which one are you?", then the tabs
  } catch (e) {
    say(e.message, true);
    $("rejoin-go").disabled = false;
  }
}

// ---- invite links (the card is the panel's own, in Account) ----

// An invite link opened: remember it (through sign-in, which leaves the page), then join once signed in.
// -> true if it joined. Signed out: says to sign in, on the sign-in card itself (the invite waits in this browser).
async function acceptInvite() {
  const token = store.get("invite");
  if (!token) return false;
  if (!(await whoAmI())) {
    $("invite-banner").classList.remove("hidden");
    $("signed-out").querySelector(".card p").textContent = "Sign in to join your league.";
    if (isPhone() && !installed()) {  // two ways in: here, or the app (which can't see this link: paste it there)
      $("invite-how").textContent = "Sign in below to use it here. Or, to use the app instead: tap Copy invite, " +
        "add WaiverWire to your home screen (steps below), open it, sign in, and paste the invite.";
      $("invite-copy-row").classList.remove("hidden");
      showInstallTip(true);
    }
    return false;
  }
  store.remove("invite");
  try {
    const r = await callApi("POST", "/ext/sync", {step: "join", invite: token});
    store.set("league", String(r.league));
    say(`You're in ${r.name || "the league"}.`);
    return true;
  } catch (e) {
    say(e.message, true);
    return false;
  }
}

// The paste box, for someone signed in with no league (e.g. in the home-screen app, which never saw the link).
// One box for both ways in (and Account → Your leagues → Join or add another league: input join-url, button
// join-go): an invite link joins its league; an ESPN league link or ID adds or joins that league if it's public on
// ESPN, and a Sleeper link or ID any Sleeper league (sync step add_public: the server syncs it,
// docs/public-espn-plan.md, docs/sleeper-plan.md).
async function joinPasted(input = "paste-url", button = "paste-join") {
  const text = $(input).value.trim();
  // Sleeper's IDs (15-20 digits) stay text: a JavaScript number would round them
  const sleeper = sleeperFromUrl(text) || (/^\d{15,20}$/.test(text) ? text : null);
  const espn = sleeper ? null : leagueFromUrl(text) || (/^\d{1,12}$/.test(text) ? Number(text) : null);
  const invite = espn || sleeper ? null : INVITE_RE.exec(text);
  if (!espn && !sleeper && !invite) {
    say("Paste an invite link from a league mate, or your ESPN or Sleeper league's link or ID.", true);
    return;
  }
  $(button).disabled = true;
  if (espn || sleeper) {
    await addLeague(sleeper || Number(espn));
  } else {
    store.set("invite", invite[1]);
    if (await acceptInvite()) {
      location.reload();  // load the league from the top: its status, "Which one are you?", the tabs
      return;
    }
  }
  $(button).disabled = false;
}

// A public ESPN league or a Sleeper league: joined at once if it's already in WaiverWire, else the server starts
// loading it. id: an ESPN ID (a number), or a Sleeper ID as text; the answer's league is WaiverWire's own ID.
async function addLeague(id) {
  try {
    const r = await callApi("POST", "/ext/sync", {league: id, step: "add_public"});
    store.set("league", String(r.league));
    if (r.adding) store.set("adding", String(r.league));
    location.reload();
  } catch (e) {
    say(e.message, true);
  }
}

// While the server loads a just-added league: a note instead of the tabs, checking every few seconds; the league
// opens once its current season is in (its status answers). Past seasons keep loading behind it.
async function watchAdding() {
  const league = store.get("adding");
  if (!league) return;
  document.body.classList.add("adding-league");
  $("adding-note").textContent = "Adding your league… This usually takes under a minute. Older seasons keep " +
    "loading in the background after that.";
  $("adding-note").classList.remove("hidden");
  for (let i = 0; i < 100; i++) {  // about 8 minutes, then give up quietly (the next open checks again)
    await new Promise((r) => setTimeout(r, 5000));
    try {
      await callApi("GET", `/ext/leagues?league=${encodeURIComponent(league)}`);
      store.remove("adding");
      // Open the new league: while it loaded it wasn't in the account's list yet, so the panel had moved to
      // another one (panel.js loadLeagues).
      store.set("league", String(league));
      location.reload();
      return;
    } catch { /* not in yet */ }
  }
}

// ---- install tip: on every visit in a phone's browser once signed in to a league, never in the installed app ----
// The installed app (opened from its home-screen icon) is detectable; whether Safari's user already added one
// isn't (iPhone keeps them apart), so the browser keeps showing it. "Not now" hides it until the next visit.

let installEvent = null;
window.addEventListener("beforeinstallprompt", (e) => {  // Android Chrome: our own Install button
  if (!/Android/.test(navigator.userAgent)) return;  // a computer: leave Chrome's own install option alone
  e.preventDefault();
  installEvent = e;
  showInstallTip();
});

let tipClosed = false;  // this visit only
let inLeague = false;  // signed in and in a league (my-leagues): only then suggest installing (see NO_LEAGUE)

// forInvite: on an invite link, signed out, for someone who'd rather use the app (they paste the invite there).
let tipForInvite = false;
function showInstallTip(forInvite = false) {
  tipForInvite = tipForInvite || forInvite;
  if (installed() || tipClosed || !(inLeague || tipForInvite)) return;
  const ios = isIos();
  if (!isPhone() || (!ios && !installEvent)) return;  // a computer: the extension's the way there, so no tip
  $("install-steps").classList.toggle("hidden", !ios);  // iPhone: by hand, step by step; Android: Install
  $("install-go").classList.toggle("hidden", !installEvent);
  $("install-tip").classList.remove("hidden");
}

function closeInstallTip() {
  tipClosed = true;
  $("install-tip").classList.add("hidden");
}

// ---- updates: coming back on screen, reload if a newer version has been published ----
// The page names its code folder (v-<hash>, web/build.py); a fresh copy of the page naming another one means an
// update. Checked at most every 10 minutes, as the app reappears, so nobody is interrupted mid-question.
const RUNNING = new URL(import.meta.url).pathname.split("/").at(-2);
const UPDATE_CHECK_MS = 10 * 60_000;
let updateChecked = Date.now();

async function checkForUpdate() {
  if (!RUNNING?.startsWith("v-") || Date.now() - updateChecked < UPDATE_CHECK_MS) return;
  updateChecked = Date.now();
  try {
    const resp = await fetch(new URL(APP_URL).pathname, {cache: "no-store"});
    const latest = (await resp.text()).match(/src="(v-[0-9a-f]+)\/app\.js"/)?.[1];
    if (resp.ok && latest && latest !== RUNNING) location.reload();
  } catch { /* offline: try next time */ }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkForUpdate();
});

// ---- the page: the panel's markup, adjusted for the web ----

function adaptPage() {
  $("tab-sync").textContent = "Account";
  // No syncing here: the ESPN league ID, Refresh / Full sync and Fix a season stay hidden (panel.js still uses them).
  $("league").closest(".card").classList.add("hidden");
  $("refresh").closest(".row").classList.add("hidden");
  const fix = $("resync-year").closest(".card");
  fix.classList.add("hidden");
  fix.previousElementSibling.classList.add("hidden");  // its heading
  // desktop-note's text (with the store link) is in the page itself (web/build.py)
  // Account sections about the open league (inviting to it, leaving it): hidden when there's no league
  // (body.no-league). Status stays: its sync note is useful either way (its "Synced …" line is blank then).
  for (const id of ["invite-make", "leave"]) {
    const card = $(id).closest(".card");
    card.classList.add("league-only");
    if (card.previousElementSibling?.tagName === "H2") card.previousElementSibling.classList.add("league-only");
  }
  // The panel's "open your league's page on ESPN" doesn't apply on a phone.
  // The panel's prompt card speaks for the extension (open ESPN, Join by ESPN check, Add league by syncing). On
  // the web, joining is the paste box and adding a league is the extension's job: reword, and drop those buttons.
  const WEB_PROMPTS = {
    "Open your league's page on ESPN.": NO_LEAGUE,
    "You're not in this league yet.": "You're not in this league. Paste an invite link above to join it.",
    "This league isn't in WaiverWire yet.": "This league isn't in WaiverWire yet. Someone in it adds it with the " +
      "WaiverWire Chrome extension.",
  };
  new MutationObserver(() => {
    const text = $("join-text").textContent;
    const left = text === "You're not in this league yet." && rejoinLeague === $("league").value.trim();
    const web = left ? "You're not in this league right now." : WEB_PROMPTS[text];
    if (web && web !== text) $("join-text").textContent = web;
    const action = $("join").dataset.action;
    // only when it isn't hidden yet: changing the class is itself a change this observer sees
    if ((action === "join" || action === "add") && !$("join").classList.contains("hidden")) {
      $("join").classList.add("hidden");  // Upgrade stays
    }
  }).observe($("join-bar"), {childList: true, characterData: true, subtree: true, attributes: true});
  $("web-msg").addEventListener("click", () => say());
  $("who-save").addEventListener("click", saveMe);
  $("league-pick").addEventListener("change", () => loading(true));  // another league: hold until its status
  $("who-cancel").addEventListener("click", hideMe);
  $("me-change").addEventListener("click", () => {
    if (meLeague && meNow) showMe(meLeague, meNow, true).catch((e) => say(e.message, true));
  });
  $("install-go").addEventListener("click", async () => {
    installEvent?.prompt();
    closeInstallTip();
  });
  $("install-close").addEventListener("click", closeInstallTip);
  $("invite-copy-token").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(`${APP_URL}?invite=${store.get("invite")}`);
      $("invite-copy-token").textContent = "Copied";
      setTimeout(() => { $("invite-copy-token").textContent = "Copy invite"; }, 2000);
    } catch {
      say("Couldn't copy. Use the link from your messages instead.", true);
    }
  });
  $("rejoin-go").addEventListener("click", doRejoin);
  $("rejoin-close").addEventListener("click", hideRejoin);
  $("league-pick").addEventListener("change", hideRejoin);
  $("update-now").addEventListener("click", updateNow);
  $("paste-join").addEventListener("click", () => joinPasted());
  $("paste-url").addEventListener("keydown", (e) => { if (e.key === "Enter") joinPasted(); });
  $("join-go").addEventListener("click", () => joinPasted("join-url", "join-go"));
  $("join-url").addEventListener("keydown", (e) => { if (e.key === "Enter") joinPasted("join-url", "join-go"); });
  $("sign-out").addEventListener("click", () => {
    hideRejoin();
    $("paste-card").classList.add("hidden");
    document.body.classList.remove("no-league");
    inLeague = false;
    $("install-tip").classList.add("hidden");
    hideMe();
    loading(false);
    names.clear();
    say();
  });
}

(async () => {
  adaptPage();
  installChrome(handlers);
  const invite = new URL(location.href).searchParams.get("invite");
  if (invite) {
    store.set("invite", invite);
    history.replaceState(null, "", new URL(APP_URL).pathname);
  }
  try {
    await finishSignIn();
  } catch (e) {
    say(e.message, true);
  }
  await acceptInvite();
  if (await whoAmI()) loading(true);  // signed in: hold the tabs until the league's status is in
  await import("./panel.js");
  watchAdding().catch(() => {});
  // Get the server ready for a question while the person reads and types (handler.warm_up): fire and forget.
  if (await whoAmI()) setTimeout(() => callApi("GET", "/ext/leagues?warm=1").catch(() => {}), 1500);
  showInstallTip();
})();
