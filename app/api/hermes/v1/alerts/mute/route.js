// POST /api/hermes/v1/alerts/mute — opreste alertele (scriere) (Hermes API; vezi docs/HERMES_API.md)
import { postMute } from "../../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  return postMute(req);
}
