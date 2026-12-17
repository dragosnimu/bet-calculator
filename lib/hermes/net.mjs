// Garzi de retea pentru Hermes API — fara dependente Node (ruleaza si in proxy.js).
//
// Atentie: Next.js (14..16) completeaza SINGUR X-Forwarded-For cu adresa socket-ului cand header-ul
// lipseste (base-server: `x-forwarded-for ??= socket.remoteAddress`), si o face inainte de
// proxy (fostul middleware). Deci prezenta lui X-Forwarded-For nu poate fi folosita singura. Regula:
//   - X-Real-IP sau Forwarded prezente            -> proxy (Next nu le adauga niciodata);
//   - X-Forwarded-For cu lant ("a, b")            -> proxy;
//   - X-Forwarded-For cu un IP public             -> proxy (nginx pune IP-ul clientului);
//   - X-Forwarded-For = loopback/privat (socket-ul: 127.0.0.1 sau gateway-ul Docker 172.x.0.1) -> ok.
// IPv4/IPv6 loopback sau privat (RFC1918, ULA fc00::/7, link-local fe80::/10).
export function isLocalIp(ipRaw) {
  let ip = String(ipRaw || "").trim().toLowerCase();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (ip === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // fe80::/10
  return false;
}

export function looksProxied(headers) {
  if (headers.has("x-real-ip") || headers.has("forwarded")) return true;
  const xff = headers.get("x-forwarded-for");
  if (xff != null) {
    if (xff.includes(",")) return true; // lant de proxy-uri
    if (!isLocalIp(xff)) return true;   // IP public pus de un proxy
  }
  return false;
}

// Hermes apeleaza http://127.0.0.1:3001 (Host: 127.0.0.1:3001). Un vhost nginx cu
// `proxy_set_header Host $host` sau un acces direct pe IP-ul public au alt Host -> respins.
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
export function isLoopbackHost(host) {
  return LOOPBACK_HOST.test(String(host || ""));
}
