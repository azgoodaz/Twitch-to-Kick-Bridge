// Service worker: talks to the Twitch (Helix) and Kick (public) APIs.
// NOTE: credentials live in chrome.storage.local. That's fine for personal
// dev-mode testing, but for a published extension move them to a backend proxy.

const CACHE_TTL = 5 * 60 * 1000;
const cache = new Map(); // login -> { at, value }

const HANDLERS = {
  LOOKUP: (m) => lookup(m.login),               // content script (single channel)
  START_SCAN: (m) => startScan(m),               // popup: first load or the refresh button
  TWITCH_LOGIN: (m) => twitchLogin({ chat: Boolean(m && m.chat), emotes: Boolean(m && m.emotes) }), // popup / settings / chat page: connect Twitch (chat: also read+send chat; emotes: also read the emotes you can use)
  OPEN_DIAGNOSTICS: () => chrome.tabs.create({ url: chrome.runtime.getURL("options.html#diagnostics") }).then(() => ({ ok: true })), // Kick page: "Not loading? See why"
  OPEN_CHAT_WINDOW: (m) => openChatWindow(m.login, m.style),         // Kick page: "Pop out" the Twitch chat (in the chosen style)
  TWITCH_LOGOUT: () => twitchLogout(),           // settings / popup: log out of Twitch
  KICK_LOGIN: () => kickLogin(),                 // settings: connect Kick
  KICK_LOGOUT: () => kickLogout(),               // settings: log out of Kick
  CLEAR_CACHE: () => clearCache(),               // settings > Diagnostics
  CHECK_FAVORITES: () => checkFavorites(),       // settings > Favorites: "Check now"
  SET_OVERRIDE: (m) => setOverride(m.login, m.verdict), // "not them" / "it's them" / undo
  SET_ALIAS: (m) => setAlias(m.login, m.slug),         // "their Kick username is really ..." (popup, Settings > Usernames)
  REMOVE_ALIAS: (m) => removeAlias(m.login),
  IMPORT_BACKUP: (m) => importBackup(m.data, { dryRun: Boolean(m.dryRun) }), // settings > Backup (dryRun = preview only)
  TEST_NOTIFICATION: () => testNotification(),   // settings > Favorites
  LOG_ERROR: (m) => recordError(m.source, m.message).then(() => ({ ok: true })), // popup -> diagnostics
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = HANDLERS[msg?.type];
  if (!handler) return;
  handler(msg)
    .then(sendResponse)
    .catch((err) => {
      console.warn("[Kick Bridge] handler failed:", err);
      if (isRateLimit(err)) noteRateLimit(err);
      else recordError(msg.type, err);
      sendResponse({ error: String(err.message || err) });
    });
  return true; // async response
});

async function getCreds() {
  return chrome.storage.local.get(["twitchId", "twitchSecret", "kickId", "kickSecret"]);
}

// ---------- tokens (client-credentials / app access tokens) ----------

async function cachedToken(key, fetchToken, force = false) {
  const stored = (await chrome.storage.local.get(key))[key];
  if (!force && stored && stored.exp > Date.now() + 60_000) return stored.token;
  const { token, expiresIn } = await fetchToken();
  await chrome.storage.local.set({ [key]: { token, exp: Date.now() + expiresIn * 1000 } });
  return token;
}

async function twitchToken(c, force) {
  return cachedToken("twitchToken", async () => {
    const url =
      "https://id.twitch.tv/oauth2/token" +
      `?client_id=${encodeURIComponent(c.twitchId)}` +
      `&client_secret=${encodeURIComponent(c.twitchSecret)}` +
      "&grant_type=client_credentials";
    const r = await fetch(url, { method: "POST" });
    if (!r.ok) throw new Error(`Twitch token error ${r.status}`);
    const j = await r.json();
    return { token: j.access_token, expiresIn: j.expires_in };
  }, force);
}

async function kickToken(c, force) {
  return cachedToken("kickToken", async () => {
    const r = await fetch("https://id.kick.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: c.kickId,
        client_secret: c.kickSecret,
      }),
    });
    if (!r.ok) throw new Error(`Kick token error ${r.status}`);
    const j = await r.json();
    return { token: j.access_token, expiresIn: j.expires_in };
  }, force);
}

// ---------- API calls (retry once with a fresh token on 401) ----------

async function twitchUser(login, c) {
  for (const force of [false, true]) {
    const token = await twitchToken(c, force);
    const r = await fetch(
      `https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`,
      { headers: { Authorization: `Bearer ${token}`, "Client-Id": c.twitchId } }
    );
    if (r.status === 401 && !force) continue;
    if (!r.ok) throw new Error(`Twitch API error ${r.status}`);
    return (await r.json()).data?.[0] ?? null;
  }
}

