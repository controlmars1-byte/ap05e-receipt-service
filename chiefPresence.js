'use strict';
// Chief presence is distinct from legacy lane/task ownership.
// No manual clock-on, claim, or another agent's batch can create presence.
const PANEL_SOURCES = Object.freeze({DOT_CHIEF:'ASTRA',DOT_TWO_THREE:'DOT_CHIEF',MASTER_GROK:'MASTER_GROK'});
const CHIEFS = new Set(Object.values(PANEL_SOURCES));
const MAX_AGE_MS = 60000;
function createPresence(now = Date.now) {
  const pings = new Map();
  return {
    accept(authenticated, reported) {
      if (!CHIEFS.has(authenticated) || authenticated !== reported) return false;
      pings.set(authenticated, now());
      return true;
    },
    clear(identity) { pings.delete(identity); },
    snapshot() {
      const t = now();
      return Object.fromEntries(Object.entries(PANEL_SOURCES).map(([panel, source]) => {
        const stamp = pings.get(source);
        const age = stamp === undefined || t < stamp ? null : t - stamp;
        return [panel, {source, age_s: age === null ? null : age / 1000, fresh: age !== null && age <= MAX_AGE_MS}];
      }));
    }
  };
}
module.exports = {PANEL_SOURCES,createPresence,presence:createPresence()};
