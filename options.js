const FIELDS = ["kickId", "kickSecret", "twitchId", "twitchSecret"];
const $ = (id) => document.getElementById(id);

chrome.storage.local.get(FIELDS).then((vals) => {
  for (const f of FIELDS) $(f).value = vals[f] || "";
});

$("save").addEventListener("click", async () => {
  const vals = Object.fromEntries(FIELDS.map((f) => [f, $(f).value.trim()]));
  // Drop cached tokens so new credentials take effect immediately.
  await chrome.storage.local.remove(["kickToken", "twitchToken"]);
  // Forget remembered failures so new credentials get a fresh try.
  const all = await chrome.storage.local.get(null);
  const bad = Object.keys(all).filter((k) => k.startsWith("kc:") && all[k]?.value?.failed);
  if (bad.length) await chrome.storage.local.remove(bad);
  await chrome.storage.local.set(vals);
  $("saved").textContent = "Saved ✓";
  setTimeout(() => ($("saved").textContent = ""), 1500);
});

$("test").addEventListener("click", async () => {
  const login = $("testLogin").value.trim();
  if (!login) return;
  $("out").textContent = "Looking up…";
  const res = await chrome.runtime.sendMessage({ type: "LOOKUP", login });
  $("out").textContent = JSON.stringify(res, null, 2);
});

$("redirect").textContent = chrome.identity.getRedirectURL();

// "Minimal button" saves immediately; the content script reacts live.
chrome.storage.local.get("minimal").then((s) => ($("minimal").checked = Boolean(s.minimal)));
$("minimal").addEventListener("change", (e) => chrome.storage.local.set({ minimal: e.target.checked }));

// ==== speed-pure-start (no chrome.* calls in here, so it can be tested)
const clampN = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const RATE_LIMITS = { rateBatch: [10, 1000], rateMinutes: [1, 60] };
const RATE_DEFAULTS = { rateBatch: 200, rateMinutes: 3 };

// What a speed setting means for your list, in plain words.
function speedEstimate(follows, batch, minutes) {
  const every = (minutes * 60) / batch; // seconds between checks
  const everyText = every < 60 ? `${Number(every.toFixed(1))} s` : `${Math.round(every / 60)} min`;
  if (!follows) return `One check every ${everyText}: ${batch} streamers every ${minutes} min. A long list is worked through batch by batch until every streamer is checked.`;
  const batches = Math.ceil(follows / batch);
  const totalMin = Math.max(1, Math.round((follows * every) / 60));
  const dur = totalMin >= 120 ? `${Math.floor(totalMin / 60)} h ${totalMin % 60} min` : `${totalMin} min`;
  return `Checking all ${follows} of your follows takes about ${dur}: ${batches} batch${batches === 1 ? "" : "es"} of ${batch}, ` +
    `one check every ${everyText}. It carries on by itself until every streamer is checked, even if you close the popup ` +
    `or restart Chrome, and it waits out any Kick rate limit.`;
}
// ==== speed-pure-end

// ==== next-pure-start (no chrome.* calls in here, so it can be tested; uses fmtDur/ago/clampN from above)
// m:ss, or h:mm:ss from an hour up.
function clock(ms) {
  const t = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// What to show under "Checking speed": a live countdown to the next batch while a check runs, or to the next
// automatic refresh (your favorites' hourly check) when nothing is running.
function nextRefreshView({ scan, favorites, favNextAt, autoNextAt, now }) {
  const ss = scan || {};
  const alive = ss.running && now - (ss.heartbeat || 0) < 20_000;
  if (alive) {
    const batches = ss.batchCount > 1 ? `batch ${ss.batchNo} of ${ss.batchCount}` : "";
    const fraction = ss.batchLen ? clampN((ss.batchPos || 0) / ss.batchLen, 0, 1) : null;
    const left = (ss.finishesAt || 0) - now;
    const allDone = ss.finishesAt ? `all done in ${left < 60_000 ? "under a minute" : `about ${fmtDur(left)}`}` : "";
    const where = [ss.done !== undefined ? `${ss.done} of ${ss.total}` : "", batches, allDone].filter(Boolean);
    if (ss.pausedUntil > now) {
      return { tone: "warn", fraction, headline: `Paused by Kick: resuming in ${clock(ss.pausedUntil - now)}`,
        sub: `Kick asked us to slow down. Then it carries on${batches ? ` with ${batches}` : ""}.` };
    }
    if (!ss.batchEndsAt) { // a check started by an older version: no batch details
      return { tone: "", fraction: null, headline: `Checking: about ${fmtDur(ss.etaMs || 0)} left`, sub: where.join(" · ") };
    }
    const lastBatch = !(ss.batchCount > 1) || ss.batchNo >= ss.batchCount;
    return {
      tone: "", fraction,
      headline: lastBatch ? `${ss.batchCount > 1 ? "Last batch: finishes" : "Finishes"} in ${clock(ss.batchEndsAt - now)}` : `Next batch in ${clock(ss.batchEndsAt - now)}`,
      sub: `Checking now: ${where.join(" · ")}`,
    };
  }
  const last = ss.finishedAt ? `Last check finished ${ago(now - ss.finishedAt)}. ` : "";
  // two independent automatic refreshes: followed streamers, and favorites
  const upcoming = [];
  if (autoNextAt && autoNextAt > now) upcoming.push({ label: "Followed streamers", at: autoNextAt });
  if ((favorites || []).length && favNextAt && favNextAt > now) upcoming.push({ label: "Favorites", at: favNextAt });
  upcoming.sort((a, b) => a.at - b.at);
  if (upcoming.length) {
    return { tone: "", fraction: null, headline: `Next automatic refresh in ${clock(upcoming[0].at - now)}`,
      sub: `${last}${upcoming.map((u) => `${u.label} in ${clock(u.at - now)}`).join(" · ")}. You can also press ↻ in the popup any time.` };
  }
  return { tone: "", fraction: null, headline: "No refresh scheduled",
    sub: `${last}Press ↻ in the popup to check your follows. Choose how often it happens by itself under Automatic refresh above.` };
}
// ==== next-pure-end

async function renderNextRefresh() {
  if (document.getElementById("panel-general").hidden) return; // only while you're looking at it
  const s = await chrome.storage.local.get(["scanState", "favorites"]);
  const favAlarm = await chrome.alarms.get("kick-bridge-favs");
  const autoAlarm = await chrome.alarms.get("kick-bridge-auto");
  const v = nextRefreshView({ scan: s.scanState, favorites: s.favorites, favNextAt: favAlarm?.scheduledTime, autoNextAt: autoAlarm?.scheduledTime, now: Date.now() });
  $("nextHeadline").textContent = v.headline;
  $("nextSub").textContent = v.sub;
  $("nextBox").classList.toggle("warn", v.tone === "warn");
  $("nextBar").hidden = v.fraction === null;
  if (v.fraction !== null) $("nextFill").style.width = `${Math.round(v.fraction * 100)}%`;
}
setInterval(renderNextRefresh, 1000); // the countdown
renderNextRefresh();

// Checking speed: saved as you type (kept inside the allowed range), picked up by the running check.
async function renderSpeedEstimate() {
  const { followsCache } = await chrome.storage.local.get("followsCache");
  const batch = clampN(Math.round(Number($("rateBatch").value) || RATE_DEFAULTS.rateBatch), ...RATE_LIMITS.rateBatch);
  const minutes = clampN(Math.round(Number($("rateMinutes").value) || RATE_DEFAULTS.rateMinutes), ...RATE_LIMITS.rateMinutes);
  $("speedEstimate").textContent = speedEstimate(followsCache?.list?.length || 0, batch, minutes);
}
chrome.storage.local.get(["rateBatch", "rateMinutes"]).then((s) => {
  $("rateBatch").value = s.rateBatch || RATE_DEFAULTS.rateBatch;
  $("rateMinutes").value = s.rateMinutes || RATE_DEFAULTS.rateMinutes;
  renderSpeedEstimate();
});
for (const id of ["rateBatch", "rateMinutes"]) {
  $(id).addEventListener("input", renderSpeedEstimate); // the estimate follows as you type
  $(id).addEventListener("change", (e) => {
    const n = Number(e.target.value);
    const [lo, hi] = RATE_LIMITS[id];
    const v = clampN(Math.round(n > 0 ? n : RATE_DEFAULTS[id]), lo, hi); // empty/invalid -> default, out of range -> nearest allowed
    e.target.value = v;
    chrome.storage.local.set({ [id]: v });
    renderSpeedEstimate();
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.followsCache) renderSpeedEstimate();
});

// Show Twitch Chat on Kick pages: saved immediately; open Kick tabs react at once.
chrome.storage.local.get("showTwitchChat").then((s) => ($("showTwitchChat").checked = Boolean(s.showTwitchChat)));
$("showTwitchChat").addEventListener("change", (e) => chrome.storage.local.set({ showTwitchChat: e.target.checked }));

// Which Twitch chat: the extension's own, or Twitch's real chat page. Also changed by the button on the chat itself.
const styleOf = (v) => (v === "official" ? "official" : "builtin");
chrome.storage.local.get("twitchChatStyle").then((s) => ($("twitchChatStyle").value = styleOf(s.twitchChatStyle)));
$("twitchChatStyle").addEventListener("change", (e) => chrome.storage.local.set({ twitchChatStyle: styleOf(e.target.value) }));
chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && ch.twitchChatStyle) $("twitchChatStyle").value = styleOf(ch.twitchChatStyle.newValue); });

