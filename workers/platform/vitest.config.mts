// SPDX-License-Identifier: AGPL-3.0-only
import { g3idStub, workerTestConfig } from "@g3/testing/config";
import { fakeDiscord } from "@g3/testing/discord";

// G3ID's internal routes, as the platform uses them: it accepts teams and workspaces (one
// workspace, TTAKEN, is already another team's), and hands out codes. A code is pending the first
// time it's checked, and sent by its founder ("u-founder") after that.
// For the operators' console: every team has two members, its founder ("u-founder", who has
// linked the team's chat) and "u-member"; chat posts and DMs to a team are recorded (GET the
// same path);
// any account exists except "u-nobody"; deleting and handing over a team work; and /stats gives
// fixed member counts.
// /auth/me is the usual test stub (@g3/testing).
const checks = new Map<string, number>();
/** Teams G3ID was asked to move, to where. */
const g3idMoves = new Map<string, string>();
/** Messages to every admin of a team (the app library's), by team: read back with a GET. */
const adminDms = new Map<string, { text: string }[]>();
/** Chat posts and member DMs (notifications), by team and path: read back with a GET. */
const slackSent = new Map<string, unknown[]>();
/** External apps' sign-in clients by id ("deleted" once deleted). */
const appClients = new Map<string, unknown>();
const MEMBERS = [
  {
    id: "u-founder",
    displayName: "Fay Founder",
    email: "fay@test",
    status: "active",
    isAdmin: true,
    hasChat: true,
  },
  {
    id: "u-member",
    displayName: "Max Member",
    email: "max@test",
    status: "active",
    isAdmin: false,
    hasChat: false,
  },
];
const g3id = async (request: Request) => {
  const url = new URL(request.url);
  // The console's handoff (G3ID's /auth/handoff/console): sets the cookie on the host it was sent.
  if (url.pathname === "/api/auth/handoff/console") {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${url.origin}/console`,
        "Set-Cookie": `__Host-g3_session=handed-${url.host}`,
      },
    });
  }
  if (!url.pathname.startsWith("/api/internal/")) return g3idStub(request);
  const path = url.pathname.replace(/^\/api\/internal/, "");
  if (path === "/teams") return Response.json({ ok: true });
  // What G3ID emailed in its sending limit's window (the console's Cloudflare page): near its limit.
  if (path === "/email/usage") {
    return Response.json({
      ready: true,
      limit: 2900,
      windowDays: 31,
      sent: 2400,
      days: [{ day: "2026-11-01", count: 2400 }],
      byKind: { "add-password": 100, signup: 2000, reset: 280, "account-exists": 20 },
      teams: [{ teamId: "frc1648", count: 2400 }],
    });
  }
  if (path === "/stats") {
    return Response.json({
      active: 12,
      pending: 2,
      mentors: 3,
      online: 1,
      activeWeek: 8,
      activeMonth: 10,
      joinedMonth: 4,
    });
  }
  // Every team asked about has the two members above (the founder an admin).
  if (path === "/member-counts") {
    const ids = (url.searchParams.get("teams") ?? "").split(",").filter(Boolean);
    return Response.json(
      Object.fromEntries(ids.map((id) => [id, { active: 2, admins: 1, mentors: 0, pending: 0 }])),
    );
  }
  if (path === "/users") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((id) => id !== "u-nobody");
    return Response.json(
      ids.map((id) => ({
        id,
        displayName: `Name of ${id}`,
        email: `${id}@test`,
        teamId: "frc1648",
      })),
    );
  }
  const team = path.match(/^\/teams\/((?:frc|ftc)\d+)(\/.*)?$/);
  if (team) {
    const [, , rest] = team;
    if (rest === "/members") return Response.json(MEMBERS);
    // External apps' sign-in clients (G3ID's src/routes/external-apps.ts): one per app, "gbx-<team>-<slug>";
    // GET /app-clients reads back what was saved and deleted. A client named "fail" can't be made.
    if (rest === "/app-clients" && request.method === "GET") {
      return Response.json([...appClients.entries()].filter(([id]) => id.includes(team[1])));
    }
    if (rest === "/app-clients" && request.method === "PUT") {
      const body = (await request.json()) as { slug: string; name: string };
      if (body.name === "fail") return Response.json({ error: "No." }, { status: 500 });
      const clientId = `gbx-${team[1]}-${body.slug}`;
      const isNew = !appClients.has(clientId) || appClients.get(clientId) === "deleted";
      appClients.set(clientId, body);
      return Response.json(isNew ? { clientId, clientSecret: `secret-${clientId}` } : { clientId });
    }
    const client = rest?.match(/^\/app-clients\/([^/]+)(\/secret|\/switch)?$/);
    if (client) {
      if (!appClients.has(client[1]) || appClients.get(client[1]) === "deleted") {
        return Response.json({ error: "No such app." }, { status: 404 });
      }
      // Switched off by an operator, or back on: read back as `switchedOff`.
      if (client[2] === "/switch") {
        const { off } = (await request.json()) as { off: boolean };
        appClients.set(client[1], { ...(appClients.get(client[1]) as object), switchedOff: off });
        return Response.json({ ok: true });
      }
      if (client[2]) return Response.json({ clientSecret: `new-secret-${client[1]}` });
      appClients.set(client[1], "deleted");
      return Response.json({ ok: true });
    }
    // A team moved to another id (it changed program): recorded, read back with a GET.
    if (rest === "/move") {
      if (request.method === "GET") return Response.json(g3idMoves.get(team[1]) ?? null);
      const { to } = (await request.json()) as { to: string };
      g3idMoves.set(team[1], to);
      return Response.json({ done: true });
    }
    // A team signed up with Discord: its founder becomes "u-founder", unless they have no
    // verified email.
    if (rest === "/discord-founder") {
      const { user } = (await request.json()) as { user: { email: string | null } };
      return user.email
        ? Response.json({ userId: "u-founder", token: "handoff-token" })
        : Response.json({ error: "Your Discord account has no verified email." }, { status: 409 });
    }
    // The public demo's accounts, made again on its nightly reset.
    if (rest === "/demo/reset" && request.method === "POST") return Response.json({ ok: true });
    if (rest === "/chat/dm-admins") {
      const id = team[1];
      if (request.method === "GET") return Response.json(adminDms.get(id) ?? []);
      const body = (await request.json()) as { text: string };
      adminDms.set(id, [...(adminDms.get(id) ?? []), body]);
      return Response.json({ ok: true, sent: 1, admins: 1 });
    }
    if (rest === "/chat/message" || rest === "/chat/dm-members") {
      const key = `${team[1]}${rest}`;
      if (request.method === "GET") return Response.json(slackSent.get(key) ?? []);
      slackSent.set(key, [...(slackSent.get(key) ?? []), await request.json()]);
      return Response.json({ ok: true });
    }
    if (!rest && request.method === "DELETE") {
      return Response.json({ deletedUserIds: MEMBERS.map((m) => m.id) });
    }
    // A one-time sign-in link an operator asked for: only for an admin (the stub's members) or the
    // owner the platform names, as G3ID decides.
    if (rest === "/sign-in-links") {
      const body = (await request.json()) as { userId: string; ownerUserId: string | null };
      const member = MEMBERS.find((m) => m.id === body.userId);
      if (!member) return Response.json({ error: "No such member." }, { status: 404 });
      if (!member.isAdmin && body.ownerUserId !== body.userId) {
        return Response.json({ error: "Only for admins." }, { status: 403 });
      }
      return Response.json({ url: "https://x/id/sign-in-link#t", expiresAt: 1 });
    }
    if (rest === "/owner") {
      const { userId } = (await request.json()) as { userId: string };
      return MEMBERS.some((m) => m.id === userId)
        ? Response.json({ ok: true })
        : Response.json({ error: "That account isn't on this team." }, { status: 404 });
    }
  }
  if (path === "/slack-installations") {
    const body = (await request.json()) as { workspaceId: string };
    return body.workspaceId === "TTAKEN"
      ? Response.json({ result: "taken" }, { status: 409 })
      : Response.json({ result: "saved" });
  }
  if (path === "/signup-codes") {
    const token = crypto.randomUUID();
    checks.set(token, 0);
    return Response.json({ code: "1234", token });
  }
  const token = path.match(/^\/signup-codes\/(.+)$/)?.[1];
  if (token && checks.has(token)) {
    const seen = checks.get(token) ?? 0;
    checks.set(token, seen + 1);
    return Response.json(
      seen === 0 ? { status: "pending" } : { status: "success", userId: "u-founder" },
    );
  }
  if (token) return Response.json({ status: "expired" });
  return Response.json({ error: "Not stubbed" }, { status: 500 });
};

// GitHub's issues on the repository "test/gearbox", for members' reports (src/reports.ts). Tests
// read an issue back with GET /test/issues/:n, close one with POST /test/issues/:n/close?reason=,
// and take GitHub down or up with POST /test/down?on=1|0.
type FakeIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
  state_reason: string | null;
};
const issues = new Map<number, FakeIssue>();
let githubDown = false;
const github = async (request: Request) => {
  const path = new URL(request.url).pathname;
  const url = new URL(request.url);
  if (path === "/test/down") {
    githubDown = url.searchParams.get("on") === "1";
    return Response.json({ ok: true });
  }
  const test = path.match(/^\/test\/issues\/(\d+)(\/close)?$/);
  if (test) {
    const issue = issues.get(Number(test[1]));
    if (!issue) return Response.json({ message: "Not Found" }, { status: 404 });
    if (test[2]) {
      issue.state = "closed";
      issue.state_reason = url.searchParams.get("reason");
    }
    return Response.json(issue);
  }
  if (githubDown) return Response.json({ message: "Down" }, { status: 503 });
  if (request.headers.get("Authorization") !== "Bearer test-github-token") {
    return Response.json({ message: "Bad credentials" }, { status: 401 });
  }
  if (path === "/repos/test/gearbox/issues" && request.method === "POST") {
    const body = (await request.json()) as { title: string; body: string; labels: string[] };
    const number = issues.size + 1;
    issues.set(number, { number, ...body, state: "open", state_reason: null });
    return Response.json(
      { number, html_url: `https://github.com/test/gearbox/issues/${number}` },
      { status: 201 },
    );
  }
  const one = path.match(/^\/repos\/test\/gearbox\/issues\/(\d+)$/);
  const issue = one && issues.get(Number(one[1]));
  if (issue) return Response.json(issue);
  return Response.json({ message: "Not Found" }, { status: 404 });
};

