import { assert, it } from "@effect/vitest";

import { formatAgents } from "./connectOutput.ts";

it("prints why a ready agent can't take a thread without contradicting its status", () => {
  const reason =
    "it is ready, but Threadlines can't verify its account or rule out per-use charges";
  const listing = formatAgents({
    outcome: "ok",
    agents: [],
    default: null,
    unavailable: [{ name: "Cline", instanceId: "acp_cline", reason }],
  });

  assert.equal(listing, `Cline (acp_cline) can't take a thread: ${reason}`);
});
