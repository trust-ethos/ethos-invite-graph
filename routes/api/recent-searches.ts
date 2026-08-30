/// <reference lib="deno.ns" />
/// <reference lib="deno.unstable" />
import { FreshContext } from "$fresh/server.ts";
import { EthosUser } from "../../types/ethos.ts";

const RECENT_SEARCHES_KEY = ["global", "recent-searches"];
const MAX_RECENT_SEARCHES = 20; // Keep more in storage for carousel

// This endpoint is unauthenticated and its single global KV entry is rendered to
// every visitor by islands/RecentSearches.tsx, so an arbitrary POST body would be
// stored site-wide content. Only the fields that island actually renders are kept,
// each with a type and a length bound, so an attacker cannot store oversized or
// unexpected values under this key.
const MAX_TEXT_LENGTH = 120;
const MAX_URL_LENGTH = 2048;
const UPSTREAM_TIMEOUT_MS = 10_000;

function safeText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0
    ? value.slice(0, MAX_TEXT_LENGTH)
    : undefined;
}

function safeInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

// Avatar URLs end up as an <img src> in the carousel. Anything that is not a
// plain http(s) URL (javascript:, data:, or a malformed value) is dropped so it
// can never reach the DOM as a live URL.
function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeUser(input: unknown): EthosUser | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Record<string, unknown>;

  const id = safeInteger(raw.id);
  const profileId = safeInteger(raw.profileId);
  // Without an identity the entry cannot be de-duplicated or linked, so reject it.
  if (id === undefined && profileId === undefined) return null;

  const sanitized: EthosUser = { id: id ?? profileId as number };
  if (profileId !== undefined) sanitized.profileId = profileId;

  const username = safeText(raw.username);
  if (username) sanitized.username = username;

  const displayName = safeText(raw.displayName);
  if (displayName) sanitized.displayName = displayName;

  const avatarUrl = safeHttpUrl(raw.avatarUrl);
  if (avatarUrl) sanitized.avatarUrl = avatarUrl;

  const score = safeInteger(raw.score);
  if (score !== undefined) sanitized.score = score;

  return sanitized;
}

// The self-referential enrichment call previously built its base URL from the
// request's Host header, which a client fully controls: a forged Host made the
// server issue an outbound request to an attacker-chosen origin (SSRF) using the
// server's network position. The origin is now taken from configuration only, and
// the optional enrichment is skipped when it is not configured.
function selfOrigin(): string | null {
  if (!Deno.env.get("DENO_DEPLOYMENT_ID")) return "http://localhost:8000";
  const configured = Deno.env.get("DEPLOY_URL");
  if (!configured) return null;
  try {
    const parsed = new URL(configured);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

export const handler = async (
  req: Request,
  _ctx: FreshContext,
): Promise<Response> => {
  const kv = await Deno.openKv();

  if (req.method === "POST") {
    // Add a new recent search
    try {
      const user = sanitizeUser(await req.json());

      if (!user) {
        kv.close();
        return new Response(
          JSON.stringify({ error: "Invalid recent search payload" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      // Fetch network stats for this user if we don't have them
      const origin = selfOrigin();
      if (origin && !user.networkStats && user.profileId) {
        try {
          const networkUrl = new URL(
            `${origin}/api/network/${user.profileId}`,
          );
          const networkResponse = await fetch(networkUrl.toString(), {
            // Without a timeout this unauthenticated POST can be parked on a slow
            // internal response and hold a server connection open indefinitely.
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          });
          if (networkResponse.ok) {
            const networkData = await networkResponse.json();
            user.networkStats = {
              // These counts are rendered directly; coerce so a non-numeric body
              // cannot put "NaN" or arbitrary text into the carousel.
              nodes: safeInteger(networkData?.totalNodes) ?? 0,
              connections: Array.isArray(networkData?.edges)
                ? networkData.edges.length
                : 0,
            };
            console.log(
              `📊 Fetched network stats for ${user.username}: ${user.networkStats.nodes} nodes, ${user.networkStats.connections} connections`,
            );
          }
        } catch (networkError) {
          console.log(
            `⚠️ Could not fetch network stats for ${user.username}:`,
            networkError,
          );
          // Continue without network stats
        }
      }

      // Get current recent searches from KV
      const result = await kv.get<EthosUser[]>(RECENT_SEARCHES_KEY);
      const currentSearches = result.value || [];

      // Remove if already exists (to move to front)
      const filtered = currentSearches.filter((item: EthosUser) =>
        item.profileId !== user.profileId
      );

      // Add to front and limit
      const updated = [user, ...filtered].slice(0, MAX_RECENT_SEARCHES);

      // Store in Deno KV (persistent storage)
      await kv.set(RECENT_SEARCHES_KEY, updated);

      console.log(
        `📝 Added global recent search to KV: ${
          user.username || user.displayName
        } (${user.profileId})`,
      );

      kv.close();
      return new Response(
        JSON.stringify({ success: true, count: updated.length }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    } catch (error) {
      console.error("Error adding recent search to KV:", error);
      kv.close();
      return new Response(
        JSON.stringify({ error: "Failed to add recent search" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
  } else if (req.method === "GET") {
    // Get recent searches from KV
    try {
      const result = await kv.get<EthosUser[]>(RECENT_SEARCHES_KEY);
      const recentSearches = result.value || [];

      // Return up to 15 for carousel display
      const carouselSearches = recentSearches.slice(0, 15);

      console.log(
        `🎠 Retrieved ${carouselSearches.length} recent searches from KV for carousel`,
      );

      kv.close();
      return new Response(JSON.stringify(carouselSearches), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        },
      });
    } catch (error) {
      console.error("Error getting recent searches from KV:", error);
      kv.close();
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  kv.close();
  return new Response("Method not allowed", { status: 405 });
};
