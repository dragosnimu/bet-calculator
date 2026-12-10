#!/usr/bin/env node
// Teste Hermes API (site): autentificare, garzi de retea, forma raspunsurilor de citire,
// validarea scrierilor, coada de comenzi (inbox atomic) si jurnalul de schimbari.
// Handler-ele din lib/hermes/ nu depind de Next.js -> le apelam direct cu Request/Response.
// FARA retea (preturile vin dintr-un stub). Ruleaza standalone sau din scripts/test.mjs.
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmp = mkdtempSync(join(tmpdir(), "bet-hermes-api-"));
const stateFile = join(tmp, "alert-state.json");
const inbox = join(tmp, "hermes-inbox");
const logFile = join(tmp, "hermes-changes.jsonl");
process.env.ALERT_STATE_FILE = stateFile;

const READ = "r".repeat(40);
const WRITE = "w".repeat(40);
const SECRET_TG = "123456:TEST-SECRET-TELEGRAM-TOKEN-should-never-leak";
const SECRET_CHAT = "987654321012";
process.env.TELEGRAM_BOT_TOKEN = SECRET_TG;
process.env.TELEGRAM_CHAT_ID = SECRET_CHAT;
process.env.ANTHROPIC_API_KEY = "sk-ant-test-should-never-leak";

const H = await import(new URL("../lib/hermes/handlers.mjs", import.meta.url).href);
const N = await import(new URL("../lib/hermes/net.mjs", import.meta.url).href);
const S = await import(new URL("./hermes-shared.mjs", import.meta.url).href);

let p = 0, f = 0;
const fails = [];
async function testA(name, fn) { try { await fn(); console.log(`  ✅ ${name}`); p++; } catch (e) { console.log(`  ❌ ${name}\n     → ${e.message}`); fails.push(name); f++; } }
function assert(c, m) { if (!c) throw new Error(m); }

const BASE = "http://127.0.0.1:3001/api/hermes/v1";
function req(path, { method = "GET", token, headers = {}, body, ct = "application/json" } = {}) {
  const h = { host: "127.0.0.1:3001", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined && ct) h["content-type"] = ct;
  return new Request(BASE + path, { method, headers: h, body });
}
const setTokens = (r, w) => {
  if (r == null) delete process.env.HERMES_READ_TOKEN; else process.env.HERMES_READ_TOKEN = r;
  if (w == null) delete process.env.HERMES_WRITE_TOKEN; else process.env.HERMES_WRITE_TOKEN = w;
};
const seed = (extra = {}) => {
  rmSync(inbox, { recursive: true, force: true });
  rmSync(logFile, { force: true });
  writeFileSync(stateFile, JSON.stringify({
    day: "2026-12-09", updatedAt: new Date().toISOString(), lastCycleAt: new Date().toISOString(), tgOffset: 4242,
    runtime: { intervalMin: 15, dropStepDefault: 3, riseStep: 1, tz: "Europe/Bucharest", marketOpenHour: 10, marketCloseHour: 18,
      telegramConfigured: true, hermesNotify: true, extras: [{ symbol: "4GLD", name: "Xetra-Gold", currency: "EUR", dropStep: 3, riseStep: 3 }] },
    annSeen: ["TLV|01.12.2026 12:30|Convocare AGA", "TLV|05.12.2026 09:05|Rezultate T3", "SNP|02.12.2026 10:00|Raport"],
    config: { dropStep: 2, dropStepBySymbol: { TLV: 1.5 }, watchAdd: ["AQ"], watchRemove: ["BRD"] },
    hermes: { lastAppliedAt: "2026-12-09T10:00:00Z", appliedTotal: 3, last: [] },
    symbols: {
      TLV: { name: "Banca Transilvania", ref: 30, last: 29.4, dropPct: -2, level: 1, riseLevel: 0, lastAlerted: 1, muted: true,
        trend: "down", trendMovePct: -1.2, sigScore: 40, sigStateNow: "BUY", sigBars: 50, taStance: "🟢↑", lastSigAt: 1765000000000,
        fund: { per: 9.88, pbv: 1.98, eps: 3.74, divy: 5.1, cap: 1e10 },
        sentiment: { score: -0.6, label: "negativ", summary: "rezumat", ts: 1765000000000, count: 3 },
        history: [{ t: "2026-12-09T08:00:00Z", p: 30 }, { t: "2026-12-09T08:15:00Z", p: 29.4 }], bars: [1, 2, 3] },
      SNP: { name: "OMV Petrom", ref: 1, last: 1.01, dropPct: 1, muted: false },
      AQ: { name: "AQ", ref: 2, last: 2, dropPct: 0, muted: false },
      "4GLD": { name: "Xetra-Gold", extra: true, currency: "EUR", ref: 100, last: 97, dropPct: -3, muted: false },
    },
    ...extra,
  }));
};
const noSecrets = (txt) => {
  for (const s of [SECRET_TG, SECRET_CHAT, "sk-ant-", READ, WRITE]) assert(!txt.includes(s), `raspunsul contine un secret (${s.slice(0, 6)}…)`);
};

