// Hermes API v1 — handler-e (fara dependente de Next.js, testabile direct cu Request/Response).
//
// Citire: starea worker-ului (/data/alert-state.json, read-only aici) + preturile live (prin
// logica existenta din /api/prices, injectata de route ca `fetchPrices`).
// Scriere: NU atinge alert-state.json. Pune o comanda in /data/hermes-inbox/ (atomic) pe care
// worker-ul o aplica in bucla lui; fiecare pas ajunge in /data/hermes-changes.jsonl.
//
// Informativ — fara executie de tranzactii, fara portofoliu/pozitii, fara sfaturi de investitii.
import { readFileSync } from "fs";
import { guard, json } from "./auth.mjs";
import {
  hermesPaths, validateCommand, enqueueCommand, listPending, appendChange, readChanges,
  hermesConfigOf, resolveDropStep, MAX_PENDING, MAX_BODY_BYTES, MAX_WATCH_ADD,
} from "../../scripts/hermes-shared.mjs";

export const API_VERSION = "v1";
const DISCLAIMER = "Informativ — nu constituie recomandare de investiție. Aplicația nu execută ordine.";
const PRICES_TTL_MS = 60_000;

// ---------- utilitare ----------
function readState(file) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s && typeof s === "object" ? s : null;
  } catch {
    return null;
  }
}
const num = (v, d = 2) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const str = (v, max = 300) => (typeof v === "string" ? v.slice(0, max) : null);
const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const STANCE = { "🟢↑": "up", "🔴↓": "down", "🟡→": "flat" };

function tzHour(tz, date = new Date()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", hour12: false })
      .formatToParts(date).map((x) => [x.type, x.value]));
    return { weekday: p.weekday, hour: Number(p.hour) };
  } catch {
    return null;
  }
}
function marketOpenNow(rt) {
  if (!rt) return null;
  const p = tzHour(rt.tz || "Europe/Bucharest");
  if (!p) return null;
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  return p.hour >= (rt.marketOpenHour ?? 10) && p.hour < (rt.marketCloseHour ?? 18);
}

