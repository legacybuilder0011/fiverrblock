"use strict";

// real-browser-fingerprint.js
// Generates a per-profile, unpacked MV3 extension that applies the profile's
// fingerprint spoof INSIDE real installed Chrome / Brave. Chrome is launched
// with `--load-extension=<dir>`; the extension declares a MAIN-world,
// document_start content script (`fp.js`) that overrides canvas / WebGL / audio /
// navigator / screen / geolocation before page scripts run.
//
// This is the real-browser counterpart to src/preload-fingerprint.js (which runs
// as an Electron preload). It consumes the SAME resolved config object produced by
// profile-store.buildConfigFromProfile(profile), so a profile behaves coherently
// whichever engine launches it.
//
// Deliberately NOT covered here (done natively at launch, which is stronger and
// undetectable): user-agent (`--user-agent` flag → also fixes workers + request
// headers), timezone (`TZ` env var → real ICU zone, no JS tell), WebRTC/DNS
// (Chrome flags). navigator.platform still needs a JS override because the UA flag
// does not set it.
//
// Injection ceiling (be honest): MAIN-world content scripts do not run inside Web
// Workers, and there is a sub-millisecond race vs. the first inline page script on
// some sites. There is NO CDP/debugger attach, so none of the automation tells the
// bundled Electron engine carries.

const fs = require("fs");
const path = require("path");

// MV3 declarative `world: "MAIN"` content scripts require Chrome/Brave 111+.
const MIN_CHROME_MAJOR = 111;

