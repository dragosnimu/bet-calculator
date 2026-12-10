// POST /api/hermes/v1/thresholds/drop — prag alerta de scadere (scriere) (Hermes API; vezi docs/HERMES_API.md)
import { postDropThreshold } from "../../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  return postDropThreshold(req);
}
