// tb_bridge.js — the seam between the reader page (read_main.js) and the
// tiebreaker Add Questions dialog (tb_add_dialog.js) that the bundle build
// swaps in for MODAQ's stock dialog (tools/build_read.mjs). Both sides live
// in the same bundle, so this module-level object is shared state: the page
// fills it in when a game mounts, the dialog reads it when the moderator
// opens Actions -> Add questions.
export const tbBridge = {
  pool: null,     // normalized tiebreaker pool ({tossups, bonuses, uses}), or null
  addedIds: null, // () => pool question ids already appended to the current game
  onAdd: null,    // ({tu, bo}, base) => record newly appended ids in the game meta
  replace: null,  // 'tossup' | 'bonus' while the dialog is in replace mode
  getTb: null,    // () => the game meta's tb (read_core tbState), or null
  setTb: null,    // (tb) => save it in the game meta
  appState: null, // MODAQ's app state, once its GameBar renders (tb_add_dialog useHeldBonuses)
  first: 0,       // a decider on the second half of a packet: how many questions come before its first
  noteReached: null, // (n) => the moderator is on question n: keep the furthest in the game meta
  savePrefs: null, // (text) => keep the moderator's View and Font choices (read_core readerPrefs)
  onScore: null,     // ({n, of, score, names}) => question n is read or marked: the live score (live_client scoreLive)
  remote: false,     // true while another page's change to a shared game goes in (read_main startShare)
};
