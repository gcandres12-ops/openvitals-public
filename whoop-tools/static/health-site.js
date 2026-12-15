/* Loaded only on a site fed by Apple Health (worker/src/hlth.js adds this script and
   data-site="health" to the page; the strap site never loads it). The pages are shared with the
   strap site, so they speak of a strap, a Mac and Strava: this rewords that text as it appears,
   including text the app writes later, and health-site.css hides the cards that can't work. */
(() => {
  // most specific first; the last ones catch what's left
  const SWAPS = [
    [/WHOOP 4\.0( · streaming)?/g, "HLTH Band"],
    ["Ask your Mac to read the strap now and send the new data here", "Work out the scores again from the data already sent"],
    ["Resync strap and WHOOP cloud", "Refresh scores"],
    ["Resync strap", "Refresh scores"],
    ["Resync now", "Refresh now"],
    ["When you fell asleep and woke up, from the strap's movement and heart rate", "When you fell asleep and woke up, from your band's sleep in Apple Health"],
    ["Light, deep and REM are estimated from your heart rate, how steady it is, and movement", "Light, deep and REM come from your band's own sleep tracking"],
    ["From your Strava workouts", "From your workouts in Apple Health"],
    ["Workouts from WHOOP or Strava appear here after a sync.", "Workouts from Apple Health appear here after the morning Shortcut runs."],
    ["Effort is Strava's Relative Effort, not TSS, so the numbers run lower than TrainingPeaks'.",
      "Effort is a heart-rate training load (TRIMP), not TSS, so the numbers aren't directly comparable with TrainingPeaks'."],
    ["had none (manual swims, gym) and are estimated", "had no heart rate and are estimated"],
    ["Effort is Strava's Relative Effort", "Effort is a heart-rate training load (TRIMP)"],
    ["Connect Strava to use your zones", "No workouts with heart rate yet"],
    ["Synced from your Mac. ", ""],
    ["Synced from your Mac.", "Sent from your iPhone."],
    ["All data stays on this Mac", "Your data stays in your own account"],
    ["Decoded directly from the strap over Bluetooth", "What your site has stored"],
    ["Wear the strap overnight, then sync.", "Wear the band overnight; the night shows after the morning Shortcut runs."],
    ["Wear the strap to bed; the night shows here the morning after.", "Wear the band to bed; the night shows here after the morning Shortcut runs."],
    ["WHOOP's scores, or strap estimates where marked", "Scores estimated from your band's data"],
    [/\bstrap estimate\b/g, "estimate"],
    [/\b(the|your) strap's\b/g, "your band's"],
    [/\b(the|your) strap\b/g, "your band"],
    [/\bStrap\b/g, "Band"],
    [/\bstrap\b/g, "band"],
    [/\bthis Mac\b/g, "your site"],
    [/\byour Mac\b/g, "your iPhone"],
  ];
  const ATTRS = ["title", "aria-label", "placeholder"];
  const reword = (s) => {
    if (!s || !/strap|Strap|Mac|Strava|WHOOP|Resync/.test(s)) return s;
    for (const [from, to] of SWAPS) s = typeof from === "string" ? s.split(from).join(to) : s.replace(from, to);
    return s;
  };
  const fixText = (n) => { const t = reword(n.nodeValue); if (t !== n.nodeValue) n.nodeValue = t; };
  const fixAttrs = (el) => {
    for (const a of ATTRS) { const v = el.getAttribute(a); if (v) { const t = reword(v); if (t !== v) el.setAttribute(a, t); } }
  };
  const fixTree = (root) => {
    if (root.nodeType === 3) return fixText(root);
    if (root.nodeType !== 1 || root.closest("script, style")) return;
    fixAttrs(root);
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeType === 3) { if (!n.parentElement?.closest("script, style")) fixText(n); } else fixAttrs(n);
    }
  };
  const start = () => {
    fixTree(document.body);
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === "characterData") fixText(m.target);
        else if (m.type === "attributes") fixAttrs(m.target);
        else m.addedNodes.forEach(fixTree);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
