// Weekly rosters (view=mRoster) are about 4 MB for a live season, mostly player details the server never
// reads, which is over its 3 MB upload cap. Keep only what it uses: lineups, points, projections, injury
// status, and the outlook note for the requested week (test_trim.mjs).
export function trimRoster(path, body) {
  if (!path.includes("view=mRoster") || body == null) return body;
  const week = (/scoringPeriodId=(\d+)/.exec(path) || [])[1];
  const player = (p) => {
    const out = {
      id: p.id, fullName: p.fullName, defaultPositionId: p.defaultPositionId, injuryStatus: p.injuryStatus,
      stats: (p.stats || []).map((s) => ({scoringPeriodId: s.scoringPeriodId, statSourceId: s.statSourceId,
                                          appliedTotal: s.appliedTotal})),
    };
    const note = week ? ((p.outlooks || {}).outlooksByWeek || {})[week] : undefined;
    if (note) out.outlooks = {outlooksByWeek: {[week]: note}};
    return out;
  };
  const team = (t) => ({id: t.id, roster: {entries: ((t.roster || {}).entries || []).map((e) => (
    {lineupSlotId: e.lineupSlotId, playerPoolEntry: {player: player((e.playerPoolEntry || {}).player || {})}}))}});
  const one = (d) => ({teams: (d.teams || []).map(team)});
  return Array.isArray(body) ? body.map(one) : one(body);
}

// ESPN's player list (view=kona_player_info: the free agents at one position) carries rankings, stat splits and
// news for every player. Keep what the server reads (backend/freeagents.py): who, whether he's on waivers, how
// widely he's owned, injury status, and each stat line's points.
export function trimPlayers(path, body) {
  if (!path.includes("view=kona_player_info") || body == null || Array.isArray(body)) return body;
  const player = (p) => ({
    id: p.id, fullName: p.fullName, defaultPositionId: p.defaultPositionId, injuryStatus: p.injuryStatus,
    ownership: {percentOwned: (p.ownership || {}).percentOwned},
    stats: (p.stats || []).map((s) => ({seasonId: s.seasonId, scoringPeriodId: s.scoringPeriodId,
                                        statSourceId: s.statSourceId, appliedTotal: s.appliedTotal})),
  });
  return {players: (body.players || []).map((e) => (
    {status: e.status, onTeamId: e.onTeamId, player: player(e.player || {})}))};
}
