// GET /api/hermes/v1/changes — jurnalul schimbarilor Hermes (citire) (Hermes API; vezi docs/HERMES_API.md)
import { getChanges } from "../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  return getChanges(req);
}
