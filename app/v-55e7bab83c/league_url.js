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
