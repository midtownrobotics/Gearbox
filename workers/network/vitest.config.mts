// SPDX-License-Identifier: AGPL-3.0-only
import { workerTestConfig } from "@g3/testing/config";
import { edgeStub } from "./test/edge-stub";

export default workerTestConfig({
  d1: "NETWORK_DB",
  // Edge: door sounds answer as if a box ran them, the Network box is down (test/edge-stub.ts).
  services: { EDGE: edgeStub },
  vars: { LOCAL_GATEWAY_URL: "" },
});
