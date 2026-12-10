#!/usr/bin/env node
// Teste Hermes — partea de worker: aplicarea comenzilor din /data/hermes-inbox (mute/unmute,
// prag de scadere, lista urmarita), re-validarea fisierelor (nu sunt de incredere), dedup pe id,
// jurnalul append-only (applied/rejected), notificarea Telegram (dry-run) si efectul real al
// override-urilor in checkPrices (cu cursa watch_remove in timpul fetch-urilor).
// FARA retea — fetch e stubuit. Ruleaza standalone sau din scripts/test.mjs.
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmp = mkdtempSync(join(tmpdir(), "bet-hermes-wk-"));
const stateFile = join(tmp, "alert-state.json");
const inbox = join(tmp, "hermes-inbox");
const logFile = join(tmp, "hermes-changes.jsonl");
process.env.ALERT_STATE_FILE = stateFile;
process.env.ALERT_DROP_STEP = "3";
process.env.ALERT_RISE_STEP = "1";
process.env.GOLD_ENABLED = "true";
process.env.ANNOUNCE_ENABLED = "false";
process.env.SENTIMENT_ENABLED = "false";
process.env.TREND_ENABLED = "false";
process.env.SIGNAL_ENABLED = "false";
process.env.MARKET_OPEN_HOUR = "10";
process.env.MARKET_CLOSE_HOUR = "18";
process.env.ALERT_TZ = "Europe/Bucharest";
delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_CHAT_ID; // dry-run: mesajele apar in log
delete process.env.HERMES_NOTIFY_TELEGRAM;

const W = await import(new URL("./price-alert-worker.mjs", import.meta.url).href);
const S = await import(new URL("./hermes-shared.mjs", import.meta.url).href);

let p = 0, f = 0;
const fails = [];
async function testA(name, fn) { try { await fn(); console.log(`  ✅ ${name}`); p++; } catch (e) { console.log(`  ❌ ${name}\n     → ${e.message}`); fails.push(name); f++; } }
function assert(c, m) { if (!c) throw new Error(m); }
const captureLogs = async (fn) => {
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(" "));
  let ret; try { ret = await fn(); } finally { console.log = orig; }
  return { logs, ret };
};
const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));
const readLog = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const tgLines = (logs) => logs.filter((l) => l.includes("[DRY-RUN] Telegram") && l.includes("Hermes"));

const seed = (extra = {}) => {
  rmSync(inbox, { recursive: true, force: true });
  rmSync(logFile, { force: true });
  writeFileSync(stateFile, JSON.stringify({
    day: "2026-12-09", updatedAt: null, tgOffset: 7,
    symbols: {
      TLV: { name: "Banca Transilvania", ref: 30, last: 29.1, dropPct: -3, lastAlerted: 1, muted: false },
      SNP: { name: "OMV Petrom", ref: 1, last: 0.95, dropPct: -5, lastAlerted: 1, muted: true },
      "4GLD": { name: "Xetra-Gold", extra: true, currency: "EUR", ref: 100, last: 96, dropPct: -4, lastAlerted: 1, muted: false },
    },
    ...extra,
  }));
};
const q = (cmd) => S.enqueueCommand(inbox, cmd);
// Stub BVB: pagina de detaliu cu pret doar pentru simbolurile "existente".
const DETAIL = (last, ref) => `<table><tr><td>Ultimul pret</td><td>${last}</td></tr><tr><td>Pret referinta</td><td>${ref}</td></tr><tr><td>PER</td><td>9,5</td></tr></table>`;
const stubBvb = (exists = new Set(["AQ", "ONE"])) => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url); calls.push(u);
    const m = u.match(/[?&]s=([A-Z0-9]+)/);
    const html = m && exists.has(m[1]) ? DETAIL("10,00", "10,50") : "<html>no data</html>";
    return { ok: true, status: 200, text: async () => html, json: async () => ({ ok: true }) };
  };
  return calls;
};

console.log("\n⚙️  Hermes — aplicarea comenzilor in worker\n");