// Toolbar badge: saved immediately; the background worker reacts to the change.
chrome.storage.local.get("showBadge").then((s) => ($("showBadge").checked = Boolean(s.showBadge)));
$("showBadge").addEventListener("change", (e) => chrome.storage.local.set({ showBadge: e.target.checked }));

// ---------- Connections ----------
function fmtLeft(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

async function renderConnections() {
  const { twitchUser: t, kickUser: k } = await chrome.storage.local.get(["twitchUser", "kickUser"]);

  const left = t ? t.exp - Date.now() : 0;
  $("twitchState").textContent = !t
    ? "Not connected"
    : left > 0
      ? `Connected as ${t.login} · session ends in ${fmtLeft(left)}`
      : `Connected as ${t.login} · session expired, reconnect to refresh your follows`;
  $("twitchConnect").textContent = t ? "Reconnect" : "Connect";
  $("twitchLogout").hidden = !t;

  // chat permission (read + send Twitch chat): granted separately, only when you opt in
  const hasChat = Boolean(t?.scopes?.includes("chat:read") && t?.scopes?.includes("chat:edit"));
  $("chatPermState").textContent = !t ? "Connect Twitch first"
    : hasChat ? `Allowed: read and send chat messages as ${t.login}`
    : "Not allowed yet. Needed to read and send messages in Twitch chat on Kick pages";
  const hasEmotes = Boolean(t?.scopes?.includes("user:read:emotes"));
  $("emotePermState").textContent = !t ? "Connect Twitch first"
    : hasEmotes ? "Allowed: the emote picker shows the emotes you can use, from every channel"
    : "Not allowed yet. The emote picker still shows this channel's and the global emotes";
  $("emotePermBtn").textContent = hasEmotes ? "Re-allow" : "Allow your emotes";
  $("chatPermBtn").textContent = hasChat ? "Re-allow" : "Allow Twitch chat";
  $("chatPermNote").textContent = !t ? "Twitch chat permission: connect Twitch first (Connections tab)."
    : hasChat ? "Twitch chat permission: allowed." : "Twitch chat permission: not allowed yet, so chat will be read-only.";
  $("chatPermAllow").hidden = !t || hasChat;
  $("emotePermBtn").disabled = !t;

  $("kickState").textContent = k ? `Connected as ${k.name || "your Kick account"}` : "Not connected";
  $("kickConnect").textContent = k ? "Reconnect" : "Connect";
  $("kickLogout").hidden = !k;
}

async function runConnection(type, doing, extra = {}) {
  const buttons = document.querySelectorAll(".btns button");
  $("connMsg").textContent = doing;
  buttons.forEach((b) => (b.disabled = true));
  const res = await chrome.runtime.sendMessage({ type, ...extra });
  buttons.forEach((b) => (b.disabled = false));

  if (res?.error) {
    let msg = `Failed: ${res.error}`;
    if (/invalid_scope/i.test(res.error)) msg += " Enable “Read user information” for your Kick app.";
    if (/could not be loaded/i.test(res.error)) msg += " Check the redirect URL above is registered in that app.";
    $("connMsg").textContent = msg;
  } else {
    $("connMsg").textContent = "";
  }
  renderConnections();
}

$("twitchConnect").addEventListener("click", () => runConnection("TWITCH_LOGIN", "Opening Twitch login…"));
$("emotePermBtn").addEventListener("click", () => runConnection("TWITCH_LOGIN", "Opening Twitch login…", { chat: true, emotes: true }));
for (const id of ["chatPermBtn", "chatPermAllow"]) {
  $(id).addEventListener("click", () => runConnection("TWITCH_LOGIN", "Opening Twitch login…", { chat: true }));
}
$("twitchLogout").addEventListener("click", () => runConnection("TWITCH_LOGOUT", "Logging out of Twitch…"));
$("kickConnect").addEventListener("click", () => runConnection("KICK_LOGIN", "Opening Kick login…"));
$("kickLogout").addEventListener("click", () => runConnection("KICK_LOGOUT", "Logging out of Kick…"));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.twitchUser || changes.kickUser)) renderConnections();
});
setInterval(renderConnections, 30000); // keeps "session ends in …" current
renderConnections();

