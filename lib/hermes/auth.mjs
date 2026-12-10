// Hermes API — autentificare si garzi de retea (site public, fara login => strict).
//
// - Doua token-uri din env: HERMES_READ_TOKEN (GET) si HERMES_WRITE_TOKEN (GET + scrieri).
//   Lipsa / sub 32 caractere => API dezactivat (404). Daca cele doua sunt identice, scrierea e
//   dezactivata (un token de citire nu are voie sa poata scrie).
// - Comparatie constant-time: SHA-256 pe ambele parti + crypto.timingSafeEqual (lungimi egale).
// - Aparare in adancime: Hermes apeleaza direct 127.0.0.1:3001; orice cerere care pare trecuta
//   printr-un proxy (X-Real-IP / Forwarded / X-Forwarded-For cu IP public sau lant) sau cu un
//   Host non-loopback primeste 404 (aceeasi garda ruleaza si in middleware.js, pe tot /api/hermes).
import { createHash, timingSafeEqual } from "crypto";
import { looksProxied, isLoopbackHost } from "./net.mjs";

export const MIN_TOKEN_LEN = 32;

function envToken(name) {
  const v = process.env[name];
  return typeof v === "string" && v.length >= MIN_TOKEN_LEN ? v : null;
}
export function tokens() {
  const read = envToken("HERMES_READ_TOKEN");
  const w = envToken("HERMES_WRITE_TOKEN");
  return { read, write: w && w !== read ? w : null };
}
function safeEqual(a, b) {
  const ha = createHash("sha256").update(String(a), "utf8").digest();
  const hb = createHash("sha256").update(String(b), "utf8").digest();
  return timingSafeEqual(ha, hb);
}

const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
export function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...SEC_HEADERS, ...extra },
  });
}
export function notFound() {
  return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain", ...SEC_HEADERS } });
}

// Returneaza null daca cererea e autorizata, altfel Response-ul de eroare.
// write=true => doar token-ul de scriere.
export function guard(req, { write = false } = {}) {
  const t = tokens();
  if (write ? !t.write : !(t.read || t.write)) return notFound(); // dezactivat
  const h = req.headers;
  if (looksProxied(h)) return notFound();
  if (!isLoopbackHost(h.get("host"))) return notFound();

  const m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(h.get("authorization") || "");
  if (!m) return json(401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="hermes"' });
  const presented = m[1];
  // Calculam ambele comparatii (fara scurtcircuit) ca timpul sa nu depinda de care token a fost dat.
  const isWrite = t.write ? safeEqual(presented, t.write) : false;
  const isRead = t.read ? safeEqual(presented, t.read) : false;
  if (write) {
    if (isWrite) return null;
    if (isRead) return json(403, { error: "forbidden: token de citire folosit pentru o scriere" });
    return json(401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="hermes"' });
  }
  if (isWrite || isRead) return null;
  return json(401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="hermes"' });
}