await testA("mute/unmute (simbol + ALL): stare, fisiere sterse, jurnal 'applied', notificare Telegram", async () => {
  seed(); stubBvb();
  const a = q({ type: "mute", symbol: "TLV" });
  const { logs, ret } = await captureLogs(() => W.applyHermesCommands());
  let st = readState();
  assert(st.symbols.TLV.muted === true, "TLV nu a fost oprit");
  assert(S.listPending(inbox).length === 0, "fisierul de comanda nu a fost sters");
  assert(ret[0].status === "applied" && ret[0].id === a.id, `rezultat gresit: ${JSON.stringify(ret)}`);
  const lg = readLog();
  assert(lg.length === 1 && lg[0].event === "applied" && lg[0].source === "hermes" && lg[0].id === a.id && lg[0].ts, `jurnal gresit: ${JSON.stringify(lg)}`);
  const tg = tgLines(logs);
  assert(tg.length === 1 && tg[0].includes("⚙️ Hermes: alerte oprite pentru TLV"), `notificare Telegram lipsa/gresita: ${tg}`);
  assert(st.hermes.lastAppliedAt && st.hermes.recentIds.includes(a.id) && st.hermes.appliedTotal === 1, "state.hermes neactualizat");
  assert(st.tgOffset === 7 && st.day === "2026-12-09", "campurile worker-ului au fost alterate");
  assert(st.runtime && st.runtime.dropStepDefault === 3 && st.runtime.telegramConfigured === false, "runtime lipsa din stare");
  assert(!/token|chat_?id|api_?key/i.test(JSON.stringify(Object.keys(st.runtime))), "runtime expune chei sensibile");

  q({ type: "unmute", symbol: "ALL" });
  const r2 = await captureLogs(() => W.applyHermesCommands());
  st = readState();
  assert(Object.values(st.symbols).every((s) => s.muted === false && s.lastAlerted === 0), "unmute ALL nu a reactivat tot / nu a resetat lastAlerted");
  assert(tgLines(r2.logs)[0].includes("toate instrumentele"), "notificare unmute ALL gresita");
});

await testA("mute simbol necunoscut => 'rejected' in jurnal, fara notificare, fisier sters", async () => {
  seed(); stubBvb();
  q({ type: "mute", symbol: "ZZZ" });
  const { logs, ret } = await captureLogs(() => W.applyHermesCommands());
  assert(ret[0].status === "rejected" && /necunoscut/.test(ret[0].reason), `trebuia respins: ${JSON.stringify(ret)}`);
  assert(readLog()[0].event === "rejected", "jurnal fara 'rejected'");
  assert(tgLines(logs).length === 0, "nu trebuie notificare pentru comenzi respinse");
  assert(S.listPending(inbox).length === 0, "fisier respins ramas in inbox");
});

await testA("prag de scadere: global (doar BVB), per simbol, reset la implicit, re-armare fara alerta retroactiva", async () => {
  seed(); stubBvb();
  q({ type: "set_drop_threshold", symbol: null, pct: 2 });
  q({ type: "set_drop_threshold", symbol: "TLV", pct: 1 });
  q({ type: "set_drop_threshold", symbol: "4GLD", pct: 5 });
  const { logs } = await captureLogs(() => W.applyHermesCommands());
  let st = readState();
  assert(st.config.dropStep === 2 && st.config.dropStepBySymbol.TLV === 1 && st.config.dropStepBySymbol["4GLD"] === 5, `config gresit: ${JSON.stringify(st.config)}`);
  assert(W.effectiveDropStep(st, "SNP", false) === 2, "SNP trebuie pe pragul global 2");
  assert(W.effectiveDropStep(st, "TLV", false) === 1, "TLV trebuie pe override 1");
  assert(W.effectiveDropStep(st, "4GLD", true, 3) === 5, "4GLD trebuie pe override 5");
  assert(W.effectiveDropStep({ config: { dropStep: 2 } }, "4GLD", true, 3) === 3, "pragul global NU se aplica instrumentelor extra");
  // re-armare: SNP -5% cu pas 2 => lastAlerted 2 ; TLV -3% cu pas 1 => 3 ; 4GLD -4% cu pas 5 => 0
  assert(st.symbols.SNP.lastAlerted === 2 && st.symbols.TLV.lastAlerted === 3 && st.symbols["4GLD"].lastAlerted === 0, `re-armare gresita: ${JSON.stringify(Object.fromEntries(Object.entries(st.symbols).map(([k, v]) => [k, v.lastAlerted])))}`);
  const lg = readLog();
  assert(lg[0].before.dropPct === 3 && lg[0].after.dropPct === 2, `before/after lipsa: ${JSON.stringify(lg[0])}`);
  assert(tgLines(logs)[0].split(" | ").length === 3, "trebuie o linie scurta per schimbare, intr-un singur mesaj");

  q({ type: "set_drop_threshold", symbol: "TLV", pct: null });
  q({ type: "set_drop_threshold", symbol: null, pct: null });
  await captureLogs(() => W.applyHermesCommands());
  st = readState();
  assert(st.config.dropStep === undefined && !("TLV" in st.config.dropStepBySymbol), `reset la implicit esuat: ${JSON.stringify(st.config)}`);
  assert(W.effectiveDropStep(st, "TLV", false) === 3, "TLV trebuie inapoi pe env (3)");

  q({ type: "set_drop_threshold", symbol: "ZZZ", pct: 2 });
  const { ret } = await captureLogs(() => W.applyHermesCommands());
  assert(ret[0].status === "rejected", "prag pe simbol neurmarit trebuia respins");
});

