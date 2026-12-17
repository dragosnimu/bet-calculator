# Hermes API (v1) — API de mașină pentru asistentul Hermes

API mic și strict prin care **Hermes Agent** (asistentul AI care rulează pe același VPS, ca
utilizator neprivilegiat) poate **citi** datele aplicației BET și poate face **câteva schimbări
controlate** în worker-ul de alerte. Disponibil din versiunea **2.11.0**.

> Informativ — fără execuție de tranzacții, fără portofoliu/poziții, fără sfaturi personalizate de
> investiții. Singurele scrieri permise sunt: mute/unmute alerte, pragul de scădere, lista urmărită.

---

## 1. Acces și securitate

Site-ul e **public, fără login**, deci API-ul are mai multe straturi:

| Strat | Regulă |
|-------|--------|
| Activare | `HERMES_READ_TOKEN` / `HERMES_WRITE_TOKEN` lipsă sau **< 32 caractere** ⇒ API **dezactivat** (`404`). Dacă cele două token-uri sunt identice, scrierea e dezactivată. |
| Autentificare | `Authorization: Bearer <token>`. Comparație constant-time (SHA-256 + `crypto.timingSafeEqual`). |
| Autorizare | `GET` acceptă oricare token. Scrierile (`POST`) doar `HERMES_WRITE_TOKEN`; token-ul de citire pe o scriere ⇒ `403`. |
| Rețea | Hermes apelează direct `http://127.0.0.1:3001`. Orice cerere cu `X-Real-IP`, `Forwarded`, `X-Forwarded-For` cu IP public sau lanț (`a, b`), ori cu `Host` non-loopback ⇒ `404`. Verificarea rulează și în `proxy.js` (Next 16, fostul middleware) (tot `/api/hermes/*`), și în fiecare handler. |
| nginx | Blocul `location ^~ /api/hermes/ { return 404; }` în vhost-ul public (vezi §6). |
| Input | Doar JSON (`Content-Type: application/json`), max **1024 octeți**, câmpuri necunoscute respinse, simboluri `^[A-Z0-9]{1,5}$`, praguri în `[0.5, 20]`%. |
| Secrete | Răspunsurile nu conțin niciodată token-ul/chat id-ul Telegram, chei API sau alte variabile de mediu. |

**Notă despre `X-Forwarded-For`:** Next.js 14 completează singur `X-Forwarded-For` cu adresa
socket-ului când header-ul lipsește (ex. `127.0.0.1` sau gateway-ul Docker `172.x.0.1`), înainte de
middleware. De aceea regula acceptă un singur IP loopback/privat și respinge tot restul. Un
`X-Forwarded-For: 127.0.0.1` trimis de client și pasat neschimbat de un proxy nu poate fi deosebit —
acolo protejează blocul nginx + `Host` + token-ul.

Coduri de răspuns: `200` OK · `202` comandă pusă în coadă · `400` input invalid · `401` token
lipsă/greșit · `403` token de citire pe scriere · `404` dezactivat / cerere prin proxy · `405`
metodă greșită · `409` deja urmărit / limită · `413` corp prea mare · `415` nu e JSON · `422`
instrument necunoscut / neurmărit · `502` BVB indisponibil · `503` stare indisponibilă / coadă plină.

---

## 2. Endpoint-uri

Bază: `http://127.0.0.1:3001/api/hermes/v1`

