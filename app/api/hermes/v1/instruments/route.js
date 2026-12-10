// GET /api/hermes/v1/instruments — starea worker-ului per instrument (citire) (Hermes API; vezi docs/HERMES_API.md)
import { getInstruments } from "../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  return getInstruments(req);
}