async function kickChannel(slug, c) {
  for (const force of [false, true]) {
    const token = await kickToken(c, force);
    const r = await fetch(
      `https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (r.status === 401 && !force) continue;
    if (r.status === 404 || r.status === 400) return null; // unknown slug
    if (r.status === 429) throw rateLimitError(r);
    if (!r.ok) throw new Error(`Kick API error ${r.status}`);
    return (await r.json()).data?.[0] ?? null;
  }
}

// ---------- Is this Kick account really them? ----------
// Kick channels are matched by username, so a different person (or an impersonator)
// can own the same name. Each match gets a confidence tier from several signals:
//   confirmed   the Twitch bio links to the Kick channel (only the real streamer controls
//               that), or Kick-verified + the same profile picture
//   likely      Kick-verified, or the same profile picture
//   suspected   different profile picture + not verified + a tiny Kick following
//               (or a Twitch partner with almost no Kick following): possible impersonator
//   unconfirmed same username and nothing else to go on
// A link in the *Kick* bio back to Twitch is NOT counted: anyone can write that.
// Matches you mark "not them" / "it's them" always win (storage.kickOverrides).

// dHash: compare each pixel of a 9x8 greyscale thumbnail with its right neighbour.
// Similar pictures give similar bit strings even after resizing or recompression.
function dhashFromGray(g) {
  let bits = "";
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += g[y * 9 + x] > g[y * 9 + x + 1] ? "1" : "0";
  return bits;
}
function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}
const AVATAR_SAME_MAX = 10;        // of 64 bits: practically the same picture
const AVATAR_DIFFERENT_MIN = 24;   // unrelated pictures land around 32; in between = inconclusive

async function imageHash(url) {
  try {
    if (!url || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return null;
    const r = await fetch(url);
    if (!r.ok) return null;
    const bmp = await createImageBitmap(await r.blob());
    const mid = new OffscreenCanvas(72, 64);                    // two steps = a cleaner downscale
    const mctx = mid.getContext("2d");
    mctx.fillStyle = "#fff";                                    // transparent logos -> white
    mctx.fillRect(0, 0, 72, 64);
    mctx.drawImage(bmp, 0, 0, 72, 64);
    if (bmp.close) bmp.close();
    const small = new OffscreenCanvas(9, 8);
    const sctx = small.getContext("2d", { willReadFrequently: true });
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(mid, 0, 0, 9, 8);
    const px = sctx.getImageData(0, 0, 9, 8).data;
    const gray = [];
    for (let i = 0; i < 72; i++) gray.push(0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]);
    return dhashFromGray(gray);
  } catch (e) {
    return null; // unknown, never a guess
  }
}

function assessMatch({ twLinksKick, kickLinksTwitch, verified, followers, avatarDist, twType }) {
  const avatar =
    typeof avatarDist !== "number" ? "unknown"
      : avatarDist <= AVATAR_SAME_MAX ? "same"
      : avatarDist >= AVATAR_DIFFERENT_MIN ? "different"
      : "unknown";
  const partner = twType === "partner";
  const known = typeof followers === "number";
  const lowKick = known && followers < 100;
  const partnerMismatch = partner && known && followers < 500;

  let tier;
  if (twLinksKick || (verified === true && avatar === "same")) tier = "confirmed";
  else if (verified === true || avatar === "same") tier = "likely";
  else if (avatar === "different" && (lowKick || partnerMismatch)) tier = "suspected";
  else tier = "unconfirmed";

  const good = [], bad = [];
  if (twLinksKick) good.push("linked from the Twitch bio");
  if (verified === true) good.push("Kick-verified");
  if (avatar === "same") good.push("same profile picture");
  if (avatar === "different") bad.push("different profile picture");
  if (known && (lowKick || partnerMismatch)) bad.push(`only ${followers.toLocaleString("en-US")} follower${followers === 1 ? "" : "s"} on Kick`);
  if (verified === false && (tier === "suspected" || tier === "unconfirmed")) bad.push("not Kick-verified");
  if (partner && tier === "suspected") bad.push("Twitch partner");
  if (kickLinksTwitch && !twLinksKick) {
    if (verified === true) good.push("Kick bio mentions Twitch");
    else bad.push("Kick bio mentions Twitch (anyone can write that)");
  }
  return { tier, reasons: tier === "suspected" || tier === "unconfirmed" ? [...bad, ...good] : [...good, ...bad] };
}

// The tier after your own corrections. "none" = you said it isn't them.
// (Same small function lives in popup.js and content.js: keep them in sync.)
function effectiveTier(v, override) {
  if (override === "not") return "none";
  if (override === "yes") return "confirmed";
  return v?.tier || "unconfirmed";
}

// Best effort: Kick's official public API has no verified badge, follower count or
// avatar, so ask the unofficial v2 endpoint. It may fail (Cloudflare, format
// changes); then we return null and the match simply can't rise above "unconfirmed".
async function kickProfile(slug) {
  try {
    const r = await fetch(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
      { credentials: "omit", headers: { Accept: "application/json" } }
    );
    if (!r.ok) return null;
    const j = await r.json();
    return {
      verified: j.verified === undefined ? null : Boolean(j.verified),
      followers: typeof j.followers_count === "number" ? j.followers_count : null,
      avatar: j.user?.profile_pic || null,
    };
  } catch (e) {
    console.debug("[Kick Bridge] profile lookup failed", e);
    return null;
  }
}

const PROFILE_TTL = 7 * 24 * 60 * 60 * 1000; // badge/followers/avatar rarely change: reuse for a week

// Everything we keep about a found Kick channel. `tw` = { bio, img, type } from Twitch,
// `prev` = the previously saved value, reused so a refresh doesn't repeat slow requests.
async function buildKickValue({ login, kick, tw, prev }) {
  const slug = kick.slug.toLowerCase();
  // No Twitch info this time (e.g. no Twitch secret on a channel page)? Keep what we already knew.
  const twLinksKick = typeof tw?.bio === "string"
    ? tw.bio.toLowerCase().includes(`kick.com/${slug}`)
    : Boolean(prev?.linked);
  const kickLinksTwitch = (kick.channel_description || "").toLowerCase().includes(`twitch.tv/${login}`);

  const old = prev
    ? { verified: prev.kickVerified ?? null, followers: prev.kickFollowers ?? null, avatar: prev.kickAvatar ?? null, at: prev.profileAt }
    : null;
  let prof;
  if (old?.at && Date.now() - old.at < PROFILE_TTL) {
    prof = old;
  } else {
    const p = await kickProfile(kick.slug);
    prof = p ? { ...p, at: Date.now() } : old?.at ? old : null;
  }

  let avatarDist = null;
  const twImg = tw?.img || prev?.twAvatar || null;
  const twType = tw?.type || prev?.twType || "";
  const kAvatar = prof?.avatar || null;
  if (twImg && kAvatar) {
    if (prev && prev.kickAvatar === kAvatar && prev.twAvatar === twImg && typeof prev.avatarDist === "number") {
      avatarDist = prev.avatarDist;
    } else {
      const [a, b] = await Promise.all([imageHash(twImg), imageHash(kAvatar)]);
      avatarDist = a && b ? hamming(a, b) : null;
    }
  }

  const { tier, reasons } = assessMatch({
    twLinksKick, kickLinksTwitch,
    verified: prof?.verified ?? null, followers: prof?.followers ?? null,
    avatarDist, twType,
  });
  return {
    kickSlug: kick.slug,
    kickUserId: kick.broadcaster_user_id, // lets us batch live-status refreshes
    isLive: Boolean(kick.stream?.is_live),
    linked: twLinksKick,                  // the Twitch bio points at this Kick channel
    kickLinksTwitch,
    kickVerified: prof?.verified ?? null,
    kickFollowers: prof?.followers ?? null,
    kickAvatar: kAvatar,
    twAvatar: twImg,
    twType,
    avatarDist,
    tier,
    reasons,
    profileAt: prof?.at,          // when the badge/followers/avatar were last read OK
    profileTriedAt: Date.now(),   // when we last tried (so a blocked endpoint isn't re-flagged forever)
  };
}

async function lookup(login) {
  login = String(login || "").toLowerCase();
  const hit = cache.get(login);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;

  const c = await getCreds();
  if (!c.kickId || !c.kickSecret) return { error: "NO_CREDENTIALS" };
  const hasTwitch = Boolean(c.twitchId && c.twitchSecret);

  const alias = aliasOf((await chrome.storage.local.get("kickAliases")).kickAliases, login);
  const [tw, kick] = await Promise.all([
    hasTwitch ? twitchUser(login, c) : null,
    kickChannel(alias || kickSlugGuess(login), c),
  ]);

  let value = { kickSlug: null };
  if (kick?.slug) {
    const got = await chrome.storage.local.get([`kc:${login}`, "followsCache"]);
    const saved = got[`kc:${login}`]?.value;
    const followed = (got.followsCache?.list || []).find((f) => f.login === login);
    const built = await buildKickValue({
      login,
      kick,
      tw: tw
        ? { bio: tw.description, img: tw.profile_image_url, type: tw.broadcaster_type }
        : followed && { bio: followed.bio, img: followed.img, type: followed.type },
      prev: saved?.kickSlug ? saved : undefined, // reuse what the popup already worked out
    });
    value = { ...built, title: kick.stream_title || "" };
  }
  if (alias) value = { ...value, aliasChecked: alias }; // which Kick name this answer is for

  cache.set(login, { at: Date.now(), value });
  return value;
}

// Kick slugs generally use hyphens where usernames have underscores.
function kickSlugGuess(login) {
  return login.replace(/_/g, "-");
}

// ---------- Kick usernames you set yourself ----------
// The automatic match guesses the Kick channel from the Twitch name, which is wrong when the two differ (loochytv on Twitch,
// loochy on Kick). storage.kickAliases = { twitchLogin: { slug, at } } says what a streamer's Kick channel really is. Every lookup
// uses it instead of the guess, and saving one also counts as "it's them" for that channel.
const MAX_ALIASES = 500;
// What you typed or pasted -> a Kick channel name, or "" if it can't be one ("https://kick.com/Loochy/videos" -> "loochy").
function normalizeKickName(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/^(www\.)?kick\.com\//, "").replace(/^@/, "");
  s = s.split(/[/?#]/)[0]; // an address: keep just the channel ("loochy/videos" -> "loochy"). Spaces stay, and fail below
  s = s.replace(/_/g, "-"); // Kick channel names use hyphens where usernames have underscores
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(s) ? s : "";
}
// Same for a Twitch name ("https://twitch.tv/LoochyTV", "@loochytv" -> "loochytv").
function normalizeTwitchLogin(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/^(www\.)?twitch\.tv\//, "").replace(/^@/, "");
  s = s.split(/[/?#]/)[0];
  return LOGIN_RE.test(s) && s !== "__proto__" ? s : "";
}
const aliasOf = (aliases, login) => (aliases && own(aliases, login) && aliases[login] && aliases[login].slug) || null;

// ---------- Twitch user login (for the followed-streamers list) ----------
// Implicit grant via chrome.identity. Requires the redirect URL shown on the
// options page to be added to your Twitch app's "OAuth Redirect URLs".

// Reading who you follow is all the login needs. Chat (shown on Kick pages when "Show Twitch Chat" is on) needs two more
// permissions, asked for only when you choose to allow it. Once granted they're kept on later logins, so reconnecting
// from the popup can't quietly drop them.
const CHAT_SCOPES = ["chat:read", "chat:edit"];
// The emote picker can show the emotes YOU can use (subscriptions, follower emotes, other channels) only with this. Optional, like chat.
const EMOTE_SCOPE = "user:read:emotes";

async function twitchLogin({ chat = false, emotes = false } = {}) {
  const c = await getCreds();
  if (!c.twitchId) throw new Error("Add your Twitch Client ID in settings first.");
  const { twitchUser: prev } = await chrome.storage.local.get("twitchUser");
  const hadChat = CHAT_SCOPES.every((s) => prev?.scopes?.includes(s));
  const hadEmotes = Boolean(prev?.scopes?.includes(EMOTE_SCOPE));
  const scopes = ["user:read:follows", ...(chat || hadChat ? CHAT_SCOPES : []), ...(emotes || hadEmotes ? [EMOTE_SCOPE] : [])];

  const state = crypto.randomUUID();
  const authUrl =
    "https://id.twitch.tv/oauth2/authorize?" +
    new URLSearchParams({
      client_id: c.twitchId,
      redirect_uri: chrome.identity.getRedirectURL(),
      response_type: "token",
      scope: scopes.join(" "),
      state,
    });

  const redirected = await chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  const params = new URLSearchParams(new URL(redirected).hash.slice(1));
  if (params.get("state") !== state) throw new Error("Login state mismatch.");
  const token = params.get("access_token");
  if (!token) throw new Error(params.get("error_description") || "No access token returned.");

  // Validate to learn the user id, login and token lifetime.
  const v = await fetch("https://id.twitch.tv/oauth2/validate", {
    headers: { Authorization: `OAuth ${token}` },
  });
  if (!v.ok) throw new Error(`Token validation failed (${v.status}).`);
  const info = await v.json();

  await chrome.storage.local.set({
    twitchUser: {
      token,
      userId: info.user_id,
      login: info.login,
      exp: Date.now() + info.expires_in * 1000,
      scopes: Array.isArray(info.scopes) ? info.scopes : scopes, // what Twitch actually granted
    },
  });
  return { login: info.login };
}

// ---------- Lightweight lookup for many channels (popup) ----------
// One Kick request per channel (+1 for the badge when found), cached in
// chrome.storage.local so reopening the popup is fast and rate-limit friendly.

const FOUND_TTL = 2 * 60 * 1000;                 // live status goes stale quickly
const MISS_TTL = 7 * 24 * 60 * 60 * 1000;        // "not on Kick" rarely changes

async function lookupLite(login, twOrBio, force = false) {
  login = String(login || "").toLowerCase();
  const tw = typeof twOrBio === "string" ? { bio: twOrBio } : twOrBio || {}; // { bio, img, type } from Twitch
  const key = `kc:${login}`;
  const got = await chrome.storage.local.get([key, "kickAliases"]);
  const stored = got[key];
  const alias = aliasOf(got.kickAliases, login);
  // A saved answer only counts if it was for the SAME Kick name we'd look up now (you may have just set or changed it).
  if (stored && !force && (stored.value.aliasChecked || null) === alias) {
    const ttl = stored.value.kickSlug ? FOUND_TTL : MISS_TTL;
    if (Date.now() - stored.at < ttl) return stored.value;
  }

  const c = await getCreds();
  if (!c.kickId || !c.kickSecret) return { error: "NO_CREDENTIALS" };

  let kick;
  try {
    kick = await kickChannel(alias || kickSlugGuess(login), c);
  } catch (e) {
    if (String(e.message).includes("RATE_LIMIT")) throw e; // not cached: we stopped early
    await recordError("Kick lookup", e);
    // Remember the failure for a while so every popup open doesn't retry it.
    const failed = { kickSlug: null, failed: true, ...(alias ? { aliasChecked: alias } : {}) };
    await chrome.storage.local.set({ [key]: { at: Date.now(), value: failed } });
    return failed;
  }
  let value = { kickSlug: null };
  if (kick?.slug) {
    value = await buildKickValue({ login, kick, tw, prev: stored?.value?.kickSlug ? stored.value : undefined });
  }
  if (alias) value = { ...value, aliasChecked: alias };
  await chrome.storage.local.set({ [key]: { at: Date.now(), value } });
  return value;
}

// ---------- Batched live status (popup) ----------
// Kick's /livestreams takes up to 50 broadcaster ids per request and simply
// leaves offline channels out of the answer, so refreshing the live status of
// every channel that is on Kick costs ~1 request per 50 channels.

async function kickGet(url, c) {
  for (const force of [false, true]) {
    const token = await kickToken(c, force);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 401 && !force) continue;
    if (r.status === 429) throw rateLimitError(r);
    if (!r.ok) throw new Error(`Kick API error ${r.status}`);
    return (await r.json()).data ?? [];
  }
}

async function refreshLive(entries) {
  const c = await getCreds();
  if (!c.kickId || !c.kickSecret) return { error: "NO_CREDENTIALS" };

  const liveIds = new Set();
  const liveInfo = {}; // broadcaster id -> { title, category } for streams that are live
  for (let i = 0; i < entries.length; i += 50) {
    const q = new URLSearchParams();
    for (const e of entries.slice(i, i + 50)) q.append("broadcaster_user_id", e.userId);
    const data = await kickGet(`https://api.kick.com/public/v1/livestreams?${q}`, c);
    for (const s of data) {
      liveIds.add(String(s.broadcaster_user_id));
      liveInfo[String(s.broadcaster_user_id)] = {
        title: s.stream_title || s.title || "",
        category: s.category?.name || "",
      };
    }
  }

  const keys = entries.map((e) => `kc:${e.login}`);
  const stored = await chrome.storage.local.get(keys);
  const now = Date.now();
  const update = {};
  const results = {};
  for (const e of entries) {
    const prev = stored[`kc:${e.login}`];
    if (!prev?.value?.kickSlug) continue;
    const value = { ...prev.value, isLive: liveIds.has(String(e.userId)) };
    update[`kc:${e.login}`] = { at: now, value };
    results[e.login] = value;
  }
  await chrome.storage.local.set(update);
  return { results, liveInfo };
}

// ---------- Scans run here, not in the popup ----------
// A scan is a persistent queue (storage.scanItems / scanIndex) worked through at
// a steady, configurable pace (default: 200 streamers per 3 minutes) so Kick's
// rate limit isn't hit. Closing the popup can't interrupt it. If Kick still says
// "slow down" the scan backs off, slows itself down and carries on. If Chrome
// stops this worker, an alarm wakes it and it resumes from the saved position.
// Progress is published in storage.scanState; the popup just watches it.

let activeScan = false;
let scanCancelled = false; // set by "Clear cache" to stop a running scan
const WATCHDOG = "kick-bridge-scan";
const MAX_RATE_STRIKES = 12; // consecutive rate limits before giving up: about an hour and a half of patience

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const isRateLimit = (e) => String(e?.message || e).includes("RATE_LIMIT");

function rateLimitError(r) {
  const e = new Error("RATE_LIMIT");
  const secs = Number(r.headers?.get?.("Retry-After"));
  if (secs > 0) e.retryAfterMs = Math.min(secs * 1000, 10 * 60 * 1000);
  return e;
}

// Long waits are cut into short slices with a storage write in between:
// extension API calls keep the service worker alive, one long timer would not.
async function sleepAlive(ms, beat) {
  let left = ms;
  while (left > 0 && !scanCancelled) {
    const slice = Math.min(10_000, left);
    await sleep(slice);
    left -= slice;
    if (ms > 10_000) await beat();
  }
}

async function startScan({ full = [], live = [] }) {
  if (activeScan) return { alreadyRunning: true };
  const c = await getCreds();
  if (!c.kickId || !c.kickSecret) return { error: "NO_CREDENTIALS" };

  await chrome.storage.local.set({
    scanItems: full.map((x) => ({ login: x.login, force: Boolean(x.force) })),
    scanIndex: 0,
    scanLive: live,
    scanTotal: full.length + live.length,
  });
  chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 });
  runQueue(); // deliberately not awaited: the popup gets an instant reply
  return { started: true };
}