// ---------- Diagnostics ----------
// ==== diagnostics-pure-start (no chrome.* calls in here, so it can be tested)
// Drop-down choices for Settings > General > Automatic refresh (same as the worker's REFRESH_CHOICES).
// Followed streamers can also be off (0).
const REFRESH_CHOICES = { autoRefreshMinutes: [0, 5, 10, 30, 60], favoritesMinutes: [5, 10, 30, 60] };
const REFRESH_DEFAULT = 60;
const refreshValue = (id, stored) => (REFRESH_CHOICES[id].includes(stored) ? stored : REFRESH_DEFAULT);
const intervalText = (m) => (m === 0 ? "off" : m === 60 ? "every hour" : `every ${m} min`);
// Same small function as in background.js / popup.js / content.js: keep in sync.
function effectiveTier(v, override) {
  if (override === "not") return "none";
  if (override === "yes") return "confirmed";
  return v?.tier || "unconfirmed";
}
const fmtDur = (ms) => {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)} days`;
};
const ago = (ms) => (ms < 60000 ? "just now" : `${fmtDur(ms)} ago`);
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const bytesOf = (v) => new Blob([JSON.stringify(v)]).size;

// all = everything in chrome.storage.local, total = bytes in use, quota = byte limit.
// Returns [{ group } | { label, text, status }], status = "ok" | "warn" | "bad" | "".
function buildDiagnostics(all, total, now, quota, extra = {}) { // extra: { favNextAt, avatarCount }
  const rows = [];
  const group = (name) => rows.push({ group: name });
  const add = (label, text, status = "") => rows.push({ label, text, status });

  group("Credentials");
  const kickOk = Boolean(all.kickId && all.kickSecret);
  add("Kick app", kickOk ? "Client ID and Secret set" : "Missing. Add them in the Kick section above", kickOk ? "ok" : "bad");
  add("Twitch app",
    !all.twitchId ? "Client ID missing"
      : all.twitchSecret ? "Client ID and Secret set"
      : "Client ID set (no secret: the channel-page bio check is off)",
    all.twitchId ? "ok" : "bad");

  group("Tokens");
  const token = (label, obj, who, expiredNote) => {
    if (!obj) return add(label, "Not connected", "");
    const left = obj.exp - now;
    if (left > 10 * 60_000) add(label, `${who}. Expires in ${fmtDur(left)}`, "ok");
    else if (left > 0) add(label, `${who}. Expires in ${fmtDur(left)}`, "warn");
    else add(label, `${who}. Expired ${ago(-left)}. ${expiredNote}`, "warn");
  };
  token("Twitch login", all.twitchUser, all.twitchUser && `Connected as ${all.twitchUser.login}`, "Reconnect in Connections to refresh your follows.");
  token("Kick login", all.kickUser, all.kickUser && `Connected as ${all.kickUser.name || "your Kick account"}`, "Nothing uses this token yet.");
  const appToken = (label, obj) =>
    !obj ? add(label, "None yet (fetched on first use)", "")
      : obj.exp - now > 0 ? add(label, `Valid, expires in ${fmtDur(obj.exp - now)}`, "ok")
      : add(label, "Expired (renewed automatically on next use)", "");
  appToken("Twitch app token", all.twitchToken);
  appToken("Kick app token", all.kickToken);

  group("Checks");
  const ss = all.scanState || {};
  const rl = all.rateLimit;
  const batch = all.rateBatch || 200, minutes = all.rateMinutes || 3;
  const alive = ss.running && now - (ss.heartbeat || 0) < 20_000;
  if (alive && ss.pausedUntil > now) {
    add("Rate limit", `Paused by Kick. Resuming in ${fmtDur(ss.pausedUntil - now)}`, "bad");
  } else if (!ss.running && ss.limited) {
    add("Rate limit", "The last check gave up after repeated rate limits. Press ↻ later, or lower the speed", "bad");
  } else if (rl?.lastAt) {
    add("Rate limit", `Not limited now. Last hit ${ago(now - rl.lastAt)} (${rl.total} since the cache was cleared)`,
      now - rl.lastAt < 15 * 60_000 ? "warn" : "ok");
  } else {
    add("Rate limit", "None recorded", "ok");
  }
  const ac = all.autoCheck;
  add("Auto refresh",
    `Followed streamers: ${intervalText(refreshValue("autoRefreshMinutes", all.autoRefreshMinutes))} · Favorites: ${intervalText(refreshValue("favoritesMinutes", all.favoritesMinutes))}` +
      (ac?.lastAt ? `. Last ran ${ago(now - ac.lastAt)}${ac.followsChanged ? ", found follow changes" : ""}${ac.queued ? `, queued ${ac.queued}` : ""}${ac.error ? `. Problem: ${ac.error}` : ""}` : ""),
    ac?.error ? "warn" : "ok");
  add("Pace", `${batch} streamers every ${minutes} min (one every ${((minutes * 60) / batch).toFixed(1)}s)`);
  const left = (all.scanItems || []).length - (all.scanIndex || 0);
  if (alive) {
    const size = ss.batch || batch;
    const n = Math.ceil(ss.total / size);
    const cur = Math.min(n, Math.floor(ss.done / size) + 1);
    add("Check", `Running: ${ss.done}/${ss.total}${n > 1 ? ` · batch ${cur} of ${n}` : ""}`, "ok");
  }
  else if (all.scanItems && left > 0) add("Check", `Interrupted with ${left} left. It resumes automatically`, "warn");
  else if (ss.finishedAt) add("Check", `Idle. Last finished ${ago(now - ss.finishedAt)}`, "ok");
  else add("Check", "Nothing checked yet");

  const favList = all.favorites || [];
  if (!favList.length) {
    add("Favorites", "None starred");
  } else {
    const fc = all.favCheck;
    const parts = [`${favList.length} favorite${favList.length > 1 ? "s" : ""}`];
    parts.push(fc?.lastAt ? `last checked ${ago(now - fc.lastAt)}` : "not checked yet");
    if (extra.favNextAt && extra.favNextAt > now) parts.push(`next in ${fmtDur(extra.favNextAt - now)}`);
    parts.push(`notifications ${all.notifyFavorites ? "on" : "off"}`);
    if (fc?.error) parts.push(`last attempt failed: ${fc.error}`);
    add("Favorites", parts.join(", "), fc?.error ? "warn" : "ok");
  }

  group("Cache");
  const entries = Object.entries(all).filter(([k]) => k.startsWith("kc:"));
  let found = 0, notOn = 0, failed = 0, oldest = Infinity, newest = 0, size = 0;
  for (const [, e] of entries) {
    size += bytesOf(e);
    if (e.value?.failed) failed++;
    else if (e.value?.kickSlug) found++;
    else notOn++;
    oldest = Math.min(oldest, e.at);
    newest = Math.max(newest, e.at);
  }
  if (entries.length) {
    add("Lookups", `${entries.length} channels: ${found} on Kick, ${notOn} not on Kick, ${failed} failed (~${fmtBytes(size)})`, failed ? "warn" : "");
    add("Checked", `oldest ${ago(now - oldest)}, newest ${ago(now - newest)}`);
    const tiers = { confirmed: 0, likely: 0, unconfirmed: 0, suspected: 0, none: 0 };
    let old = 0;
    for (const [k, e] of entries) {
      if (!e.value?.kickSlug) continue;
      if (!e.value.profileTriedAt) old++;
      tiers[effectiveTier(e.value, (all.kickOverrides || {})[k.slice(3)])]++;
    }
    const ovCount = Object.keys(all.kickOverrides || {}).length;
    const bits = [`${tiers.confirmed} confirmed`, `${tiers.likely} likely`, `${tiers.unconfirmed} unconfirmed`,
      `${tiers.suspected} possible impersonator${tiers.suspected === 1 ? "" : "s"}`];
    if (ovCount) bits.push(`${ovCount} corrected by you`);
    if (old) bits.push(`${old} saved by an older version (press ↻ to re-verify)`);
    add("Matches", bits.join(", "), tiers.suspected || old ? "warn" : "");
  } else {
    add("Lookups", "Empty");
  }
  const fc = all.followsCache;
  const fcount = all.followCount;
  add("Follow list", fc
    ? `${fc.list.length} follows${typeof fcount === "number" && fcount !== fc.list.length ? ` (Twitch counts ${fcount}; the difference has no profile, e.g. deleted or banned)` : ""}, saved ${ago(now - fc.at)} (~${fmtBytes(bytesOf(fc))})`
    : "Not loaded yet");
  add("Pictures", extra.avatarCount ? `${extra.avatarCount} thumbnails saved (so they load without the network)` : "None saved yet. They're saved as you scroll");
  const det = all.kickChatDetect;
  const how = !all.showTwitchChat ? { text: "Off (turn on under Settings → General → Display)", status: "" }
    : !det ? { text: "No Kick channel page seen yet. Open one (and reload the page after updating the extension)", status: "" }
    : !det.inIndex ? { text: `kick.com/${det.slug}: not matched to a streamer you follow on Twitch, so no Twitch chat (seen ${ago(now - det.at)})`, status: "" }
    : det.mode === "docked" ? { text: `kick.com/${det.slug}: docked over Kick's chat (seen ${ago(now - det.at)})`, status: "" }
    : det.mode === "floating" ? { text: `kick.com/${det.slug}: floating panel, couldn't find Kick's chat column. Kick's layout may have changed (seen ${ago(now - det.at)})`, status: "warn" }
    : { text: `kick.com/${det.slug}: matched, still looking for Kick's chat (seen ${ago(now - det.at)})`, status: "" };
  add("Twitch chat on Kick", how.text, how.status);
  const kp = all.kickPolicy;
  const kickText = !kp ? { text: "No Kick page seen yet", status: "" }
    : !kp.coep ? { text: `${kp.host} sends no embedder policy, so nothing needs adjusting${kp.frameSrc && kp.twitchAllowed === false ? ". Its page policy lists frame sources without twitch.tv (frames added by an extension are normally exempt)" : ""}`, status: "" }
    : kp.fix === "installed" ? { text: `${kp.host} sends Cross-Origin-Embedder-Policy: ${kp.coep}. Chrome blocks frames that don't opt in, so the extension adds the two opt-in headers to Twitch's chat frame (on Kick pages only)`, status: "" }
    : kp.fix === "off" ? { text: `${kp.host} sends Cross-Origin-Embedder-Policy: ${kp.coep}, which blocks Twitch's chat frame. Turn on Show Twitch Chat and the extension adjusts it`, status: "warn" }
    : { text: `${kp.host} sends Cross-Origin-Embedder-Policy: ${kp.coep}, which blocks Twitch's chat frame, and the extension couldn't adjust it. Use Pop out or Basic chat`, status: "warn" };
  add("Kick's page policy", kickText.text, kickText.status);
  // What actually happened to the chat frame, in order: the page made it, Chrome started a request, an answer or an error came back.
  const st = all.twitchEmbedStart, fr = all.twitchChatFrame, ws = all.watcherSeen;
  const watcherNote = ws ? `the watcher last saw a Kick page ${ago(now - ws.kickAt)}` : "the watcher hasn't seen a Kick page yet (reload the Kick tab)";
  add("Chat frame in the page", fr ? `created ${ago(now - fr.created)} for ${fr.channel} (${fr.style === "official" ? "Twitch's own chat" : "basic chat"}); ${fr.loaded ? `its load event fired after ${fr.loaded - fr.created} ms (a blocked frame fires one too)` : "no load event yet"}` : "none made yet");
  add("Twitch chat request", !st ? `none seen. Either Chrome blocked the frame before sending anything (a page policy, or another extension), or the watcher isn't receiving events: ${watcherNote}`
    : `started ${ago(now - st.at)} (${st.type || "?"}, frame ${st.frameId}, from ${st.initiator || "unknown"})${all.twitchEmbedProbe && all.twitchEmbedProbe.at >= st.at ? ", and it was answered: see the next rows" : all.twitchEmbedTrail && all.twitchEmbedTrail.hops && all.twitchEmbedTrail.hops.length > 1 ? ", and then more happened (redirects, an answer or an error): see the trail row" : ". NOTHING came back: no answer, redirect or error, so the request was cut off after it started or is stalled"}`,
    st && !(all.twitchEmbedProbe && all.twitchEmbedProbe.at >= st.at) && !(all.twitchEmbedTrail && all.twitchEmbedTrail.hops && all.twitchEmbedTrail.hops.length > 1) ? "warn" : "");
  // The chat frame's journey, step by step (it may be redirected before it's answered or refused).
  const hopText = (h) => {
    const bits = (x) => [x.frameAncestors && `frame-ancestors: ${x.frameAncestors}`, x.xfo && `X-Frame-Options: ${x.xfo}`, x.coep && `COEP: ${x.coep}`, x.corp && `CORP: ${x.corp}`, x.location && `Location: ${x.location}`].filter(Boolean).join("; ");
    switch (h.ev) {
      case "request": return `asked for ${h.url}`;
      case "redirect": return `redirected (HTTP ${h.status}) to ${h.to}${h.cache ? " [from cache]" : ""}`;
      case "response": return `${h.url ? h.url.split("?")[0] + " " : ""}answered HTTP ${h.status}${bits(h) ? ` (${bits(h)})` : ""}`;
      case "error": return `failed: ${h.error}`;
      case "done": return `finished (HTTP ${h.status}${h.cache ? ", from cache" : ""})`;
      default: return String(h.ev);
    }
  };
  const tr = all.twitchEmbedTrail && Array.isArray(all.twitchEmbedTrail.hops) && all.twitchEmbedTrail.hops.length ? all.twitchEmbedTrail : null;
  const lastHop = tr && tr.hops[tr.hops.length - 1];
  add("Twitch chat request trail", tr ? `${tr.hops.map(hopText).join("  →  ")}${lastHop && (lastHop.ev === "request" || lastHop.ev === "redirect") ? "  →  (nothing more came back)" : ""}` : "none yet",
    tr && lastHop && (lastHop.ev === "error" || lastHop.ev === "request" || lastHop.ev === "redirect") ? "warn" : "");
  const pr = all.twitchEmbedProbe;
  const sn = pr && pr.seen;
  add("Twitch's answer (raw)", sn ? `HTTP ${sn.status} · frame-ancestors: ${sn.frameAncestors || "none"} · X-Frame-Options: ${sn.xfo || "none"} · COEP: ${sn.coep || "none"} · CORP: ${sn.corp || "none"} · COOP: ${sn.coop || "none"} · ${sn.type || "?"}${sn.location ? ` · redirects to ${sn.location}` : ""}` : "(none yet)");
  add("Kick's page (raw)", kp ? `COEP: ${kp.coepRaw || "none"} · COOP: ${kp.coop || "none"} · CORP: ${kp.corp || "none"} · Referrer-Policy: ${kp.referrer || "default"} · frame rules: ${kp.frameSrc || "none"}` : "(none yet)");
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  add("Browser", (/(?:Chrome|Chromium|Edg|OPR)\/[\d.]+/.exec(ua) || [])[0] || ua.slice(0, 60) || "unknown");
  const seen = pr ? `, seen ${ago(now - pr.at)}` : "";
  const embedText = {
    ok: pr && `Twitch served its chat for ${pr.channel} normally (HTTP ${pr.status}, allowed on ${pr.parent || "this site"})${seen}. If the panel is still blank, the browser is stopping it from drawing: check that third-party cookies are allowed for twitch.tv, and any ad or privacy blocker`,
    "refused-xfo": pr && `Twitch forbids showing its chat inside another site for ${pr.channel} (X-Frame-Options)${seen}`,
    "refused-ancestors": pr && `Twitch refused to show its chat on ${pr.parent}: it only allows ${pr.ancestors}${seen}`,
    "http-error": pr && `Twitch answered with an error for ${pr.channel}: HTTP ${pr.status}${seen}`,
    "blocked-by-extension": pr && `A browser extension (such as an ad or privacy blocker) blocked Twitch's chat frame (${pr.error})${seen}`,
    "blocked-by-response": pr && `The browser blocked Twitch's chat frame because of a security header (${pr.error})${seen}`,
    "blocked-by-coep": pr && `Chrome blocked the chat frame: Kick's page sends Cross-Origin-Embedder-Policy (${pr.kickCoep}), which needs the extension's adjustment to Twitch's frame, and that isn't active${seen}`,
    "watcher-error": pr && `The extension's network watcher hit an error: ${pr.error}${seen}`,
    offline: pr && `Couldn't reach Twitch (${pr.error})${seen}`,
    failed: pr && `Twitch's chat frame failed to load (${pr.error})${seen}`,
  };
  add("Twitch's own chat (Full)", pr ? (embedText[pr.verdict] || `Unknown result: ${pr.verdict}`) : "No load seen yet (choose Full chat in Display, then open the Twitch tab)", pr && pr.verdict !== "ok" ? "warn" : "");
  const chatChannels = Object.keys(all.kickIndex || {}).length;
  add("Twitch chat index", chatChannels ? `${chatChannels} Kick channels can show Twitch chat` : "Empty (built from your matches after a check)");
  if (typeof fcount === "number") add("Follow count", `${fcount}. The refresh button compares Twitch's current number with this one`);
  add("Storage", `${fmtBytes(total)} used of ${fmtBytes(quota)}`, total > quota * 0.8 ? "warn" : "");

  group("Recent errors");
  const log = all.errorLog || [];
  if (!log.length) add("None", "No errors recorded", "ok");
  for (const e of log) add(ago(now - e.at), `${e.source}: ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`, "bad");
  return rows;
}

