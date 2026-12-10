// POST /api/hermes/v1/watchlist/remove — scoate instrument urmarit (scriere) (Hermes API; vezi docs/HERMES_API.md)
import { postWatchRemove } from "../../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  return postWatchRemove(req);
}