async function runQueue() {
  if (activeScan) return;
  activeScan = true;
  const st = { running: true, total: 0, done: 0, pausedUntil: 0, etaMs: 0, limited: false, liveFailed: false, heartbeat: 0 };
  const saveState = (extra = {}) => {
    Object.assign(st, extra);
    st.heartbeat = Date.now();
    return chrome.storage.local.set({ scanState: { ...st } });
  };

  try {
    const s = await chrome.storage.local.get([
      "scanItems", "scanIndex", "scanLive", "scanTotal", "rateBatch", "rateMinutes", "followsCache",
    ]);
    const items = s.scanItems || [];
    let index = s.scanIndex || 0;
    const live = s.scanLive || [];
    const total = s.scanTotal || items.length + live.length;
    const liveCount = total - items.length;

    // Pace: `batch` checks spread evenly over `minutes` (200 per 5 min = one every 1.5 s), so a long
    // list is worked through in successive batches of that size until every streamer is done.
    const paceOf = (r) => {
      const batch = clamp(Math.round(Number(r.rateBatch) || 200), 10, 1000);
      const minutes = clamp(Math.round(Number(r.rateMinutes) || 3), 1, 60);
      return { batch, minutes, base: (minutes * 60_000) / batch };
    };
    let pace = paceOf(s);
    let interval = pace.base;
    st.batch = pace.batch;
    st.minutes = pace.minutes;

    const twInfo = new Map((s.followsCache?.list || []).map((f) => [f.login, { bio: f.bio, img: f.img, type: f.type }]));

    st.total = total;
    st.done = (live.length ? 0 : liveCount) + index;

    // Where we are, for the countdown in Settings: which batch, how far into it, and when it (and
    // everything) should be finished at the current pace. Recomputed after every streamer.
    const progress = () => {
      const left = items.length - index;
      const size = pace.batch;
      const pos = index % size;
      const len = Math.min(size, items.length - (index - pos));
      const now = Date.now();
      return {
        index, count: items.length, interval,
        batchNo: Math.min(Math.ceil(items.length / size) || 1, Math.floor(index / size) + 1),
        batchCount: Math.ceil(items.length / size) || 1,
        batchPos: pos, batchLen: len,
        batchEndsAt: now + Math.min(len - pos, left) * interval,
        finishesAt: now + left * interval,
        etaMs: left * interval,
      };
    };
    Object.assign(st, progress());
    await saveState();

    // 1) live status of everyone already known to be on Kick: one batched request per 50
    if (live.length) {
      try {
        await refreshLive(live);
      } catch (e) {
        st.liveFailed = true;
        if (isRateLimit(e)) await noteRateLimit(e);
        else await recordError("Live status refresh", e);
      }
      await chrome.storage.local.set({ scanLive: [] });
      st.done = liveCount + index;
      await saveState();
    }

    // 2) full lookups, one at a time at the steady pace
    let strikes = 0, backoff = 60_000;
    while (index < items.length && !scanCancelled) {
      // Changed the speed in Settings while this runs? Pick it up (checked every 10 streamers).
      if (index % 10 === 0) {
        const next = paceOf(await chrome.storage.local.get(["rateBatch", "rateMinutes"]));
        if (next.base !== pace.base) {
          pace = next;
          interval = pace.base;
          st.batch = pace.batch;
          st.minutes = pace.minutes;
          Object.assign(st, progress());
        }
      }
      const it = items[index];
      const t0 = Date.now();
      try {
        await lookupLite(it.login, twInfo.get(it.login) || {}, it.force);
        strikes = 0;
        backoff = 60_000;
      } catch (e) {
        if (!isRateLimit(e)) {
          // One streamer that can't be checked must not stop the other hundreds: note it and move on.
          await recordError("Scan", e);
        } else {
          await noteRateLimit(e);
          if (++strikes > MAX_RATE_STRIKES) { st.limited = true; break; } // truly stuck: stop; leftovers wait for ↻
          const wait = e.retryAfterMs || backoff;
          backoff = Math.min(backoff * 2, 10 * 60_000);
          interval = Math.min(interval * 1.5, pace.base * 4); // be gentler for the rest of the scan
          await saveState({ pausedUntil: Date.now() + wait });
          await sleepAlive(wait, () => saveState());
          await saveState({ pausedUntil: 0 });
          continue; // wait it out, then retry the same streamer: the queue is never abandoned
        }
      }
      index++;
      st.done = liveCount + index;
      Object.assign(st, progress());
      if (index % 10 === 0) await chrome.storage.local.set({ scanIndex: index });
      await saveState();

      const wait = interval - (Date.now() - t0);
      if (wait > 0 && index < items.length) await sleepAlive(wait, () => saveState());
    }
  } catch (e) {
    console.warn("[Kick Bridge] scan stopped:", e);
    st.limited = isRateLimit(e);
    if (!isRateLimit(e)) await recordError("Scan", e);
  }

  // Finished (or gave up): drop the queue and the watchdog.
  await chrome.storage.local.remove(["scanItems", "scanIndex", "scanLive", "scanTotal"]);
  chrome.alarms.clear(WATCHDOG);
  await saveState({ running: false, pausedUntil: 0, etaMs: 0, finishedAt: Date.now() });
  activeScan = false;
}

// A scan that was interrupted (worker stopped, browser closed) carries on from where it was, at once
// when the worker next starts, with the alarm below as the backstop. The queue is only dropped when it's
// finished, cancelled by "Clear cache", or Kick has refused us for far too long.
async function resumeScanIfPending() {
  if (activeScan) return;
  const s = await chrome.storage.local.get(["scanItems", "scanIndex", "scanLive"]);
  const pending = s.scanItems && ((s.scanIndex || 0) < s.scanItems.length || (s.scanLive || []).length);
  if (!pending) return;
  chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 });
  runQueue();
}
chrome.runtime.onStartup.addListener(resumeScanIfPending);
resumeScanIfPending(); // also whenever the worker wakes up

// If Chrome stopped this worker mid-scan, pick the queue back up.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== WATCHDOG || activeScan) return;
  const s = await chrome.storage.local.get(["scanItems", "scanIndex", "scanLive"]);
  const pending = s.scanItems && ((s.scanIndex || 0) < s.scanItems.length || (s.scanLive || []).length);
  if (pending) runQueue();
  else chrome.alarms.clear(WATCHDOG);
});

// ---------- Toolbar badge (optional: Settings > Display) ----------
// Shows how many followed streamers were live on Kick at the last check. It only
// reads saved results and never starts a check, so the number moves when a check
// finishes (first load, or ↻ in the popup).