// annSeen: chei "SIMBOL|dd.mm.yyyy hh:mm|titlu (primele 40 caractere)" — singura urma a anunturilor.
function announcementsBySymbol(state, perSymbol = 5) {
  const out = {};
  for (const k of Array.isArray(state.annSeen) ? state.annSeen : []) {
    if (typeof k !== "string") continue;
    const [sym, dt, ...rest] = k.split("|");
    const m = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})$/.exec(dt || "");
    if (!sym || !m) continue;
    const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4].padStart(2, "0")}:${m[5]}`;
    (out[sym] ||= []).push({ date: iso, title: rest.join("|").slice(0, 40) });
  }
  for (const k of Object.keys(out)) out[k] = out[k].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, perSymbol);
  return out;
}

function thresholdsFor(state, sym, s) {
  const rt = state.runtime || {};
  const cfg = hermesConfigOf(state);
  const extraDef = (rt.extras || []).find((e) => e.symbol === sym);
  const globalDefault = rt.dropStepDefault ?? null;
  return {
    dropPct: resolveDropStep(cfg, sym, { extra: !!s?.extra, extraDefault: extraDef?.dropStep, globalDefault }),
    risePct: s?.extra ? (extraDef?.riseStep ?? null) : (rt.riseStep ?? null),
    dropOverride: own(cfg.dropStepBySymbol, sym) ? cfg.dropStepBySymbol[sym] : null,
  };
}

function mapInstrument(state, sym, s, ann, { history = false } = {}) {
  const f = s.fund || {};
  const se = s.sentiment;
  const out = {
    symbol: sym,
    name: str(s.name, 120),
    extra: !!s.extra,
    currency: str(s.currency, 8) || "RON",
    last: num(s.last, 4),
    ref: num(s.ref, 4),
    changePct: num(s.dropPct, 2),
    muted: !!s.muted,
    thresholds: thresholdsFor(state, sym, s),
    alertLevels: { drop: s.level ?? 0, rise: s.riseLevel ?? 0, lastDropAlerted: s.lastAlerted ?? 0, lastRiseAlerted: s.lastRiseAlerted ?? 0 },
    trend: { state: str(s.trend, 10) || "none", movePct: num(s.trendMovePct, 2), notified: str(s.trendNotified, 10) },
    signal: {
      score: num(s.sigScore, 0), state: str(s.sigStateNow, 20) || "INSUFICIENT", bars: s.sigBars ?? (Array.isArray(s.bars) ? s.bars.length : 0),
      stance: STANCE[s.taStance] || null, lastNotified: str(s.sigNotified, 20), lastSignalAt: s.lastSigAt ? new Date(s.lastSigAt).toISOString() : null,
    },
    fundamentals: s.fund ? { per: num(f.per), pbv: num(f.pbv), eps: num(f.eps), divYieldPct: num(f.divy), marketCap: num(f.cap, 0) } : null,
    sentiment: se ? { score: num(se.score), label: str(se.label, 30), summary: str(se.summary, 400), headlines: se.count ?? null, at: se.ts ? new Date(se.ts).toISOString() : null } : null,
    announcements: ann[sym] || [],
    intraday: { samples: Array.isArray(s.history) ? s.history.length : 0, since: s.history?.[0]?.t ?? null },
  };
  if (history && Array.isArray(s.history)) out.intraday.points = s.history.slice(-48).map((h) => ({ t: h.t, p: num(h.p, 4) }));
  return out;
}

const parseSymbolParam = (v) => (v && /^[A-Za-z0-9]{1,5}$/.test(v) ? v.toUpperCase() : null);

// ---------- READ ----------
export async function getHealth(req) {
  const g = guard(req); if (g) return g;
  return json(200, { ok: true, api: API_VERSION, time: new Date().toISOString() });
}

let pricesCache = { at: 0, body: null };
export function _resetPricesCache() { pricesCache = { at: 0, body: null }; }

// fetchPrices: () => Promise<{ status, body }> — logica existenta din /api/prices (fara duplicare).
export async function getPrices(req, { fetchPrices }) {
  const g = guard(req); if (g) return g;
  const now = Date.now();
  if (!pricesCache.body || now - pricesCache.at > PRICES_TTL_MS) {
    let r;
    try { r = await fetchPrices(); } catch (e) { r = { status: 502, body: { error: "eroare la preluarea preturilor" } }; }
    if (!r || r.status !== 200 || !Array.isArray(r.body?.companies)) {
      return json(502, { error: str(r?.body?.error, 200) || "preturi indisponibile" });
    }
    pricesCache = { at: now, body: r.body };
  }
  const b = pricesCache.body;
  return json(200, {
    version: b.version ?? null, updated: b.updated ?? null, cachedForSec: Math.round((now - pricesCache.at) / 1000),
    count: b.count ?? b.companies.length, live: b.live ?? null, total: b.total ?? null,
    companies: b.companies.map((c) => ({ symbol: c.symbol, name: c.name, weightPct: num(c.weight, 4), buyPrice: num(c.price, 4), priceKind: c.priceKind, live: !!c.live })),
    note: "priceKind: ask = preț de cumpărare (Ask), last = ultima tranzacție, ref = închiderea anterioară. " + DISCLAIMER,
  });
}

export async function getInstruments(req) {
  const g = guard(req); if (g) return g;
  const url = new URL(req.url);
  const symRaw = url.searchParams.get("symbol");
  const sym = symRaw != null ? parseSymbolParam(symRaw) : null;
  if (symRaw != null && !sym) return json(400, { error: "symbol invalid" });
  const withHistory = url.searchParams.get("history") === "1";

  const { stateFile } = hermesPaths();
  const state = readState(stateFile);
  if (!state) return json(200, { available: false, instruments: [], note: "Starea worker-ului nu e disponibilă încă." });
  const symbols = state.symbols && typeof state.symbols === "object" ? state.symbols : {};
  const ann = announcementsBySymbol(state);
  let list = Object.entries(symbols).filter(([k, v]) => /^[A-Z0-9]{1,5}$/.test(k) && v && typeof v === "object");
  if (sym) {
    list = list.filter(([k]) => k === sym);
    if (!list.length) return json(404, { error: "instrument necunoscut" });
  }
  return json(200, {
    available: true, day: state.day ?? null, updatedAt: state.updatedAt ?? null, lastPriceCheckAt: state.lastPriceCheckAt ?? null,
    marketOpenNow: marketOpenNow(state.runtime),
    instruments: list.map(([k, v]) => mapInstrument(state, k, v, ann, { history: withHistory && !!sym })),
    note: DISCLAIMER,
  });
}

export async function getStatus(req) {
  const g = guard(req); if (g) return g;
  const { stateFile, inbox } = hermesPaths();
  const state = readState(stateFile);
  const pending = listPending(inbox).length;
  if (!state) return json(200, { available: false, pendingCommands: pending, note: "Starea worker-ului nu e disponibilă încă." });
  const rt = state.runtime || null;
  const cfg = hermesConfigOf(state);
  const symbols = state.symbols && typeof state.symbols === "object" ? state.symbols : {};
  const lastCycle = Date.parse(state.lastCycleAt || state.updatedAt || "");
  const intervalMin = rt?.intervalMin ?? 15;
  const instruments = Object.entries(symbols).filter(([k]) => /^[A-Z0-9]{1,5}$/.test(k)).map(([k, s]) => ({
    symbol: k, name: str(s?.name, 120), extra: !!s?.extra, muted: !!s?.muted, ...(({ dropPct, risePct }) => ({ dropPct, risePct }))(thresholdsFor(state, k, s)),
  }));
  return json(200, {
    available: true,
    worker: {
      updatedAt: state.updatedAt ?? null, lastCycleAt: state.lastCycleAt ?? null, lastPriceCheckAt: state.lastPriceCheckAt ?? null,
      day: state.day ?? null, marketOpenNow: marketOpenNow(rt),
      stale: Number.isFinite(lastCycle) ? Date.now() - lastCycle > 3 * intervalMin * 60_000 : null,
    },
    config: rt ? {
      intervalMin: rt.intervalMin, tz: rt.tz, marketHours: [rt.marketOpenHour, rt.marketCloseHour],
      dropPctDefault: rt.dropStepDefault, dropPctGlobal: cfg.dropStep ?? rt.dropStepDefault, dropPctOverride: cfg.dropStep,
      dropPctBySymbol: cfg.dropStepBySymbol, risePct: rt.riseStep,
      trendEnabled: rt.trendEnabled, signalEnabled: rt.signalEnabled, announceEnabled: rt.announceEnabled, sentimentEnabled: rt.sentimentEnabled,
      telegramConfigured: rt.telegramConfigured, hermesNotify: rt.hermesNotify, signal: rt.signal, extras: rt.extras,
    } : null,
    watchlist: { count: instruments.length, instruments, addedByHermes: cfg.watchAdd, removedByHermes: cfg.watchRemove },
    muted: instruments.filter((i) => i.muted).map((i) => i.symbol),
    hermes: {
      pendingCommands: pending, lastAppliedAt: state.hermes?.lastAppliedAt ?? null, appliedTotal: state.hermes?.appliedTotal ?? 0,
      recent: Array.isArray(state.hermes?.last) ? state.hermes.last : [],
    },
    note: "Mute-urile (din Telegram sau Hermes) se resetează automat la începutul fiecărei zile de tranzacționare.",
  });
}

export async function getChanges(req) {
  const g = guard(req); if (g) return g;
  const url = new URL(req.url);
  const lRaw = url.searchParams.get("limit");
  let limit = 50;
  if (lRaw != null) {
    if (!/^\d{1,3}$/.test(lRaw) || Number(lRaw) < 1 || Number(lRaw) > 200) return json(400, { error: "limit trebuie intre 1 si 200" });
    limit = Number(lRaw);
  }
  const { log } = hermesPaths();
  return json(200, { changes: readChanges(log, limit) });
}

// ---------- WRITE ----------
// Citeste un corp JSON limitat (Content-Type application/json, <= MAX_BODY_BYTES, UTF-8 valid).
export async function readJsonBody(req, max = MAX_BODY_BYTES) {
  const ct = req.headers.get("content-type") || "";
  if (!/^application\/json\s*(;\s*charset=utf-8\s*)?$/i.test(ct.trim())) return { error: json(415, { error: "Content-Type trebuie sa fie application/json" }) };
  const cl = req.headers.get("content-length");
  if (cl != null && (!/^\d+$/.test(cl) || Number(cl) > max)) return { error: json(413, { error: `corp prea mare (max ${max} octeti)` }) };
  if (!req.body) return { error: json(400, { error: "corp JSON lipsa" }) };
  const reader = req.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { try { await reader.cancel(); } catch {} return { error: json(413, { error: `corp prea mare (max ${max} octeti)` }) }; }
    chunks.push(value);
  }
  const buf = new Uint8Array(total); let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return { error: json(400, { error: "UTF-8 invalid" }) }; }
  let body;
  try { body = JSON.parse(text); } catch { return { error: json(400, { error: "JSON invalid" }) }; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: json(400, { error: "corpul trebuie sa fie un obiect JSON" }) };
  return { body };
}

function watchedSet(state) {
  const cfg = hermesConfigOf(state);
  const set = new Set(Object.keys(state.symbols || {}).filter((k) => /^[A-Z0-9]{1,5}$/.test(k)));
  for (const s of cfg.watchAdd) set.add(s);
  for (const e of state.runtime?.extras || []) if (typeof e?.symbol === "string") set.add(e.symbol);
  for (const s of cfg.watchRemove) set.delete(s);
  return set;
}

// Verificari contra universului cunoscut (starea worker-ului). Worker-ul re-valideaza la aplicare.
function checkAgainstState(cmd, state) {
  const symbols = state.symbols || {};
  const watched = watchedSet(state);
  const cfg = hermesConfigOf(state);
  switch (cmd.type) {
    case "mute": case "unmute":
      if (cmd.symbol !== "ALL" && !own(symbols, cmd.symbol)) return [422, "instrument necunoscut (nu e in starea worker-ului)"];
      return null;
    case "set_drop_threshold":
      if (cmd.symbol && !watched.has(cmd.symbol)) return [422, "instrumentul nu e in lista urmarita"];
      return null;
    case "watch_add":
      if (watched.has(cmd.symbol)) return [409, "instrumentul e deja urmarit"];
      if (!cfg.watchRemove.includes(cmd.symbol) && cfg.watchAdd.length >= MAX_WATCH_ADD) return [409, `limita de ${MAX_WATCH_ADD} instrumente adaugate atinsa`];
      return null;
    case "watch_remove":
      if (!watched.has(cmd.symbol)) return [422, "instrumentul nu e in lista urmarita"];
      return null;
    default:
      return [400, "tip necunoscut"];
  }
}

async function queueWrite(req, type) {
  const g = guard(req, { write: true }); if (g) return g;
  const { body, error } = await readJsonBody(req);
  if (error) return error;
  if (own(body, "type")) return json(400, { error: "camp nepermis: type" });
  const v = validateCommand({ ...body, type });
  if (!v.ok) return json(400, { error: v.error });

  const { stateFile, inbox, log } = hermesPaths();
  const state = readState(stateFile);
  if (!state) return json(503, { error: "starea worker-ului nu e disponibila; reincearca dupa prima rulare" });
  const bad = checkAgainstState(v.cmd, state);
  if (bad) return json(bad[0], { error: bad[1] });
  if (listPending(inbox).length >= MAX_PENDING) return json(503, { error: "prea multe comenzi in asteptare; worker-ul nu le-a aplicat inca" });

  let entry;
  try { entry = enqueueCommand(inbox, v.cmd); }
  catch { return json(500, { error: "nu am putut inregistra comanda" }); }
  appendChange(log, { event: "queued", id: entry.id, type: entry.type, symbol: entry.symbol ?? null, pct: entry.pct ?? null });
  return json(202, {
    id: entry.id, status: "queued", command: v.cmd, queuedAt: entry.ts,
    note: "Worker-ul aplică comanda în câteva secunde; rezultatul apare în GET /api/hermes/v1/changes.",
  });
}

export const postMute = (req) => queueWrite(req, "mute");
export const postUnmute = (req) => queueWrite(req, "unmute");
export const postDropThreshold = (req) => queueWrite(req, "set_drop_threshold");
export const postWatchAdd = (req) => queueWrite(req, "watch_add");
export const postWatchRemove = (req) => queueWrite(req, "watch_remove");