function diagnosticsText(rows, version, now) {
  const lines = [`Twitch → Kick Bridge ${version} diagnostics (${new Date(now).toISOString()})`];
  for (const r of rows) lines.push(r.group ? `\n[${r.group}]` : `${r.label}: ${r.text}`);
  return lines.join("\n");
}
// ==== diagnostics-pure-end

let lastDiagRows = [];

async function renderDiagnostics() {
  if (document.getElementById("panel-diagnostics").hidden) return; // heavy: only while you're looking at it
  const all = await chrome.storage.local.get(null);
  const total = await chrome.storage.local.getBytesInUse(null);
  const quota = chrome.storage.local.QUOTA_BYTES || 10485760;
  const favAlarm = await chrome.alarms.get("kick-bridge-favs");
  let avatarCount = 0;
  try { avatarCount = typeof caches === "undefined" ? 0 : (await (await caches.open("kb-avatars-v1")).keys()).length; } catch (e) { /* none */ }
  lastDiagRows = buildDiagnostics(all, total, Date.now(), quota, { favNextAt: favAlarm?.scheduledTime, avatarCount });

  const table = $("diag");
  table.textContent = "";
  for (const r of lastDiagRows) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    if (r.group) {
      tr.className = "grp";
      th.colSpan = 2;
      th.textContent = r.group;
      tr.append(th);
    } else {
      th.textContent = r.label;
      const td = document.createElement("td");
      const dot = document.createElement("span");
      dot.className = `dot ${r.status || ""}`;
      td.append(dot, document.createTextNode(r.text));
      tr.append(th, td);
    }
    table.append(tr);
  }
}