async function updateBadge() {
  try {
    const { showBadge, followsCache, kickOverrides = {} } = await chrome.storage.local.get(["showBadge", "followsCache", "kickOverrides"]);
    const list = followsCache?.list || [];
    if (!showBadge || !list.length) {
      await chrome.action.setBadgeText({ text: "" });
      await chrome.action.setTitle({ title: "Twitch → Kick Bridge" });
      return;
    }
    const keys = list.map((f) => `kc:${f.login}`); // only people you still follow
    const stored = await chrome.storage.local.get(keys);
    let live = 0;
    for (const f of list) {
      const v = stored[`kc:${f.login}`]?.value;
      const t = effectiveTier(v, kickOverrides[f.login]);
      if (v?.kickSlug && v.isLive && t !== "suspected" && t !== "none") live++; // lookalikes don't count
    }
    await chrome.action.setBadgeBackgroundColor({ color: "#53fc18" });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: "#0b0e0f" });
    await chrome.action.setBadgeText({ text: String(live) });
    await chrome.action.setTitle({ title: `Twitch → Kick Bridge — ${live} live on Kick (last check)` });
  } catch (e) {
    console.debug("[Kick Bridge] badge update failed", e);
  }
}

// Debounced: a paced scan writes a result every second or so; wait for a quiet moment.
let badgeTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const relevant = Object.keys(changes).some(
    (k) => k === "showBadge" || k === "followsCache" || k === "kickOverrides" || k.startsWith("kc:")
  );
  if (!relevant) return;
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(updateBadge, 2000);
});
chrome.runtime.onStartup.addListener(updateBadge);
chrome.runtime.onInstalled.addListener(updateBadge);
updateBadge(); // and whenever the worker wakes up

// ---------- Connections (Settings > Connections) ----------
// Twitch: used to read who you follow. Kick: your own Kick account, saved for
// features that need it. Kick's public API has no follow action, so for now the
// Kick login is only stored and shown; "Kick ↗" is still a link to their profile.
// (These user tokens are separate from the app tokens used for lookups.)

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

async function kickLogin() {
  const c = await getCreds();
  if (!c.kickId || !c.kickSecret) throw new Error("Add your Kick Client ID and Secret first.");

  // PKCE (required by Kick)
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = crypto.randomUUID();
  const redirect = chrome.identity.getRedirectURL();

  const authUrl =
    "https://id.kick.com/oauth/authorize?" +
    new URLSearchParams({
      response_type: "code",
      client_id: c.kickId,
      redirect_uri: redirect,
      scope: "user:read",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });

  const redirected = await chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  const params = new URL(redirected).searchParams;
  if (params.get("state") !== state) throw new Error("Login state mismatch.");
  const code = params.get("code");
  if (!code) throw new Error(params.get("error_description") || params.get("error") || "No authorization code returned.");

  const r = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: FORM,
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: c.kickId,
      client_secret: c.kickSecret,
      redirect_uri: redirect,
      code_verifier: verifier,
    }),
  });
  if (!r.ok) throw new Error(`Kick token exchange failed (${r.status}).`);
  const t = await r.json();

  // Who just logged in? (/users with no ids returns the token's owner.)
  let name = null, userId = null;
  try {
    const u = await fetch("https://api.kick.com/public/v1/users", {
      headers: { Authorization: `Bearer ${t.access_token}` },
    });
    if (u.ok) {
      const d = (await u.json()).data?.[0];
      name = d?.name ?? null;
      userId = d?.user_id ?? null;
    }
  } catch (e) { /* the name is cosmetic */ }

  await chrome.storage.local.set({
    kickUser: {
      accessToken: t.access_token,
      refreshToken: t.refresh_token || null,
      exp: Date.now() + (t.expires_in || 0) * 1000,
      scope: t.scope || "",
      userId,
      name,
    },
  });
  return { name };
}

// Log out = ask the provider to revoke the token (best effort) + forget it here.
async function kickLogout() {
  const { kickUser, kickId, kickSecret } = await chrome.storage.local.get(["kickUser", "kickId", "kickSecret"]);
  if (kickUser && kickId) {
    for (const [token, hint] of [[kickUser.accessToken, "access_token"], [kickUser.refreshToken, "refresh_token"]]) {
      if (!token) continue;
      try {
        await fetch("https://id.kick.com/oauth/revoke", {
          method: "POST",
          headers: FORM,
          body: new URLSearchParams({ token, token_type_hint: hint, client_id: kickId, client_secret: kickSecret || "" }),
        });
      } catch (e) { /* offline or rejected: we still forget it locally */ }
    }
  }
  await chrome.storage.local.remove("kickUser"); // keeps the app token used for lookups
  return { ok: true };
}

async function twitchLogout() {
  const { twitchUser, twitchId } = await chrome.storage.local.get(["twitchUser", "twitchId"]);
  if (twitchUser?.token && twitchId) {
    try {
      await fetch("https://id.twitch.tv/oauth2/revoke", {
        method: "POST",
        headers: FORM,
        body: new URLSearchParams({ client_id: twitchId, token: twitchUser.token }),
      });
    } catch (e) { /* still forget it locally */ }
  }
  // The follow list belongs to the logged-in account, so it goes too.
  await chrome.storage.local.remove(["twitchUser", "followsCache", "followCount"]);
  return { ok: true };
}

// ---------- Diagnostics support (Settings > Diagnostics) ----------

// Last few errors, newest first. Repeats of the same error within a minute are
// merged into one line with a count so a bad batch can't flood the list.
async function recordError(source, err) {
  try {
    const message = String(err?.message ?? err).slice(0, 300);
    const { errorLog = [] } = await chrome.storage.local.get("errorLog");
    const last = errorLog[0];
    if (last && last.source === source && last.message === message && Date.now() - last.at < 60_000) {
      last.at = Date.now();
      last.count = (last.count || 1) + 1;
    } else {
      errorLog.unshift({ at: Date.now(), source, message, count: 1 });
    }
    await chrome.storage.local.set({ errorLog: errorLog.slice(0, 5) });
  } catch (e) { /* diagnostics must never break the extension */ }
}

async function noteRateLimit(err) {
  try {
    const { rateLimit } = await chrome.storage.local.get("rateLimit");
    await chrome.storage.local.set({
      rateLimit: { lastAt: Date.now(), total: (rateLimit?.total || 0) + 1, retryAfterMs: err?.retryAfterMs || null },
    });
  } catch (e) { /* same */ }
}

// Everything here can be re-fetched. Logins, credentials and settings are kept.
const CACHE_KEYS = [
  "followsCache", "followCount", "scanState", "scanItems", "scanIndex", "scanLive", "scanTotal",
  "kickToken", "twitchToken", "errorLog", "rateLimit", "favState", "favCheck", "autoCheck", "kickIndex", "kickChatDetect", "twitchEmbedProbe", "kickPolicy", "twitchEmbedStart", "twitchChatFrame", "watcherSeen", "twitchEmbedTrail",
];

async function clearCache() {
  scanCancelled = true; // a running scan stops at its next step
  for (let i = 0; i < 150 && activeScan; i++) await sleep(100);
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("kc:") || CACHE_KEYS.includes(k));
  await chrome.storage.local.remove(keys);
  try { if (typeof caches !== "undefined") await caches.delete("kb-avatars-v1"); } catch (e) { /* nothing saved */ }
  scanCancelled = false;
  return { removed: keys.length };
}

// ---------- Favorites: hourly check + "went live" notifications ----------
// Up to 10 starred streamers (storage.favorites = list of Twitch logins). They
// are the one thing checked automatically: every hour, and right after you star
// someone. That is a single batched request for all of them (plus one full
// lookup for any whose Kick id isn't known yet).
//
// A notification fires on a *transition*: the previous hourly check saw them
// offline and this one sees them live. The first check after starring only
// records a baseline, so starring someone who is already live stays quiet.
// Hourly polling can't see a stream that starts and ends between two checks.

const FAV_ALARM = "kick-bridge-favs";
const FAV_RETRY_ALARM = "kick-bridge-favs-retry";
const MAX_FAVS = 10;
let favCheckRunning = false;

// ---------- How often things refresh by themselves (Settings > General > Automatic refresh) ----------
// Two independent settings, same drop-down choices. Favorites always refresh; followed streamers can also be off (0).
const REFRESH_CHOICES = [5, 10, 30, 60]; // minutes
const DEFAULT_REFRESH_MIN = 60;
const AUTO_ALARM = "kick-bridge-auto";
const AUTO_FAILED_COOLDOWN = 30 * 60 * 1000; // the automatic refresh doesn't retry a failed lookup for 30 minutes

function refreshChoice(v, { allowOff = false } = {}) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (allowOff && n === 0) return 0;
  return REFRESH_CHOICES.includes(n) ? n : DEFAULT_REFRESH_MIN;
}
const favoritesInterval = (v) => refreshChoice(v);
const followedInterval = (v) => refreshChoice(v, { allowOff: true });

// Keeps a repeating alarm in step with its setting: created when wanted, re-created only if the period changed.
async function syncAlarm(name, minutes) {
  const existing = await chrome.alarms.get(name);
  if (!minutes) { if (existing) await chrome.alarms.clear(name); return; }
  if (!existing || existing.periodInMinutes !== minutes) {
    chrome.alarms.create(name, { delayInMinutes: minutes, periodInMinutes: minutes });
  }
}

async function ensureFavAlarm() {
  const { favorites = [], favoritesMinutes } = await chrome.storage.local.get(["favorites", "favoritesMinutes"]);
  await syncAlarm(FAV_ALARM, favorites.length ? favoritesInterval(favoritesMinutes) : 0);
}

async function ensureAutoAlarm() {
  const { autoRefreshMinutes } = await chrome.storage.local.get("autoRefreshMinutes");
  await syncAlarm(AUTO_ALARM, followedInterval(autoRefreshMinutes));
}

