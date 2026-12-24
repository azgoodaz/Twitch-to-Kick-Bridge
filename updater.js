// Settings → General → "Check for updates".
// Looks at this project's GitHub releases only when you click. If a newer version exists, it can download it, check it, and write it into the folder
// this extension is loaded from (you pick that folder; Chrome asks permission to write to it), then reload itself. Nothing runs on its own.
(() => {
  // ==== updater-pure-start (no chrome.* or page access in here, so all of it can be tested)
  const REPO = "azgoodaz/Twitch-to-Kick-Bridge";
  const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
  const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
  // Asked for only when you press "Update now" (they're optional permissions): GitHub, and the servers GitHub hands release downloads to.
  const GITHUB_ORIGINS = ["https://github.com/*", "https://api.github.com/*", "https://objects.githubusercontent.com/*", "https://release-assets.githubusercontent.com/*", "https://codeload.github.com/*"];
  const MAX_ZIP = 25 * 1024 * 1024, MAX_FILE = 8 * 1024 * 1024, MAX_TOTAL = 30 * 1024 * 1024, MAX_FILES = 500;
  const KEEP_EXT = new Set(["js", "html", "css", "json", "png", "jpg", "jpeg", "svg", "ico", "md", "txt"]); // an extension needs nothing else
  const SKIP_DIRS = new Set(["dev-tests", "node_modules", ".git", ".github", "__MACOSX"]);
  const clip = (s, n = 80) => String(s == null ? "" : s).slice(0, n);

  // ---- versions: 1 to 4 numbers separated by dots, optionally with a leading "v" (Chrome's own rule for extension versions)
  function parseVersion(v) {
    const m = /^[vV]?(\d+(?:\.\d+){0,3})$/.exec(String(v == null ? "" : v).trim());
    if (!m) return null;
    const parts = m[1].split(".").map(Number);
    return parts.every((n) => n <= 65535) ? parts : null;
  }
  // -1 / 0 / 1, or null when either isn't a version
  function compareVersions(a, b) {
    const x = parseVersion(a), y = parseVersion(b);
    if (!x || !y) return null;
    for (let i = 0; i < 4; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
    return 0;
  }

  // ---- GitHub's answer -> what we need. Only addresses inside THIS project's repository are ever followed.
  function onRepo(u, host) {
    try {
      const x = new URL(u), p = x.pathname.toLowerCase(), r = REPO.toLowerCase();
      return x.protocol === "https:" && x.hostname === host && (p.startsWith(`/${r}/`) || p.startsWith(`/repos/${r}/`));
    } catch (e) { return false; }
  }
  function pickAsset(json) {
    const zips = (Array.isArray(json.assets) ? json.assets : []).filter((a) => a && typeof a.name === "string" && /\.zip$/i.test(a.name) && onRepo(a.browser_download_url, "github.com"));
    const best = zips.find((a) => /twitch.?kick.?bridge/i.test(a.name)) || zips[0];
    if (best) return { name: best.name, url: best.browser_download_url, size: Number(best.size) || 0 };
    if (onRepo(json.zipball_url, "api.github.com")) return { name: "source code", url: json.zipball_url, size: 0, source: true };
    return null;
  }
  function parseRelease(json) {
    if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "GitHub's answer wasn't what we expected." };
    const tag = String(json.tag_name || "");
    const v = parseVersion(tag);
    if (!v) return { error: `The latest release is called “${clip(tag, 40)}”, which isn't a version number (like 0.4.0), so it can't be compared.` };
    return { tag, version: v.join("."), page: onRepo(json.html_url, "github.com") ? json.html_url : RELEASES_PAGE, notes: String(json.body || "").trim().slice(0, 700), asset: pickAsset(json) };
  }

  // ---- reading a zip file (no library: a zip's table of contents is at its end)
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(bytes) { let c = 0xffffffff; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  const concat = (chunks, total) => { const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };
  async function inflateRaw(bytes, limit) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) { reader.cancel().catch(() => {}); throw Object.assign(new Error("A file in the download is bigger than it says it is."), { tooBig: true }); }
      chunks.push(value);
    }
    return concat(chunks, total);
  }
  async function readZip(bytes) {
    const bad = (m) => new Error(`The download isn't a usable zip file (${m}).`);
    if (!(bytes instanceof Uint8Array) || bytes.length < 22) throw bad("too small");
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad("no table of contents");
    const count = v.getUint16(eocd + 10, true), cdSize = v.getUint32(eocd + 12, true), cdOff = v.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOff === 0xffffffff) throw bad("zip64 isn't supported");
    if (count > MAX_FILES) throw new Error(`The download has too many files (more than ${MAX_FILES}).`);
    if (cdOff + cdSize > bytes.length) throw bad("damaged");
    // pass 1: read the whole table of contents and enforce every limit BEFORE unpacking anything
    const metas = [];
    let pos = cdOff, total = 0;
    for (let n = 0; n < count; n++) {
      if (pos + 46 > bytes.length || v.getUint32(pos, true) !== 0x02014b50) throw bad("damaged table of contents");
      const flags = v.getUint16(pos + 8, true), method = v.getUint16(pos + 10, true), crc = v.getUint32(pos + 16, true), csize = v.getUint32(pos + 20, true), usize = v.getUint32(pos + 24, true);
      const nameLen = v.getUint16(pos + 28, true), extraLen = v.getUint16(pos + 30, true), commentLen = v.getUint16(pos + 32, true), local = v.getUint32(pos + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith("/")) continue; // a folder
      if (flags & 1) throw bad("it's password-protected");
      if (usize > MAX_FILE) throw new Error(`A file in the download is too big (${clip(name, 40)}).`);
      total += usize;
      if (total > MAX_TOTAL) throw new Error("The download is far bigger than this extension should be.");
      metas.push({ name, method, crc, csize, usize, local });
    }
    // pass 2: unpack and check each file
    const entries = [];
    for (const m of metas) {
      if (m.local + 30 > bytes.length || v.getUint32(m.local, true) !== 0x04034b50) throw bad("damaged");
      const start = m.local + 30 + v.getUint16(m.local + 26, true) + v.getUint16(m.local + 28, true);
      if (start + m.csize > bytes.length) throw bad("cut short");
      const raw = bytes.subarray(start, start + m.csize);
      let data;
      if (m.method === 0) data = raw.slice();
      else if (m.method === 8) { try { data = await inflateRaw(raw, m.usize); } catch (e) { throw e && e.tooBig ? e : bad(`${clip(m.name, 40)} is damaged`); } } // (the browser's own error for a corrupt file is cryptic)
      else throw bad(`unsupported compression (${m.method})`);
      if (data.length !== m.usize || crc32(data) !== m.crc) throw bad(`${clip(m.name, 40)} is damaged`);
      entries.push({ name: m.name, data });
    }
    return entries;
  }
  function safePath(p) {
    if (typeof p !== "string" || !p || p.length > 200) return false;
    if (/[\\\0]/.test(p) || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
    return p.split("/").every((seg) => seg && seg !== "." && seg !== "..");
  }
  // The folder in the zip that holds manifest.json (the shallowest one), and the extension's files under it. Anything unsafe or not an
  // extension file (scripts for other systems, tests, version-control folders) is left out; the count of those is reported.
  function findRoot(entries) {
    const manifests = entries.filter((e) => safePath(e.name) && (e.name === "manifest.json" || e.name.endsWith("/manifest.json")));
    if (!manifests.length) throw new Error("The download has no manifest.json, so it isn't an extension.");
    manifests.sort((a, b) => a.name.split("/").length - b.name.split("/").length);
    const prefix = manifests[0].name.slice(0, -"manifest.json".length);
    const files = new Map();
    let skipped = 0;
    for (const e of entries) {
      if (!e.name.startsWith(prefix)) continue;
      const rel = e.name.slice(prefix.length);
      const ext = (/\.([A-Za-z0-9]+)$/.exec(rel) || [])[1];
      if (!safePath(e.name) || !safePath(rel) || rel.split("/").some((s) => SKIP_DIRS.has(s) || s.startsWith(".")) || !ext || !KEEP_EXT.has(ext.toLowerCase())) { skipped++; continue; }
      files.set(rel, e.data);
    }
    return { files, skipped };
  }

  // ---- is this download really a newer version of THIS extension, and does it ask for more than the current one does?
  function referencedFiles(m) {
    const out = new Set();
    const add = (x) => { if (typeof x === "string" && x && !x.includes("*") && !/^[a-z]+:/i.test(x)) out.add(x.replace(/^\//, "")); };
    add(m.background && m.background.service_worker);
    add(m.action && m.action.default_popup);
    add(m.options_page); add(m.options_ui && m.options_ui.page);
    for (const c of m.content_scripts || []) { (c.js || []).forEach(add); (c.css || []).forEach(add); }
    for (const r of m.web_accessible_resources || []) (r.resources || []).forEach(add);
    Object.values(m.icons || {}).forEach(add);
    const di = m.action && m.action.default_icon;
    if (typeof di === "string") add(di); else if (di && typeof di === "object") Object.values(di).forEach(add);
    return [...out];
  }
  function permissionChanges(cur, next) {
    const out = [];
    for (const [key, label] of [["permissions", "New permission"], ["host_permissions", "New access to"], ["optional_permissions", "New optional permission"], ["optional_host_permissions", "New optional access to"]]) {
      const had = new Set(cur[key] || []);
      for (const p of next[key] || []) if (!had.has(p)) out.push(`${label}: ${p}`);
    }
    const sites = (m, k) => new Set((m[k] || []).flatMap((c) => c.matches || []));
    const hadCs = sites(cur, "content_scripts"); for (const x of sites(next, "content_scripts")) if (!hadCs.has(x)) out.push(`Runs on new sites: ${x}`);
    const hadW = sites(cur, "web_accessible_resources"); for (const x of sites(next, "web_accessible_resources")) if (!hadW.has(x)) out.push(`Makes its files available to: ${x}`);
    if (next.externally_connectable && JSON.stringify(next.externally_connectable) !== JSON.stringify(cur.externally_connectable || null)) out.push("Lets other websites or extensions talk to it");
    if (next.update_url && next.update_url !== cur.update_url) out.push(`Sets its own update address: ${clip(next.update_url, 100)}`);
    if (JSON.stringify(next.content_security_policy || null) !== JSON.stringify(cur.content_security_policy || null)) out.push("Changes its content security policy");
    return out;
  }
  function checkPackage(files, cur, latestVersion) {
    const bytes = files.get("manifest.json");
    if (!bytes) return { problems: ["The download has no manifest.json."], changes: [] };
    let next;
    try { next = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { return { problems: ["The download's manifest.json can't be read."], changes: [] }; }
    if (!next || typeof next !== "object") return { problems: ["The download's manifest.json can't be read."], changes: [] };
    const problems = [];
    if (next.name !== cur.name) problems.push(`It's a different extension (“${clip(next.name, 40)}”, not “${cur.name}”).`);
    if (next.manifest_version !== 3) problems.push("It isn't a Manifest V3 extension.");
    if (compareVersions(next.version, latestVersion) !== 0) problems.push(`The release is tagged ${latestVersion} but its files say version ${clip(next.version, 20)}.`);
    else if (compareVersions(next.version, cur.version) !== 1) problems.push(`Its version (${next.version}) isn't newer than yours (${cur.version}).`);
    for (const f of referencedFiles(next)) if (!files.has(f)) problems.push(`It's missing ${clip(f, 60)}.`);
    return { next, problems, changes: problems.length ? [] : permissionChanges(cur, next) };
  }

  // ---- writing into the extension's folder (a File System Access directory handle). Files are written one by one, the manifest LAST; if
  // anything fails, what was written is put back the way it was.
  const splitPath = (rel) => { const parts = rel.split("/"); return { dirs: parts.slice(0, -1), name: parts[parts.length - 1] }; };
  async function dirOf(root, dirs, create) { let d = root; for (const p of dirs) d = await d.getDirectoryHandle(p, { create }); return d; }
  async function readBytes(root, rel) {
    const { dirs, name } = splitPath(rel);
    try { const f = await (await (await dirOf(root, dirs, false)).getFileHandle(name)).getFile(); return new Uint8Array(await f.arrayBuffer()); }
    catch (e) { if (e && e.name === "NotFoundError") return null; throw e; }
  }
  async function writeBytes(root, rel, bytes) {
    const { dirs, name } = splitPath(rel);
    const w = await (await (await dirOf(root, dirs, true)).getFileHandle(name, { create: true })).createWritable();
    await w.write(bytes);
    await w.close();
  }
  async function removeFile(root, rel) {
    const { dirs, name } = splitPath(rel);
    try { await (await dirOf(root, dirs, false)).removeEntry(name); } catch (e) { if (!(e && e.name === "NotFoundError")) throw e; }
  }
  // Is this the folder Chrome loaded THIS extension from?
  async function verifyFolder(dir, cur, nextVersion) {
    const bytes = await readBytes(dir, "manifest.json");
    if (!bytes) throw new Error("That folder has no manifest.json. Choose the folder this extension is loaded from (the one that contains manifest.json).");
    let m;
    try { m = JSON.parse(new TextDecoder().decode(bytes)); } catch (e) { throw new Error("That folder's manifest.json can't be read, so it isn't the right folder."); }
    if (!m || m.name !== cur.name) throw new Error(`That folder holds a different extension (“${clip(m && m.name, 40)}”). Choose the folder this extension is loaded from.`);
    if (compareVersions(m.version, nextVersion) === 0) throw new Error(`That folder already has version ${m.version}. Press the reload button on this extension's card in chrome://extensions to start using it.`);
    if (compareVersions(m.version, cur.version) !== 0) throw new Error(`That folder has version ${m.version}, but the running extension is version ${cur.version}, so it isn't the folder Chrome loaded. Choose the folder shown under “Source” in this extension's details in chrome://extensions.`);
  }
  async function applyFiles(root, files, progress) {
    const paths = [...files.keys()].filter((p) => p !== "manifest.json").sort();
    if (files.has("manifest.json")) paths.push("manifest.json");
    const undo = []; // [path, what was there before (bytes), or null if nothing]
    let n = 0;
    try {
      for (const rel of paths) {
        undo.push([rel, await readBytes(root, rel)]);
        await writeBytes(root, rel, files.get(rel));
        if (progress) progress(++n, paths.length);
      }
      const back = await readBytes(root, "manifest.json"); // read it back: is what's on disk what we meant to write?
      const want = files.get("manifest.json");
      if (!back || !want || back.length !== want.length || back.some((b, i) => b !== want[i])) throw new Error("manifest.json didn't read back the way it was written");
    } catch (e) {
      let restored = true;
      for (const [rel, old] of undo.reverse()) { try { if (old) await writeBytes(root, rel, old); else await removeFile(root, rel); } catch (e2) { restored = false; } }
      const err = new Error(restored
        ? `Couldn't finish writing the files (${clip(e && e.message, 120)}). Everything was put back the way it was.`
        : `Couldn't finish writing the files (${clip(e && e.message, 120)}), and some files could not be put back. Download the zip and replace the extension's folder with it.`);
      err.restored = restored;
      throw err;
    }
    return paths.length;
  }
  // ==== updater-pure-end

  // ---------------------------------------------------------------- the page
  if (typeof document === "undefined") return;
  const $ = (id) => document.getElementById(id);
  if (!$("updCheck")) return;
  const cur = chrome.runtime.getManifest();
  let latest = null, pkg = null, busy = false;
  $("updVersion").textContent = `Installed: version ${cur.version}`;
  const say = (text, kind) => { $("updState").textContent = text; $("updState").className = kind || ""; };
  const lock = (on) => { for (const id of ["updCheck", "updInstall", "updApply"]) $(id).disabled = on; };
  const reset = () => {
    latest = null; pkg = null;
    for (const id of ["updInstall", "updApply", "updDetail", "updChangesBox"]) $(id).hidden = true;
    $("updNotes").textContent = ""; $("updChanges").textContent = "";
  };
  const friendly = (e) => {
    if (e && e.name === "AbortError") return "GitHub took too long to answer. Try again in a moment.";
    if (e && e.name === "NotAllowedError") return "Chrome didn't allow writing to that folder (it may be a protected location). Choose the extension's own folder.";
    if (e instanceof TypeError) return "Couldn't reach GitHub. Check your internet connection and try again.";
    return clip(e && e.message, 300) || "Something went wrong.";
  };
  async function timed(url, init, ms) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
    try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(t); }
  }
  async function getLatest() {
    const r = await timed(API_LATEST, { headers: { Accept: "application/vnd.github+json" } }, 15000);
    if (r.status === 404) throw new Error("There are no releases on GitHub yet, so there is nothing to update to.");
    if (r.status === 403 || r.status === 429) throw new Error("GitHub is limiting requests from this connection right now. Try again in a few minutes.");
    if (!r.ok) throw new Error(`GitHub answered with an error (${r.status}). Try again later.`);
    let json;
    try { json = await r.json(); } catch (e) { throw new Error("GitHub's answer couldn't be read."); }
    return json;
  }
  async function download(url) {
    const r = await timed(url, { redirect: "follow" }, 60000);
    if (!r.ok) throw new Error(`GitHub couldn't give us the download (${r.status}).`);
    if ((Number(r.headers && r.headers.get && r.headers.get("content-length")) || 0) > MAX_ZIP) throw new Error("The download is much bigger than this extension should be.");
    if (!r.body || !r.body.getReader) { const b = new Uint8Array(await r.arrayBuffer()); if (b.length > MAX_ZIP) throw new Error("The download is much bigger than this extension should be."); return b; }
    const reader = r.body.getReader(), chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_ZIP) { reader.cancel().catch(() => {}); throw new Error("The download is much bigger than this extension should be."); }
      chunks.push(value);
    }
    return concat(chunks, total);
  }

  // 1. look
  $("updCheck").addEventListener("click", async () => {
    if (busy) return;
    busy = true; lock(true); reset(); say("Checking GitHub…");
    try {
      const rel = parseRelease(await getLatest());
      if (rel.error) throw new Error(rel.error);
      const c = compareVersions(rel.version, cur.version);
      if (c === 0) say(`You're up to date: version ${cur.version} is the latest release.`, "ok");
      else if (c < 0) say(`Your version (${cur.version}) is newer than the latest release on GitHub (${rel.version}), so there is nothing to update.`, "ok");
      else {
        latest = rel;
        say(`Version ${rel.version} is available. You have ${cur.version}.`, "new");
        $("updNotes").textContent = rel.notes || "No release notes.";
        $("updRelease").href = rel.page;
        $("updZip").hidden = !rel.asset;
        if (rel.asset) $("updZip").href = rel.asset.url;
        $("updDetail").hidden = false;
        $("updInstall").hidden = false;
      }
    } catch (e) { say(friendly(e), "warn"); }
    busy = false; lock(false);
  });

  // 2. download and check (nothing on disk is touched yet)
  $("updInstall").addEventListener("click", async () => {
    if (busy || !latest) return;
    busy = true; lock(true); $("updApply").hidden = true; $("updChangesBox").hidden = true;
    try {
      if (!latest.asset) throw new Error("This release has no zip to download. Use “See the release on GitHub” to get it.");
      if (!(await chrome.permissions.contains({ origins: GITHUB_ORIGINS }))) {
        say("Chrome will ask whether this extension may reach GitHub…");
        if (!(await chrome.permissions.request({ origins: GITHUB_ORIGINS }))) throw new Error("Not allowed, so nothing was downloaded. You can still get the zip yourself with the link below.");
      }
      say(`Downloading version ${latest.version}…`);
      const entries = await readZip(await download(latest.asset.url));
      say("Checking the download…");
      const { files } = findRoot(entries);
      const v = checkPackage(files, cur, latest.version);
      if (v.problems.length) throw new Error(`This download can't be used: ${v.problems.join(" ")}`);
      pkg = { files, next: v.next };
      if (v.changes.length) {
        $("updChanges").textContent = "";
        for (const c of v.changes) { const li = document.createElement("li"); li.textContent = c; $("updChanges").appendChild(li); }
        $("updChangesBox").hidden = false;
      }
      say(`Version ${v.next.version} is downloaded and checked (${files.size} files). Next, choose the folder this extension is loaded from.`, "new");
      $("updApply").hidden = false;
    } catch (e) { pkg = null; say(friendly(e), "warn"); }
    busy = false; lock(false);
  });

  // 3. install (needs a fresh click: Chrome only opens its folder picker straight after one)
  $("updApply").addEventListener("click", async () => {
    if (busy || !pkg) return;
    if (typeof window.showDirectoryPicker !== "function") { say("This browser can't write to a folder from here. Use the zip link below: unzip it over the extension's folder, then press the reload button on its card in chrome://extensions.", "warn"); return; }
    busy = true; lock(true);
    try {
      let dir;
      try { dir = await window.showDirectoryPicker({ id: "kick-bridge-extension", mode: "readwrite" }); }
      catch (e) { if (e && e.name === "AbortError") { say("Cancelled. Nothing was changed.", ""); busy = false; lock(false); return; } throw e; }
      await verifyFolder(dir, cur, pkg.next.version);
      const n = await applyFiles(dir, pkg.files, (i, total) => say(`Installing… ${i} of ${total} files`));
      say(`Updated to version ${pkg.next.version} (${n} files). The extension is reloading…`, "ok");
      const reload = () => chrome.runtime.reload();
      pkg = null; $("updApply").hidden = true; $("updInstall").hidden = true; $("updChangesBox").hidden = true;
      setTimeout(reload, 1500);
    } catch (e) { say(friendly(e), "warn"); }
    busy = false; lock(false);
  });
})();
