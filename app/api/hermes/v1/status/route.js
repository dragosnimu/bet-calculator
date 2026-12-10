// GET /api/hermes/v1/status — config/status worker (citire) (Hermes API; vezi docs/HERMES_API.md)
import { getStatus } from "../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  return getStatus(req);
}