async function checkFavorites(opts = {}) {
  if (favCheckRunning) return { skipped: true };
  favCheckRunning = true;
  try {
    const c = await getCreds();
    if (!c.kickId || !c.kickSecret) return { error: "NO_CREDENTIALS" };

    const s = await chrome.storage.local.get(["favorites", "notifyFavorites", "favState", "followsCache", "kickOverrides"]);
    const overrides = s.kickOverrides || {};
    const favs = (s.favorites || []).slice(0, MAX_FAVS);
    if (!favs.length) return { checked: 0, wentLive: 0 };
    const list = s.followsCache?.list || [];
    const names = new Map(list.map((f) => [f.login, f.name]));
    const twInfo = new Map(list.map((f) => [f.login, { bio: f.bio, img: f.img, type: f.type }]));
    const prevState = s.favState || {};

    // 1) We need each favorite's Kick user id. Look up any we don't have yet.
    const stored = await chrome.storage.local.get(favs.map((l) => `kc:${l}`));
    const entries = [];
    for (const login of favs) {
      let v = stored[`kc:${login}`]?.value;
      if (!v?.kickSlug || !v.kickUserId) v = await lookupLite(login, twInfo.get(login) || {}, true);
      const t = effectiveTier(v, overrides[login]);
      if (v?.kickSlug && v.kickUserId && t !== "suspected" && t !== "none") entries.push({ login, userId: v.kickUserId });
    }

    // 2) One batched request for everyone's live status (also refreshes the shared cache).
    let results = {}, liveInfo = {};
    if (entries.length) ({ results, liveInfo } = await refreshLive(entries));

    // 3) Compare with the previous hourly check.
    const now = Date.now();
    const nextState = {};
    const wentLive = [];
    for (const login of favs) {
      const value = results[login];
      if (!value) { // not on Kick / couldn't tell: keep whatever we knew
        if (prevState[login]) nextState[login] = prevState[login];
        continue;
      }
      const isLive = Boolean(value.isLive);
      nextState[login] = { live: isLive, at: now };
      if (isLive && prevState[login]?.live === false) {
        wentLive.push({
          slug: value.kickSlug,
          name: names.get(login) || login,
          info: liveInfo[String(value.kickUserId)],
        });
      }
    }
    await chrome.storage.local.set({ favState: nextState, favCheck: { lastAt: now, error: null } });
    if (s.notifyFavorites) for (const w of wentLive) await notifyLive(w);
    return { checked: favs.length, wentLive: wentLive.length };
  } catch (e) {
    const msg = String(e?.message || e).slice(0, 200);
    if (isRateLimit(e)) await noteRateLimit(e);
    else await recordError("Favorites check", e);
    await chrome.storage.local.set({ favCheck: { lastAt: Date.now(), error: msg } });
    if (!opts.retry) chrome.alarms.create(FAV_RETRY_ALARM, { delayInMinutes: 5 }); // one retry, not a loop
    return { error: msg };
  } finally {
    favCheckRunning = false;
  }
}

async function notifyLive({ slug, name, info }) {
  const message = [info?.title, info?.category].filter(Boolean).join(" · ") || "Click to open their channel";
  chrome.notifications.create(`fav:${slug}:${Date.now()}`, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: `${name} is live on Kick`,
    message,
  });
}

chrome.notifications.onClicked.addListener((id) => {
  const m = /^fav:([^:]+):\d+$/.exec(id);
  if (!m) return;
  chrome.tabs.create({ url: `https://kick.com/${encodeURIComponent(m[1])}` });
  chrome.notifications.clear(id);
});

async function testNotification() {
  const level = await new Promise((res) => chrome.notifications.getPermissionLevel(res));
  if (level === "denied") {
    throw new Error("Notifications are blocked for Chrome. Allow them in your system's notification settings.");
  }
  chrome.notifications.create(`test:${Date.now()}`, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: "Twitch → Kick Bridge",
    message: "Notifications are working. You'll see one like this when a favorite goes live.",
  });
  return { ok: true };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FAV_ALARM) checkFavorites();
  else if (alarm.name === FAV_RETRY_ALARM) checkFavorites({ retry: true });
  else if (alarm.name === AUTO_ALARM) autoRefresh();
});

// Starring someone: keep the alarm in sync and take their baseline right away.
let favTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.favorites) return;
  clearTimeout(favTimer);
  favTimer = setTimeout(async () => {
    await ensureFavAlarm();
    const { favorites = [], favState = {} } = await chrome.storage.local.get(["favorites", "favState"]);
    if (favorites.some((l) => !favState[l])) checkFavorites();
  }, 2000);
});
// Changing a drop-down re-times its alarm straight away.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.favoritesMinutes) ensureFavAlarm();
  if (changes.autoRefreshMinutes) ensureAutoAlarm();
});
chrome.runtime.onStartup.addListener(ensureFavAlarm);
chrome.runtime.onInstalled.addListener(ensureFavAlarm);
chrome.runtime.onStartup.addListener(ensureAutoAlarm);
chrome.runtime.onInstalled.addListener(ensureAutoAlarm);
ensureFavAlarm(); // and whenever the worker wakes up
ensureAutoAlarm();

// ---------- Automatic refresh of your followed streamers ----------
// What pressing ↻ does, on a timer: look for new follows (while the Twitch login is valid), then refresh live
// status for everyone on Kick and queue anything that was never checked. It never runs on top of a check that is
// already going. (The popup's own copies of the follow-list code and the plan are tested to match these.)