| Metodă | Cale | Acces | Ce întoarce / face |
|--------|------|-------|--------------------|
| GET | `/health` | citire | `{ ok, api, time }` — test de acces |
| GET | `/prices` | citire | Top-10 BET: simbol, nume, pondere %, **preț de cumpărare (Ask)**, tip preț (`ask`/`last`/`ref`), live. Refolosește logica `/api/prices`; cache 60 s |
| GET | `/instruments[?symbol=TLV][&history=1]` | citire | Per instrument din starea worker-ului: ultim preț, referință, variație % față de închiderea de ieri, mute, praguri efective, niveluri de alertă, trend intraday, semnal tehnic (scor/stare/stance), fundamentale, sentiment, ultimele 5 anunțuri BVB. `history=1` (doar cu `symbol`) adaugă seria intraday |
| GET | `/status` | citire | Status + config worker: ultimul ciclu, ultima verificare de preț, bursă deschisă, `stale`, praguri (implicit/global/per simbol), lista urmărită (adăugate/scoase de Hermes), instrumente oprite, comenzi în așteptare, ultimele comenzi aplicate |
| GET | `/changes[?limit=50]` | citire | Jurnalul schimbărilor Hermes (cele mai noi primele; `limit` 1..200) |
| POST | `/alerts/mute` | scriere | `{ "symbol": "TLV" }` sau `{ "symbol": "ALL" }` — oprește alertele |
| POST | `/alerts/unmute` | scriere | `{ "symbol": "TLV" }` sau `{ "symbol": "ALL" }` — reactivează (ca `/reset` din Telegram) |
| POST | `/thresholds/drop` | scriere | `{ "pct": 2.5 }` prag global (acțiuni BVB) · `{ "symbol": "TLV", "pct": 1.5 }` prag per instrument · `"pct": null` revine la implicit |
| POST | `/watchlist/add` | scriere | `{ "symbol": "ONE" }` — urmărește un instrument BVB în plus (max 10) sau readaugă unul scos |
| POST | `/watchlist/remove` | scriere | `{ "symbol": "SNP" }` — nu mai urmări instrumentul (inclusiv `4GLD`) |

Toate scrierile răspund `202`:
```json
{ "id": "…uuid…", "status": "queued", "command": { "type": "mute", "symbol": "TLV" }, "queuedAt": "…", "note": "…" }
```
Rezultatul real (`applied` / `rejected` + motiv) apare în câteva secunde în `GET /changes`.

> **Kill-switch `ALERTS_ENABLED` (v2.12.0, implicit `false`):** cât timp alertele sunt oprite, worker-ul
> e complet idle și **nu procesează coada Hermes**. Scrierile primesc tot `202 queued`, dar nu se aplică
> (nu apar în `/changes`) până la repornirea alertelor; când coada se umple, API-ul răspunde `503`.
> Un client poate detecta situația din `GET /status` (ultimul ciclu al worker-ului nu avansează / `stale`).

### Semantică
- **Mute** ține până la următoarea zi de tranzacționare (worker-ul reactivează tot automat dimineața),
  exact ca butonul „🔕 Oprește alertele" din Telegram.
- **Pragul de scădere** și **lista urmărită** sunt persistente (rămân și după restart/zi nouă).
  Pragul global se aplică acțiunilor BVB; instrumentele extra (4GLD) au pragul lor, modificabil doar
  per simbol. La schimbarea pragului, treapta deja atinsă e re-armată pe noul pas (fără alertă
  retroactivă; următoarea treaptă alertează normal).
- **watch_add** e verificat de worker pe `bvb.ro` (pagina de detaliu trebuie să aibă preț); altfel
  comanda e respinsă. Un instrument adăugat apare în stare de la următoarea verificare de preț.
- **watch_remove** scoate imediat instrumentul din stare (dispare și din `/status` Telegram, anunțuri,
  sentiment).

---

## 3. Exemple `curl`

```bash
export HR="$HERMES_READ_TOKEN"   # citire
export HW="$HERMES_WRITE_TOKEN"  # scriere
B=http://127.0.0.1:3001/api/hermes/v1

curl -s -H "Authorization: Bearer $HR" $B/health
curl -s -H "Authorization: Bearer $HR" $B/prices
curl -s -H "Authorization: Bearer $HR" "$B/instruments?symbol=TLV&history=1"
curl -s -H "Authorization: Bearer $HR" $B/status
curl -s -H "Authorization: Bearer $HR" "$B/changes?limit=20"

curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"symbol":"TLV"}' $B/alerts/mute
curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"symbol":"ALL"}' $B/alerts/unmute
curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"pct":2.5}' $B/thresholds/drop
curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"symbol":"TLV","pct":null}' $B/thresholds/drop
curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"symbol":"ONE"}' $B/watchlist/add
curl -s -X POST -H "Authorization: Bearer $HW" -H "Content-Type: application/json" \
     -d '{"symbol":"SNP"}' $B/watchlist/remove
```

