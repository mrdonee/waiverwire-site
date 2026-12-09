// Calls to the stats API with the Cognito token, and ESPN fetches with the browser's own ESPN login.
import {accessToken} from "./auth.js";
import {API_URL, ESPN_BASE} from "./config.js";
import {trimPlayers, trimRoster} from "./trim.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "at 8:51 PM" within a day, else "on Dec 1, 2027".
export function when(ms, now = Date.now()) {
  return ms - now < 24 * 3600 * 1000
    ? `at ${new Date(ms).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"})}`
    : `on ${new Date(ms).toLocaleDateString([], {month: "short", day: "numeric", year: "numeric"})}`;
}

export async function callApi(method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(API_URL + path, {
      method,
      headers: {Authorization: `Bearer ${await accessToken()}`, ...(body ? {"Content-Type": "application/json"} : {})},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    // API Gateway's throttle says {"message": ...}: back off and retry, after a random wait ("full jitter") so
    // many installs don't retry in step. A sync or question limit says {"error": "... available at ..."}:
    // retrying won't help, so show it.
    if (resp.status === 429 && !data.error && attempt < 5) {
      await sleep(Math.random() * 1000 * 2 ** (attempt + 1));
      continue;
    }
    // This user's per-minute rate (code slow_down): wait until it frees up (at most a minute), then go on.
    if (resp.status === 429 && data.code === "slow_down" && attempt < 5) {
      const wait = Math.min(Math.max(data.retry_at * 1000 - Date.now(), 0), 60_000);
      await sleep(wait + Math.random() * 1000);
      continue;
    }
    // A sync step that ran past the API's 30-second limit (or hit a passing outage): try it once more after a
    // short wait. Steps are safe to repeat. Only /ext/sync: a question retried might count twice.
    if ([502, 503, 504].includes(resp.status) && path === "/ext/sync" && attempt < 1) {
      await sleep(2000 + Math.random() * 1000);
      continue;
    }
    if (!resp.ok) {
      // A limit's reply says when it frees up (retry_at, epoch seconds): shown in the user's own time.
      const at = data.retry_at ? ` Try again ${when(data.retry_at * 1000)}.` : "";
      const err = new Error((data.error || data.message || `HTTP ${resp.status}`) + at);
      if (data.code) err.code = data.code;  // "join_required" or "reprove": the panel and sync.js act on these
      // "upgrade" (the league's free questions are used up): what the panel's Upgrade card says
      if (data.code === "upgrade") err.details = {limit: data.limit, paid_limit: data.paid_limit, retry_at: data.retry_at};
      throw err;
    }
    return data;
  }
}

// Only ESPN read-API paths for one league, the same shape the backend accepts.
const ESPN_PATH = /^\/(seasons\/\d{4}\/segments\/0\/leagues\/(\d+)|leagueHistory\/(\d+))\?[A-Za-z0-9=&%._-]{1,600}$/;

// ESPN filters its player list (e.g. the free agents at one position) with an X-Fantasy-Filter header, not the URL.
// The server puts that filter in the path as xff=<JSON>; it's sent as the header and left out of the URL.
// Any other path goes to ESPN exactly as given. -> {url, headers}
export function espnRequest(path) {
  const headers = {Accept: "application/json"};
  const [base, query] = path.split("?");
  const params = new URLSearchParams(query);
  if (!params.has("xff")) return {url: path, headers};
  headers["X-Fantasy-Filter"] = JSON.stringify(JSON.parse(params.get("xff")));  // must be JSON
  params.delete("xff");
  return {url: `${base}?${params}`, headers};
}

// ESPN's NFL schedule (public; no login sent), for refreshing players before each kickoff.
export async function fetchSchedule(year) {
  const resp = await fetch(`${ESPN_BASE}/seasons/${Number(year)}?view=proTeamSchedules_wl`,
                           {credentials: "omit", headers: {Accept: "application/json"}});
  if (!resp.ok) throw new Error(`NFL schedule: HTTP ${resp.status}`);
  return resp.json();
}

export async function fetchEspn(path, league) {
  const m = ESPN_PATH.exec(path);
  if (!m || (m[2] || m[3]) !== String(league)) throw new Error("backend asked for an unexpected ESPN path");
  // The browser attaches the user's ESPN cookies itself; this code never reads them.
  const {url, headers} = espnRequest(path);
  const resp = await fetch(ESPN_BASE + url, {credentials: "include", headers});
  if (!resp.ok) return {status: resp.status};
  return {status: 200, body: trimPlayers(path, trimRoster(path, await resp.json()))};
}