async function probeFollowCountBg(clientId, user) {
  const url = new URL("https://api.twitch.tv/helix/channels/followed");
  url.searchParams.set("user_id", user.userId);
  url.searchParams.set("first", "1");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${user.token}`, "Client-Id": clientId } });
  if (!r.ok) throw Object.assign(new Error(`Twitch API error ${r.status}`), { code: r.status });
  const j = await r.json();
  return typeof j.total === "number" ? j.total : null;
}

async function fetchFollowsBg(clientId, user) {
  const headers = { Authorization: `Bearer ${user.token}`, "Client-Id": clientId };
  const fail = (r) => Object.assign(new Error(`Twitch API error ${r.status}`), { code: r.status });
  const ids = [];
  let after = null;
  let total = null;
  do {
    const url = new URL("https://api.twitch.tv/helix/channels/followed");
    url.searchParams.set("user_id", user.userId);
    url.searchParams.set("first", "100");
    if (after) url.searchParams.set("after", after);
    const r = await fetch(url, { headers });
    if (!r.ok) throw fail(r);
    const j = await r.json();
    if (total === null && typeof j.total === "number") total = j.total;
    for (const d of j.data) ids.push(d.broadcaster_id);
    after = j.pagination?.cursor || null;
  } while (after);

  const list = [];
  for (let i = 0; i < ids.length; i += 100) {
    const url = new URL("https://api.twitch.tv/helix/users");
    for (const id of ids.slice(i, i + 100)) url.searchParams.append("id", id);
    const r = await fetch(url, { headers });
    if (!r.ok) throw fail(r);
    for (const u of (await r.json()).data) {
      list.push({ login: u.login, name: u.display_name, bio: u.description || "", img: u.profile_image_url, type: u.broadcaster_type || "" });
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  await chrome.storage.local.set({
    followsCache: { at: Date.now(), userId: user.userId, list },
    followCount: typeof total === "number" ? total : ids.length, // saved with the list, so they can't disagree
  });
  return list;
}

// Same rules as the popup's manual ↻ (planFor "manual"), except a failed lookup waits 30 minutes before a retry,
// so a refresh every few minutes can't keep hammering a channel that errors.
function planAutoRefresh(list, stored, now) {
  const full = [], live = [];
  for (const f of list) {
    const e = stored[`kc:${f.login}`];
    if (!e) { full.push({ login: f.login, force: false }); continue; }
    const v = e.value || {};
    if (v.failed) { if (now - e.at > AUTO_FAILED_COOLDOWN) full.push({ login: f.login, force: true }); continue; }
    if (!v.kickSlug) { if (now - e.at > MISS_TTL) full.push({ login: f.login, force: true }); continue; }
    if (!v.kickUserId || !v.profileTriedAt) { full.push({ login: f.login, force: true }); continue; }
    live.push({ login: f.login, userId: v.kickUserId });
  }
  // streamers whose Twitch bio mentions kick.com are certain hits: first in line (same as the popup)
  const bio = new Map(list.map((f) => [f.login, f.bio || ""]));
  const mentions = (x) => (/kick\.com/i.test(bio.get(x.login) || "") ? 0 : 1);
  full.sort((a, b) => mentions(a) - mentions(b));
  return { full, live };
}

let autoRefreshRunning = false;

async function autoRefresh() {
  if (autoRefreshRunning || activeScan) return { skipped: "busy" };
  autoRefreshRunning = true;
  const note = { ran: false, lastAt: Date.now(), error: null, followsChanged: false, queued: 0 };
  try {
    const c = await getCreds();
    if (!c.kickId || !c.kickSecret) return { skipped: "no Kick credentials" };
    const s = await chrome.storage.local.get(["followsCache", "followCount", "twitchId", "twitchUser"]);
    if (!s.followsCache?.list) return { skipped: "nothing loaded yet" }; // the first load happens when you open the popup
    note.ran = true;
    let list = s.followsCache.list;

    // 1) did you follow or unfollow anyone? (needs a valid Twitch login; otherwise the saved list is used)
    const user = s.twitchUser;
    if (s.twitchId && user && user.exp > Date.now() + 60_000 && user.userId === s.followsCache.userId) {
      try {
        const before = typeof s.followCount === "number" ? s.followCount : null;
        const total = before === null ? null : await probeFollowCountBg(s.twitchId, user);
        if (before === null || total === null || total !== before) {
          list = await fetchFollowsBg(s.twitchId, user);
          note.followsChanged = true;
        }
      } catch (e) {
        note.error = String(e.message || e).slice(0, 200);
        if (e.code === 401) await chrome.storage.local.set({ twitchUser: { ...user, exp: 0 } }); // rejected: the popup will ask you to reconnect
        else await recordError("Auto refresh (follows)", e);
      }
    }

    // 2) refresh live status + queue the unchecked
    const stored = await chrome.storage.local.get(list.map((f) => `kc:${f.login}`));
    const { full, live } = planAutoRefresh(list, stored, Date.now());
    note.queued = full.length + live.length;
    if (note.queued) await startScan({ full, live });
    return { checked: list.length, queued: note.queued, followsChanged: note.followsChanged };
  } catch (e) {
    note.error = String(e.message || e).slice(0, 200);
    if (isRateLimit(e)) await noteRateLimit(e);
    else await recordError("Auto refresh", e);
    return { error: note.error };
  } finally {
    autoRefreshRunning = false;
    if (note.ran) await chrome.storage.local.set({ autoCheck: note });
  }
}

// ---------- Your corrections ("not them" / "it's them") ----------
// storage.kickOverrides = { login: "yes" | "not" }. They survive Clear cache: they're
// your decisions, not cached data. Marking someone "not them" also un-stars them.
// Look one streamer up again right now (after their Kick name changed).
async function recheckNow(login) {
  try {
    const { followsCache } = await chrome.storage.local.get("followsCache");
    const f = (followsCache?.list || []).find((x) => x.login === login);
    return await lookupLite(login, f && { bio: f.bio, img: f.img, type: f.type }, true);
  } catch (e) {
    return null; // rate-limited or offline: the next check will pick it up
  }
}

// "Their Kick username is really <slug>". Also counts as "it's them" for that channel.
async function setAlias(loginRaw, slugRaw) {
  const login = normalizeTwitchLogin(loginRaw);
  if (!login) return { ok: false, error: "That isn't a valid Twitch username." };
  const slug = normalizeKickName(slugRaw);
  if (!slug) return { ok: false, error: "That doesn't look like a Kick username (letters, numbers and hyphens)." };
  const s = await chrome.storage.local.get(["kickAliases", "kickOverrides", "kickOverrideTimes"]);
  const aliases = s.kickAliases || {};
  if (!own(aliases, login) && Object.keys(aliases).length >= MAX_ALIASES) return { ok: false, error: `You can set up to ${MAX_ALIASES} usernames.` };
  aliases[login] = { slug, at: Date.now() };
  const kickOverrides = s.kickOverrides || {}, kickOverrideTimes = s.kickOverrideTimes || {};
  kickOverrides[login] = "yes";
  delete kickOverrideTimes[login]; // a name you typed is settled: no Undo window here (Settings > Usernames has Remove)
  cache.delete(login);
  await chrome.storage.local.set({ kickAliases: aliases, kickOverrides, kickOverrideTimes });
  const v = await recheckNow(login); // the answer for the OLD name is ignored (aliasChecked), so this fetches the new one
  return { ok: true, login, slug, found: v ? Boolean(v.kickSlug) : null, live: Boolean(v && v.isLive) };
}
async function removeAlias(loginRaw) {
  const login = normalizeTwitchLogin(loginRaw);
  if (!login) return { ok: false, error: "That isn't a valid Twitch username." };
  const { kickAliases = {}, kickOverrides = {}, kickOverrideTimes = {} } = await chrome.storage.local.get(["kickAliases", "kickOverrides", "kickOverrideTimes"]);
  if (!own(kickAliases, login)) return { ok: true, removed: false };
  delete kickAliases[login];
  delete kickOverrides[login]; // the "it's them" that came with the name goes too: back to the automatic result
  delete kickOverrideTimes[login];
  cache.delete(login);
  await chrome.storage.local.set({ kickAliases, kickOverrides, kickOverrideTimes });
  await recheckNow(login);
  return { ok: true, removed: true };
}

async function setOverride(login, verdict) {
  login = String(login || "").toLowerCase();
  if (login === "__proto__") return { ok: false };
  const { kickOverrides = {}, kickOverrideTimes = {}, favorites = [], kickAliases = {} } =
    await chrome.storage.local.get(["kickOverrides", "kickOverrideTimes", "favorites", "kickAliases"]);
  if (verdict === "yes" || verdict === "not") kickOverrides[login] = verdict;
  else delete kickOverrides[login];
  // "It's them" gets a short Undo window; the time is what the popup/page use to retire the Undo link.
  if (verdict === "yes") kickOverrideTimes[login] = Date.now();
  else delete kickOverrideTimes[login];
  for (const l of Object.keys(kickOverrideTimes)) if (kickOverrides[l] !== "yes") delete kickOverrideTimes[l];
  const update = { kickOverrides, kickOverrideTimes };
  if (verdict === "not" && favorites.includes(login)) update.favorites = favorites.filter((l) => l !== login);
  // A Kick name you set says "this IS their channel", so "not them" or undo takes it back too.
  const hadAlias = verdict !== "yes" && own(kickAliases, login);
  if (hadAlias) { delete kickAliases[login]; update.kickAliases = kickAliases; cache.delete(login); }
  await chrome.storage.local.set(update);
  if (hadAlias && verdict === null) await recheckNow(login); // undo: look the automatic name up again
  return { ok: true };
}

// Restore a backup made by Settings > Backup > Export. Three parts, all optional in the file:
//   corrections  merged into yours; the file wins for the same streamer
//   favorites    REPLACE your current list (it's a restore, and the cap of 10 still applies)
//   settings     only the known display/speed/notification settings, each type- and range-checked
// Never touched: API keys and secrets, logins, caches. The file is untrusted input, so it is
// validated strictly (app + version, sane logins, known setting names and values).
// With { dryRun: true } nothing is written: you get the same counts, to preview before restoring.
const LOGIN_RE = /^[a-z0-9_]{1,25}$/;
const MAX_IMPORT = 5000;
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key); // `in` would also match "constructor", "toString"...
const BACKUP_SETTINGS = {
  minimal: { type: "bool" }, showBadge: { type: "bool" }, notifyFavorites: { type: "bool" }, liveOnly: { type: "bool" }, showTwitchChat: { type: "bool" },
  twitchChatStyle: { type: "enum", values: ["builtin", "official"] }, // the extension's own chat, or Twitch's real chat page
  rateBatch: { type: "int", min: 10, max: 1000 }, rateMinutes: { type: "int", min: 1, max: 60 },
  themeFollowSystem: { type: "bool" }, theme: { type: "enum", values: ["light", "dark"] },
  favoritesMinutes: { type: "enum", values: [5, 10, 30, 60] },
  autoRefreshMinutes: { type: "enum", values: [0, 5, 10, 30, 60] }, // 0 = off
};
const validLogin = (login) => LOGIN_RE.test(login) && login !== "__proto__"; // "__proto__" can't be stored as a key

async function importBackup(data, { dryRun = false } = {}) {
  const notOurs = "This file isn't a Twitch → Kick Bridge export.";
  if (!data || typeof data !== "object" || data.app !== "twitch-kick-bridge") throw new Error(notOurs);
  const version = Number(data.version);
  if (!(version >= 1)) throw new Error(notOurs);
  if (version > 2) throw new Error("This export was made by a newer version of the extension.");

  const src = data.overrides;
  const hasCorrections = src !== undefined;
  if (version === 1 || hasCorrections) {
    if (!src || typeof src !== "object" || Array.isArray(src)) throw new Error("This export has no corrections in it.");
  } else if (data.favorites === undefined && data.settings === undefined && data.aliases === undefined) {
    throw new Error("This backup has nothing in it.");
  }
  const entries = hasCorrections ? Object.entries(src) : [];
  if (entries.length > MAX_IMPORT) throw new Error(`Too many entries (the limit is ${MAX_IMPORT}).`);

  const out = {
    added: 0, updated: 0, unchanged: 0, skipped: 0,         // corrections
    aliasesRestored: null, aliasesAdded: 0, aliasesUpdated: 0, aliasesUnchanged: 0, aliasesSkipped: 0, // usernames you set (null = not in the file)
    favoritesRestored: null, favoritesSkipped: 0,           // null = not in the file
    settingsRestored: null, settingsSkipped: 0,
    warnings: [],
  };

  // ---- corrections
  const clean = {};
  for (const [raw, verdict] of entries) {
    const login = String(raw).trim().toLowerCase();
    if (validLogin(login) && (verdict === "yes" || verdict === "not")) clean[login] = verdict;
    else out.skipped++;
  }
  const { kickOverrides = {}, kickOverrideTimes = {}, favorites = [] } =
    await chrome.storage.local.get(["kickOverrides", "kickOverrideTimes", "favorites"]);
  for (const [login, verdict] of Object.entries(clean)) {
    if (!own(kickOverrides, login)) out.added++;
    else if (kickOverrides[login] !== verdict) out.updated++;
    else out.unchanged++;
    kickOverrides[login] = verdict;
    delete kickOverrideTimes[login]; // imported confirmations are settled: no Undo window
  }
  const update = {};
  if (hasCorrections) {
    update.kickOverrides = kickOverrides;
    update.kickOverrideTimes = kickOverrideTimes;
  }

  // ---- Kick usernames you set (merged: a name in the file replaces yours for that streamer)
  const staleKeys = [];
  if (data.aliases !== undefined) {
    if (!data.aliases || typeof data.aliases !== "object" || Array.isArray(data.aliases)) {
      out.warnings.push("The usernames in this file aren't valid, so they were ignored.");
    } else {
      const aEntries = Object.entries(data.aliases);
      if (aEntries.length > MAX_ALIASES) throw new Error(`Too many usernames (the limit is ${MAX_ALIASES}).`);
      const { kickAliases = {} } = await chrome.storage.local.get("kickAliases");
      let n = 0;
      for (const [raw, slugRaw] of aEntries) {
        const login = String(raw).trim().toLowerCase();
        const slug = typeof slugRaw === "string" ? normalizeKickName(slugRaw) : "";
        if (!validLogin(login) || !slug || (!own(kickAliases, login) && Object.keys(kickAliases).length >= MAX_ALIASES)) { out.aliasesSkipped++; continue; }
        if (!own(kickAliases, login)) out.aliasesAdded++;
        else if (kickAliases[login].slug !== slug) out.aliasesUpdated++;
        else out.aliasesUnchanged++;
        kickAliases[login] = { slug, at: Date.now() };
        kickOverrides[login] = "yes"; // a name you set is "it's them"
        delete kickOverrideTimes[login];
        staleKeys.push(`kc:${login}`);
        n++;
      }
      out.aliasesRestored = n;
      update.kickAliases = kickAliases;
      update.kickOverrides = kickOverrides;
      update.kickOverrideTimes = kickOverrideTimes;
    }
  }

  // ---- favorites (replace), never including anyone you've said isn't them
  let nextFavorites = favorites.filter((l) => !(own(kickOverrides, l) && kickOverrides[l] === "not" && clean[l] === "not"));
  if (data.favorites !== undefined) {
    if (!Array.isArray(data.favorites)) {
      out.warnings.push("The favorites in this file aren't a list, so they were ignored.");
    } else {
      const list = [];
      for (const raw of data.favorites) {
        const login = String(raw).trim().toLowerCase();
        if (!validLogin(login) || list.includes(login) || (own(kickOverrides, login) && kickOverrides[login] === "not") || list.length >= MAX_FAVS) out.favoritesSkipped++;
        else list.push(login);
      }
      nextFavorites = list;
      out.favoritesRestored = list.length;
    }
  }
  if (hasCorrections || out.favoritesRestored !== null) update.favorites = nextFavorites;

  // ---- settings (whitelist, typed and range-checked)
  if (data.settings !== undefined) {
    if (!data.settings || typeof data.settings !== "object" || Array.isArray(data.settings)) {
      out.warnings.push("The settings in this file aren't valid, so they were ignored.");
    } else {
      let applied = 0;
      for (const [key, value] of Object.entries(data.settings)) {
        const rule = own(BACKUP_SETTINGS, key) ? BACKUP_SETTINGS[key] : null;
        const ok = rule && (rule.type === "bool"
          ? typeof value === "boolean"
          : rule.type === "enum"
            ? rule.values.includes(value)
            : Number.isInteger(value) && value >= rule.min && value <= rule.max);
        if (ok) { update[key] = value; applied++; } else out.settingsSkipped++;
      }
      out.settingsRestored = applied;
    }
  }

  if (!dryRun) {
    await chrome.storage.local.set(update);
    if (staleKeys.length) await chrome.storage.local.remove(staleKeys); // their old answers were for the old guess
    for (const k of staleKeys) cache.delete(k.slice(3));
  }
  return out;
}

// ---------- Kick channel -> Twitch streamer (for "Show Twitch Chat" on Kick pages) ----------
// Matches are saved the other way round (Twitch login -> Kick channel), but a Kick page only knows its own
// channel name. So keep a small index, Kick slug -> { l: Twitch login, n: display name, t: confidence }, for the
// content script on kick.com to read in one go (instead of every saved lookup). Possible impersonators and
// matches you marked "not them" are left out, so they never get a Twitch chat tab.
async function rebuildKickIndex() {
  try {
    const { followsCache, kickOverrides = {} } = await chrome.storage.local.get(["followsCache", "kickOverrides"]);
    const list = followsCache?.list || [];
    const stored = await chrome.storage.local.get(list.map((f) => `kc:${f.login}`));
    const index = {};
    for (const f of list) {
      const v = stored[`kc:${f.login}`]?.value;
      if (!v?.kickSlug) continue;
      const t = effectiveTier(v, kickOverrides[f.login]);
      if (t === "suspected" || t === "none") continue;
      index[String(v.kickSlug).toLowerCase()] = { l: f.login, n: f.name || f.login, t };
    }
    await chrome.storage.local.set({ kickIndex: index });
  } catch (e) {
    console.debug("[Kick Bridge] index rebuild failed", e);
  }
}

// A check writes many entries: rebuild once things go quiet.
let kickIndexTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!Object.keys(changes).some((k) => k.startsWith("kc:") || k === "followsCache" || k === "kickOverrides")) return;
  clearTimeout(kickIndexTimer);
  kickIndexTimer = setTimeout(rebuildKickIndex, 2000);
});

// Existing installs already have saved matches: build the index once if it's missing.
(async () => {
  const s = await chrome.storage.local.get(["kickIndex", "followsCache"]);
  if (!s.kickIndex && s.followsCache?.list?.length) rebuildKickIndex();
})();

// ---------- Twitch chat in its own window ("Pop out" on a Kick page) ----------
async function openChatWindow(login, style) {
  const l = String(login || "").toLowerCase();
  if (!LOGIN_RE.test(l) || l === "__proto__") throw new Error("Not a valid Twitch channel name.");
  // Twitch's own style opens Twitch's own pop-out chat: it's a normal twitch.tv page, so it's signed in with your twitch.tv login
  const url = style === "official"
    ? `https://www.twitch.tv/popout/${encodeURIComponent(l)}/chat?popout=`
    : chrome.runtime.getURL(`twitch-chat.html?channel=${encodeURIComponent(l)}&view=popup`);
  await chrome.windows.create({ url, type: "popup", width: 420, height: 720 });
  return { ok: true };
}