await testA("lista urmarita: add verificat pe bvb.ro (stub), add inexistent respins, add deja urmarit = no-op, remove/re-add", async () => {
  seed(); const calls = stubBvb(new Set(["AQ"]));
  q({ type: "watch_add", symbol: "AQ" });
  q({ type: "watch_add", symbol: "ZZZZ" });
  q({ type: "watch_add", symbol: "TLV" });
  const { logs, ret } = await captureLogs(() => W.applyHermesCommands());
  assert(ret[0].status === "applied" && ret[1].status === "rejected" && ret[2].status === "applied" && ret[2].noop, `rezultate gresite: ${JSON.stringify(ret.map((r) => r.status))}`);
  assert(calls.every((u) => u.startsWith("https://bvb.ro/")), `host nepermis apelat: ${calls}`);
  assert(!calls.some((u) => u.includes("s=TLV")), "simbol deja urmarit nu trebuie verificat in retea");
  let st = readState();
  assert(JSON.stringify(st.config.watchAdd) === '["AQ"]', `watchAdd gresit: ${JSON.stringify(st.config)}`);
  assert(tgLines(logs)[0].includes("AQ adăugat") && !tgLines(logs)[0].includes("TLV"), "notificare gresita (no-op nu se anunta)");

  q({ type: "watch_remove", symbol: "TLV" });
  q({ type: "watch_remove", symbol: "4GLD" });
  q({ type: "watch_remove", symbol: "AQ" });
  await captureLogs(() => W.applyHermesCommands());
  st = readState();
  assert(!("TLV" in st.symbols) && !("4GLD" in st.symbols), "intrarile scoase trebuie sterse din stare");
  assert(JSON.stringify(st.config.watchRemove) === '["TLV","4GLD"]' && st.config.watchAdd.length === 0, `config gresit: ${JSON.stringify(st.config)}`);

  q({ type: "watch_remove", symbol: "TLV" });
  q({ type: "mute", symbol: "TLV" });
  q({ type: "watch_add", symbol: "4GLD" });
  const r3 = await captureLogs(() => W.applyHermesCommands());
  assert(r3.ret[0].status === "rejected" && r3.ret[1].status === "rejected", "remove dublu / mute pe instrument scos trebuiau respinse");
  assert(r3.ret[2].status === "applied", "re-add 4GLD trebuia aplicat");
  assert(!readState().config.watchRemove.includes("4GLD"), "4GLD nu a fost readaugat");
});

