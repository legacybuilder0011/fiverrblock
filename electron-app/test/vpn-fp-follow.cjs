// node test/vpn-fp-follow.cjs — the guard's "allowed?" call applies a new VPN
// exit to the fingerprint and returns fpVersion (the guard reloads on a bump).
const Module = require("module");
const realLoad = Module._load;
Module._load = (req, ...rest) => (req === "electron" ? { app: { getPath: () => require("os").tmpdir() } } : realLoad(req, ...rest));
const assert = require("assert");
const vpn = require("../src/browser-vpn");
(async () => {
  const seen = [];
  const url = await vpn.connectionPage({ extension: "VPN", realIp: "9.9.9.9", next: [], onConnected: async () => ({}),
    checkIp: async () => null, onExit: async (ip) => { seen.push(ip); return 2; } });
  const ask = async (ip) => JSON.parse(await new Promise((r) => require("http").get(url + "allowed?ip=" + ip, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => r(b)); })));
  assert.deepStrictEqual(await ask("1.2.3.4"), { ok: true, fpVersion: 2 });
  assert.deepStrictEqual(await ask("9.9.9.9"), { ok: true, fpVersion: 0 }, "real IP never applied");
  assert.deepStrictEqual(seen, ["1.2.3.4"]);
  console.log("vpn-fp-follow ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
