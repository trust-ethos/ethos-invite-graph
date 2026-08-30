import { FreshContext } from "$fresh/server.ts";
import { cache } from "../../utils/cache.ts";

// Flushing the shared cache is a state-changing administrative action: any
// visitor could previously empty it with a single GET, forcing every subsequent
// request to hit the Ethos API again (a cheap amplification lever against this
// app and the upstream). The endpoint now requires POST plus a bearer token from
// the environment, and fails closed when no token is configured so an
// unconfigured deployment does not expose it.
const ADMIN_TOKEN_ENV = "CACHE_ADMIN_TOKEN";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    },
  });
}

export const handler = (
  req: Request,
  _ctx: FreshContext,
): Response => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const expected = Deno.env.get(ADMIN_TOKEN_ENV);
  if (!expected) {
    console.error(
      `Cache clear rejected: ${ADMIN_TOKEN_ENV} is not configured`,
    );
    return jsonResponse({ error: "Not found" }, 404);
  }

  const provided = req.headers.get("Authorization");
  if (provided !== `Bearer ${expected}`) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  cache.clear();

  return jsonResponse({
    message: "Cache cleared successfully",
    timestamp: new Date().toISOString(),
  }, 200);
};
