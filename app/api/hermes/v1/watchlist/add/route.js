// POST /api/hermes/v1/watchlist/add — adauga instrument urmarit (scriere) (Hermes API; vezi docs/HERMES_API.md)
import { postWatchAdd } from "../../../../../../lib/hermes/handlers.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  return postWatchAdd(req);
}