await testA("fisiere ostile/corupte in inbox: re-validate, respinse, sterse; .tmp ignorat; dedup pe id", async () => {
  seed(); stubBvb();
  mkdirSync(inbox, { recursive: true });
  const id = "11111111-2222-3333-4444-555555555555";
  const nm = (n) => `${String(1700000000000 + n).padStart(13, "0")}-${id.slice(0, 35)}${n}.json`;
  const env = (n, o) => JSON.stringify({ v: 1, id: id.slice(0, 35) + n, ts: "2026-12-09T10:00:00Z", source: "hermes", ...o });
  writeFileSync(join(inbox, nm(1)), "{not json");
  writeFileSync(join(inbox, nm(2)), env(2, { type: "set_drop_threshold", pct: 99 }));
  writeFileSync(join(inbox, nm(3)), env(3, { type: "mute", symbol: "__proto__" }));
  writeFileSync(join(inbox, nm(4)), env(4, { type: "rm -rf", symbol: "TLV" }));
  writeFileSync(join(inbox, nm(5)), JSON.stringify({ v: 1, id: "not-a-uuid", source: "hermes", type: "mute", symbol: "TLV" }));
  writeFileSync(join(inbox, nm(6)), env(6, { type: "mute", symbol: "TLV", evil: 1 }));
  writeFileSync(join(inbox, nm(8)), env(8, { type: "mute", symbol: "TLV", source: "telegram" }));
  writeFileSync(join(inbox, nm(9)), "[1,2,3]");
  writeFileSync(join(inbox, `.${nm(7)}.tmp`), env(7, { type: "mute", symbol: "TLV" }));
  writeFileSync(join(inbox, "README.json"), "{}");
  const { ret } = await captureLogs(() => W.applyHermesCommands());
  assert(ret.length === 8 && ret.every((r) => r.status === "rejected"), `toate trebuiau respinse: ${JSON.stringify(ret.map((r) => r.status))}`);
  const st = readState();
  assert(st.symbols.TLV.muted === false && ({}).muted === undefined, "o comanda ostila a modificat starea / prototipul");
  assert(st.config === undefined, "o comanda respinsa a creat config");
  const left = readdirSync(inbox);
  assert(left.includes(`.${nm(7)}.tmp`) && left.includes("README.json") && left.length === 2, `fisiere ramase gresit: ${left}`);
  assert(readLog().filter((e) => e.event === "rejected").length === 8, "fiecare respingere trebuie jurnalizata");

  // dedup: acelasi id aplicat de doua ori (ex. stergere esuata) => a doua oara ignorat
  const c = q({ type: "mute", symbol: "SNP" });
  const raw = readFileSync(join(inbox, S.listPending(inbox)[0]), "utf8");
  await captureLogs(() => W.applyHermesCommands());
  writeFileSync(join(inbox, `${Date.now()}-${c.id}.json`), raw);
  const n0 = readLog().length;
  const { ret: r2, logs } = await captureLogs(() => W.applyHermesCommands());
  assert(r2[0].status === "duplicate" && readLog().length === n0 && tgLines(logs).length === 0, "comanda duplicata re-aplicata/jurnalizata");
});

await testA("jurnal: rotatie la ~1 MB (pastreaza .1), linii corupte ignorate la citire", async () => {
  rmSync(logFile, { force: true }); rmSync(`${logFile}.1`, { force: true });
  writeFileSync(logFile, "x".repeat(S.LOG_MAX_BYTES + 10) + "\n");
  assert(S.appendChange(logFile, { event: "applied", id: "a" }), "append esuat");
  assert(existsSync(`${logFile}.1`) && readLog().length === 1, "rotatia nu a functionat");
  writeFileSync(logFile, '{"event":"queued","id":"1"}\ngarbage\n{"event":"applied","id":"1"}\n');
  const r = S.readChanges(logFile, 10);
  assert(r.length === 2 && r[0].event === "applied", "citirea jurnalului nu ignora liniile corupte / ordinea gresita");
});

// ---- Integrare checkPrices: override-urile chiar schimba ce urmareste si cand alerteaza ----
const RealDate = Date;
function withFixedDate(iso, fn) {
  const FIXED = RealDate.parse(iso);
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [FIXED])); }
    static now() { return FIXED; }
  };
  return Promise.resolve().then(fn).finally(() => { globalThis.Date = RealDate; });
}
const SYMS = ["TLV", "SNP", "H2O", "SNG", "BRD", "TGN", "DIGI", "EL", "SNN", "M", "AQ", "ONE"];
const INDEX = `<table id="gvC">${SYMS.map((s, i) => `<tr><td>${s}</td><td>Firma ${s}</td><td>x</td><td>10,00</td><td>x</td><td>x</td><td>x</td><td>${(20 - i).toFixed(2).replace(".", ",")}</td></tr>`).join("")}</table>`;