$("copyDiag").addEventListener("click", async () => {
  const text = diagnosticsText(lastDiagRows, chrome.runtime.getManifest().version, Date.now());
  try {
    await navigator.clipboard.writeText(text);
    $("diagMsg").textContent = "Copied.";
  } catch (e) {
    $("diagMsg").textContent = "Couldn't copy to the clipboard.";
  }
  setTimeout(() => ($("diagMsg").textContent = ""), 2000);
});

$("clearCache").addEventListener("click", async () => {
  const s = await chrome.storage.local.get(["followsCache", "rateBatch", "rateMinutes"]);
  const n = s.followsCache?.list?.length || 0;
  const mins = Math.ceil((n / (s.rateBatch || 200)) * (s.rateMinutes || 3));
  const warn = n
    ? `\n\nThe next time you open the popup it will re-check all ${n} follows (about ${mins} min at your current speed).`
    : "";
  if (!confirm(`Clear the cache? Your logins, credentials and settings are kept.${warn}`)) return;

  $("diagMsg").textContent = "Clearing…";
  const res = await chrome.runtime.sendMessage({ type: "CLEAR_CACHE" });
  $("diagMsg").textContent = res?.error ? `Failed: ${res.error}` : `Cleared ${res.removed} items.`;
  renderDiagnostics();
});

// Live view: refresh when anything is saved (debounced), plus a slow tick for countdowns.
let diagTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  clearTimeout(diagTimer);
  diagTimer = setTimeout(renderDiagnostics, 1000);
});
setInterval(renderDiagnostics, 10000);
renderDiagnostics();

