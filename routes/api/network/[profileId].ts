import { FreshContext } from "$fresh/server.ts";
import { getCacheKey, getOrFetch } from "../../../utils/cache.ts";

const ETHOS_API_BASE_V2 = "https://api.ethos.network/api/v2";

// Traversal bounds. Without these a single request can fan out across the whole
// invitation graph, issuing thousands of upstream Ethos API calls and holding the
// server busy for minutes, which makes this endpoint a denial-of-service lever
// against both this app and the upstream API.
const DEFAULT_DEPTH = 3;
const MAX_DEPTH = 4; // Highest value offered by the depth selector in islands/ProfileAnalysis.tsx
const MAX_NODES = 2000;
const MAX_EDGES = 5000;
// Upper bound on paginated upstream requests per profile. A misbehaving or
// changed upstream that keeps returning full pages would otherwise loop forever.
const MAX_PAGES = 20;
// Without a timeout a hung upstream connection keeps this request (and its share
// of the server's connection pool) alive indefinitely.
const UPSTREAM_TIMEOUT_MS = 10_000;

// Ethos profile IDs are positive integers. Accepting anything Number() tolerates
// (" 12", "1e5", "0x10", "-1") would let user input reach the upstream `userkey`
// string and request bodies in unexpected shapes.
const PROFILE_ID_PATTERN = /^[0-9]{1,15}$/;

interface NetworkNode {
  id: string;
  profileId: number;
  username?: string;
  displayName?: string;
  avatarUrl?: string;
  score?: number;
  level: number; // Distance from root node
}

interface NetworkEdge {
  source: string;
  target: string;
  type: "invitation";
}

interface NetworkGraphData {
  nodes: NetworkNode[];
  edges: NetworkEdge[];
  rootProfileId: number;
  totalNodes: number;
  maxDepth: number;
}