Verificări negative (toate trebuie să dea `404`):
```bash
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $HR" -H "X-Real-IP: 1.2.3.4" $B/health
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $HR" -H "Host: bet.mon-it.ro" $B/health
curl -s -o /dev/null -w "%{http_code}\n" https://bet.mon-it.ro/api/hermes/v1/health
```

---

## 4. Designul căii de scriere

**Problema:** worker-ul citește/scrie `/data/alert-state.json` în propria buclă (și din comenzile
Telegram). Dacă și site-ul (alt proces, alt container) ar scrie în același fișier, ar apărea curse
read-modify-write: o scriere a site-ului ar putea fi suprascrisă de worker sau invers.

**Soluția — un singur scriitor per fișier (spool de comenzi):**

```
Hermes ──POST──▶ site (Next.js)                         worker (price-alert-worker.mjs)
                  │ validează (format + stare curentă)     │
                  │ scrie atomic  /data/hermes-inbox/       │ telegramLoop (~1–11 s):
                  │   <ts>-<uuid>.json  (tmp + rename)  ───▶│  citește inbox-ul în ordine
                  │ jurnal: event "queued"                  │  RE-validează fiecare fișier
                  ▼                                         │  load → aplică → save (sincron)
            202 { id, status: "queued" }                    │  șterge fișierele
                                                            │  jurnal: "applied"/"rejected"
                                                            │  Telegram: „⚙️ Hermes: …" (o linie)
```

- **Site-ul nu scrie niciodată în `alert-state.json`** — doar îl citește (fișierul e scris atomic
  de worker, deci citirea vede mereu o versiune completă). Site-ul creează doar fișiere noi în inbox.
- **Worker-ul e singurul care aplică** schimbările în starea lui. Aplicarea se face în
  `telegramLoop`, **secvențial înainte de `pollTelegram`** (deci nu se suprapune cu read-modify-write-ul
  comenzilor Telegram), iar secțiunea load→apply→save e **sincronă** (fără `await`), deci nu se
  întrepătrunde nici cu `checkPrices`/`checkNews`. Verificarea în rețea pentru `watch_add` se face
  înainte de secțiunea sincronă.
- `checkPrices` recitește config-ul pe starea proaspătă, ca o comandă `watch_remove` aplicată cât timp
  aștepta rețeaua să nu „reînvie" instrumentul scos.
- Fișierele din inbox nu sunt considerate de încredere: worker-ul re-validează plicul (`v`, `id`
  UUID, `source: "hermes"`, doar câmpuri cunoscute) și comanda; orice fișier invalid e respins,
  jurnalizat și șters. Comenzile au **dedup pe `id`** (ultimele 200), deci o ștergere eșuată nu
  duce la dublă aplicare. Fișierele `.tmp` și cele cu alt nume sunt ignorate.
- Protecție la flood: max **100** comenzi în așteptare (`503`), max 50 aplicate per trecere.

**De ce așa:** e cea mai simplă variantă corectă fără lock-uri între containere (rename-ul atomic
POSIX pe același volum + un singur consumator), nu cere schimbări în modul în care worker-ul își
salvează starea și lasă worker-ul să decidă final (inclusiv verificarea pe bvb.ro).

**Jurnalul** `/data/hermes-changes.jsonl` (append-only, o linie JSON per eveniment, rotație la ~1 MB
→ `.1`). Fiecare linie are `ts`, `source: "hermes"`, `event` (`queued`/`applied`/`rejected`), `id`,
`type`, `symbol`, `pct` și, după caz, `reason`, `note`, `before`, `after`. În stare, worker-ul ține și
`state.hermes` (`lastAppliedAt`, `appliedTotal`, ultimele comenzi) și `state.config` (override-urile).