// ---------- Twitch's own chat on Kick: how did Twitch answer the frame? ----------
// A blank chat has several possible causes: Twitch refusing to be framed, an ad/privacy blocker, the browser's own rules. Chrome lets an
// extension WATCH (never change) the answer to a request. Only the chat frame itself is watched (www.twitch.tv/embed/<channel>/chat, a
// sub-frame request), so a refusal can be named: shown in Settings > Diagnostics, and explained in the panel instead of leaving it blank.
function ancestorAllows(tokens, host) {
  for (const raw of tokens) {
    const low = String(raw).toLowerCase();
    if (low === "https:") return true; // a bare scheme allows any https site
    const t = low.replace(/^[a-z]+:\/\//, "").replace(/[:/].*$/, "");
    if (t === "*" || t === host) return true;
    if (t.startsWith("*.") && host.endsWith(t.slice(1))) return true;
  }
  return false;
}
const headerValues = (headers, name) => (headers || []).filter((h) => String(h.name).toLowerCase() === name).map((h) => String(h.value || ""));

// Twitch's answer (status + headers) -> a verdict. `parent` is the site the chat is being shown on (kick.com).
function analyzeEmbedResponse({ status, headers, parent, kickPolicy }) {
  if (status >= 300 && status < 400) return { verdict: "redirect" }; // not the final answer
  if (status >= 400) return { verdict: "http-error", status };
  if (/\b(DENY|SAMEORIGIN)\b/.test(headerValues(headers, "x-frame-options").join(",").toUpperCase())) return { verdict: "refused-xfo", status };
  for (const csp of headerValues(headers, "content-security-policy")) {
    const m = /(?:^|;)\s*frame-ancestors\s+([^;]*)/i.exec(csp);
    if (!m) continue;
    const tokens = m[1].trim().split(/\s+/).filter(Boolean);
    if (!ancestorAllows(tokens, String(parent || "").toLowerCase())) return { verdict: "refused-ancestors", status, ancestors: tokens.join(" ").slice(0, 200) };
  }
  // Kick's page can tell Chrome to refuse any frame that doesn't opt in (Cross-Origin-Embedder-Policy). Twitch's doesn't, so Chrome
  // replaces it with an error page, yet Twitch's own answer looks perfectly fine. Unless the fix below is active, that is the cause.
  const twitchCoep = (headerValues(headers, "cross-origin-embedder-policy")[0] || "").trim().toLowerCase();
  if (kickPolicy && kickPolicy.coep && kickPolicy.fix !== "installed" && !/^(require-corp|credentialless)/.test(twitchCoep)) return { verdict: "blocked-by-coep", status, kickCoep: kickPolicy.coep };
  return { verdict: "ok", status };
}
// The request never got an answer.
function analyzeEmbedError(error) {
  const e = String(error || "");
  if (/ERR_ABORTED/.test(e)) return { verdict: "aborted" }; // replaced by another load: not a failure
  if (/ERR_BLOCKED_BY_CLIENT/.test(e)) return { verdict: "blocked-by-extension", error: e };
  if (/ERR_BLOCKED_BY_RESPONSE|ERR_BLOCKED_BY_CSP/.test(e)) return { verdict: "blocked-by-response", error: e };
  if (/ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION|ERR_NETWORK|ERR_TIMED_OUT/.test(e)) return { verdict: "offline", error: e };
  return { verdict: "failed", error: e };
}
// The facts of Twitch's answer, kept so a refusal can be traced to its real cause instead of guessed at.
function embedSeen(status, headers) {
  const first = (n) => headerValues(headers, n)[0] || "";
  const ancestors = headerValues(headers, "content-security-policy").map((c) => /(?:^|;)\s*frame-ancestors\s+([^;]*)/i.exec(c)).filter(Boolean).map((m) => m[1].trim());
  return { status, xfo: headerValues(headers, "x-frame-options").join(", ").slice(0, 60), frameAncestors: ancestors.join(" | ").slice(0, 200), coep: first("cross-origin-embedder-policy").slice(0, 60),
    corp: first("cross-origin-resource-policy").slice(0, 60), coop: first("cross-origin-opener-policy").slice(0, 60), type: first("content-type").split(";")[0].slice(0, 40), location: first("location").slice(0, 120) };
}
// The request STARTING, apart from how it ends: tells "Chrome never sent it" from "sent it, nothing came back".
async function noteEmbedStart(d) {
  let u;
  try { u = new URL(d.url); } catch (e) { return; }
  const m = /^\/embed\/([^/]+)\/chat$/.exec(u.pathname);
  if (!m) return;
  await chrome.storage.local.set({ twitchEmbedStart: { at: Date.now(), channel: decodeURIComponent(m[1]).toLowerCase(), type: d.type || "", frameId: d.frameId, parentFrameId: d.parentFrameId, tabId: d.tabId, initiator: d.initiator || "", method: d.method || "GET" } });
}
// A watcher that fails must say so, not stay silent.
function reportWatcherError(e) {
  console.debug("[Kick Bridge] watcher error", e);
  try { chrome.storage.local.set({ twitchEmbedProbe: { at: Date.now(), channel: "", parent: "", verdict: "watcher-error", error: String((e && e.message) || e).slice(0, 200) } }); } catch (e2) { /* nothing more to do */ }
}
// Proof the watcher is alive: the last time it saw a Kick page (at most one write every two minutes).
async function noteKickSeen() {
  const { watcherSeen } = await chrome.storage.local.get("watcherSeen");
  if (!watcherSeen || Date.now() - watcherSeen.kickAt > 120_000) await chrome.storage.local.set({ watcherSeen: { kickAt: Date.now() } });
}
// The whole story of ONE chat frame request. It can be redirected (by Twitch, or by another extension), answered, aborted or fail, and
// a redirect can lead anywhere on twitch.tv: a request keeps the same requestId through all of it, so we follow that, not the address.
// (An earlier version ignored redirects and aborts as "not results", which made them look like "nothing came back".)
const trails = new Map(); // requestId -> { at, requestId, channel, parent, hops: [...] }
const FRAME_FILTER = { urls: ["https://www.twitch.tv/*"], types: ["sub_frame"] };
const clip = (s, n = 140) => String(s || "").slice(0, n);
const shortUrl = (u) => clip(String(u || "").replace(/^https:\/\/www\.twitch\.tv/, ""));
const chatChannelOf = (url) => { try { const m = /^\/embed\/([^/]+)\/chat$/.exec(new URL(url).pathname); return m ? decodeURIComponent(m[1]).toLowerCase() : null; } catch (e) { return null; } };
let trailTimer = null;
function saveTrail(t) {
  clearTimeout(trailTimer);
  trailTimer = setTimeout(() => { try { chrome.storage.local.set({ twitchEmbedTrail: t }); } catch (e) { /* the worker is going away */ } }, 60);
}
function startTrail(d) {
  const channel = chatChannelOf(d.url);
  if (!channel) return null;
  let parent = "";
  try { parent = new URL(d.url).searchParams.get("parent") || ""; } catch (e) { /* none */ }
  const t = { at: Date.now(), requestId: d.requestId, channel, parent, hops: [{ ev: "request", url: shortUrl(new URL(d.url).pathname + new URL(d.url).search) }] };
  trails.set(d.requestId, t);
  if (trails.size > 20) trails.delete(trails.keys().next().value);
  saveTrail(t);
  return t;
}
function trailHop(d, hop) {
  const t = trails.get(d.requestId);
  if (!t) return null;
  if (t.hops.length < 12) t.hops.push(hop);
  saveTrail(t);
  return t;
}
async function recordEmbed(d, result, t) {
  if (result.verdict === "redirect" || result.verdict === "aborted") return; // not the end: they're in the trail
  const channel = t ? t.channel : chatChannelOf(d.url);
  if (!channel) return;
  let parent = t ? t.parent : "";
  if (!t) { try { parent = new URL(d.url).searchParams.get("parent") || ""; } catch (e) { /* none */ } }
  const probe = { at: Date.now(), channel, parent, type: d.type || "", ...result };
  await chrome.storage.local.set({ twitchEmbedProbe: probe });
  if (d.tabId >= 0 && chrome.tabs && chrome.tabs.sendMessage) { // tell that Kick page, so its panel can say what happened
    try { chrome.tabs.sendMessage(d.tabId, { type: "TWITCH_EMBED_RESULT", channel: probe.channel, verdict: probe.verdict, status: probe.status || 0 }).catch(() => {}); } catch (e) { /* the page has gone */ }
  }
}
// ---------- Kick's own page policy, and the fix for it ----------
// Some Kick pages send "Cross-Origin-Embedder-Policy". Chrome then refuses to show ANY outside page in a frame unless that page opts in
// with two headers of its own. Twitch's chat doesn't, so Chrome shows an error page ("blocked") while Twitch itself answers normally.
// (Pop-out isn't affected: it is a normal window, not a frame on Kick's page.) The fix: on Kick pages that send it, and only for Twitch's
// chat frame on Kick pages, add the two opt-in headers to Twitch's response. Nothing else is touched.
const COEP_RULE_ID = 1;
const COEP_RULE = {
  id: COEP_RULE_ID, priority: 1,
  action: { type: "modifyHeaders", responseHeaders: [
    { header: "Cross-Origin-Embedder-Policy", operation: "set", value: "credentialless" },
    { header: "Cross-Origin-Resource-Policy", operation: "set", value: "cross-origin" },
  ] },
  condition: { urlFilter: "||www.twitch.tv/embed/", resourceTypes: ["sub_frame"], initiatorDomains: ["kick.com", "www.kick.com"] },
};
function analyzeKickPolicy(headers) {
  const coep = (headerValues(headers, "cross-origin-embedder-policy")[0] || "").trim().toLowerCase().split(";")[0];
  const csp = headerValues(headers, "content-security-policy");
  const directive = (name) => { for (const c of csp) { const m = new RegExp("(?:^|;)\\s*" + name + "\\s+([^;]*)", "i").exec(c); if (m) return m[1].trim(); } return null; };
  const frameSrc = [directive("frame-src"), directive("child-src"), directive("default-src")].find((v) => v !== null) ?? null;
  const first = (n) => (headerValues(headers, n)[0] || "").slice(0, 60);
  return { coep: /^(require-corp|credentialless)$/.test(coep) ? coep : "", coepRaw: first("cross-origin-embedder-policy"), coop: first("cross-origin-opener-policy"), corp: first("cross-origin-resource-policy"), referrer: first("referrer-policy"),
    frameSrc: frameSrc === null ? "" : frameSrc.slice(0, 200),
    twitchAllowed: frameSrc === null ? null : ancestorAllows(frameSrc.split(/\s+/).filter(Boolean), "www.twitch.tv") };
}
// Make the rule match what's wanted: installed only while Show Twitch Chat is on AND Kick sends that policy.
async function syncCoepFix() {
  if (!chrome.declarativeNetRequest) return;
  const { kickPolicy, showTwitchChat } = await chrome.storage.local.get(["kickPolicy", "showTwitchChat"]);
  const want = Boolean(showTwitchChat && kickPolicy && kickPolicy.coep);
  let ok = true;
  try {
    const has = (await chrome.declarativeNetRequest.getDynamicRules()).some((r) => r.id === COEP_RULE_ID);
    if (want && !has) {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [COEP_RULE_ID], addRules: [COEP_RULE] });
      tellKickPagesFixReady(); // a frame loaded a moment BEFORE the rule existed was blocked: load it again
    }
    if (!want && has) await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [COEP_RULE_ID] });
  } catch (e) { ok = false; console.debug("[Kick Bridge] couldn't adjust the chat frame rule", e); }
  if (!kickPolicy) return;
  const fix = !kickPolicy.coep ? "not-needed" : !showTwitchChat ? "off" : ok ? "installed" : "failed";
  if (kickPolicy.fix !== fix) await chrome.storage.local.set({ kickPolicy: { ...kickPolicy, fix } });
}
async function tellKickPagesFixReady() {
  try {
    if (!chrome.tabs || !chrome.tabs.query) return;
    for (const t of await chrome.tabs.query({ url: ["https://kick.com/*", "https://www.kick.com/*"] })) chrome.tabs.sendMessage(t.id, { type: "COEP_FIX_READY" }).catch(() => {});
  } catch (e) { /* no Kick tabs open */ }
}
async function recordKickPolicy(p) {
  const { kickPolicy: prev } = await chrome.storage.local.get("kickPolicy");
  const same = prev && prev.coep === p.coep && prev.frameSrc === p.frameSrc && prev.twitchAllowed === p.twitchAllowed && prev.host === p.host && prev.coepRaw === p.coepRaw && prev.coop === p.coop && prev.corp === p.corp && prev.referrer === p.referrer;
  if (!same || Date.now() - prev.at > 3_600_000) await chrome.storage.local.set({ kickPolicy: { ...p, at: Date.now(), fix: prev && prev.fix } });
  else await syncCoepFix();
}
chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && (changes.showTwitchChat || changes.kickPolicy)) syncCoepFix(); });
syncCoepFix(); // after a browser restart

