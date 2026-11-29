"use strict";
// Network mode "VPN extension in this profile": the profile's own VPN extension
// (ExpressVPN or any extension with the "proxy" permission) carries its traffic,
// so each profile can sit in its own country without a system-wide VPN.
// Two guards keep the real IP from showing:
//   - vendor/vpn-guard: blocks every website from browser start until the exit
//     IP differs from this PC's real IP, and again whenever the VPN drops.
//   - a connection page served here, opened first: shows "waiting for VPN",
//     then the VPN location, reports it so the fingerprint can follow, and
//     continues to the pages the profile was opening.

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { app, net } = require("electron");

// Name of the first extension in this profile that can set the browser proxy.
function vpnExtensionName(profile) {
  for (const item of Array.isArray(profile && profile.extensions) ? profile.extensions : []) {
    const dir = typeof item === "string" ? item : item && item.path;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
      if ((m.permissions || []).includes("proxy")) return (item && item.name) || m.name || "VPN extension";
    } catch (_) {}
  }
  return "";
}

let realIpCache = { ip: "", at: 0 };
function realIp() {
  if (realIpCache.ip && Date.now() - realIpCache.at < 120000) return Promise.resolve(realIpCache.ip);
  return new Promise((resolve) => {
    const req = net.request("https://api.ipify.org");
    let body = "";
    const done = (ip) => { if (ip) realIpCache = { ip, at: Date.now() }; resolve(ip); };
    req.on("response", (res) => { res.on("data", (c) => (body += c)); res.on("end", () => done(body.trim())); });
    req.on("error", () => done(""));
    req.end();
  });
}

// "1.0.0" -> "1.0.<days>.<2-second slot of the day>": different on every launch, always increasing.
function launchVersion(base, now = Date.now()) {
  const [a = 1, b = 0] = String(base).split(".").map((n) => Number(n) || 0);
  return `${a}.${b}.${Math.floor(now / 86400000) % 65535}.${Math.floor((now % 86400000) / 2000)}`;
}

// Per-profile copy of vendor/vpn-guard with this PC's real IP and this launch's
// connection page (the guard asks it whether the exit IP is free for the team).
function writeGuard(profileId, ip, statusUrl) {
  const src = path.join(__dirname, "..", "vendor", "vpn-guard").replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
  // One folder per guard code version. Live finding (Brave 158): on a version
  // bump Brave kept running the OLD cached background script from the same
  // folder, so guard fixes never reached existing profiles. A new folder is a
  // new extension to Brave and always runs the current code.
  const hash = crypto.createHash("sha1");
  for (const name of ["background.js", "block.json", "manifest.json"]) hash.update(fs.readFileSync(path.join(src, name)));
  const build = hash.digest("hex").slice(0, 10);
  const base = path.join(app.getPath("userData"), "vpn-guard", String(profileId).replace(/[^\w-]/g, "_"));
  const dest = path.join(base, build);
  fs.mkdirSync(dest, { recursive: true });
  try {
    // Older guards: other build folders, and the files of the pre-folder layout
    // (Brave reloads a remembered unpacked extension while its files exist).
    for (const d of fs.readdirSync(base, { withFileTypes: true })) if (d.name !== build) fs.rmSync(path.join(base, d.name), { recursive: true, force: true });
  } catch (_) {}
  for (const name of ["background.js", "block.json"]) fs.copyFileSync(path.join(src, name), path.join(dest, name));
  const manifest = JSON.parse(fs.readFileSync(path.join(src, "manifest.json"), "utf8"));
  // A new version on every launch. Brave/Chrome sometimes lose an extension's
  // background registration (seen after the app's force-close) while the profile
  // still records it as installed; they only register it again when the version
  // changes. Without its background the guard never lifts the block.
  manifest.version = launchVersion(manifest.version);
  fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dest, "config.json"), JSON.stringify({ realIp: ip || "", statusUrl: statusUrl || "" }));
  return dest;
}