console.log("\n🔐 Hermes API (site)\n");

// ---------------------------------------------------------------- AUTH
await testA("auth: dezactivat (env lipsa) => 404 la GET si POST, chiar cu token", async () => {
  seed(); setTokens(null, null);
  assert((await H.getStatus(req("/status", { token: READ }))).status === 404, "GET trebuie 404");
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: WRITE, body: '{"symbol":"TLV"}' }))).status === 404, "POST trebuie 404");
});
await testA("auth: token-uri sub 32 caractere => 404 (dezactivat)", async () => {
  seed(); setTokens("r".repeat(31), "w".repeat(31));
  assert((await H.getHealth(req("/health", { token: "r".repeat(31) }))).status === 404, "token scurt de citire trebuie 404");
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: "w".repeat(31), body: '{"symbol":"TLV"}' }))).status === 404, "token scurt de scriere trebuie 404");
});
await testA("auth: doar READ configurat => GET merge, scrierea e dezactivata (404)", async () => {
  seed(); setTokens(READ, null);
  assert((await H.getHealth(req("/health", { token: READ }))).status === 200, "GET cu read trebuie 200");
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: READ, body: '{"symbol":"TLV"}' }))).status === 404, "POST fara write token configurat trebuie 404");
});
await testA("auth: READ == WRITE => scrierea dezactivata (404)", async () => {
  seed(); setTokens(READ, READ);
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: READ, body: '{"symbol":"TLV"}' }))).status === 404, "token identic nu are voie sa scrie");
});
await testA("auth: lipsa / gresit / schema gresita => 401 cu WWW-Authenticate", async () => {
  seed(); setTokens(READ, WRITE);
  const r1 = await H.getStatus(req("/status"));
  assert(r1.status === 401 && /Bearer/.test(r1.headers.get("www-authenticate") || ""), "fara Authorization trebuie 401 + WWW-Authenticate");
  assert((await H.getStatus(req("/status", { token: "x".repeat(40) }))).status === 401, "token gresit (aceeasi lungime) trebuie 401");
  assert((await H.getStatus(req("/status", { token: READ + "x" }))).status === 401, "token cu sufix trebuie 401");
  assert((await H.getStatus(req("/status", { headers: { authorization: `Basic ${READ}` } }))).status === 401, "schema Basic trebuie 401");
  assert((await H.getStatus(req("/status", { headers: { authorization: `bearer  ${READ}` } }))).status === 401, "format Bearer stricat trebuie 401");
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: "x".repeat(40), body: '{"symbol":"TLV"}' }))).status === 401, "POST cu token gresit trebuie 401");
});
await testA("auth: READ pe scriere => 403; WRITE pe citire => 200; WRITE pe scriere => 202", async () => {
  seed(); setTokens(READ, WRITE);
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: READ, body: '{"symbol":"TLV"}' }))).status === 403, "read token pe POST trebuie 403");
  assert((await H.getStatus(req("/status", { token: WRITE }))).status === 200, "write token pe GET trebuie 200");
  assert((await H.postMute(req("/alerts/mute", { method: "POST", token: WRITE, body: '{"symbol":"TLV"}' }))).status === 202, "write token pe POST trebuie 202");
});
await testA("garzi: X-Forwarded-For public / lant, X-Real-IP, Forwarded, Host public sau lipsa => 404", async () => {
  seed(); setTokens(READ, WRITE);
  const bad = [
    { "x-forwarded-for": "8.8.8.8" }, { "x-forwarded-for": "127.0.0.1, 8.8.8.8" }, { "x-forwarded-for": "10.0.0.1,10.0.0.2" },
    { "x-real-ip": "127.0.0.1" }, { forwarded: "for=127.0.0.1" }, { host: "bet.mon-it.ro" }, { host: "31.220.93.242:3001" },
    { host: "127.0.0.1.evil.com" }, { "x-forwarded-for": "garbage" }, { "x-forwarded-for": "300.1.1.1" },
  ];
  for (const hd of bad) {
    assert((await H.getStatus(req("/status", { token: READ, headers: hd }))).status === 404, `GET cu ${JSON.stringify(hd)} trebuie 404`);
    assert((await H.postMute(req("/alerts/mute", { method: "POST", token: WRITE, headers: hd, body: '{"symbol":"TLV"}' }))).status === 404, `POST cu ${JSON.stringify(hd)} trebuie 404`);
  }
  // Host lipsa
  const noHost = new Request(BASE + "/status", { headers: { authorization: `Bearer ${READ}` } });
  assert((await H.getStatus(noHost)).status === 404, "fara Host trebuie 404");
  assert(!existsSync(inbox) || readdirSync(inbox).length === 0, "o cerere respinsa a ajuns totusi in inbox");
});
await testA("garzi: X-Forwarded-For pus de Next.js din socket (loopback / gateway Docker) => permis", async () => {
  seed(); setTokens(READ, WRITE);
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "172.18.0.1", "::ffff:172.17.0.1", "10.1.2.3", "192.168.1.1", "fd00::1"]) {
    assert((await H.getHealth(req("/health", { token: READ, headers: { "x-forwarded-for": ip } }))).status === 200, `XFF ${ip} trebuie permis`);
  }
  for (const host of ["localhost:3001", "127.0.0.1", "[::1]:3001", "LOCALHOST:3000"]) {
    assert((await H.getHealth(req("/health", { token: READ, headers: { host } }))).status === 200, `Host ${host} trebuie permis`);
  }
});
await testA("net: isLocalIp / isLoopbackHost — cazuri limita", async () => {
  for (const ip of ["8.8.8.8", "172.32.0.1", "172.15.0.1", "11.0.0.1", "192.169.0.1", "::", "2001:db8::1", "", "1.2.3", "127.0.0.1.1"]) assert(!N.isLocalIp(ip), `${ip} NU e local`);
  for (const ip of ["127.5.5.5", "172.31.255.255", "fe80::1", "FC00::1"]) assert(N.isLocalIp(ip), `${ip} e local`);
  for (const h of ["", null, "localhost.evil", "evil.com:3001", "127.0.0.1:abc", "127.0.0.1:3001 "]) assert(!N.isLoopbackHost(h), `${h} nu e loopback`);
});