export const handler = async (
  req: Request,
  ctx: FreshContext,
): Promise<Response> => {
  const profileId = ctx.params.profileId;
  const url = new URL(req.url);

  if (!profileId || !PROFILE_ID_PATTERN.test(profileId)) {
    return new Response(
      JSON.stringify({ error: "Valid profile ID is required" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  // Clamp the client-supplied depth. `parseInt` alone returns NaN for junk input,
  // and every `currentLevel > NaN` comparison is false, which silently disabled
  // the depth limit and turned the traversal into a full-graph crawl.
  const requestedDepth = Number(url.searchParams.get("depth") ?? DEFAULT_DEPTH);
  const maxDepth = Number.isFinite(requestedDepth)
    ? Math.min(Math.max(Math.trunc(requestedDepth), 0), MAX_DEPTH)
    : DEFAULT_DEPTH;

  try {
    console.log(
      `🌐 Building network graph for profile ${profileId} with max depth ${maxDepth}`,
    );

    const nodes: Map<number, NetworkNode> = new Map();
    const edges: NetworkEdge[] = [];
    const processedProfiles = new Set<number>();

    // Recursive function to build the network
    async function buildNetwork(
      currentProfileId: number,
      currentLevel: number,
    ): Promise<void> {
      if (currentLevel > maxDepth || processedProfiles.has(currentProfileId)) {
        return;
      }

      // Stop expanding once the graph reaches the size the client can render.
      // This bounds both memory and the number of upstream calls per request.
      if (nodes.size >= MAX_NODES) {
        return;
      }

      processedProfiles.add(currentProfileId);
      console.log(
        `📊 Processing profile ${currentProfileId} at level ${currentLevel}`,
      );

      // Get user data for current profile with caching
      let userData = null;
      try {
        userData = await getOrFetch(
          getCacheKey("user-v2", currentProfileId),
          async () => {
            const userResponse = await fetch(
              `${ETHOS_API_BASE_V2}/users/by/profile-id`,
              {
                method: "POST",
                headers: {
                  "Accept": "application/json",
                  "Content-Type": "application/json",
                  "User-Agent": "EthosInviteGraph/1.0",
                  "X-Ethos-Client": "ethos-invite-graph@1.0.0",
                },
                body: JSON.stringify({ profileIds: [currentProfileId] }),
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
              },
            );

            if (userResponse.ok) {
              const usersData = await userResponse.json();
              return usersData.length > 0 ? usersData[0] : null;
            }
            return null;
          },
          "profile",
        );

        // Add current profile as a node
        nodes.set(currentProfileId, {
          id: `profile_${currentProfileId}`,
          profileId: currentProfileId,
          username: userData?.username,
          displayName: userData?.displayName,
          avatarUrl: userData?.avatarUrl,
          score: userData?.score,
          level: currentLevel,
        });

        // Get people this profile invited with caching and pagination
        const activitiesData = await getOrFetch(
          getCacheKey("invitations", currentProfileId),
          async () => {
            const allActivities: any[] = [];
            let offset = 0;
            const limit = 100;
            let hasMore = true;
            let page = 0;

            console.log(
              `🔍 Starting paginated fetch for profile ${currentProfileId}`,
            );

            while (hasMore && page < MAX_PAGES) {
              page++;
              const activitiesUrl = new URL(
                `${ETHOS_API_BASE_V2}/activities/userkey`,
              );
              activitiesUrl.searchParams.set(
                "userkey",
                `profileId:${currentProfileId}`,
              );
              activitiesUrl.searchParams.set("direction", "author");
              activitiesUrl.searchParams.set("activityType", "INVITATION");
              activitiesUrl.searchParams.set("limit", limit.toString());
              activitiesUrl.searchParams.set("offset", offset.toString());

              console.log(`📄 Fetching page: offset=${offset}, limit=${limit}`);
              console.log(`🌐 URL: ${activitiesUrl.toString()}`);

              const activitiesResponse = await fetch(activitiesUrl.toString(), {
                headers: {
                  "Accept": "application/json",
                  "User-Agent": "EthosInviteGraph/1.0",
                  "X-Ethos-Client": "ethos-invite-graph@1.0.0",
                },
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
              });

              if (activitiesResponse.ok) {
                const pageData = await activitiesResponse.json();
                // The upstream shape is not guaranteed; a non-array body would make
                // the spread below throw and abort the whole traversal.
                if (!Array.isArray(pageData)) {
                  console.log(
                    `❌ Unexpected activities payload for profile ${currentProfileId}`,
                  );
                  hasMore = false;
                  break;
                }
                console.log(
                  `📊 Page ${page}: Got ${pageData.length} results`,
                );
                allActivities.push(...pageData);

                // Check if we got fewer results than requested (end of data)
                hasMore = pageData.length === limit;
                offset += limit;

                console.log(
                  `🔄 hasMore=${hasMore}, totalSoFar=${allActivities.length}`,
                );
              } else {
                console.log(
                  `❌ Error fetching page: ${activitiesResponse.status}`,
                );
                hasMore = false;
              }
            }

            console.log(
              `✅ Pagination complete: ${allActivities.length} total activities`,
            );
            return allActivities;
          },
          "invitations",
        );

        console.log(
          `✅ Profile ${currentProfileId} invited ${activitiesData.length} people`,
        );

        if (activitiesData.length > 0) {
          // Process each invited user
          for (const activity of activitiesData) {
            if (activity.subject?.profileId) {
              const invitedProfileId = activity.subject.profileId;

              // Stop once either bound is reached so the response stays a size the
              // client can actually render and the upstream call count stays bounded.
              if (edges.length >= MAX_EDGES || nodes.size >= MAX_NODES) {
                break;
              }

              // Add edge from current profile to invited profile
              edges.push({
                source: `profile_${currentProfileId}`,
                target: `profile_${invitedProfileId}`,
                type: "invitation",
              });

              // Recursively process the invited profile
              await buildNetwork(invitedProfileId, currentLevel + 1);
            }
          }
        }
      } catch (error) {
        console.error(
          `❌ Error processing profile ${currentProfileId}:`,
          error,
        );
      }
    }

    // Start building from the root profile
    await buildNetwork(Number(profileId), 0);

    // `Math.max(...emptyArray)` yields -Infinity, which JSON.stringify emits as
    // null and the client then renders as a missing depth. Reduce instead so an
    // empty graph reports depth 0, and so a large node list cannot overflow the
    // argument limit of a spread call.
    const observedMaxDepth = Array.from(nodes.values())
      .reduce((deepest, node) => Math.max(deepest, node.level), 0);

    const networkData: NetworkGraphData = {
      nodes: Array.from(nodes.values()),
      edges,
      rootProfileId: Number(profileId),
      totalNodes: nodes.size,
      maxDepth: observedMaxDepth,
    };

    console.log(
      `🎯 Network graph built: ${networkData.totalNodes} nodes, ${networkData.edges.length} edges, depth ${networkData.maxDepth}`,
    );

    return new Response(JSON.stringify(networkData), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    });
  } catch (error) {
    console.error("💥 Network build error:", error);
    // The upstream message can carry Ethos API internals; keep it in the server
    // log and return only a generic message to the caller.
    return new Response(
      JSON.stringify({
        error: "Failed to build network graph",
      }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
};