const PAGE = (s) => `<!doctype html><meta charset=utf-8><title>Connecting VPN…</title>
<style>
body{font:15px system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{max-width:520px;padding:28px 32px;border:1px solid #334155;border-radius:14px;background:#111827}
h2{margin:0 0 10px;font-size:20px} .muted{color:#94a3b8;font-size:13px;line-height:1.5} .ok{color:#4ade80} .warn{color:#fbbf24}
a{color:#60a5fa}
</style>
<div class=box><h2 id=h>Waiting for ${s.extension}…</h2>
<p id=p class=muted>Click the <b>${s.extension}</b> icon in the toolbar (puzzle piece ▸ pin it), sign in once and connect to a country.
Websites stay blocked until the VPN is on, so nothing loads on your real IP.</p>
<p id=d class=muted></p>
<p id=g class=muted style="font-size:12px;opacity:.8;margin-top:14px"></p></div>
<script>
var REAL = ${JSON.stringify(s.realIp)}, NEXT = ${JSON.stringify(s.next)}, done = false, started = Date.now(), alarmed = false, silentTold = false;
// What the VPN Guard last decided, so a block explains itself.
async function showGuard() {
  try {
    var g = await (await fetch("state", { cache: "no-store" })).json();
    if (!g || !g.at) {
      // Its block rules work (websites stay blocked) but its background never
      // reported, so it can never unblock either. A new Start fixes it.
      if (Date.now() - started > 25000 && !alarmed) {
        document.getElementById("h").textContent = "VPN Guard did not start";
        document.getElementById("h").className = "warn";
        document.getElementById("p").textContent = "Websites stay blocked, so your real IP is safe, but they cannot open in this window even when the VPN is connected. Close this profile and click Start again.";
        if (!silentTold) { silentTold = true; fetch("guard-missing?background", { method: "POST" }).catch(function () {}); }
      }
      return;
    }
    var parts = [g.vpnOn ? "VPN extension controls the connection ✓" : "VPN extension is not controlling the connection (" + (g.control || "?") + ", " + (g.mode || "?") + ")"];
    if (g.vpnOn) parts.push(g.ip ? "IP " + g.ip + " via " + g.via : "IP check failed: " + (g.ipError || "no answer"));
    if (g.restarted) parts.push(g.restarted + " was not passing traffic, restarted it");
    if (g.realIp) parts.push("that is this PC's own IP");
    if (g.loginRejected) parts.push("VPN server refused the login");
    if (g.loginRejected && !g.safe) {
      document.getElementById("h").textContent = "${s.extension} login expired";
      document.getElementById("h").className = "warn";
      document.getElementById("p").innerHTML = "The VPN server refused this profile's saved login, so the VPN cannot connect. Open <b>${s.extension}</b>, <b>Log out</b>, then <b>log back in</b> and connect. If your team shares one VPN account, a login on another profile or device can log this one out.";
    }
    if (g.sharedWith) parts.push("IP in use by " + g.sharedWith);
    parts.push(g.safe ? "websites allowed" : "websites blocked");
    document.getElementById("g").textContent = "VPN Guard: " + parts.join(" · ");
  } catch (e) {}
}
async function tick() {
  if (done) return;
  // The guard decides. Its canary rule always blocks one address, so a canary
  // that loads means its rules are not running yet (browser just started).
  // Websites count as open only when the canary is blocked and a site loads.
  var guardReady = false, open = false, ip = "";
  try { await fetch("https://www.gstatic.com/generate_204?ps-guard-canary=" + Date.now(), { mode: "no-cors", cache: "no-store" }); } catch (e) { guardReady = true; }
  // Rules still not running 10 s in: the guard did not load, so nothing is
  // blocked. Say so loudly instead of "waiting", and tell the app.
  if (!guardReady && Date.now() - started > 10000) {
    if (!alarmed) {
      alarmed = true;
      document.body.style.background = "#450a0a";
      document.getElementById("h").textContent = "Protection is NOT running";
      document.getElementById("h").className = "warn";
      document.getElementById("p").textContent = "The VPN Guard did not start, so websites are NOT blocked and could see your real IP. Do not browse in this profile. Close it and click Start again; if this repeats, tell your admin.";
      document.getElementById("d").textContent = "";
      fetch("guard-missing", { method: "POST" }).catch(function () {});
    }
    setTimeout(tick, 3000);
    return;
  }
  if (guardReady) { try { await fetch("https://www.gstatic.com/generate_204?" + Date.now(), { mode: "no-cors", cache: "no-store" }); open = true; } catch (e) {} }
  try { ip = (await (await fetch("https://api.ipify.org/?format=json", { cache: "no-store" })).json()).ip; } catch (e) {}
  // Team IP check: another open profile of this team on the same VPN IP.
  showGuard();
  if (ip && ip !== REAL) {
    var a = {};
    try { a = await (await fetch("allowed?ip=" + encodeURIComponent(ip), { cache: "no-store" })).json(); } catch (e) {}
    if (a.ok === false) {
      document.getElementById("h").textContent = "Pick a different VPN location";
      document.getElementById("h").className = "warn";
      document.getElementById("p").textContent = "Your VPN gave this profile the IP " + ip + ", which “" + a.inUseBy + "”" +
        (a.device ? " on " + a.device : "") + " is using right now. Two accounts on one IP can be linked.";
      document.getElementById("d").textContent = "Open the VPN extension and connect to a different city. This page continues by itself once the IP is free. Websites stay blocked until then.";
      setTimeout(tick, 3000);
      return;
    }
  }
  if (!open || !ip || ip === REAL) { setTimeout(tick, 2000); return; }
  done = true;
  document.getElementById("h").textContent = "VPN connected";
  document.getElementById("h").className = "ok";
  document.getElementById("p").textContent = "Websites see " + ip + ". Checking its location…";
  var info = {};
  try { info = await (await fetch("report", { method: "POST", body: JSON.stringify({ ip: ip }) })).json(); } catch (e) {}
  var where = [info.city, info.country].filter(Boolean).join(", ");
  document.getElementById("p").textContent = "Websites see " + ip + (where ? " in " + where : "") + ".";
  if (info.needsRestart) {
    // The VPN picked a server in another time zone than last time (PIA / Express
    // "Auto" or "Fastest" changes city on every connect). Explain, don't dead-end.
    document.getElementById("d").innerHTML = "<span class=warn>Your VPN connected to " + (where || "a new location") +
      ", a different time zone than last time, so this profile's clock does not match its IP.</span><br><br>" +
      "<b>To stop this message:</b> in the VPN extension pick one fixed city (not Auto / Fastest / Smart Location), then close this profile and click Start again.<br><br>" +
      "<button id=go style='padding:8px 14px;border-radius:8px;border:0;background:#334155;color:#e2e8f0;cursor:pointer'>Continue anyway</button>";
    document.getElementById("go").onclick = function () { if (NEXT.length) location.replace(NEXT[0]); else document.getElementById("d").textContent = "You can browse now."; };
    return;
  }
  if (NEXT.length) {
    document.getElementById("d").textContent = "Opening your pages…";
    setTimeout(function () { location.replace(NEXT[0]); }, 1200);
  } else {
    document.getElementById("d").textContent = "You can browse now.";
  }
}
tick();
</script>`;

