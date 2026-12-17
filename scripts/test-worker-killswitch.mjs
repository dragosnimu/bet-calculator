#!/usr/bin/env node
// Regresie pentru kill-switch-ul ALERTS_ENABLED din price-alert-worker.mjs:
//  - parseAlertsEnabled: doar true/1/yes (case-insensitive, cu spatii) => pornit; orice altceva => oprit;
//  - ALERTS_ENABLED lipsa / "false" / "0" / "off": ZERO fetch-uri externe (inclusiv Telegram),
//    o singura linie de log "Alerte OPRITE", procesul ramane in viata (nu iese -> fara crash-loop);
//  - ALERTS_ENABLED=true: comportamentul vechi (porneste buclele, face fetch catre Telegram).
// FARA retea — child-ul stubuieste globalThis.fetch.
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

let p = 0, f = 0;
const fails = [];
async function testA(name, fn) { try { await fn(); console.log(`  ✅ ${name}`); p++; } catch (e) { console.log(`  ❌ ${name}\n     → ${e.message}`); fails.push(name); f++; } }
function assert(c, m) { if (!c) throw new Error(m); }

const here = fileURLToPath(new URL(".", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "bet-kill-"));

console.log("\n🛑 Kill-switch ALERTS_ENABLED\n");

await testA("parseAlertsEnabled — true/1/yes pornesc, restul opresc", async () => {
  process.env.ALERT_STATE_FILE = join(tmp, "unit.json");
  const { parseAlertsEnabled } = await import("./price-alert-worker.mjs");
  for (const v of ["true", "TRUE", "True", "1", "yes", "YES", " yes "]) assert(parseAlertsEnabled(v) === true, `"${v}" ar trebui sa porneasca`);
  for (const v of [undefined, null, "", "false", "0", "no", "off", "on", "y", "2", "truee", "enabled"]) assert(parseAlertsEnabled(v) === false, `"${v}" ar trebui sa opreasca`);
});

function runChild(alertsEnabled) {
  const stateFile = join(tmp, `state-${String(alertsEnabled)}.json`);
  writeFileSync(stateFile, JSON.stringify({ day: null, updatedAt: null, tgOffset: 0, symbols: {} }));
  const env = {
    ...process.env, TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "111", ANTHROPIC_API_KEY: "sk-ant-stub",
    ALERT_STATE_FILE: stateFile, ANNOUNCE_ENABLED: "true", SENTIMENT_ENABLED: "true", GOLD_ENABLED: "true",
    MARKET_OPEN_HOUR: "0", MARKET_CLOSE_HOUR: "24", // bursa "deschisa" => cu alertele pornite s-ar face fetch
  };
  if (alertsEnabled === undefined) delete env.ALERTS_ENABLED; else env.ALERTS_ENABLED = alertsEnabled;
  const r = spawnSync(process.execPath, [join(here, "test-worker-killswitch-child.mjs")], { env, encoding: "utf8", timeout: 5000 });
  const line = (r.stdout || "").split(/\r?\n/).find((l) => l.startsWith("RESULT "));
  assert(line, `child fara RESULT (stdout=${JSON.stringify((r.stdout || "").slice(0, 300))} stderr=${JSON.stringify((r.stderr || "").slice(0, 300))})`);
  return { res: JSON.parse(line.slice("RESULT ".length)), stillAlive: r.error?.code === "ETIMEDOUT", status: r.status };
}

for (const v of [undefined, "false", "0", "off", "FALSE"]) {
  await testA(`ALERTS_ENABLED=${v === undefined ? "(lipsa)" : JSON.stringify(v)} — zero fetch, zero Telegram, idle in viata`, async () => {
    const { res, stillAlive, status } = runChild(v);
    assert(res.fetchCalls.length === 0, `fetch-uri externe cu alertele oprite: ${res.fetchCalls.join(", ")}`);
    assert(!res.logs.some((l) => l.includes("[DRY-RUN]")), "mesaj Telegram (dry-run) emis cu alertele oprite");
    const off = res.logs.filter((l) => l.includes("Alerte OPRITE"));
    assert(off.length === 1, `trebuie exact o linie "Alerte OPRITE" (gasite ${off.length})`);
    assert(!res.logs.some((l) => l.includes("Worker alerte pornit")), "worker-ul a pornit buclele desi alertele sunt oprite");
    assert(stillAlive, `procesul a iesit (status ${status}) — ar intra in crash-loop cu restart: unless-stopped`);
  });
}

await testA('ALERTS_ENABLED="yes" — comportament normal (bucle pornite, fetch catre Telegram)', async () => {
  const { res } = runChild("yes");
  assert(res.logs.some((l) => l.includes("Worker alerte pornit")), "worker-ul nu a pornit cu ALERTS_ENABLED=yes");
  assert(!res.logs.some((l) => l.includes("Alerte OPRITE")), "log de oprire cu alertele pornite");
  assert(res.fetchCalls.some((u) => u.includes("api.telegram.org")), "niciun apel Telegram cu alertele pornite");
});

console.log(`\n  ${p + f} teste kill-switch | ✅ ${p} | ❌ ${f}`);
if (f > 0) { console.log("  eșecuri: " + fails.join(", ")); process.exit(1); }
process.exit(0);
