// SPDX-License-Identifier: AGPL-3.0-only
import { newTeamId, teamUsers } from "@g3/testing/users";
import { callAs, jsonAs } from "@g3/testing/worker";
import { describe, expect, it } from "vitest";

// Edge through the team's dashboard (/team-settings): no settings of its own, only whether the
// team's boxes are connected (the Integrations page). Admins only.

type State = {
  values: Record<string, unknown>;
  secretsSet: Record<string, boolean>;
  integrations: Record<string, { connected: boolean; detail?: string }>;
};

describe("Edge's team settings", () => {
  it("have none of their own, and say whether the team has a box", async () => {
    const team = teamUsers(newTeamId());
    const state = await jsonAs<State>(team.admin, "/team-settings");
    expect(state.values).toEqual({});
    expect(state.secretsSet).toEqual({ boxKey: false });
    expect(state.integrations["edge box"]).toEqual({ connected: false });
  });

  it("can't make a box's key", async () => {
    const team = teamUsers(newTeamId());
    const put = (values: Record<string, unknown>) => ({ method: "PUT", body: { values } });
    expect((await callAs(team.admin, "/team-settings", put({ boxKey: "x" }))).status).toBe(400);
  });
});
