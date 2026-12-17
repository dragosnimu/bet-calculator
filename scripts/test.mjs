#!/usr/bin/env node
import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import { spawnSync } from "child_process";
const root = resolve(import.meta.dirname, "..");
let p = 0, f = 0;
function test(name, fn) { try { fn(); console.log(`  ✅ ${name}`); p++; } catch (e) { console.log(`  ❌ ${name}\n     → ${e.message}`); f++; } }
function assert(c, m) { if (!c) throw new Error(m); }

console.log("\n🧪 Teste pre-deploy\n");
console.log("📁 Fișiere:");
for (const f of ["package.json","next.config.js","Dockerfile","docker-compose.yml",".dockerignore","app/layout.jsx","app/page.jsx","app/api/prices/route.js","components/BETCalculator.jsx"]) {
  test(f, () => assert(existsSync(resolve(root, f)), `Lipsește: ${f}`));
}
console.log("\n📦 Package:");
test("dependențe corecte", () => {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert(pkg.dependencies?.next, "next lipsește");
  assert(pkg.dependencies?.xlsx, "xlsx lipsește");
});
console.log("\n🐳 Docker:");
test("Dockerfile valid", () => {
  const d = readFileSync(resolve(root, "Dockerfile"), "utf8");
  assert(d.includes("AS deps") && d.includes("AS builder") && d.includes("AS runner"), "multi-stage lipsește");
  assert(d.includes("HEALTHCHECK"), "healthcheck lipsește");
});
console.log("\n🔌 API:");
test("route.js scraping BVB cu regex", () => {
  const a = readFileSync(resolve(root, "app/api/prices/route.js"), "utf8");
  assert(a.includes("bvb.ro"), "URL BVB lipsește");
  assert(a.includes("regex") || a.includes("Regex") || a.includes("<td") || a.includes("cellRegex"), "nu folosește regex parsing");
  assert(!a.includes("cheerio"), "încă folosește cheerio!");
  assert(!a.includes("anthropic"), "încă folosește Anthropic!");
});
console.log("\n🧩 Component:");
test("client component valid", () => {
  const c = readFileSync(resolve(root, "components/BETCalculator.jsx"), "utf8");
  assert(c.includes('"use client"'), "use client lipsește");
  assert(c.includes("/api/prices"), "nu apelează /api/prices");
  assert(c.includes("xlsx"), "xlsx lipsește");
  for (const s of ["TLV","SNP","SNG","H2O","BRD","TGN","DIGI","EL","SNN"]) assert(c.includes(`"${s}"`), `${s} lipsește`);
});
console.log("\n🔒 Securitate:");
test("fără chei hardcodate", () => {
  for (const f of ["components/BETCalculator.jsx","app/api/prices/route.js"]) {
    assert(!readFileSync(resolve(root, f), "utf8").includes("sk-ant-"), `Cheie în ${f}!`);
  }
});

