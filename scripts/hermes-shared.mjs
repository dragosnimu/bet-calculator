// Hermes API — cod comun intre site (route handlers Next.js) si worker-ul de alerte.
//
// Calea de scriere (design): site-ul NU scrie niciodata in alert-state.json. Fiecare comanda
// aprobata devine un fisier separat in /data/hermes-inbox/ (scris atomic: temp + rename).
// Worker-ul e SINGURUL consumator: citeste fisierele, le re-valideaza, le aplica in starea lui
// (in aceeasi sectiune sincrona load->modify->save) si apoi le sterge. Un singur scriitor per
// fisier => nicio cursa intre cele doua procese. Fiecare pas (queued / applied / rejected) e
// adaugat in jurnalul append-only /data/hermes-changes.jsonl, cu source "hermes" + timestamp.
//
// Zero dependente: doar fs/path/crypto native. Fara retea.
import {
  readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readdirSync,
  unlinkSync, appendFileSync, statSync,
} from "fs";
import { dirname, join } from "path";
import { randomUUID } from "crypto";

export const HERMES_SOURCE = "hermes";
export const CMD_VERSION = 1;

// Simbol BVB: 1-5 caractere A-Z/0-9 (acelasi format ca parseConstituents). "ALL" e rezervat.
export const SYMBOL_RE = /^[A-Z0-9]{1,5}$/;
export const DROP_PCT_MIN = 0.5;
export const DROP_PCT_MAX = 20;
export const MAX_PENDING = 100;       // comenzi neaplicate in inbox (protectie la flood)
export const MAX_WATCH_ADD = 10;      // instrumente BVB adaugate peste top-10
export const MAX_WATCH_REMOVE = 20;
export const MAX_BODY_BYTES = 1024;
export const LOG_MAX_BYTES = 1024 * 1024; // rotatie jurnal la ~1 MB (pastram un .1)

export const COMMAND_TYPES = ["mute", "unmute", "set_drop_threshold", "watch_add", "watch_remove"];

// ---------- Cai ----------
export function statePath() {
  return process.env.ALERT_STATE_FILE || "/data/alert-state.json";
}
export function hermesPaths(stateFile = statePath()) {
  const dir = dirname(stateFile);
  return { stateFile, dir, inbox: join(dir, "hermes-inbox"), log: join(dir, "hermes-changes.jsonl") };
}

// ---------- Validare ----------
export function normSymbol(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

// Valideaza o comanda (de la HTTP sau citita din inbox). Returneaza { ok, cmd } sau { ok:false, error }.
// Strict: tip cunoscut, campuri cunoscute, tipuri corecte, intervale sane. Nu are acces la retea.
export function validateCommand(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "comanda trebuie sa fie un obiect JSON" };
  const type = raw.type;
  if (!COMMAND_TYPES.includes(type)) return { ok: false, error: "tip de comanda necunoscut" };
  const allowed = new Set(["type", "symbol", "pct"]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) return { ok: false, error: `camp nepermis: ${String(k).slice(0, 20)}` };

  if (type !== "set_drop_threshold" && "pct" in raw) return { ok: false, error: "pct nu e permis aici" };

  if (type === "mute" || type === "unmute") {
    if (typeof raw.symbol !== "string") return { ok: false, error: "symbol lipsa (simbol sau \"ALL\")" };
    const s = normSymbol(raw.symbol);
    if (!s) return { ok: false, error: "symbol invalid (format BVB: 1-5 caractere A-Z/0-9, sau \"ALL\")" };
    return { ok: true, cmd: { type, symbol: s } }; // "ALL" = toate instrumentele
  }
  if (type === "set_drop_threshold") {
    let symbol = null; // null = pragul global (actiunile BVB)
    if (raw.symbol !== undefined && raw.symbol !== null) {
      symbol = normSymbol(raw.symbol);
      if (!symbol) return { ok: false, error: "symbol invalid (format BVB: 1-5 caractere A-Z/0-9)" };
      if (symbol === "ALL") symbol = null;
    }
    const pct = raw.pct;
    if (pct === null) return { ok: true, cmd: { type, symbol, pct: null } }; // revenire la valoarea implicita
    if (typeof pct !== "number" || !Number.isFinite(pct)) return { ok: false, error: "pct trebuie sa fie un numar (sau null pentru default)" };
    if (pct < DROP_PCT_MIN || pct > DROP_PCT_MAX) return { ok: false, error: `pct trebuie in intervalul [${DROP_PCT_MIN}, ${DROP_PCT_MAX}]` };
    return { ok: true, cmd: { type, symbol, pct: Math.round(pct * 100) / 100 } };
  }
  // watch_add / watch_remove
  const s = normSymbol(raw.symbol);
  if (!s || s === "ALL") return { ok: false, error: "symbol invalid (format BVB: 1-5 caractere A-Z/0-9)" };
  return { ok: true, cmd: { type, symbol: s } };
}

