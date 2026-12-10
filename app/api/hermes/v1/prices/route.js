// GET /api/hermes/v1/prices — preturi curente / compozitie top-10 (Hermes API; vezi docs/HERMES_API.md)
// Refoloseste exact logica /api/prices (fara scraping duplicat); rezultat cache-uit 60 s.
import { GET as pricesGET } from "../../../prices/route.js";
import { getPrices } from "../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function fetchPrices() {
  const r = await pricesGET();
  return { status: r.status, body: await r.json() };
}

export async function GET(req) {
  return getPrices(req, { fetchPrices });
}
