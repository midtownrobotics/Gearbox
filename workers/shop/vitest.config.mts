// SPDX-License-Identifier: AGPL-3.0-only
import { workerTestConfig } from "@g3/testing/config";
import { edgeStub } from "./test/edge-stub";

export default workerTestConfig({
  d1: "SHOP_DB",
  // Edge's service routes: one team prints on two boxes, any other has none (test/edge-stub.ts).
  services: { EDGE: edgeStub },
  vars: {
    // A key for the Onshape secrets kept in D1 (32 zero bytes).
    SECRETS_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    // The site team's Onshape webhook key from before teams (lib/onshape-config.ts).
    ONSHAPE_WEBHOOK_KEY_PRIMARY: "site-webhook-key",
    // Production addresses for teams, not the dev gateway's.
    LOCAL_GATEWAY_URL: "",
  },
});
