// The league ID in an ESPN fantasy page's URL, e.g. https://fantasy.espn.com/football/league?leagueId=123.
// Pure, so test_league_url.mjs can test it without Chrome. null if it isn't an ESPN fantasy page with one.
export function leagueFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "fantasy.espn.com") return null;
    const id = u.searchParams.get("leagueId");
    return id && /^\d{1,12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// The league ID in a Sleeper league link, e.g. https://sleeper.com/leagues/1320994073422602240/matchup or
// https://sleeper.com/beta/leagues/1320994073422602240/matchup. Kept as text: Sleeper's IDs are too big for a
// JavaScript number (it would round them). null if it isn't one.
export function sleeperFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !["sleeper.com", "www.sleeper.com", "sleeper.app"].includes(u.hostname)) return null;
    const m = /^(?:\/[a-z]+)?\/leagues\/(\d{15,20})(\/|$)/.exec(u.pathname);  // also /beta/leagues/… (Sleeper's new site)
    return m ? m[1] : null;
  } catch {
    return null;
  }
}
