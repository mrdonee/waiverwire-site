// The panel's messages that both apps answer the same way, with one call to the stats API each. background.js (the
// extension) and web/app.js (the web app, which gets this file and api.js from web/build.py) spread these into their
// own message tables, then add or replace what differs there (signing in and out, syncing, leaving, Stripe's pages).
import {callApi} from "./api.js";

const q = encodeURIComponent;

export const apiHandlers = {
  // the leagues this account is in (the league picker)
  "my-leagues": () => callApi("GET", "/ext/leagues?mine=1"),
  // the open league's status: seasons, sync times, plan, "me", the server's notice
  "status": (msg) => callApi("GET", `/ext/leagues?league=${q(msg.league)}`),
  "ask": (msg) => callApi("POST", "/ext/ask", {question: msg.question, league: Number(msg.league),
                                              history: Array.isArray(msg.history) ? msg.history.slice(-3) : [],
                                              ...(msg.team ? {team: Number(msg.team)} : {})}),
  "funfacts": (msg) => callApi("GET", `/ext/funfacts?league=${q(msg.league)}`),
  "league": (msg) => callApi("GET", `/ext/league?league=${q(msg.league)}`),
  "trades": (msg) => callApi("GET", `/ext/trades?league=${q(msg.league)}` + (msg.team ? `&team=${q(msg.team)}` : "") +
                                    (msg.position ? `&position=${q(msg.position)}` : "")),
  // "Which one are you?": the owner this member picks (sync step owner)
  "owner": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "owner", team: Number(msg.team),
                                                   ...(msg.owner ? {owner: String(msg.owner)} : {})}),
  // Update now for a league the server syncs (a Sleeper league, or any on the web app): sync.update_now
  "update-now": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "update_now"}),
  // Fix a season for a league the server syncs: the server reloads it (sync.fix_season)
  "fix-season": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "fix_season",
                                                       year: Number(msg.year)}),
  // A Sleeper league (its ID as text, so it isn't rounded) or a public ESPN league: the server adds or joins it
  // and syncs it itself.
  "add-public": (msg) => callApi("POST", "/ext/sync", {league: msg.league, step: "add_public"}),
  // an invite link for the open league
  "invite": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "invite"}),
  // An invite link pasted in the Account tab's box: join its league (no ESPN check; the name pick follows)
  "join-invite": (msg) => callApi("POST", "/ext/sync", {step: "join", invite: String(msg.token)}),
  // Undo a leave, within the hour the server allows (members.can_rejoin)
  "rejoin": (msg) => callApi("POST", "/ext/sync", {league: Number(msg.league), step: "rejoin"}),
};

// Delete my account on the server (sync step delete_account): the account and its data. Each app then signs out and
// forgets the account in this browser.
export const deleteAccount = () => callApi("POST", "/ext/sync", {step: "delete_account"});

// Only Stripe's checkout and billing pages are opened, whatever the server says.
export function isStripePage(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && ["checkout.stripe.com", "billing.stripe.com"].includes(u.hostname);
  } catch {
    return false;
  }
}

// The address of Stripe's page for Upgrade (/ext/billing/checkout) or Manage (/ext/billing/manage); each app opens it
// its own way.
export async function stripeUrl(path, league) {
  const {url} = await callApi("POST", path, {league: Number(league)});
  if (!isStripePage(url)) throw new Error("the payment page didn't open; try again later");
  return url;
}