await testA("checkPrices: watchRemove/watchAdd + prag global/per simbol aplicate; cursa watch_remove in timpul fetch-ului", async () => {
  seed({
    day: "2026-12-09",
    config: { dropStep: 2, dropStepBySymbol: { TLV: 1 }, watchAdd: ["ONE"], watchRemove: ["BRD"] },
    symbols: { BRD: { name: "BRD", muted: false } },
  });
  // TLV -1.5% (pas 1 => alerta), SNP -2.5% (pas global 2 => alerta), H2O -2.5% dar... tot global 2 => alerta,
  // SNG -1.5% (global 2 => fara alerta), ONE adaugat; BRD scos; DIGI scos "in timpul fetch-ului".
  const px = { TLV: ["9,85", "10,00"], SNP: ["9,75", "10,00"], H2O: ["9,75", "10,00"], SNG: ["9,85", "10,00"] };
  const fetched = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("IndicesProfiles")) return { ok: true, status: 200, text: async () => INDEX, json: async () => ({}) };
    if (u.includes("finance.yahoo.com")) return { ok: true, status: 200, text: async () => "", json: async () => ({ chart: { result: [{ meta: { regularMarketPrice: 100, chartPreviousClose: 100, currency: "EUR" } }] } }) };
    const m = u.match(/[?&]s=([A-Z0-9]+)/);
    if (m) {
      fetched.push(m[1]);
      if (m[1] === "DIGI") { // simulam o comanda watch_remove aplicata in timp ce checkPrices asteapta reteaua
        const st = JSON.parse(readFileSync(stateFile, "utf8"));
        st.config.watchRemove = [...st.config.watchRemove, "DIGI"];
        writeFileSync(stateFile, JSON.stringify(st));
      }
      const [last, ref] = px[m[1]] || ["10,00", "10,00"];
      return { ok: true, status: 200, text: async () => DETAIL(last, ref), json: async () => ({}) };
    }
    return { ok: true, status: 200, text: async () => "", json: async () => ({ ok: true }) };
  };
  const { logs } = await withFixedDate("2026-12-09T10:00:00Z", () => captureLogs(() => W.checkPrices())); // Mi 12:00 Bucuresti
  const st = readState();
  assert(!fetched.includes("BRD"), "BRD (scos) nu trebuia interogat");
  assert(fetched.includes("ONE") && "ONE" in st.symbols, "ONE (adaugat) trebuia urmarit");
  assert(!fetched.includes("AQ"), "AQ (#11 in indice, neadaugat) nu trebuia urmarit");
  assert(!("BRD" in st.symbols) && !("DIGI" in st.symbols), `intrari scoase recreate in stare: ${Object.keys(st.symbols)}`);
  assert("4GLD" in st.symbols, "4GLD trebuia procesat");
  const alerts = logs.filter((l) => l.includes("ALERTA "));
  assert(alerts.some((l) => /ALERTA TLV nivel −1%/.test(l)), `TLV trebuia alertat la pasul 1%: ${alerts}`);
  assert(alerts.some((l) => /ALERTA SNP nivel −2%/.test(l)), `SNP trebuia alertat la pasul global 2%: ${alerts}`);
  assert(!alerts.some((l) => l.includes("ALERTA SNG")), "SNG (-1.5% < 2%) nu trebuia alertat");
  assert(st.lastPriceCheckAt && st.runtime, "lastPriceCheckAt/runtime lipsa");
});

console.log(`\n  ${p + f} teste Hermes worker | ✅ ${p} | ❌ ${f}`);
try { rmSync(tmp, { recursive: true, force: true }); } catch {}
if (f > 0) { console.log("  eșecuri: " + fails.join(", ")); process.exit(1); }
process.exit(0);
