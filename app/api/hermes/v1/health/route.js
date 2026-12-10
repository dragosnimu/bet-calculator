// GET /api/hermes/v1/health — verificare acces (citire) (Hermes API; vezi docs/HERMES_API.md)
import { getHealth } from "../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  return getHealth(req);
}