### Ce adaugă worker-ul în stare (`/data/alert-state.json`)
```jsonc
{
  "config": {                     // override-uri Hermes (scrise DOAR de worker)
    "dropStep": 2.5,              // prag global acțiuni BVB (lipsește = env ALERT_DROP_STEP)
    "dropStepBySymbol": { "TLV": 1.5 },
    "watchAdd": ["ONE"], "watchRemove": ["SNP"]
  },
  "hermes": { "lastAppliedAt": "…", "appliedTotal": 4, "recentIds": [ … ], "last": [ … ] },
  "runtime": { "intervalMin": 15, "dropStepDefault": 3, "riseStep": 1, … }, // config efectivă, fără secrete
  "lastPriceCheckAt": "…", "lastCycleAt": "…"
}
```

---

## 5. Variabile de mediu și docker-compose

| Variabilă | Serviciu | Default | Descriere |
|-----------|----------|---------|-----------|
| `HERMES_READ_TOKEN` | `bet-calculator` | — | Token de citire (≥ 32 caractere). Gol ⇒ API dezactivat |
| `HERMES_WRITE_TOKEN` | `bet-calculator` | — | Token de scriere (≥ 32 caractere, diferit de cel de citire). Gol ⇒ scrieri dezactivate |
| `ALERT_STATE_FILE` | ambele | `/data/alert-state.json` | Starea worker-ului; inbox-ul și jurnalul stau în același director |
| `HERMES_NOTIFY_TELEGRAM` | `bet-alert-worker` | `true` | O linie pe Telegram la fiecare schimbare aplicată de Hermes |

Generare token-uri (pe server, în `.env`, **niciodată în git**):
```bash
echo "HERMES_READ_TOKEN=$(openssl rand -hex 32)"  >> .env
echo "HERMES_WRITE_TOKEN=$(openssl rand -hex 32)" >> .env
```

Schimbări în `docker-compose.yml`:
- `bet-calculator` montează acum volumul `alert-data:/data` (citește starea, scrie în inbox) și
  primește `ALERT_STATE_FILE`, `HERMES_READ_TOKEN`, `HERMES_WRITE_TOKEN`.
- `bet-alert-worker` primește `HERMES_NOTIFY_TELEGRAM`; token-urile Hermes îi sunt golite explicit
  (altfel le-ar primi prin `env_file: .env`).

Deploy: `git fetch origin && git reset --hard origin/main && docker compose up -d --build`, apoi
`curl -s http://localhost:3001/api/prices | grep -o '"version":"[^"]*"'` ⇒ `"2.11.0"`.

**Recomandare:** publică portul site-ului doar pe loopback (`"127.0.0.1:${PORT:-3000}:3000"` în
`ports`), ca să nu fie accesibil direct pe IP-ul public ocolind nginx (regulile Docker ocolesc ufw).

---

## 6. nginx (vhost-ul public `bet.mon-it.ro`)

Vhost-ul nu e în acest repo. Adaugă în blocul `server { … }` al site-ului public, **înaintea**
`location /`:

```nginx
# Hermes API — doar local (127.0.0.1:3001), niciodata prin vhost-ul public
location ^~ /api/hermes/ {
    return 404;
}
```

Apoi `sudo nginx -t && sudo systemctl reload nginx`. Verificare:
`curl -s -o /dev/null -w "%{http_code}\n" https://bet.mon-it.ro/api/hermes/v1/health` ⇒ `404`.

---

## 7. Fișiere

| Fișier | Rol |
|--------|-----|
| `app/api/hermes/v1/**/route.js` | Wrappere subțiri Next.js (un fișier per endpoint) |
| `lib/hermes/handlers.mjs` | Handler-e (citire, validare, coadă) — fără dependențe Next.js |
| `lib/hermes/auth.mjs` | Token-uri, comparație constant-time, răspunsuri JSON |
| `lib/hermes/net.mjs` | Gărzi de rețea (proxy headers, Host) — folosite și de `proxy.js` |
| `proxy.js` | Filtru de rețea pe `/api/hermes/*` (Next 16: fostul `middleware.js`) |
| `scripts/hermes-shared.mjs` | Cod comun site + worker: validare comenzi, inbox atomic, jurnal, config |
| `scripts/price-alert-worker.mjs` | `applyHermesCommands()` + aplicarea override-urilor în `checkPrices` |
| `scripts/test-hermes-api.mjs`, `scripts/test-hermes-worker.mjs` | Teste (rulate din `npm test`) |