// The static spoof body. `__PS_CFG__` is replaced with the per-profile JSON at
// generation time so no config ever lives on `window` (nothing for a page to read
// back). Keep this string self-contained — it runs in the page's own world with no
// access to extension or Node APIs.
const SPOOF_BODY = String.raw`"use strict";
(function () {
  var CFG = __PS_CFG__;
  if (!CFG || CFG.enabled === false) return;

  // ── Captcha / bot-challenge frame exemption ───────────────────────────────
  // Arkose, hCaptcha, reCAPTCHA, Turnstile, DataDome, GeeTest, PerimeterX run
  // canvas/WebGL integrity checks and refuse to paint when they detect overrides
  // in their OWN frame. Leave those frames 100% native (the top page still spoofs).
  try {
    var host = (location && location.hostname || "").toLowerCase();
    var pathName = (location && location.pathname || "").toLowerCase();
    var CAPTCHA = ["arkoselabs.com","arkose.com","funcaptcha.com","hcaptcha.com","hcaptcha.net",
      "recaptcha.net","challenges.cloudflare.com","captcha-delivery.com","geetest.com","geetest.net",
      "px-cdn.net","px-cloud.net","perimeterx.net","pxchk.net","px-cloud.com"];
    for (var ci = 0; ci < CAPTCHA.length; ci++) {
      var d = CAPTCHA[ci];
      if (host === d || (host.length > d.length && host.slice(-(d.length + 1)) === "." + d)) return;
    }
    if (((/(^|\.)google\.com$/.test(host)) || (/(^|\.)gstatic\.com$/.test(host))) && pathName.indexOf("/recaptcha") !== -1) return;
    // ── Auth / sign-in origin exemption ─────────────────────────────────────
    // Google (and other) account sign-in / sign-up pages run the same bot-
    // integrity checks captcha vendors do: if they see navigator/toString/canvas
    // patched in their own frame they reject the login as "this browser may not
    // be secure" (accounts.google.com/v3/signin/rejected). These are first-party
    // subdomains, so match them specifically — do NOT exempt google.com broadly
    // (search etc. should still get the profile fingerprint).
    var AUTH = ["accounts.google.com","accounts.youtube.com","myaccount.google.com",
      "accounts.gstatic.com","signin.google.com","gds.google.com","mail.google.com",
      "login.live.com","login.microsoftonline.com","login.microsoft.com",
      "appleid.apple.com","idmsa.apple.com"];
    for (var ai = 0; ai < AUTH.length; ai++) {
      var a = AUTH[ai];
      if (host === a || (host.length > a.length && host.slice(-(a.length + 1)) === "." + a)) return;
    }
    // Google's "is this browser secure" integrity check also runs INSIDE the
    // about:blank / srcdoc SUBFRAMES it spawns during sign-in. Those frames have an
    // EMPTY hostname, so the host checks above can't match them and our overrides
    // would run there = detected ("This browser or app may not be secure"). Exempt
    // any subframe whose TOP document is a Google account/mail/YouTube context, and
    // any opaque (about:blank/srcdoc) subframe under a cross-origin top we can't read.
    try {
      if (window.top !== window.self) {
        var GOOG = /(^|\.)(google\.com|youtube\.com|googleusercontent\.com)$/;
        var topHost = null;
        try { topHost = (window.top.location.hostname || "").toLowerCase(); } catch (e) { topHost = null; }
        var opaque = !host || location.protocol === "about:" || location.protocol === "blob:" || location.protocol === "data:";
        if (topHost !== null && GOOG.test(topHost)) return;   // Google-owned top → exempt this frame
        if (opaque && topHost === null) return;               // opaque frame under a cross-origin top → play safe
      }
    } catch (_) {}
    // Per-profile skip-host allowlist (visit these with a native signature).
    var skip = CFG.spoofSkipHosts || [];
    for (var si = 0; si < skip.length; si++) {
      var s = String(skip[si] || "").toLowerCase().replace(/^\*?\.?/, "");
      if (!s) continue;
      if (host === s || (host.length > s.length && host.slice(-(s.length + 1)) === "." + s)) return;
    }
  } catch (_) {}

  // ── Native-code cloak ─────────────────────────────────────────────────────
  var patched = new WeakSet();
  var natToString = Function.prototype.toString;
  function cloak(fn, name) {
    try { patched.add(fn); if (name) fn.__pn = name; } catch (_) {}
    return fn;
  }
  try {
    var tsOverride = function toString() {
      if (patched.has(this)) {
        var nm = this.__pn || (this.name || "");
        return "function " + nm + "() { [native code] }";
      }
      return natToString.call(this);
    };
    Object.defineProperty(tsOverride, "__pn", { value: "toString" });
    patched.add(tsOverride);
    Function.prototype.toString = tsOverride;
  } catch (_) {}

  function def(obj, prop, getter) {
    try {
      Object.defineProperty(obj, prop, { get: cloak(getter, "get " + prop), configurable: true, enumerable: true });
    } catch (_) {}
  }
  function wrap(obj, prop, factory) {
    try {
      var orig = obj[prop];
      if (typeof orig !== "function") return;
      var replacement = factory(orig);
      cloak(replacement, orig.name || prop);
      obj[prop] = replacement;
    } catch (_) {}
  }

  // ── Seeded noise (matches preload-fingerprint techniques) ─────────────────
  function seedToInt(v) {
    var str = String(v || "");
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0);
  }
  var NOISE_SEED = CFG._fingerprintSeed || CFG._profileId || "seed";
  var seedInt = seedToInt(NOISE_SEED);
  function stableNoise(i) {
    var x = Math.sin((seedInt % 100000) + i * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  }

  // ── navigator ─────────────────────────────────────────────────────────────
  try {
    var nav = Navigator.prototype;
    if (typeof CFG.hardwareConcurrency === "number") def(nav, "hardwareConcurrency", function () { return CFG.hardwareConcurrency; });
    if (typeof CFG.deviceMemory === "number") def(nav, "deviceMemory", function () { return CFG.deviceMemory; });
    if (CFG.platform) def(nav, "platform", function () { return CFG.platform; });
    if (typeof CFG._maxTouchPoints === "number") def(nav, "maxTouchPoints", function () { return CFG._maxTouchPoints; });
    if (Array.isArray(CFG.languages) && CFG.languages.length) {
      var langs = CFG.languages.slice();
      def(nav, "languages", function () { return Object.freeze(langs.slice()); });
      if (CFG.language) def(nav, "language", function () { return CFG.language; });
    }
    // webdriver is already false in a normally-launched real browser; assert it.
    def(nav, "webdriver", function () { return false; });
  } catch (_) {}

  // ── screen ──────────────────────────────────────────────────────────────────
  try {
    if (CFG.screen && CFG.screen.width) {
      var sc = CFG.screen;
      def(Screen.prototype, "width", function () { return sc.width; });
      def(Screen.prototype, "height", function () { return sc.height; });
      def(Screen.prototype, "availWidth", function () { return sc.availWidth || sc.width; });
      def(Screen.prototype, "availHeight", function () { return sc.availHeight || sc.height; });
      if (sc.colorDepth) def(Screen.prototype, "colorDepth", function () { return sc.colorDepth; });
      if (sc.pixelDepth) def(Screen.prototype, "pixelDepth", function () { return sc.pixelDepth; });
    }
  } catch (_) {}
  var DPR = Number(CFG.devicePixelRatio) || 0;
  try { if (DPR) def(window, "devicePixelRatio", function () { return DPR; }); } catch (_) {}

  // matchMedia device-width/height/pixel-ratio queries answered from the spoofed
  // screen, else they report the real one. ponytail: CSS @media in stylesheets
  // still sees the real screen; only the patched engine can change that.
  try {
    if (CFG.screen && CFG.screen.width) {
      var MQ_FEATURE = /\(\s*(-webkit-)?(min-|max-)?(-webkit-)?(device-width|device-height|device-pixel-ratio|resolution)\s*:\s*([\d.]+)\s*(px|dppx|dpi|x)?\s*\)/gi;
      wrap(window, "matchMedia", function (orig) {
        return function matchMedia(query) {
          var q = String(query);
          var rewritten = q.replace(MQ_FEATURE, function (_m, _w1, range, _w2, feature, num, unit) {
            var f = feature.toLowerCase();
            var actual = f === "device-width" ? CFG.screen.width : f === "device-height" ? CFG.screen.height : (DPR || window.devicePixelRatio);
            var want = Number(num) / (String(unit).toLowerCase() === "dpi" ? 96 : 1);
            var ok = range === "min-" ? actual >= want : range === "max-" ? actual <= want : Math.abs(actual - want) < 0.001;
            return ok ? "(min-width: 0px)" : "(max-width: 0px)";
          });
          var mql = orig.call(this, rewritten);
          if (rewritten !== q) { try { Object.defineProperty(mql, "media", { get: function () { return q; } }); } catch (_) {} }
          return mql;
        };
      });
    }
  } catch (_) {}

  // ── Canvas (per-seed LSB / text-metric noise) ─────────────────────────────
  if (CFG.blockCanvas !== false) {
    try {
      // toDataURL/toBlob must copy and restore the REAL pixels. Using the noised
      // getImageData below wrote noise back into the canvas, so every read gave a
      // different result (reading twice and comparing exposes a spoofer).
      var realGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      var applyLsb = function (data) {
        for (var i = 0; i < data.length; i += 4) {
          if (stableNoise(i) < 0.01) data[i] ^= 1;
          if (stableNoise(i + 1) < 0.01) data[i + 1] ^= 1;
          if (stableNoise(i + 2) < 0.01) data[i + 2] ^= 1;
        }
      };
      // Noise goes onto a scratch copy; the page's canvas is never written to.
      // (Writing back and "restoring" drifted semi-transparent pixels on every
      // read through premultiplied-alpha rounding.)
      var noisedCopy = function (canvas) {
        var ctx = canvas.getContext("2d");
        if (!ctx || !canvas.width || !canvas.height) return null;
        var img = realGetImageData.call(ctx, 0, 0, canvas.width, canvas.height);
        applyLsb(img.data);
        var copy = document.createElement("canvas");
        copy.width = canvas.width; copy.height = canvas.height;
        copy.getContext("2d").putImageData(img, 0, 0);
        return copy;
      };
      wrap(HTMLCanvasElement.prototype, "toDataURL", function (orig) {
        return function () {
          try { var c = noisedCopy(this); if (c) return orig.apply(c, arguments); } catch (_) {}
          return orig.apply(this, arguments);
        };
      });
      wrap(HTMLCanvasElement.prototype, "toBlob", function (orig) {
        return function () {
          try { var c = noisedCopy(this); if (c) return orig.apply(c, arguments); } catch (_) {}
          return orig.apply(this, arguments);
        };
      });
      wrap(CanvasRenderingContext2D.prototype, "getImageData", function (orig) {
        return function () {
          var img = orig.apply(this, arguments);
          try {
            var d = img.data;
            for (var i = 0; i < d.length; i += 4) {
              if (stableNoise(i) < 0.005) d[i] ^= 1;
              if (stableNoise(i + 1) < 0.005) d[i + 1] ^= 1;
              if (stableNoise(i + 2) < 0.005) d[i + 2] ^= 1;
            }
          } catch (_) {}
          return img;
        };
      });
      wrap(CanvasRenderingContext2D.prototype, "measureText", function (orig) {
        return function (text) {
          var m = orig.apply(this, arguments);
          try {
            var delta = ((seedToInt(String(text) + "|" + String(this.font) + "|" + NOISE_SEED) % 2000) / 2000 - 0.5) * 0.02;
            var w = m.width + delta;
            Object.defineProperty(m, "width", { get: function () { return w; }, configurable: true });
          } catch (_) {}
          return m;
        };
      });
    } catch (_) {}
  }

  // ── WebGL (per-profile vendor/renderer; leave numeric caps native) ────────
  if (CFG.blockWebGL !== false && (CFG._gpuVendor || CFG._gpuRenderer)) {
    try {
      var UNMASKED_VENDOR = 0x9245, UNMASKED_RENDERER = 0x9246;
      var patchGetParam = function (proto) {
        if (!proto) return;
        wrap(proto, "getParameter", function (orig) {
          return function (p) {
            try {
              if (p === UNMASKED_VENDOR && CFG._gpuVendor) return CFG._gpuVendor;
              if (p === UNMASKED_RENDERER && CFG._gpuRenderer) return CFG._gpuRenderer;
              // 0x1F00 VENDOR, 0x1F01 RENDERER — keep ANGLE-style coherent strings.
              if (p === 0x1F00 && CFG._gpuVendor) return "Google Inc. (" + String(CFG._gpuVendor).replace(/^Google Inc\. \(|\)$/g, "") + ")";
              if (p === 0x1F01 && CFG._gpuRenderer) return CFG._gpuRenderer;
            } catch (_) {}
            return orig.apply(this, arguments);
          };
        });
      };
      patchGetParam(typeof WebGLRenderingContext !== "undefined" && WebGLRenderingContext.prototype);
      patchGetParam(typeof WebGL2RenderingContext !== "undefined" && WebGL2RenderingContext.prototype);
    } catch (_) {}
  }

  // ── Audio (per-seed tiny sample noise) ────────────────────────────────────
  if (CFG.blockAudio !== false) {
    try {
      if (typeof AudioBuffer !== "undefined") {
        // getChannelData returns the same array every call: noise it only once,
        // or each read drifts further and two reads disagree.
        var noisedChannels = new WeakSet();
        wrap(AudioBuffer.prototype, "getChannelData", function (orig) {
          return function () {
            var data = orig.apply(this, arguments);
            try {
              if (!noisedChannels.has(data)) {
                noisedChannels.add(data);
                // Every 10th sample, ±5e-7: with one sample per 500 at ±5e-8 the float32
                // steps left only a handful of values and profiles shared one.
                for (var i = 0; i < data.length; i += 10) data[i] = data[i] + (stableNoise(i) - 0.5) * 1e-6;
              }
            } catch (_) {}
            return data;
          };
        });
      }
      if (typeof AnalyserNode !== "undefined") {
        wrap(AnalyserNode.prototype, "getFloatFrequencyData", function (orig) {
          return function (arr) {
            orig.apply(this, arguments);
            try { for (var i = 0; i < arr.length; i += 100) arr[i] = arr[i] + (stableNoise(i) - 0.5) * 1e-4; } catch (_) {}
          };
        });
      }
    } catch (_) {}
  }

  // ── Timezone (Windows Chromium ignores the TZ env var, so spoof in JS) ────
  // DST-correct: compute the target-zone offset from a formatter created BEFORE we
  // override Intl, so the real ICU data does the work — we only relabel the zone.
  if (CFG.timezone) {
    try {
      var TZ = CFG.timezone;
      var OrigDTF = Intl.DateTimeFormat;
      var offsetFor = function (date) {
        try {
          var dtf = new OrigDTF("en-US", { timeZone: TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
          var p = {};
          dtf.formatToParts(date).forEach(function (x) { p[x.type] = x.value; });
          var hh = p.hour === "24" ? "00" : p.hour;
          var asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +hh, +p.minute, +p.second);
          return -Math.round((asUTC - date.getTime()) / 60000);
        } catch (_) { return typeof CFG.localeOffsetMinutes === "number" ? CFG.localeOffsetMinutes : 0; }
      };
      wrap(Date.prototype, "getTimezoneOffset", function () { return function () { return offsetFor(this); }; });
      // Intl.DateTimeFormat: default an unspecified timeZone to the target, and
      // report it in resolvedOptions.
      var DTFProxy = function (locales, opts) {
        opts = opts || {};
        if (!opts.timeZone) opts = Object.assign({}, opts, { timeZone: TZ });
        return new OrigDTF(locales, opts);
      };
      DTFProxy.prototype = OrigDTF.prototype;
      DTFProxy.supportedLocalesOf = OrigDTF.supportedLocalesOf.bind(OrigDTF);
      cloak(DTFProxy, "DateTimeFormat");
      try { Intl.DateTimeFormat = DTFProxy; } catch (_) {}
      wrap(OrigDTF.prototype, "resolvedOptions", function (orig) {
        return function () { var o = orig.apply(this, arguments); try { if (!o.__tzSet) o.timeZone = TZ; } catch (_) {} return o; };
      });
      // Date string methods reflect the zone via toLocaleString with target TZ.
      wrap(Date.prototype, "toString", function (orig) {
        return function () {
          try {
            var off = offsetFor(this); var sign = off <= 0 ? "+" : "-"; var abs = Math.abs(off);
            var hh = String(Math.floor(abs / 60)).padStart(2, "0"); var mm = String(abs % 60).padStart(2, "0");
            var base = new OrigDTF("en-US", { timeZone: TZ, weekday: "short", year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
            var p = {}; base.formatToParts(this).forEach(function (x) { p[x.type] = x.value; });
            var zn = ""; try { new OrigDTF("en-US", { timeZone: TZ, timeZoneName: "long" }).formatToParts(this).forEach(function (x) { if (x.type === "timeZoneName") zn = " (" + x.value + ")"; }); } catch (_) {}
            return p.weekday + " " + p.month + " " + p.day + " " + p.year + " " + p.hour + ":" + p.minute + ":" + p.second + " GMT" + sign + hh + mm + zn;
          } catch (_) { return orig.apply(this, arguments); }
        };
      });
    } catch (_) {}
  }

  // ── Workers ───────────────────────────────────────────────────────────────
  // Content scripts never run inside a Worker, so a page that reads the timezone
  // or cores there saw the real PC (Africa/Lagos next to America/Chicago on the
  // page = a classic bot-detection mismatch). Start every dedicated Worker from a
  // blob that applies the same values, then loads the page's own script.
  // ponytail: SharedWorker/ServiceWorker and workers spawned inside workers stay
  // native (a blob URL would break SharedWorker sharing; SW must be same-origin).
  try {
    var W = {
      tz: CFG.timezone || "",
      hc: typeof CFG.hardwareConcurrency === "number" ? CFG.hardwareConcurrency : 0,
      dm: typeof CFG.deviceMemory === "number" ? CFG.deviceMemory : 0,
      platform: CFG.platform || "",
      langs: Array.isArray(CFG.languages) ? CFG.languages : [],
      lang: CFG.language || "",
      // OffscreenCanvas WebGL in a worker showed the real graphics card.
      glV: CFG.blockWebGL !== false ? (CFG._gpuVendor || "") : "",
      glR: CFG.blockWebGL !== false ? (CFG._gpuRenderer || "") : "",
      noGpu: CFG.webgpu === false
    };
    var workerPrelude = function (W, base) {
      try {
        var ts = Function.prototype.toString, fake = new WeakSet();
        var nts = function toString() { return fake.has(this) ? "function " + (this.__pn || this.name) + "() { [native code] }" : ts.call(this); };
        fake.add(nts); Function.prototype.toString = nts;
        var hide = function (fn, nm) { fake.add(fn); try { Object.defineProperty(fn, "__pn", { value: nm }); } catch (e) {} return fn; };
        var np = Object.getPrototypeOf(navigator);
        var ro = function (p, v) { try { Object.defineProperty(np, p, { get: hide(function () { return v; }, "get " + p), configurable: true, enumerable: true }); } catch (e) {} };
        if (W.hc) ro("hardwareConcurrency", W.hc);
        if (W.dm) ro("deviceMemory", W.dm);
        if (W.platform) ro("platform", W.platform);
        if (W.langs.length) { ro("languages", Object.freeze(W.langs.slice())); if (W.lang) ro("language", W.lang); }
        if (W.noGpu) { try { delete np.gpu; } catch (e) {} }
        if (W.glV || W.glR) {
          [self.WebGLRenderingContext, self.WebGL2RenderingContext].forEach(function (C) {
            if (!C) return;
            var gp = C.prototype.getParameter;
            C.prototype.getParameter = hide(function getParameter(p) {
              if ((p === 0x9245 || p === 0x1F00) && W.glV) return p === 0x1F00 ? "Google Inc. (" + W.glV.replace(/^Google Inc\. \(|\)$/g, "") + ")" : W.glV;
              if ((p === 0x9246 || p === 0x1F01) && W.glR) return W.glR;
              return gp.apply(this, arguments);
            }, "getParameter");
          });
        }
        if (W.tz) {
          var D = Intl.DateTimeFormat, TZ = W.tz;
          var off = function (d) {
            var p = {}; new D("en-US", { timeZone: TZ, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
            return -Math.round((Date.UTC(+p.year, p.month - 1, +p.day, p.hour === "24" ? 0 : +p.hour, +p.minute, +p.second) - d.getTime()) / 60000);
          };
          var gto = Date.prototype.getTimezoneOffset;
          Date.prototype.getTimezoneOffset = hide(function getTimezoneOffset() { try { return off(this); } catch (e) { return gto.call(this); } }, "getTimezoneOffset");
          var P = function DateTimeFormat(l, o) { o = o || {}; if (!o.timeZone) o = Object.assign({}, o, { timeZone: TZ }); return new D(l, o); };
          P.prototype = D.prototype; P.supportedLocalesOf = D.supportedLocalesOf.bind(D);
          Intl.DateTimeFormat = hide(P, "DateTimeFormat");
          var ro2 = D.prototype.resolvedOptions;
          D.prototype.resolvedOptions = hide(function resolvedOptions() { var r = ro2.apply(this, arguments); r.timeZone = TZ; return r; }, "resolvedOptions");
          var dts = Date.prototype.toString;
          Date.prototype.toString = hide(function toString() {
            try {
              var o = off(this), a = Math.abs(o), p = {};
              new D("en-US", { timeZone: TZ, weekday: "short", year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(this).forEach(function (x) { p[x.type] = x.value; });
              var zn = ""; new D("en-US", { timeZone: TZ, timeZoneName: "long" }).formatToParts(this).forEach(function (x) { if (x.type === "timeZoneName") zn = " (" + x.value + ")"; });
              return p.weekday + " " + p.month + " " + p.day + " " + p.year + " " + p.hour + ":" + p.minute + ":" + p.second + " GMT" + (o <= 0 ? "+" : "-") + String(Math.floor(a / 60)).padStart(2, "0") + String(a % 60).padStart(2, "0") + zn;
            } catch (e) { return dts.call(this); }
          }, "toString");
        }
        // The worker now lives at a blob: URL; keep the page script's relative
        // importScripts()/fetch() resolving against its real address.
        if (base && typeof importScripts === "function") {
          var abs = function (u) { try { return typeof u === "string" ? new URL(u, base).href : u; } catch (e) { return u; } };
          var imp = importScripts;
          self.importScripts = hide(function importScripts() { return imp.apply(self, Array.prototype.map.call(arguments, abs)); }, "importScripts");
          var f = self.fetch;
          if (f) self.fetch = hide(function fetch(u, o) { return f.call(self, abs(u), o); }, "fetch");
        }
      } catch (e) {}
    };
    var OrigWorker = window.Worker;
    if (typeof OrigWorker === "function" && (W.tz || W.hc || W.dm || W.platform || W.langs.length || W.glV || W.glR || W.noGpu)) {
      var PRE = "(" + natToString.call(workerPrelude) + ")(" + JSON.stringify(W) + ",";
      // A CSP without blob: in worker-src would make our blob worker fail
      // asynchronously (too late to fall back), so read the page's policy once.
      var blobOk = null;
      var blobWorkersAllowed = function () {
        if (blobOk !== null) return blobOk;
        var pols = [];
        try { document.querySelectorAll("meta[http-equiv]").forEach(function (m) { if (/^content-security-policy$/i.test(m.httpEquiv)) pols.push(m.content); }); } catch (_) {}
        try {
          var href = /^https?:/.test(location.href) ? location.href : parent.location.href;
          var x = new XMLHttpRequest(); x.open("HEAD", href, false); x.send();
          var h = x.getResponseHeader("content-security-policy");
          if (h) pols.push(h);
        } catch (_) {}
        blobOk = pols.every(function (p) {
          var d = {};
          String(p).split(/[;,]/).forEach(function (part) { var t = part.trim().split(/\s+/); if (t[0]) d[t[0].toLowerCase()] = t.slice(1).join(" "); });
          var v = d["worker-src"] != null ? d["worker-src"] : d["child-src"] != null ? d["child-src"] : d["script-src"] != null ? d["script-src"] : d["default-src"];
          return v == null || /(^|\s)blob:/.test(v);
        });
        return blobOk;
      };
      var Worker2 = function Worker(url) {
        var opts = arguments[1];
        if (!new.target) return OrigWorker.apply(this, arguments);   // native TypeError
        if (!blobWorkersAllowed()) return new OrigWorker(url, opts);
        try {
          var u = new URL(String(url), location.href).href;
          var mod = opts && opts.type === "module";
          var code;
          if (/^(blob|data):/.test(u)) {
            // Pages often revoke a blob URL right after new Worker(), before the
            // worker could import it — so copy the source in now.
            var x = new XMLHttpRequest(); x.open("GET", u, false); x.send();
            if (x.status && x.status !== 200) throw new Error("read");
            // Module code: static imports run before anything else in the file, so
            // load the copy with import() after the prelude instead of appending it.
            code = PRE + '"");\n' + (mod ? "import(" + JSON.stringify(URL.createObjectURL(new Blob([x.responseText], { type: "text/javascript" }))) + ");" : x.responseText);
          } else {
            code = PRE + JSON.stringify(mod ? "" : u) + ");\n" + (mod ? "import(" + JSON.stringify(u) + ");" : "importScripts(" + JSON.stringify(u) + ");");
          }
          return new OrigWorker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), opts);
        } catch (_) {
          return new OrigWorker(url, opts);   // e.g. CSP forbids blob: workers
        }
      };
      Worker2.prototype = OrigWorker.prototype;
      cloak(Worker2, "Worker");
      window.Worker = Worker2;
    }
  } catch (_) {}

  // ── WebGPU "Off": its adapter info names the real graphics-card family
  // (e.g. intel gen-9), contradicting the profile's WebGL card. Remove the API,
  // like a browser without WebGPU, rather than answer with real hardware.
  if (CFG.webgpu === false) {
    try { delete Navigator.prototype.gpu; } catch (_) {}
  }

  // ── Geolocation (return the profile's coordinates; never the real ones) ───
  if (CFG.spoofGeo !== false && CFG.geo && (CFG.geo.latitude || CFG.geo.longitude)) {
    try {
      var g = CFG.geo;
      var makePos = function () {
        return {
          coords: {
            latitude: g.latitude, longitude: g.longitude, accuracy: g.accuracy || 50,
            altitude: g.altitude != null ? g.altitude : null,
            altitudeAccuracy: g.altitudeAccuracy != null ? g.altitudeAccuracy : null,
            heading: g.heading != null ? g.heading : null,
            speed: g.speed != null ? g.speed : null
          },
          timestamp: Date.now()
        };
      };
      if (navigator.geolocation) {
        wrap(navigator.geolocation, "getCurrentPosition", function () {
          return function (success) { try { if (typeof success === "function") success(makePos()); } catch (_) {} };
        });
        wrap(navigator.geolocation, "watchPosition", function () {
          return function (success) { try { if (typeof success === "function") success(makePos()); } catch (_) {} return 0; };
        });
      }
    } catch (_) {}
  }
})();
`;

