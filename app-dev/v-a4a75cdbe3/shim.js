// A stand-in for the few chrome.* APIs the extension's panel.js uses, so the web app runs panel.js unchanged:
//   chrome.runtime.sendMessage  -> handlers (app.js), like background.js's; the handler starts synchronously, so
//                                  one that opens a window (Stripe) still counts as part of the user's tap
//   chrome.storage.local        -> localStorage (store.js); .session -> memory (nothing syncs on the web)
//   chrome.tabs                 -> no tabs: the league comes from the account's leagues instead
import {store} from "./store.js";

function keysOf(query, all) {
  if (query === null || query === undefined) return all();
  if (typeof query === "string") return [query];
  if (Array.isArray(query)) return query;
  return Object.keys(query);  // {key: default}
}

function area(get, set, remove, all) {
  const listeners = [];
  const changed = (changes) => {
    if (Object.keys(changes).length) setTimeout(() => listeners.forEach((fn) => fn(changes, "local")));
  };
  return {
    async get(query) {
      const out = {};
      for (const k of keysOf(query, all)) {
        const v = get(k);
        if (v !== undefined) out[k] = v;
        else if (query && typeof query === "object" && !Array.isArray(query)) out[k] = query[k];
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = {oldValue: get(k), newValue: v};
        set(k, v);
      }
      changed(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const k of typeof keys === "string" ? [keys] : keys) {
        if (get(k) !== undefined) changes[k] = {oldValue: get(k)};
        remove(k);
      }
      changed(changes);
    },
    onChanged: {addListener: (fn) => listeners.push(fn)},
  };
}

export function installChrome(handlers) {
  const session = new Map();
  const noop = {addListener() {}};
  window.chrome = {
    runtime: {
      sendMessage(msg) {
        const handler = handlers[msg?.type];
        const fail = (e) => ({ok: false, error: e?.message || String(e), code: e?.code, details: e?.details});
        if (!handler) return Promise.resolve(fail(new Error("not available here")));
        try {
          return Promise.resolve(handler(msg)).then((result) => ({ok: true, result}), fail);
        } catch (e) {
          return Promise.resolve(fail(e));
        }
      },
    },
    storage: {
      local: area((k) => store.get(k), (k, v) => store.set(k, v), (k) => store.remove(k), () => store.keys()),
      session: area((k) => session.get(k), (k, v) => session.set(k, v), (k) => session.delete(k),
                    () => [...session.keys()]),
    },
    tabs: {query: async () => [], onActivated: noop, onUpdated: noop},
  };
}