// Suita de regresie de securitate a worker-ului (autorizare Telegram, escapare HTML, invarianti TA).
console.log("\n🔒 Worker (securitate):");
const sec = spawnSync(process.execPath, [resolve(root, "scripts/test-worker-security.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(sec.stdout || "");
if (sec.stderr) process.stderr.write(sec.stderr);
test("regresie securitate worker (test-worker-security.mjs)", () => {
  assert(sec.status === 0, `suita de securitate a picat (exit ${sec.status})`);
});

// Suita instrumentului EXTRA 4GLD (Xetra-Gold): fetcher Yahoo, praguri EUR 3%/3%, excludere news/anunturi.
console.log("\n🥇 Worker (4GLD extra):");
const gold = spawnSync(process.execPath, [resolve(root, "scripts/test-worker-gold.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(gold.stdout || "");
if (gold.stderr) process.stderr.write(gold.stderr);
test("regresie 4GLD worker (test-worker-gold.mjs)", () => {
  assert(gold.status === 0, `suita 4GLD a picat (exit ${gold.status})`);
});

// Suita rendererului de grafice PNG (font bitmap, axe/scala, legenda, PNG valid).
console.log("\n🖼️  Grafic PNG:");
const png = spawnSync(process.execPath, [resolve(root, "scripts/test-png-chart.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(png.stdout || "");
if (png.stderr) process.stderr.write(png.stderr);
test("renderer grafic PNG (test-png-chart.mjs)", () => {
  assert(png.status === 0, `suita PNG a picat (exit ${png.status})`);
});

// Hermes API (site): auth/garzi, forme de citire, validarea scrierilor, coada + jurnal.
console.log("\n🔐 Hermes API (site):");
test("rute Hermes + proxy (fost middleware) prezente, fara secrete hardcodate", () => {
  const routes = ["health", "prices", "instruments", "status", "changes", "alerts/mute", "alerts/unmute", "thresholds/drop", "watchlist/add", "watchlist/remove"];
  for (const r of routes) assert(existsSync(resolve(root, `app/api/hermes/v1/${r}/route.js`)), `Lipsește ruta ${r}`);
  const mw = readFileSync(resolve(root, "proxy.js"), "utf8"); // Next 16: middleware.js -> proxy.js
  assert(mw.includes("/api/hermes/:path*") && mw.includes("looksProxied"), "proxy Hermes incomplet");
  for (const f of ["lib/hermes/auth.mjs", "lib/hermes/handlers.mjs", "lib/hermes/net.mjs", "scripts/hermes-shared.mjs"]) {
    const t = readFileSync(resolve(root, f), "utf8");
    assert(!t.includes("sk-ant-") && !/HERMES_(READ|WRITE)_TOKEN\s*=\s*["'`][^"'`]/.test(t), `secret hardcodat in ${f}`);
  }
  assert(readFileSync(resolve(root, "lib/hermes/auth.mjs"), "utf8").includes("timingSafeEqual"), "comparatie constant-time lipsa");
});
test("docker-compose: token-uri Hermes doar pe site, volum /data montat pe site", () => {
  const dc = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
  assert(dc.includes("HERMES_READ_TOKEN=${HERMES_READ_TOKEN:-}") && dc.includes("HERMES_WRITE_TOKEN=${HERMES_WRITE_TOKEN:-}"), "token-urile Hermes nu sunt pasate site-ului");
  const web = dc.split("bet-alert-worker:")[0];
  assert(/volumes:\s*\n\s*- alert-data:\/data/.test(web), "site-ul nu monteaza volumul alert-data:/data");
  const worker = dc.split("bet-alert-worker:")[1] || "";
  assert(/- HERMES_READ_TOKEN=\s*\n/.test(worker) && /- HERMES_WRITE_TOKEN=\s*\n/.test(worker), "worker-ul nu trebuie sa primeasca token-urile Hermes");
});
const hapi = spawnSync(process.execPath, [resolve(root, "scripts/test-hermes-api.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(hapi.stdout || "");
if (hapi.stderr) process.stderr.write(hapi.stderr);
test("Hermes API (test-hermes-api.mjs)", () => {
  assert(hapi.status === 0, `suita Hermes API a picat (exit ${hapi.status})`);
});

// Hermes — partea de worker: aplicarea comenzilor, re-validare, dedup, jurnal, efect in checkPrices.
console.log("\n⚙️  Hermes (worker):");
const hwk = spawnSync(process.execPath, [resolve(root, "scripts/test-hermes-worker.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(hwk.stdout || "");
if (hwk.stderr) process.stderr.write(hwk.stderr);
test("Hermes worker (test-hermes-worker.mjs)", () => {
  assert(hwk.status === 0, `suita Hermes worker a picat (exit ${hwk.status})`);
});

// Kill-switch ALERTS_ENABLED: oprit => zero fetch/Telegram, worker idle in viata; pornit => neschimbat.
console.log("\n🛑 Worker (kill-switch ALERTS_ENABLED):");
const kill = spawnSync(process.execPath, [resolve(root, "scripts/test-worker-killswitch.mjs")], { encoding: "utf8", timeout: 90000 });
process.stdout.write(kill.stdout || "");
if (kill.stderr) process.stderr.write(kill.stderr);
test("kill-switch alerte (test-worker-killswitch.mjs)", () => {
  assert(kill.status === 0, `suita kill-switch a picat (exit ${kill.status})`);
});
test("docker-compose: alertele OPRITE implicit pe worker", () => {
  const worker = readFileSync(resolve(root, "docker-compose.yml"), "utf8").split("bet-alert-worker:")[1] || "";
  assert(worker.includes("ALERTS_ENABLED=${ALERTS_ENABLED:-false}"), "worker-ul trebuie sa aiba ALERTS_ENABLED=${ALERTS_ENABLED:-false}");
});

// Flux necontrolat titluri RSS -> LLM -> Telegram: sanitizare, allowlist link-uri, rezumat fara link-uri.
console.log("\n📰 News (securitate):");
const newsSec = spawnSync(process.execPath, [resolve(root, "scripts/test-news-security.mjs")], { encoding: "utf8", timeout: 60000 });
process.stdout.write(newsSec.stdout || "");
if (newsSec.stderr) process.stderr.write(newsSec.stderr);
test("regresie securitate news (test-news-security.mjs)", () => {
  assert(newsSec.status === 0, `suita news a picat (exit ${newsSec.status})`);
});

console.log("\n🐳 Container / Next 16 (regresii):");
test("proxy.js exporta `proxy` (Next 16), middleware.js nu mai exista", () => {
  const px = readFileSync(resolve(root, "proxy.js"), "utf8");
  assert(/export\s+(async\s+)?function\s+proxy\s*\(/.test(px), "proxy.js trebuie sa exporte functia `proxy`");
  assert(!existsSync(resolve(root, "middleware.js")), "middleware.js si proxy.js simultan => Next 16 da eroare la build");
  assert(!/runtime\s*[:=]\s*["']edge["']/.test(px), "proxy-ul trebuie sa ruleze pe Node (edge nu e suportat in Next 16)");
});
test(".dockerignore exclude secretele locale si .git", () => {
  const di = readFileSync(resolve(root, ".dockerignore"), "utf8").split(/\r?\n/).map((l) => l.trim());
  for (const e of [".env", ".git", "node_modules", "**/token*.txt", "**/telegram*.txt", "*.jpeg"]) assert(di.includes(e), `.dockerignore nu contine ${e}`);
});
test("docker-compose: healthcheck web pe 127.0.0.1 (localhost -> ::1, Next asculta doar IPv4)", () => {
  const web = (readFileSync(resolve(root, "docker-compose.yml"), "utf8").split("bet-alert-worker:")[0]) || "";
  assert(web.includes("http://127.0.0.1:3000/"), "healthcheck-ul web trebuie sa foloseasca 127.0.0.1");
});
test("worker: kill-switch fail-closed in cod (default oprit fara variabila)", () => {
  const w = readFileSync(resolve(root, "scripts/price-alert-worker.mjs"), "utf8");
  assert(w.includes("parseAlertsEnabled(process.env.ALERTS_ENABLED)"), "ALERTS_ENABLED nu e citit prin parseAlertsEnabled");
  assert(/isMain\s*&&\s*!ALERTS_ENABLED/.test(w), "ramura idle (isMain && !ALERTS_ENABLED) lipseste");
});

console.log("\n" + "═".repeat(45));
console.log(`  ${p + f} teste | ✅ ${p} | ❌ ${f}`);
console.log("═".repeat(45) + "\n");
process.exit(f > 0 ? 1 : 0);