function safeId(id) {
  return String(id || "profile").replace(/[^a-zA-Z0-9_-]/g, "_");
}

// Map a full resolved config (buildConfigFromProfile) down to just the fields the
// content script needs. Keeping it minimal avoids shipping proxy creds / internal
// flags into a file the page's browser process can read.
//
// opts.gpuGeoOnly: for the patched-chromium engine, the C++ layer already does
// canvas/audio/font/navigator/screen/timezone per-seed. Only WebGL renderer STRING
// and geolocation are left to JS, so we disable everything else to avoid double
// work and keep the C++ noise authoritative.
function extensionConfig(cfg, opts = {}) {
  cfg = cfg || {};
  if (opts.gpuGeoOnly) {
    return {
      enabled: true,
      _profileId: cfg._profileId || "",
      _fingerprintSeed: cfg._fingerprintSeed || cfg._profileId || "",
      spoofSkipHosts: Array.isArray(cfg._spoofSkipHosts) ? cfg._spoofSkipHosts : [],
      blockCanvas: false,   // C++ engine handles canvas
      blockAudio: false,    // C++ engine handles audio
      blockWebGL: true,     // JS handles the WebGL renderer STRING
      _gpuVendor: cfg._gpuVendor || "",
      _gpuRenderer: cfg._gpuRenderer || "",
      // The engine has no working switch for these, so it showed this PC's real
      // screen, a touchscreen and the real WebGPU card on every Patched profile.
      screen: cfg.screen || null,
      devicePixelRatio: Number(cfg._devicePixelRatio) || 0,
      _maxTouchPoints: typeof cfg._maxTouchPoints === "number" ? cfg._maxTouchPoints : 0,
      webgpu: cfg._webgpu === true,
      // timezone/cores/languages/platform omitted → the engine handles them natively
      spoofGeo: cfg.spoofGeo !== false,
      geo: cfg.geo || null
    };
  }
  return {
    enabled: cfg.enabled !== false,
    _profileId: cfg._profileId || "",
    _fingerprintSeed: cfg._fingerprintSeed || cfg._profileId || "",
    spoofSkipHosts: Array.isArray(cfg._spoofSkipHosts) ? cfg._spoofSkipHosts : [],
    hardwareConcurrency: typeof cfg.hardwareConcurrency === "number" ? cfg.hardwareConcurrency : undefined,
    deviceMemory: typeof cfg.deviceMemory === "number" ? cfg.deviceMemory : undefined,
    // real-brave: navigator.platform MUST stay native so it agrees with the genuine
    // browser's userAgentData / Sec-CH-UA-Platform (both = the real host OS). A Mac
    // platform override on a Windows Brave would be an instant UA-vs-CH contradiction.
    // Only the patched-chromium engine can move platform coherently (C++ level).
    platform: opts.realBrowser ? "" : (cfg.platform || ""),
    _maxTouchPoints: typeof cfg._maxTouchPoints === "number" ? cfg._maxTouchPoints : 0,
    language: cfg.language || "",
    languages: Array.isArray(cfg.languages) ? cfg.languages : [],
    screen: cfg.screen || null,
    devicePixelRatio: Number(cfg._devicePixelRatio) || 0,
    blockCanvas: cfg.blockCanvas !== false,
    blockWebGL: cfg.blockWebGL !== false,
    blockAudio: cfg.blockAudio !== false,
    _gpuVendor: cfg._gpuVendor || "",
    _gpuRenderer: cfg._gpuRenderer || "",
    timezone: cfg.timezone || "",
    localeOffsetMinutes: typeof cfg.localeOffsetMinutes === "number" ? cfg.localeOffsetMinutes : 0,
    webgpu: cfg._webgpu === true,
    spoofGeo: cfg.spoofGeo !== false,
    geo: cfg.geo || null
  };
}

function buildManifest() {
  return {
    manifest_version: 3,
    name: "Profile Runtime",
    version: "1.0.0",
    description: "Per-profile runtime settings.",
    content_scripts: [
      {
        matches: ["<all_urls>"],
        js: ["fp.js"],
        run_at: "document_start",
        all_frames: true,
        match_about_blank: true,
        world: "MAIN"
      }
    ]
  };
}

// Write (regenerate) the per-profile extension into `destDir`. Returns the dir on
// success, or null on failure (the caller then launches without JS spoof rather
// than blocking the browser entirely).
function writeExtension(profileId, cfg, destDir, opts = {}) {
  try {
    fs.mkdirSync(destDir, { recursive: true });
    const json = JSON.stringify(extensionConfig(cfg, opts));
    const fpJs = SPOOF_BODY.replace("__PS_CFG__", json);
    fs.writeFileSync(path.join(destDir, "fp.js"), fpJs, "utf8");
    fs.writeFileSync(path.join(destDir, "manifest.json"), JSON.stringify(buildManifest(), null, 2), "utf8");
    return destDir;
  } catch (_) {
    return null;
  }
}

module.exports = { writeExtension, extensionConfig, safeId, MIN_CHROME_MAJOR, SPOOF_BODY };