// Cloudflare's API, for the console's Cloudflare page (src/cloudflare.ts): one account with a
// worker, a database, a bucket, a namespace and a zone. Workers AI's dataset answers with an error,
// so the page's other parts must still show.
const CF_ACCOUNT = "0123456789abcdef0123456789abcdef";
const cfDataset: Record<string, unknown[]> = {
  workersInvocationsAdaptive: [
    {
      sum: { requests: 9_000_000, errors: 3, subrequests: 40, cpuTimeUs: 2_000_000 },
      dimensions: { scriptName: "orders-production" },
    },
  ],
  d1AnalyticsAdaptiveGroups: [
    { sum: { rowsRead: 1000, rowsWritten: 60_000_000 }, dimensions: { databaseId: "db-1" } },
  ],
  d1StorageAdaptiveGroups: [
    { max: { databaseSizeBytes: 2_000_000 }, dimensions: { databaseId: "db-1" } },
  ],
  r2OperationsAdaptiveGroups: [
    { sum: { requests: 10 }, dimensions: { bucketName: "pit-logs", actionType: "PutObject" } },
    { sum: { requests: 20 }, dimensions: { bucketName: "pit-logs", actionType: "GetObject" } },
    { sum: { requests: 5 }, dimensions: { bucketName: "pit-logs", actionType: "DeleteObject" } },
  ],
  r2StorageAdaptiveGroups: [
    {
      max: { payloadSize: 3000, metadataSize: 100, objectCount: 7 },
      dimensions: { bucketName: "pit-logs" },
    },
  ],
  kvOperationsAdaptiveGroups: [
    { sum: { requests: 50 }, dimensions: { namespaceId: "kv-1", actionType: "read" } },
  ],
  kvStorageAdaptiveGroups: [
    { max: { byteCount: 10, keyCount: 2 }, dimensions: { namespaceId: "kv-1" } },
  ],
  durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 12 } }],
  durableObjectsStorageGroups: [{ max: { storedBytes: 400 } }],
  durableObjectsPeriodicGroups: [{ sum: { activeTime: 8_000_000 } }],
  queueMessageOperationsAdaptiveGroups: [{ sum: { billableOperations: 30 } }],
};
const cfRest: Record<string, unknown> = {
  // The current billing period: from 3 days ago to 27 days from now.
  [`/client/v4/accounts/${CF_ACCOUNT}/subscriptions`]: [
    { rate_plan: { id: "free" }, current_period_start: null, current_period_end: null },
    {
      rate_plan: { id: "workers_paid" },
      current_period_start: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      current_period_end: new Date(Date.now() + 27 * 86_400_000).toISOString(),
    },
  ],
  [`/client/v4/accounts/${CF_ACCOUNT}/d1/database`]: [{ uuid: "db-1", name: "gearbox-orders" }],
  [`/client/v4/accounts/${CF_ACCOUNT}/storage/kv/namespaces`]: [{ id: "kv-1", title: "sessions" }],
  [`/client/v4/accounts/${CF_ACCOUNT}/workers/scripts`]: [
    { id: "orders-production", modified_on: "2026-11-01T00:00:00Z" },
  ],
  [`/client/v4/accounts/${CF_ACCOUNT}/workers/scripts/orders-production/deployments`]: {
    deployments: [
      {
        created_on: "2026-11-01T00:00:00Z",
        source: "wrangler",
        author_email: "deployer@test",
        annotations: { "workers/message": "Release 2026.11.1" },
        versions: [{ version_id: "abcdef1234567890", percentage: 100 }],
      },
    ],
  },
  "/client/v4/zones": [{ id: "zone-1", name: "frcgearbox.com", plan: { name: "Free Website" } }],
};
/** How many requests reached it, read back by tests with a GET of /test/cloudflare/calls. */
let cfCalls = 0;
const cloudflare = async (request: Request) => {
  const url = new URL(request.url);
  if (url.pathname === "/test/cloudflare/calls") return Response.json(cfCalls);
  cfCalls += 1;
  if (request.headers.get("Authorization") !== "Bearer test-cf-token") {
    return Response.json({ success: false, errors: [{ message: "Bad token" }] }, { status: 403 });
  }
  if (url.pathname === "/client/v4/graphql") {
    const { query } = (await request.json()) as { query: string };
    if (query.includes("aiInferenceAdaptiveGroups")) {
      return Response.json({ data: null, errors: [{ message: "unknown field" }] });
    }
    if (query.includes("zones(")) {
      return Response.json({
        data: {
          viewer: {
            zones: [
              {
                httpRequests1dGroups: [
                  {
                    sum: {
                      requests: 100,
                      cachedRequests: 40,
                      bytes: 5000,
                      cachedBytes: 2000,
                      threats: 1,
                      countryMap: [{ clientCountryName: "US", requests: 90 }],
                      responseStatusMap: [
                        { edgeResponseStatus: 200, requests: 95 },
                        { edgeResponseStatus: 503, requests: 5 },
                      ],
                    },
                  },
                ],
                // Email Sending: 2,510 this period, near the 3,000 included.
                emailSendingAdaptiveGroups: [
                  {
                    count: 2500,
                    dimensions: { status: "delivered", sendingDomain: "frcgearbox.com" },
                  },
                  {
                    count: 10,
                    dimensions: { status: "deliveryFailed", sendingDomain: "frcgearbox.com" },
                  },
                ],
                firewallEventsAdaptive: Array.from({ length: 4 }, () => ({
                  action: "block",
                  source: "waf",
                  clientCountryName: "XX",
                  clientRequestPath: "/wp-login.php",
                })),
              },
            ],
          },
        },
      });
    }
    const dataset = Object.keys(cfDataset).find((name) => query.includes(`${name}(`));
    if (!dataset) return Response.json({ data: null, errors: [{ message: "unknown" }] });
    return Response.json({ data: { viewer: { accounts: [{ [dataset]: cfDataset[dataset] }] } } });
  }
  const result = cfRest[url.pathname];
  if (result === undefined) return Response.json({ success: false }, { status: 404 });
  return Response.json({ success: true, result });
};

