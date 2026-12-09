// Cognito sign-in for the web app: the same authorization code + PKCE flow and app client as the extension
// (extension/auth.js, same exports), with a page redirect instead of the extension's identity API. The verifier waits in
// sessionStorage across the redirect; tokens live in localStorage (store.js). The page shows server text with
// textContent only and a strict Content-Security-Policy, so other scripts can't run here to read them. The refresh
// token lasts 30 days and only reaches this stats API, never ESPN. Sign out revokes it.
import {APP_URL, CLIENT_ID, COGNITO_DOMAIN, GOOGLE_SIGN_IN} from "./config.js";
import {store} from "./store.js";

const KEY = "tokens";
const PKCE = "ww:pkce";

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(n = 48) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

function claims(jwt) {
  const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), "=")));
}

async function tokenRequest(params) {
  const resp = await fetch(`${COGNITO_DOMAIN}/oauth2/token`, {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({client_id: CLIENT_ID, ...params}),
  });
  if (!resp.ok) throw new Error(`sign-in failed (HTTP ${resp.status})`);
  return resp.json();
}

function save(t, refreshToken) {
  const access = claims(t.access_token);
  store.set(KEY, {
    access: t.access_token, refresh: t.refresh_token || refreshToken, expires: access.exp * 1000,
    email: t.id_token ? claims(t.id_token).email : undefined,
  });
}

// Leaves the page for Cognito's sign-in (Google's, with provider "Google"); finishSignIn completes it on return.
export async function signIn(provider) {
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = randomString(16);
  sessionStorage.setItem(PKCE, JSON.stringify({verifier, state}));
  location.assign(`${COGNITO_DOMAIN}/oauth2/authorize?` + new URLSearchParams({
    response_type: "code", client_id: CLIENT_ID, redirect_uri: APP_URL, scope: "openid email",
    code_challenge: challenge, code_challenge_method: "S256", state,
    ...(provider === "Google" && GOOGLE_SIGN_IN ? {identity_provider: "Google"} : {}),
  }));
  return new Promise(() => {});  // the page is leaving
}

// On load: if Cognito sent the browser back with a code, trade it for tokens. -> true if it signed in, false if
// this load isn't a sign-in. Throws with the reason if the sign-in failed or was cancelled.
export async function finishSignIn() {
  const url = new URL(location.href);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (!code && !error) return false;
  for (const k of ["code", "state", "error", "error_description"]) url.searchParams.delete(k);
  history.replaceState(null, "", url.pathname + url.search);  // a reload mustn't reuse the code
  let pkce = null;
  try { pkce = JSON.parse(sessionStorage.getItem(PKCE) || "null"); } catch {}
  sessionStorage.removeItem(PKCE);
  if (error) throw new Error(`Sign-in didn't finish: ${error}`);
  if (!pkce || pkce.state !== state) throw new Error("Sign-in failed. Try again.");
  save(await tokenRequest({grant_type: "authorization_code", code, redirect_uri: APP_URL,
                           code_verifier: pkce.verifier}));
  return true;
}

export async function whoAmI() {
  const t = store.get(KEY);
  return t ? {email: t.email} : null;
}

// A valid access token, refreshed if it's about to expire. Throws if signed out.
export async function accessToken() {
  const t = store.get(KEY);
  if (!t) throw new Error("sign in first");
  if (Date.now() < t.expires - 60_000) return t.access;
  try {
    save(await tokenRequest({grant_type: "refresh_token", refresh_token: t.refresh}), t.refresh);
  } catch (e) {
    store.remove(KEY);
    throw new Error("session expired; sign in again");
  }
  return store.get(KEY).access;
}

export async function signOut() {
  const t = store.get(KEY);
  store.remove(KEY);
  if (t?.refresh) {  // end the refresh token on Cognito's side too
    await fetch(`${COGNITO_DOMAIN}/oauth2/revoke`, {
      method: "POST", headers: {"Content-Type": "application/x-www-form-urlencoded"},
      body: new URLSearchParams({token: t.refresh, client_id: CLIENT_ID}),
    }).catch(() => {});
  }
}