// ---------- Favorites ----------
// ==== favorites-pure-start (no chrome.* calls in here, so it can be tested)
// s = storage values, kc = the "kc:<login>" entries of the favorites, nextAt = next hourly check (ms) or undefined
function buildFavorites(s, kc, nextAt, now) {
  const favs = s.favorites || [];
  const names = new Map((s.followsCache?.list || []).map((f) => [f.login, f.name]));
  const parts = [`${favs.length} of 10 favorites`];
  if (favs.length) {
    parts.push(s.favCheck?.lastAt ? `last checked ${ago(now - s.favCheck.lastAt)}` : "not checked yet");
    if (nextAt && nextAt > now) parts.push(`next check in ${fmtDur(nextAt - now)}`);
    if (s.favCheck?.error) parts.push(`last attempt failed: ${s.favCheck.error}`);
  }
  const items = favs.map((login) => {
    const v = kc[`kc:${login}`]?.value;
    const tier = v?.kickSlug ? effectiveTier(v, (s.kickOverrides || {})[login]) : null;
    let text = "Not checked yet", status = "";
    if (tier === "suspected") { text = "Possible impersonator (not checked, no notifications)"; status = "bad"; }
    else if (tier === "none") { text = "Marked as not them (not checked)"; status = "warn"; }
    else if (v?.failed) { text = "Couldn't check"; status = "warn"; }
    else if (v && !v.kickSlug) { text = "Not on Kick"; status = "warn"; }
    else if (v?.isLive) { text = "Live on Kick"; status = "ok"; }
    else if (v) { text = "Offline on Kick"; }
    return { login, name: names.get(login) || login, text, status };
  });
  return { summary: parts.join(" · "), items };
}
// ==== favorites-pure-end

async function renderFavorites() {
  const s = await chrome.storage.local.get(["favorites", "followsCache", "favCheck", "kickOverrides"]);
  const kc = await chrome.storage.local.get((s.favorites || []).map((l) => `kc:${l}`));
  const alarm = await chrome.alarms.get("kick-bridge-favs");
  const { summary, items } = buildFavorites(s, kc, alarm?.scheduledTime, Date.now());

  $("favSummary").textContent = summary;
  const box = $("favList");
  box.textContent = "";
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "conn";
    const left = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = `★ ${it.name}`;
    const state = document.createElement("small");
    const dot = document.createElement("span");
    dot.className = `dot ${it.status}`;
    state.append(dot, document.createTextNode(it.text));
    left.append(name, document.createElement("br"), state);

    const remove = document.createElement("button");
    remove.className = "secondary";
    remove.style.marginTop = "0";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      const { favorites = [] } = await chrome.storage.local.get("favorites");
      await chrome.storage.local.set({ favorites: favorites.filter((l) => l !== it.login) });
    });
    row.append(left, remove);
    box.append(row);
  }
}

chrome.storage.local.get("notifyFavorites").then((s) => ($("notifyFavorites").checked = Boolean(s.notifyFavorites)));
$("notifyFavorites").addEventListener("change", (e) => chrome.storage.local.set({ notifyFavorites: e.target.checked }));

async function favAction(type, doing, done) {
  $("favMsg").textContent = doing;
  const res = await chrome.runtime.sendMessage({ type });
  $("favMsg").textContent = res?.error ? `Failed: ${res.error}` : done(res);
  setTimeout(() => ($("favMsg").textContent = ""), 5000);
  renderFavorites();
}
$("testNotify").addEventListener("click", () => favAction("TEST_NOTIFICATION", "Sending…", () => "Sent. Check your system notifications."));
$("checkFavs").addEventListener("click", () =>
  favAction("CHECK_FAVORITES", "Checking…", (r) =>
    r.skipped ? "A check is already running." : r.checked === 0 ? "No favorites yet." : `Checked ${r.checked}.`));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.favorites || changes.favCheck || changes.followsCache || changes.kickOverrides)) renderFavorites();
});
setInterval(renderFavorites, 30000);
renderFavorites();

// ---------- Match corrections ----------
// ==== overrides-pure-start (no chrome.* calls in here, so it can be tested)
function buildOverrides(ov, followsCache) {
  const names = new Map((followsCache?.list || []).map((f) => [f.login, f.name]));
  return Object.entries(ov || {})
    .map(([login, verdict]) => ({
      login,
      name: names.get(login) || login,
      verdict,
      text: verdict === "not" ? "Marked as not them (hidden)" : "Marked as it's them (confirmed)",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
// Counts for the Matches tab. Same rules as the popup's header: only streamers you currently follow,
// your own corrections applied, lookalikes and "not them" kept out of "on Kick".
function buildMatchSummary(s, kc) {
  const ov = s.kickOverrides || {};
  const follows = s.followsCache?.list;
  const logins = follows ? follows.map((f) => f.login) : Object.keys(kc).filter((k) => k.startsWith("kc:")).map((k) => k.slice(3));
  const m = { confirmed: 0, likely: 0, unconfirmed: 0, suspected: 0, hidden: 0, reverify: 0 };
  for (const login of logins) {
    const v = kc[`kc:${login}`]?.value;
    if (!v?.kickSlug) continue;
    if (!v.profileTriedAt) m.reverify++;
    const t = effectiveTier(v, ov[login]);
    if (t === "none") m.hidden++;
    else m[t]++;
  }
  m.onKick = m.confirmed + m.likely + m.unconfirmed;
  return m;
}

function matchSummaryRows(m) {
  const rows = [{
    label: "On Kick",
    text: m.onKick ? `${m.onKick} (${m.confirmed} confirmed, ${m.likely} likely, ${m.unconfirmed} unconfirmed)` : "0",
    status: m.onKick ? "ok" : "",
  }];
  rows.push({ label: "⚠ Possible impersonators", text: m.suspected ? String(m.suspected) : "None", status: m.suspected ? "warn" : "ok" });
  if (m.hidden) rows.push({ label: "Marked “not them”", text: String(m.hidden), status: "" });
  if (m.reverify) rows.push({ label: "To re-verify", text: `${m.reverify} saved by an older version. Press ↻ in the popup`, status: "warn" });
  return rows;
}
// ==== overrides-pure-end

async function renderMatchSummary() {
  if (document.getElementById("panel-matches").hidden) return; // only while you're looking at it
  const all = await chrome.storage.local.get(null);
  const table = $("matchSummary");
  table.textContent = "";
  for (const r of matchSummaryRows(buildMatchSummary(all, all))) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.textContent = r.label;
    const td = document.createElement("td");
    const dot = document.createElement("span");
    dot.className = `dot ${r.status}`;
    td.append(dot, document.createTextNode(r.text));
    tr.append(th, td);
    table.append(tr);
  }
}
let matchTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!Object.keys(changes).some((k) => k.startsWith("kc:") || k === "kickOverrides" || k === "followsCache")) return;
  clearTimeout(matchTimer);
  matchTimer = setTimeout(renderMatchSummary, 1000); // a check writes many entries: wait for a quiet moment
});