// ---------------------------------------------------------------- READ
await testA("read: /health forma + fara secrete", async () => {
  seed(); setTokens(READ, WRITE);
  const r = await H.getHealth(req("/health", { token: READ }));
  const t = await r.text(); noSecrets(t);
  const j = JSON.parse(t);
  assert(j.ok === true && j.api === "v1", `forma health gresita: ${t}`);
  assert(r.headers.get("cache-control") === "no-store", "lipseste Cache-Control: no-store");
});
await testA("read: /status — config efectiva, watchlist, muted, hermes, fara secrete", async () => {
  seed(); setTokens(READ, WRITE);
  S.enqueueCommand(inbox, { type: "mute", symbol: "SNP" });
  const r = await H.getStatus(req("/status", { token: READ }));
  const t = await r.text(); noSecrets(t);
  const j = JSON.parse(t);
  assert(r.status === 200 && j.available === true, "status indisponibil");
  assert(j.config.dropPctDefault === 3 && j.config.dropPctGlobal === 2 && j.config.dropPctOverride === 2, `praguri globale gresite: ${JSON.stringify(j.config)}`);
  assert(j.config.dropPctBySymbol.TLV === 1.5, "override per simbol lipsa");
  const bySym = Object.fromEntries(j.watchlist.instruments.map((i) => [i.symbol, i]));
  assert(bySym.TLV.dropPct === 1.5 && bySym.SNP.dropPct === 2 && bySym["4GLD"].dropPct === 3, `prag efectiv gresit: ${JSON.stringify(bySym)}`);
  assert(bySym["4GLD"].risePct === 3 && bySym.SNP.risePct === 1, "risePct gresit");
  assert(JSON.stringify(j.muted) === '["TLV"]', `muted gresit: ${JSON.stringify(j.muted)}`);
  assert(j.watchlist.addedByHermes[0] === "AQ" && j.watchlist.removedByHermes[0] === "BRD", "added/removed gresit");
  assert(j.hermes.pendingCommands === 1 && j.hermes.appliedTotal === 3, `hermes gresit: ${JSON.stringify(j.hermes)}`);
  assert(typeof j.worker.stale === "boolean" && j.worker.stale === false, "worker.stale trebuie false (ciclu recent)");
  assert(j.config.telegramConfigured === true && !("tgOffset" in j), "campuri interne expuse");
});
await testA("read: /instruments — forma per instrument, anunturi sortate, filtru symbol, history", async () => {
  seed(); setTokens(READ, WRITE);
  const r = await H.getInstruments(req("/instruments", { token: READ }));
  const t = await r.text(); noSecrets(t);
  const j = JSON.parse(t);
  assert(j.available === true && j.instruments.length === 4, `numar instrumente gresit: ${j.instruments?.length}`);
  const tlv = j.instruments.find((i) => i.symbol === "TLV");
  for (const k of ["name", "last", "ref", "changePct", "muted", "thresholds", "alertLevels", "trend", "signal", "fundamentals", "sentiment", "announcements", "intraday"]) assert(k in tlv, `lipseste ${k}`);
  assert(tlv.changePct === -2 && tlv.muted === true && tlv.thresholds.dropPct === 1.5, "valori TLV gresite");
  assert(tlv.signal.score === 40 && tlv.signal.state === "BUY" && tlv.signal.stance === "up", `semnal gresit: ${JSON.stringify(tlv.signal)}`);
  assert(tlv.fundamentals.per === 9.88 && tlv.fundamentals.divYieldPct === 5.1, "fundamentale gresite");
  assert(tlv.sentiment.label === "negativ" && tlv.sentiment.score === -0.6, "sentiment gresit");
  assert(tlv.announcements.length === 2 && tlv.announcements[0].title === "Rezultate T3", `anunturi nesortate: ${JSON.stringify(tlv.announcements)}`);
  assert(!("points" in tlv.intraday) && !("bars" in tlv), "listarea completa nu trebuie sa includa serii brute");
  const g = j.instruments.find((i) => i.symbol === "4GLD");
  assert(g.extra === true && g.currency === "EUR" && g.fundamentals === null, "4GLD gresit");

  const one = await (await H.getInstruments(req("/instruments?symbol=tlv&history=1", { token: READ }))).json();
  assert(one.instruments.length === 1 && one.instruments[0].intraday.points.length === 2, "filtru symbol/history gresit");
  assert((await H.getInstruments(req("/instruments?symbol=TL%3BV", { token: READ }))).status === 400, "symbol invalid trebuie 400");
  assert((await H.getInstruments(req("/instruments?symbol=ZZZ", { token: READ }))).status === 404, "symbol necunoscut trebuie 404");
});
await testA("read: stare lipsa => available:false (fara crash)", async () => {
  rmSync(stateFile, { force: true }); setTokens(READ, WRITE);
  const a = await (await H.getInstruments(req("/instruments", { token: READ }))).json();
  const b = await (await H.getStatus(req("/status", { token: READ }))).json();
  assert(a.available === false && Array.isArray(a.instruments) && b.available === false, "trebuie available:false");
});
await testA("read: /prices refoloseste fetchPrices injectat, cache 60s, 502 la eroare, fara secrete", async () => {
  seed(); setTokens(READ, WRITE); H._resetPricesCache();
  let calls = 0;
  const fetchPrices = async () => { calls++; return { status: 200, body: { version: "2.11.0", updated: "x", count: 1, total: 20, live: 1,
    companies: [{ symbol: "TLV", name: "BANCA TRANSILVANIA", weight: 20.5, price: 36.68, priceKind: "ask", live: true, junk: SECRET_TG }] } }; };
  const r = await H.getPrices(req("/prices", { token: READ }), { fetchPrices });
  const t = await r.text(); noSecrets(t);
  const j = JSON.parse(t);
  assert(r.status === 200 && j.companies[0].buyPrice === 36.68 && j.companies[0].weightPct === 20.5 && j.companies[0].priceKind === "ask", `forma prices gresita: ${t}`);
  await H.getPrices(req("/prices", { token: READ }), { fetchPrices });
  assert(calls === 1, `cache-ul de 60s nu functioneaza (apeluri=${calls})`);
  H._resetPricesCache();
  const e = await H.getPrices(req("/prices", { token: READ }), { fetchPrices: async () => ({ status: 504, body: { error: "Timeout" } }) });
  assert(e.status === 502, "eroare upstream trebuie 502");
  H._resetPricesCache();
  const e2 = await H.getPrices(req("/prices", { token: READ }), { fetchPrices: async () => { throw new Error("boom " + SECRET_TG); } });
  noSecrets(await e2.text());
  assert((await H.getPrices(req("/prices"), { fetchPrices })).status === 401, "prices fara token trebuie 401");
});
await testA("read: /changes — limit validat (1..200)", async () => {
  seed(); setTokens(READ, WRITE);
  for (const l of ["0", "201", "abc", "-1", "1e2"]) assert((await H.getChanges(req(`/changes?limit=${l}`, { token: READ }))).status === 400, `limit=${l} trebuie 400`);
  const ok = await (await H.getChanges(req("/changes?limit=5", { token: READ }))).json();
  assert(Array.isArray(ok.changes), "changes trebuie lista");
});

