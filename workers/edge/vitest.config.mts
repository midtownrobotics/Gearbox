// SPDX-License-Identifier: AGPL-3.0-only
import { workerTestConfig } from "@g3/testing/config";

/** A stand-in for Network's worker: says what Edge passed on to it (routes/service-calls.ts). */
async function networkStub(request: Request) {
  const url = new URL(request.url);
  return Response.json(
    {
      path: url.pathname + url.search,
      team: request.headers.get("X-Team-Id"),
      box: request.headers.get("X-Edge-Box-Id"),
      agentVersion: request.headers.get("X-G3-Agent-Version"),
      body: request.method === "GET" ? null : await request.text(),
    },
    { headers: { "X-G3-State-Version": "7" } },
  );
}

export default workerTestConfig({
  d1: "EDGE_DB",
  services: { NETWORK: networkStub },
  vars: { EDGE_AGENT_URL: "" },
});