if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
  const parentOf = (url) => { try { return new URL(url).searchParams.get("parent") || ""; } catch (e) { return ""; } };
  // Every request type for the chat address: if Chrome files the frame under another type we still see it start.
  const EMBED_FILTER = { urls: ["https://www.twitch.tv/embed/*"] };
  const guard = (fn) => (d) => { try { const r = fn(d); if (r && r.catch) r.catch(reportWatcherError); } catch (e) { reportWatcherError(e); } };
  // Only requests that belong to a chat frame we're following (or that are the chat address itself) are looked at; every other frame
  // request to www.twitch.tv is ignored without being recorded.
  // The chat address itself is read from the address; a later hop (after a redirect) is matched by its request id.
  const mine = (d) => (chatChannelOf(d.url) ? { channel: chatChannelOf(d.url), parent: parentOf(d.url), hops: null } : trails.get(d.requestId) || null);
  if (chrome.webRequest.onBeforeRequest) chrome.webRequest.onBeforeRequest.addListener(guard((d) => { startTrail(d); return noteEmbedStart(d); }), EMBED_FILTER);
  // Chrome reports a redirect twice: as an answer (HTTP 30x, with a Location) and as "redirected to". Keep it as ONE step either way round.
  const lastHop = (d) => { const t = trails.get(d.requestId); return t && t.hops[t.hops.length - 1]; };
  if (chrome.webRequest.onBeforeRedirect) chrome.webRequest.onBeforeRedirect.addListener(guard((d) => {
    const last = lastHop(d);
    if (last && last.ev === "response" && last.status === d.statusCode) trails.get(d.requestId).hops.pop(); // the answer we already noted is this redirect
    if (last && last.ev === "redirect" && last.status === d.statusCode && last.to === clip(d.redirectUrl)) return;
    trailHop(d, { ev: "redirect", status: d.statusCode, from: shortUrl(d.url), to: clip(d.redirectUrl), cache: Boolean(d.fromCache) });
  }), FRAME_FILTER, ["responseHeaders"]);
  chrome.webRequest.onHeadersReceived.addListener(guard(async (d) => {
    const t = mine(d);
    if (!t) return;
    const seen = embedSeen(d.statusCode, d.responseHeaders);
    const last = lastHop(d);
    const alreadyNoted = last && last.ev === "redirect" && last.status === d.statusCode; // the redirect event came first
    if (!alreadyNoted) trailHop(d, { ev: "response", url: shortUrl(d.url), status: d.statusCode, xfo: seen.xfo, frameAncestors: seen.frameAncestors, coep: seen.coep, corp: seen.corp, location: seen.location });
    const { kickPolicy } = await chrome.storage.local.get("kickPolicy");
    // The END of the road is judged wherever it ended up (after redirects, not only on /embed/), for the page the chat was asked for.
    await recordEmbed(d, { ...analyzeEmbedResponse({ status: d.statusCode, headers: d.responseHeaders, parent: t.parent, kickPolicy }), seen }, t);
  }), FRAME_FILTER, ["responseHeaders"]);
  chrome.webRequest.onErrorOccurred.addListener(guard((d) => {
    const t = mine(d);
    if (!t) return;
    trailHop(d, { ev: "error", error: clip(d.error, 80) });
    return recordEmbed(d, analyzeEmbedError(d.error), t);
  }), FRAME_FILTER);
  if (chrome.webRequest.onCompleted) chrome.webRequest.onCompleted.addListener(guard((d) => {
    trailHop(d, { ev: "done", status: d.statusCode, cache: Boolean(d.fromCache) });
  }), FRAME_FILTER);
  // Kick's own page (just its policy headers, nothing else about it)
  chrome.webRequest.onHeadersReceived.addListener(guard((d) => {
    let host = ""; try { host = new URL(d.url).hostname; } catch (e) { return; }
    noteKickSeen();
    return recordKickPolicy({ host, ...analyzeKickPolicy(d.responseHeaders) });
  }), { urls: ["https://kick.com/*", "https://www.kick.com/*"], types: ["main_frame"] }, ["responseHeaders"]);
}