// One local server for all profiles; each launch gets its own token.
const sessions = new Map();
let server = null;
function ensureServer() {
  if (server) return Promise.resolve(server.address().port);
  server = http.createServer((req, res) => {
    const [, token, action] = String(req.url).split("/");
    const s = sessions.get(token);
    if (!s) { res.writeHead(404); return res.end(); }
    // Asked by the page and by the guard extension (hence the CORS header).
    if (String(action).startsWith("allowed")) {
      const ip = new URL(req.url, "http://x").searchParams.get("ip") || "";
      // onExit makes the fingerprint follow this IP; fpVersion goes up each time
      // the extension was rewritten, and the guard reloads it before unblocking.
      const exit = s.onExit && ip && ip !== s.realIp ? s.onExit(ip) : 0;
      Promise.all([s.checkIp ? s.checkIp(ip) : null, exit].map((p) => Promise.resolve(p).catch(() => null))).then(([holder, fpVersion]) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.end(JSON.stringify(holder ? { ok: false, inUseBy: holder.name, device: holder.device } : { ok: true, fpVersion: fpVersion || 0 }));
      });
      return;
    }
    if (req.method === "POST" && action === "guard-state") {
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 10000) req.destroy(); });
      req.on("end", () => {
        try {
          const data = JSON.parse(body);
          const changed = JSON.stringify({ ...s.guard, at: 0 }) !== JSON.stringify({ ...data, at: 0 });
          s.guard = { ...data, at: Date.now() };
          if (changed && s.onGuardState) s.onGuardState(s.guard);
        } catch (_) {}
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.end("ok");
      });
      return;
    }
    if (action === "state") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(s.guard || {}));
    }
    if (req.method === "POST" && String(action).startsWith("guard-missing")) {
      try { if (s.onGuardMissing) s.onGuardMissing(action.includes("background") ? "background" : "rules"); } catch (_) {}
      return res.end("ok");
    }
    if (req.method === "POST" && action === "report") {
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 10000) req.destroy(); });
      req.on("end", async () => {
        let out = {};
        try { out = (await s.onConnected(JSON.parse(body).ip)) || {}; } catch (_) {}
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(out));
      });
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(PAGE(s));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

// Returns the URL the profile should open first. onConnected(ip) resolves to
// { country, city, needsRestart }.
async function connectionPage({ extension, realIp: ip, next, onConnected, checkIp, onExit, onGuardMissing, onGuardState }) {
  const port = await ensureServer();
  const token = crypto.randomBytes(12).toString("hex");
  sessions.set(token, { extension: String(extension).replace(/[<>&"]/g, ""), realIp: ip, next: next || [], onConnected, checkIp, onExit, onGuardMissing, onGuardState });
  return `http://127.0.0.1:${port}/${token}/`;
}

module.exports = { vpnExtensionName, realIp, writeGuard, connectionPage, launchVersion };
