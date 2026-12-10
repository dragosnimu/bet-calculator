// POST /api/hermes/v1/alerts/unmute — reactiveaza alertele (scriere) (Hermes API; vezi docs/HERMES_API.md)
import { postUnmute } from "../../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  return postUnmute(req);
}