// ---------- Config Hermes din stare (citita si de worker, si de site) ----------
const isPct = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// Normalizeaza state.config (scris doar de worker) intr-o forma sigura.
export function hermesConfigOf(state) {
  const c = (state && state.config) || {};
  const by = {};
  if (c.dropStepBySymbol && typeof c.dropStepBySymbol === "object") {
    for (const [k, v] of Object.entries(c.dropStepBySymbol)) if (SYMBOL_RE.test(k) && isPct(v)) by[k] = v;
  }
  const syms = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string" && SYMBOL_RE.test(x)) : []);
  return { dropStep: isPct(c.dropStep) ? c.dropStep : null, dropStepBySymbol: by, watchAdd: syms(c.watchAdd), watchRemove: syms(c.watchRemove) };
}
// Prag de scadere efectiv: override per simbol > override global (doar actiuni BVB) > implicit env.
export function resolveDropStep(cfg, sym, { extra = false, extraDefault, globalDefault }) {
  if (own(cfg.dropStepBySymbol, sym)) return cfg.dropStepBySymbol[sym];
  if (extra) return extraDefault ?? globalDefault;
  return cfg.dropStep ?? globalDefault;
}

// ---------- Inbox (spool de comenzi) ----------
export function ensureDir(d) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
}
// Lista fisierelor de comenzi in asteptare, in ordinea sosirii (numele incepe cu timestamp ms).
export function listPending(inbox) {
  try {
    return readdirSync(inbox).filter((f) => /^\d{13}-[0-9a-f-]{36}\.json$/.test(f)).sort();
  } catch {
    return [];
  }
}
// Prefixul numelui (ms) e strict crescator in proces: doua comenzi puse in aceeasi milisecunda
// altfel s-ar sorta dupa UUID (aleator) si s-ar aplica in alta ordine decat au venit.
let lastSeqMs = 0;
// Scrie atomic o comanda noua. Fisierul final apare doar dupa rename (worker-ul ignora .tmp).
export function enqueueCommand(inbox, cmd, { now = new Date() } = {}) {
  ensureDir(inbox);
  const id = randomUUID();
  const entry = { v: CMD_VERSION, id, ts: now.toISOString(), source: HERMES_SOURCE, ...cmd };
  lastSeqMs = Math.max(now.getTime(), lastSeqMs + 1);
  const name = `${String(lastSeqMs).padStart(13, "0")}-${id}.json`;
  const tmp = join(inbox, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
  renameSync(tmp, join(inbox, name));
  return entry;
}
export function readCommandFile(inbox, name) {
  try { return JSON.parse(readFileSync(join(inbox, name), "utf8")); } catch { return null; }
}
export function removeCommandFile(inbox, name) {
  try { unlinkSync(join(inbox, name)); return true; } catch { return false; }
}

// ---------- Jurnal append-only ----------
// O singura scriere per linie (appendFileSync, O_APPEND) => liniile nu se intrepatrund.
export function appendChange(logFile, entry) {
  try {
    ensureDir(dirname(logFile));
    try {
      if (statSync(logFile).size > LOG_MAX_BYTES) renameSync(logFile, `${logFile}.1`);
    } catch { /* fisier inexistent */ }
    appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), source: HERMES_SOURCE, ...entry }) + "\n", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
export function readChanges(logFile, limit = 50) {
  let txt = "";
  try { txt = readFileSync(logFile, "utf8"); } catch { return []; }
  const lines = txt.split("\n").filter(Boolean).slice(-limit);
  const out = [];
  for (const l of lines) { try { out.push(JSON.parse(l)); } catch { /* linie corupta: sarim */ } }
  return out.reverse(); // cele mai noi primele
}