async function renderOverrides() {
  const s = await chrome.storage.local.get(["kickOverrides", "followsCache"]);
  const items = buildOverrides(s.kickOverrides, s.followsCache);
  const box = $("ovList");
  box.textContent = "";
  if (!items.length) {
    const none = document.createElement("small");
    none.textContent = "No corrections yet.";
    box.append(none);
    return;
  }
  for (const it of items) {
    const row = document.createElement("div");
    row.className = "conn";
    const left = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = it.name;
    const state = document.createElement("small");
    state.textContent = it.text;
    left.append(name, document.createElement("br"), state);
    const undo = document.createElement("button");
    undo.className = "secondary";
    undo.style.marginTop = "0";
    undo.textContent = "Undo";
    undo.addEventListener("click", () => chrome.runtime.sendMessage({ type: "SET_OVERRIDE", login: it.login, verdict: null }));
    row.append(left, undo);
    box.append(row);
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.kickOverrides || changes.followsCache)) renderOverrides();
});
renderOverrides();

// ---------- Kick usernames you set ----------
// ==== aliases-pure-start (no chrome.* calls in here, so it can be tested)
// One row per streamer you've set a Kick name for. kc = their saved lookups (login -> value), to say whether that name was found.
function buildAliasRows(aliases, follows, kc) {
  return Object.entries(aliases || {}).filter(([, a]) => a && a.slug).map(([login, a]) => {
    const f = (follows || []).find((x) => x.login === login);
    const v = kc && kc[login];
    let status;
    if (!v || v.aliasChecked !== a.slug) status = { kind: "", text: "Not checked yet. It's checked on the next refresh" };
    else if (v.failed) status = { kind: "warn", text: "Couldn't check just now" };
    else if (!v.kickSlug) status = { kind: "warn", text: `There's no Kick channel called ${a.slug}. Check the spelling` };
    else status = { kind: v.isLive ? "live" : "", text: v.isLive ? "On Kick · live now" : "On Kick · offline" };
    return { login, name: (f && f.name) || login, slug: a.slug, status };
  }).sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: "base" }));
}
// What to tell you after Save.
function aliasMessage(res) {
  if (!res || res.ok === false) return (res && res.error) || "Couldn't save that.";
  if (res.found === true) return `Saved: kick.com/${res.slug}${res.live ? " (live now)" : ""}.`;
  if (res.found === false) return `Saved, but there's no Kick channel called ${res.slug}. Check the spelling.`;
  return "Saved. It's checked on the next refresh.";
}
// ==== aliases-pure-end

function aliasNote(text) {
  const p = $("aliasMsg");
  p.firstElementChild.textContent = text;
  clearTimeout(aliasNote.t);
  aliasNote.t = setTimeout(() => (p.firstElementChild.textContent = ""), 9000);
}

async function renderAliases() {
  const s = await chrome.storage.local.get(["kickAliases", "followsCache"]);
  const logins = Object.keys(s.kickAliases || {});
  const kcRaw = logins.length ? await chrome.storage.local.get(logins.map((l) => `kc:${l}`)) : {};
  const kc = Object.fromEntries(logins.map((l) => [l, kcRaw[`kc:${l}`] && kcRaw[`kc:${l}`].value]));
  const rows = buildAliasRows(s.kickAliases, s.followsCache && s.followsCache.list, kc);
  const box = $("aliasList");
  box.textContent = "";
  if (!rows.length) {
    const none = document.createElement("small");
    none.textContent = "None yet. Use “Not them” in the popup and enter their Kick username, or add one above.";
    box.append(none);
    return;
  }
  for (const r of rows) {
    const row = document.createElement("div");
    row.className = "arow";
    row.dataset.login = r.login;
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("strong");
    name.textContent = r.name;
    who.append(name);
    if (r.name.toLowerCase() !== r.login) { const l = document.createElement("small"); l.textContent = ` (${r.login})`; who.append(l); }
    const input = document.createElement("input");
    input.type = "text";
    input.value = r.slug;
    input.spellcheck = false;
    input.setAttribute("aria-label", `Kick username for ${r.name}`);
    const save = document.createElement("button");
    save.type = "button";
    save.textContent = "Save";
    save.disabled = true;
    input.addEventListener("input", () => (save.disabled = input.value.trim() === r.slug));
    const doSave = async () => {
      save.disabled = true;
      aliasNote(aliasMessage(await chrome.runtime.sendMessage({ type: "SET_ALIAS", login: r.login, slug: input.value })));
      renderAliases();
    };
    save.addEventListener("click", doSave);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !save.disabled) doSave(); });
    const open = document.createElement("a");
    open.href = `https://kick.com/${encodeURIComponent(r.slug)}`;
    open.target = "_blank";
    open.rel = "noopener";
    open.textContent = "Open on Kick ↗";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary";
    remove.textContent = "Remove";
    remove.addEventListener("click", async () => {
      if (!confirm(`Remove the Kick name for ${r.name}? Their Kick channel goes back to being guessed from their Twitch name.`)) return;
      await chrome.runtime.sendMessage({ type: "REMOVE_ALIAS", login: r.login });
      aliasNote(`Removed. ${r.name} is matched automatically again.`);
      renderAliases();
    });
    const st = document.createElement("div");
    st.className = `st ${r.status.kind}`.trim();
    st.textContent = r.status.text;
    row.append(who, input, save, open, remove, st);
    box.append(row);
  }
}
$("aliasAdd").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await chrome.runtime.sendMessage({ type: "SET_ALIAS", login: $("aliasAddLogin").value, slug: $("aliasAddSlug").value });
  aliasNote(aliasMessage(res));
  if (res && res.ok) { $("aliasAddLogin").value = ""; $("aliasAddSlug").value = ""; }
  renderAliases();
});
let aliasTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!Object.keys(changes).some((k) => k === "kickAliases" || k === "followsCache" || k.startsWith("kc:"))) return;
  if ($("panel-aliases").hidden) return; // drawn when you open the tab
  clearTimeout(aliasTimer);
  aliasTimer = setTimeout(renderAliases, 400);
});

// ---------- Backup ----------
// ==== backup-pure-start (no chrome.* calls in here, so it can be tested)
const BACKUP_SETTING_KEYS = ["minimal", "showBadge", "notifyFavorites", "liveOnly", "showTwitchChat", "twitchChatStyle", "rateBatch", "rateMinutes", "themeFollowSystem", "theme", "favoritesMinutes", "autoRefreshMinutes"];
const BACKUP_KEYS = ["kickOverrides", "kickAliases", "favorites", ...BACKUP_SETTING_KEYS];