// Slack's install: answers for the workspace named in the code ("ws:T123").
const slack = async (request: Request) => {
  const url = new URL(request.url);
  if (url.hostname === "api.github.com") return github(request);
  if (url.hostname === "api.cloudflare.com") return cloudflare(request);
  // Discord: @g3/testing's fake (packages/testing/src/discord.ts).
  if (url.hostname === "discord.com") return fakeDiscord(request);
  if (url.hostname === "slack.com" && url.pathname === "/api/oauth.v2.access") {
    const code = String((await request.formData()).get("code") ?? "");
    if (!code.startsWith("ws:")) return Response.json({ ok: false });
    const id = code.slice(3);
    return Response.json({
      ok: true,
      access_token: `xoxb-${id}`,
      bot_user_id: "UBOT",
      team: { id, name: `Workspace ${id}` },
    });
  }
  return new Response("Not stubbed", { status: 502 });
};

/**
 * A team-scoped app's /api/internal/teams/:id: records each team it's asked to delete, seed or
 * load the demo's sample data for (read back with GET /api/internal/deleted, /seeded and
 * /demoed), answers its storage hook, and fails for a team a test named with POST /api/internal/fail/:id.
 */
function teamApp() {
  /** Moves asked for ("frc1→ftc1"); each team's first call says there's more to do. */
  const moves: string[] = [];
  const deleted: string[] = [];
  const seeded: string[] = [];
  const demoed: string[] = [];
  const failing = new Set<string>();
  const storageReads = new Map<string, number>();
  return (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/internal/deleted") return Response.json(deleted);
    if (path === "/api/internal/moved") return Response.json(moves);
    const move = path.match(/^\/api\/internal\/teams\/([^/]+)\/move$/);
    if (move && request.method === "POST") {
      const id = decodeURIComponent(move[1]);
      if (failing.has(id)) return Response.json({ error: "Down." }, { status: 500 });
      return request.json().then(({ to }) => {
        const entry = `${id}→${to}`;
        const first = !moves.includes(entry);
        moves.push(entry);
        return Response.json({ done: !first });
      });
    }
    if (path === "/api/internal/seeded") return Response.json(seeded);
    if (path === "/api/internal/demoed") return Response.json(demoed);
    const reads = path.match(/^\/api\/internal\/storage-reads\/([^/]+)$/);
    if (reads) return Response.json({ count: storageReads.get(decodeURIComponent(reads[1])) ?? 0 });
    const season = path.match(/^\/api\/internal\/teams\/([^/]+)\/seasons(.*)$/);
    if (season)
      return Response.json({
        teamId: decodeURIComponent(season[1]),
        path: season[2],
        method: request.method,
        year: new URL(request.url).searchParams.get("year"),
      });
    // Its R2 storage hook (only Pit, Shop and Scouting have one): one 1 KiB file of the site team's.
    if (path === "/api/internal/storage") {
      return Response.json({ teams: { frc1648: { bytes: 1024, objects: 1 } } });
    }
    const storage = path.match(/^\/api\/internal\/teams\/([^/]+)\/storage(\/(download|archive))?$/);
    if (storage) {
      const id = decodeURIComponent(storage[1]);
      if (!storage[2]) storageReads.set(id, (storageReads.get(id) ?? 0) + 1);
      if (failing.has(id)) return Response.json({ error: "Down" }, { status: 503 });
      if (!storage[2])
        return Response.json({
          checkedAt: 1,
          cutoff: 1,
          allowances: [
            {
              id: "files",
              name: "Files",
              bytes: 4,
              byteLimit: 100,
              count: 1,
              countLimit: 10,
              countLabel: "files",
              files: [
                { key: `teams/${id}/test`, name: "test", bytes: 4, uploadedAt: 1, eligible: true },
              ],
            },
          ],
        });
      const key = new URL(request.url).searchParams.get("key");
      if (storage[3] === "download" && key !== `teams/${id}/test`)
        return new Response("Missing", { status: 404 });
      return new Response(id, { headers: { "Content-Disposition": "attachment; filename=test" } });
    }
    const demo = path.match(/^\/api\/internal\/teams\/(.+)\/demo$/);
    if (demo && request.method === "POST") {
      demoed.push(decodeURIComponent(demo[1]));
      return Response.json({ ok: true });
    }
    const seed = path.match(/^\/api\/internal\/teams\/(.+)\/seed$/);
    if (seed && request.method === "POST") {
      seeded.push(decodeURIComponent(seed[1]));
      return Response.json({ ok: true });
    }
    const fail = path.match(/^\/api\/internal\/fail\/(.+)$/);
    if (fail) {
      failing.add(decodeURIComponent(fail[1]));
      return Response.json({ ok: true });
    }
    const unfail = path.match(/^\/api\/internal\/unfail\/(.+)$/);
    if (unfail) {
      failing.delete(decodeURIComponent(unfail[1]));
      return Response.json({ ok: true });
    }
    const exported = path.match(/^\/api\/internal\/teams\/(.+)\/export$/);
    if (exported && request.method === "GET") {
      return Response.json({
        format: "gearbox-team-export",
        version: 1,
        teamId: decodeURIComponent(exported[1]),
        tables: { rows: [{ marker: "exported" }] },
      });
    }
    // Edge forgetting a removed external app's services on boxes.
    if (/^\/api\/internal\/teams\/[^/]+\/external\/[^/]+$/.test(path)) {
      return Response.json({ ok: true });
    }
    const team = path.match(/^\/api\/internal\/teams\/(.+)$/);
    if (team && request.method === "DELETE") {
      const id = decodeURIComponent(team[1]);
      if (failing.has(id)) return Response.json({ error: "Down." }, { status: 500 });
      deleted.push(id);
      return Response.json({ ok: true });
    }
    return Response.json({ error: "Not stubbed" }, { status: 404 });
  };
}

export default workerTestConfig({
  d1: "PLATFORM_DB",
  // Production addresses, not the dev gateway's.
  vars: {
    SLACK_CLIENT_ID: "test-client",
    SLACK_CLIENT_SECRET: "test-secret",
    DISCORD_CLIENT_ID: "test-discord-client",
    DISCORD_CLIENT_SECRET: "test-discord-secret",
    LOCAL_GATEWAY_URL: "",
    GITHUB_REPO: "test/gearbox",
    GITHUB_TOKEN: "test-github-token",
    CLOUDFLARE_API_TOKEN: "test-cf-token",
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    SECRETS_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  },
  services: {
    G3ID: g3id,
    ATTENDANCE: teamApp(),
    EDGE: teamApp(),
    INVENTORY: teamApp(),
    ORDERS: teamApp(),
    PIT: teamApp(),
    SCHEDULE: teamApp(),
    NETWORK: teamApp(),
    SHOP: teamApp(),
    SCOUTING: teamApp(),
    SKILL_TREE: teamApp(),
  },
  outbound: slack,
});
