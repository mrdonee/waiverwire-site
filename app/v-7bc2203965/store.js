// The web app's storage: localStorage under "ww:" (the site's origin is shared with the rest of the GitHub Pages
// site), with an in-memory fallback when the browser won't allow storage (some private modes). Values are JSON.
const PREFIX = "ww:";
const memory = new Map();

export const store = {
  get(key) {
    try {
      const v = localStorage.getItem(PREFIX + key);
      return v === null ? undefined : JSON.parse(v);
    } catch {
      return memory.get(key);
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {
      memory.set(key, value);
    }
  },
  remove(key) {
    try { localStorage.removeItem(PREFIX + key); } catch {}
    memory.delete(key);
  },
  keys() {
    try {
      const all = Array.from({length: localStorage.length}, (_, i) => localStorage.key(i));
      return all.filter((k) => k?.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length));
    } catch {
      return [...memory.keys()];
    }
  },
};
