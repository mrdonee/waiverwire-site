// The phone web app: the extension's panel (panel.js, shared) on a web page, behind shim.js, plus what only the web
// has: signing in by page redirect, opening an invite link, the install tip and update checks. Everything else
// (joining and adding leagues, "Which one are you?", messages, Update now) is the panel's, the same in both apps.
import {callApi} from "./api.js";
import {apiHandlers, deleteAccount, stripeUrl} from "./api_handlers.js";
import {finishSignIn, signIn, signOut, whoAmI} from "./auth.js";
import {APP_URL} from "./config.js";
import {installChrome} from "./shim.js";
import {store} from "./store.js";

const $ = (id) => document.getElementById(id);
const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);  // iPads report a Mac
const isPhone = () => isIos() || (/Android/.test(navigator.userAgent) && matchMedia("(pointer: coarse)").matches);

// ---- messages from panel.js (background.js answers them in the extension) ----
// What's the same in both apps comes from api_handlers.js. A message with no handler here (syncing and joining with
// an ESPN check, which only the extension does) gets "not available here" (shim.js); the panel doesn't send those on
// the web.

function forgetAccountHere() {
  for (const k of store.keys()) store.remove(k);  // tokens, league, chats, my team, dismissed notice
}

// Stripe's page in a new tab (opened right away, while the tap still counts, so it isn't blocked as a popup);
// if the browser won't open one, this page goes there instead.
function openStripe(path, league) {
  const tab = window.open("", "_blank");
  return stripeUrl(path, league).then((url) => {
    if (tab) tab.location.href = url;
    else location.assign(url);
    return {};
  }, (e) => {
    tab?.close();
    throw e;
  });
}

const handlers = {
  ...apiHandlers,
  "sign-in": (msg) => signIn(msg.provider),
  "sign-out": async () => {
    await signOut();
    forgetAccountHere();
  },
  "delete-account": async () => {
    const r = await deleteAccount();
    await signOut();
    forgetAccountHere();
    return r;
  },
  "who": () => whoAmI(),
  "panel-opened": () => ({ok: true}),
  "leave": async (msg) => {
    const r = await callApi("POST", "/ext/sync", {league: Number(msg.league), step: "leave"});
    if (store.get("league") === String(msg.league)) store.remove("league");
    return r;
  },
  "my-leagues": async (msg) => {
    const r = await apiHandlers["my-leagues"](msg);
    inLeague = !!r.leagues?.length;
    showInstallTip();  // only now: join first (in this browser), then add to the home screen
    return r;
  },
  "checkout": (msg) => openStripe("/ext/billing/checkout", msg.league),
  "manage": (msg) => openStripe("/ext/billing/manage", msg.league),
};

// ---- notes: the panel's message line (panel.js say), once it's loaded; until then they wait ----
const early = [];
function say(text, error = false) {
  if (globalThis.appSay) globalThis.appSay(text, error);
  else early.push([text, error]);
}

// ---- invite links: one opened in this browser (pasted ones are the panel's join box) ----
// Invite links open in Safari, and the home-screen app keeps its storage apart from Safari's, so an invite opened
// in Safari can't reach the app. So opening one says "sign in to join" right there, and in the app the link can be
// pasted into the join box.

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
    return true;
  } catch (e) {
    say(e.message, true);
    return false;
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
let inLeague = false;  // signed in and in a league (my-leagues): only then suggest installing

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

// ---- the web app's own buttons (the install tip, the invite banner) and its part of sign-out ----

function wireWebButtons() {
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
  $("sign-out").addEventListener("click", () => {
    inLeague = false;
    $("install-tip").classList.add("hidden");
  });
}

(async () => {
  wireWebButtons();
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
  await import("./panel.js");
  for (const [text, error] of early.splice(0)) say(text, error);  // what came up before the panel was in
  // Get the server ready for a question while the person reads and types (handler.warm_up): fire and forget.
  if (await whoAmI()) setTimeout(() => callApi("GET", "/ext/leagues?warm=1").catch(() => {}), 1500);
  showInstallTip();
})();