// What goes into the file: corrections, favorites, and display/speed/notification settings.
// Deliberately NOT included: API keys and secrets, Twitch/Kick logins, cached lookups.
function buildBackup(s, now) {
  const settings = {};
  for (const k of BACKUP_SETTING_KEYS) if (s[k] !== undefined) settings[k] = s[k];
  return {
    app: "twitch-kick-bridge",
    version: 2,
    exportedAt: new Date(now).toISOString(),
    overrides: s.kickOverrides || {},
    aliases: Object.fromEntries(Object.entries(s.kickAliases || {}).filter(([, a]) => a && a.slug).map(([login, a]) => [login, a.slug])), // twitch name -> Kick name
    favorites: s.favorites || [],
    settings,
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function backupCounts(file) {
  return {
    corrections: Object.keys(file.overrides || {}).length,
    usernames: Object.keys(file.aliases || {}).length,
    favorites: (file.favorites || []).length,
    settings: Object.keys(file.settings || {}).length,
  };
}
function backupSummary(c) {
  return `${plural(c.corrections, "match correction")}, ${plural(c.usernames, "Kick username")}, ${plural(c.favorites, "favorite")} and ${plural(c.settings, "setting")}`;
}

// What an import (or its dry-run preview) will do / did, as sentences.
function importLines(r) {
  const lines = [];
  const c = r.added + r.updated + r.unchanged;
  if (c || r.skipped) lines.push(`${plural(c, "match correction")}, merged with yours (${r.added} new, ${r.updated} changed, ${r.unchanged} already there)`);
  if (r.aliasesRestored !== null) lines.push(`${plural(r.aliasesRestored, "Kick username")} set by you, merged with yours (${r.aliasesAdded} new, ${r.aliasesUpdated} changed, ${r.aliasesUnchanged} already there)`);
  if (r.favoritesRestored !== null) lines.push(`Favorites: your current ones are replaced by the ${r.favoritesRestored} in the file`);
  if (r.settingsRestored !== null) lines.push(`${plural(r.settingsRestored, "setting")} applied`);
  return lines;
}
function importSkipped(r) {
  const n = r.skipped + r.aliasesSkipped + r.favoritesSkipped + r.settingsSkipped;
  return [...(n ? [`${plural(n, "item")} skipped (invalid or over the limit)`] : []), ...r.warnings];
}
function confirmText(r) {
  const lines = [...importLines(r), ...importSkipped(r)];
  if (!importLines(r).length) return null; // nothing to restore
  return `Restore this backup?\n\n${lines.map((l) => `• ${l}`).join("\n")}\n\nYour API keys and logins aren't touched.`;
}
function doneText(r) {
  const parts = [];
  const c = r.added + r.updated + r.unchanged;
  if (c) parts.push(`${plural(c, "match correction")} (${r.added} new, ${r.updated} changed, ${r.unchanged} already there)`);
  if (r.aliasesRestored !== null) parts.push(`${plural(r.aliasesRestored, "Kick username")} (${r.aliasesAdded} new, ${r.aliasesUpdated} changed, ${r.aliasesUnchanged} already there)`);
  if (r.favoritesRestored !== null) parts.push(plural(r.favoritesRestored, "favorite"));
  if (r.settingsRestored !== null) parts.push(plural(r.settingsRestored, "setting"));
  const note = importSkipped(r);
  return `Restored ${parts.join(", ") || "nothing"}.` + (note.length ? ` Note: ${note.join("; ")}.` : "");
}
// ==== backup-pure-end

function backupMessage(text) {
  $("backupMsg").textContent = text;
  setTimeout(() => ($("backupMsg").textContent = ""), 8000);
}

async function renderBackupSummary() {
  const file = buildBackup(await chrome.storage.local.get(BACKUP_KEYS), Date.now());
  $("backupSummary").textContent = `Right now there's ${backupSummary(backupCounts(file))} to back up.`;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && BACKUP_KEYS.some((k) => changes[k])) renderBackupSummary();
});
renderBackupSummary();

$("exportBackup").addEventListener("click", async () => {
  const now = Date.now();
  const file = buildBackup(await chrome.storage.local.get(BACKUP_KEYS), now);
  const c = backupCounts(file);
  if (!c.corrections && !c.usernames && !c.favorites && !c.settings) return backupMessage("Nothing to back up yet.");
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `kick-bridge-backup-${new Date(now).toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  backupMessage(`Exported ${backupSummary(c)}.`);
});

$("importBackup").addEventListener("click", () => $("importFile").click());
$("importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // so choosing the same file again still fires
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (err) {
    return backupMessage("That file isn't valid JSON.");
  }
  // 1) preview (writes nothing), 2) ask, 3) restore
  const preview = await chrome.runtime.sendMessage({ type: "IMPORT_BACKUP", data, dryRun: true });
  if (preview?.error) return backupMessage(`Import failed: ${preview.error}`);
  const question = confirmText(preview);
  if (!question) return backupMessage("This backup has nothing to restore.");
  if (!confirm(question)) return backupMessage("Import cancelled. Nothing was changed.");
  const res = await chrome.runtime.sendMessage({ type: "IMPORT_BACKUP", data });
  backupMessage(res?.error ? `Import failed: ${res.error}` : doneText(res));
});

// ---------- Automatic refresh drop-downs ----------
chrome.storage.local.get(Object.keys(REFRESH_CHOICES)).then((s) => {
  for (const id of Object.keys(REFRESH_CHOICES)) $(id).value = String(refreshValue(id, s[id]));
});
for (const id of Object.keys(REFRESH_CHOICES)) {
  $(id).addEventListener("change", (e) => {
    const v = Number(e.target.value);
    if (REFRESH_CHOICES[id].includes(v)) chrome.storage.local.set({ [id]: v }); // the worker re-times its alarm at once
  });
}

$("aboutVersion").textContent = chrome.runtime.getManifest().version;

// ---------- Tabs ----------
// ==== tabs-start
const TABS = [...document.querySelectorAll('[role="tab"]')];

function selectTab(name, { focus = false, updateHash = true } = {}) {
  const tab = TABS.find((t) => t.dataset.tab === name) || TABS[0];
  for (const t of TABS) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(`panel-${t.dataset.tab}`).hidden = !on;
  }
  if (focus) tab.focus();
  if (updateHash) history.replaceState(null, "", `#${tab.dataset.tab}`); // refresh keeps your place; the URL can be bookmarked
  if (tab.dataset.tab === "diagnostics") renderDiagnostics();
  if (tab.dataset.tab === "matches") renderMatchSummary();
  if (tab.dataset.tab === "aliases") renderAliases();
  if (tab.dataset.tab === "general") renderNextRefresh();
}

TABS.forEach((t, i) => {
  t.addEventListener("click", () => selectTab(t.dataset.tab));
  t.addEventListener("keydown", (e) => {
    const next = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i - 1 + TABS.length) % TABS.length, Home: 0, End: TABS.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    selectTab(TABS[next].dataset.tab, { focus: true });
  });
});
window.addEventListener("hashchange", () => selectTab(location.hash.slice(1), { updateHash: false }));
// ==== tabs-end

if (location.hash.slice(1)) {
  selectTab(location.hash.slice(1));
} else {
  // first run: start where setup happens
  chrome.storage.local.get(["kickId", "kickSecret"]).then((s) => selectTab(s.kickId && s.kickSecret ? "general" : "keys", { updateHash: false }));
}
