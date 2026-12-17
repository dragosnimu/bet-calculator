// Proxy (Next.js 16: fostul middleware.js) limitat STRICT la /api/hermes/* (restul site-ului public
// nu trece pe aici). Ruleaza pe runtime-ul Node.js (singurul suportat de proxy in Next 16).
// Aparare in adancime, independent de handler-e: Hermes apeleaza direct 127.0.0.1:3001, fara
// proxy. Cererile care vin prin nginx (X-Real-IP / Forwarded / X-Forwarded-For cu IP public sau
// lant) sau cu un Host public primesc 404 inainte sa ajunga la vreun route handler.
// Detalii despre X-Forwarded-For (pe care Next.js il completeaza singur) in lib/hermes/net.mjs.
import { NextResponse } from "next/server";
import { looksProxied, isLoopbackHost } from "./lib/hermes/net.mjs";

export function proxy(req) {
  if (looksProxied(req.headers) || !isLoopbackHost(req.headers.get("host"))) {
    return new NextResponse("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  return NextResponse.next();
}

export const config = { matcher: ["/api/hermes", "/api/hermes/:path*"] };