// ---------------------------------------------------------------- WRITE
const post = (path, body, opts = {}) => H[{ "/alerts/mute": "postMute", "/alerts/unmute": "postUnmute", "/thresholds/drop": "postDropThreshold", "/watchlist/add": "postWatchAdd", "/watchlist/remove": "postWatchRemove" }[path]](
  req(path, { method: "POST", token: WRITE, body: typeof body === "string" ? body : JSON.stringify(body), ...opts }));

await testA("write: Content-Type, marime, JSON invalid, array, campuri nepermise => 4xx", async () => {
  seed(); setTokens(READ, WRITE);
  assert((await post("/alerts/mute", { symbol: "TLV" }, { ct: "text/plain" })).status === 415, "text/plain trebuie 415");
  assert((await post("/alerts/mute", { symbol: "TLV" }, { ct: "application/x-www-form-urlencoded" })).status === 415, "form trebuie 415");
  assert((await post("/alerts/mute", { symbol: "TLV", pad: "x".repeat(2000) }, { headers: { "content-length": "2030" } })).status === 413, "content-length mare trebuie 413");
  assert((await post("/alerts/mute", JSON.stringify({ symbol: "TLV", pad: "x".repeat(5000) }))).status === 413, "corp mare (stream) trebuie 413");
  assert((await post("/alerts/mute", "{bad json")).status === 400, "JSON invalid trebuie 400");
  assert((await post("/alerts/mute", "[1,2]")).status === 400, "array trebuie 400");
  assert((await post("/alerts/mute", "null")).status === 400, "null trebuie 400");
  assert((await post("/alerts/mute", { symbol: "TLV", extra: 1 })).status === 400, "camp necunoscut trebuie 400");
  assert((await post("/alerts/mute", { symbol: "TLV", type: "watch_remove" })).status === 400, "camp type in corp trebuie 400");
  assert((await post("/alerts/mute", { symbol: "TLV", pct: 3 })).status === 400, "pct pe mute trebuie 400");
  assert((await post("/alerts/mute", JSON.stringify({ symbol: "TLV", __proto__: { x: 1 } }).replace("}", ',"__proto__":{"type":"watch_remove"}}'))).status === 400, "__proto__ in corp trebuie 400");
  assert(!existsSync(inbox) || readdirSync(inbox).length === 0, "o cerere invalida a ajuns in inbox");
});
await testA("write: simboluri invalide si praguri in afara intervalului => 400", async () => {
  seed(); setTokens(READ, WRITE);
  for (const s of ["TLV;rm", "<b>", "TOOLONG", "", " ", 123, null, ["TLV"], "../x", "TL V"]) {
    assert((await post("/alerts/mute", { symbol: s })).status === 400, `mute symbol ${JSON.stringify(s)} trebuie 400`);
    assert((await post("/watchlist/add", { symbol: s })).status === 400, `watch_add ${JSON.stringify(s)} trebuie 400`);
  }
  assert((await post("/watchlist/add", { symbol: "ALL" })).status === 400, "watch_add ALL trebuie 400");
  for (const pct of [0, 0.49, 20.01, -3, "3", true, {}, [2]]) assert((await post("/thresholds/drop", { pct })).status === 400, `pct ${JSON.stringify(pct)} trebuie 400`);
  assert((await post("/thresholds/drop", {})).status === 400, "pct lipsa trebuie 400");
  assert((await post("/thresholds/drop", '{"pct":1e999}')).status === 400, "pct Infinity trebuie 400");
});
await testA("write: validare contra starii (necunoscut 422, deja urmarit 409, stare lipsa 503)", async () => {
  seed(); setTokens(READ, WRITE);
  assert((await post("/alerts/mute", { symbol: "ZZZ" })).status === 422, "mute necunoscut trebuie 422");
  assert((await post("/watchlist/add", { symbol: "TLV" })).status === 409, "watch_add deja urmarit trebuie 409");
  assert((await post("/watchlist/remove", { symbol: "ZZZ" })).status === 422, "watch_remove neurmarit trebuie 422");
  assert((await post("/watchlist/remove", { symbol: "BRD" })).status === 422, "watch_remove deja scos trebuie 422");
  assert((await post("/thresholds/drop", { symbol: "ZZZ", pct: 2 })).status === 422, "prag pe simbol neurmarit trebuie 422");
  rmSync(stateFile, { force: true });
  assert((await post("/alerts/mute", { symbol: "TLV" })).status === 503, "fara stare trebuie 503");
});
await testA("write: comanda valida => 202, fisier atomic in inbox, jurnal 'queued', stare neatinsa", async () => {
  seed(); setTokens(READ, WRITE);
  const before = readFileSync(stateFile, "utf8");
  const cases = [
    ["/alerts/mute", { symbol: "snp" }, { type: "mute", symbol: "SNP" }],
    ["/alerts/unmute", { symbol: "all" }, { type: "unmute", symbol: "ALL" }],
    ["/thresholds/drop", { pct: 2.345 }, { type: "set_drop_threshold", symbol: null, pct: 2.35 }],
    ["/thresholds/drop", { symbol: "TLV", pct: null }, { type: "set_drop_threshold", symbol: "TLV", pct: null }],
    ["/thresholds/drop", { symbol: "4GLD", pct: 5 }, { type: "set_drop_threshold", symbol: "4GLD", pct: 5 }],
    ["/watchlist/add", { symbol: "BRD" }, { type: "watch_add", symbol: "BRD" }],
    ["/watchlist/add", { symbol: "ONE" }, { type: "watch_add", symbol: "ONE" }],
    ["/watchlist/remove", { symbol: "AQ" }, { type: "watch_remove", symbol: "AQ" }],
  ];
  const ids = [];
  for (const [path, body, expect] of cases) {
    const r = await post(path, body);
    const j = await r.json();
    assert(r.status === 202 && j.status === "queued" && /^[0-9a-f-]{36}$/.test(j.id), `${path} ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(j)}`);
    assert(JSON.stringify(j.command) === JSON.stringify(expect), `comanda normalizata gresita: ${JSON.stringify(j.command)} vs ${JSON.stringify(expect)}`);
    ids.push(j.id);
  }
  const files = readdirSync(inbox);
  assert(files.length === cases.length && files.every((x) => /^\d{13}-[0-9a-f-]{36}\.json$/.test(x)), `fisiere inbox gresite: ${files}`);
  assert(!files.some((x) => x.endsWith(".tmp")), "a ramas un .tmp in inbox");
  const first = JSON.parse(readFileSync(join(inbox, S.listPending(inbox)[0]), "utf8"));
  assert(first.source === "hermes" && first.v === 1 && first.type === "mute" && ids.includes(first.id) && !Number.isNaN(Date.parse(first.ts)), `continut comanda gresit: ${JSON.stringify(first)}`);
  const log = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert(log.length === cases.length && log.every((e) => e.event === "queued" && e.source === "hermes" && e.ts && ids.includes(e.id)), "jurnal 'queued' incomplet");
  assert(readFileSync(stateFile, "utf8") === before, "site-ul a modificat alert-state.json (interzis)");
  const ch = await (await H.getChanges(req("/changes?limit=3", { token: READ }))).json();
  assert(ch.changes.length === 3 && ch.changes[0].id === ids[ids.length - 1], "GET /changes nu intoarce cele mai noi intai");
});
await testA("write: plafon de comenzi in asteptare => 503", async () => {
  seed(); setTokens(READ, WRITE);
  for (let i = 0; i < S.MAX_PENDING; i++) S.enqueueCommand(inbox, { type: "mute", symbol: "TLV" });
  assert((await post("/alerts/mute", { symbol: "TLV" })).status === 503, "peste plafon trebuie 503");
});

console.log(`\n  ${p + f} teste Hermes API | ✅ ${p} | ❌ ${f}`);
try { rmSync(tmp, { recursive: true, force: true }); } catch {}
if (f > 0) { console.log("  eșecuri: " + fails.join(", ")); process.exit(1); }
process.exit(0);
