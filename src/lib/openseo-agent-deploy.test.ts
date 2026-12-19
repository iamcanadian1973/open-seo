import { describe, expect, it } from "vitest";
import { renderAgentAccess } from "../../deploy/alchemy/agent-access";

const deployment = {
  stage: "selfhost",
  authMode: "cloudflare_access",
  customDomain: "seo.example.test",
  audience: "agent-audience",
  clientId: "synthetic-agent.access",
};

describe("self-host agent Access bindings", () => {
  it("binds only the public identifiers and disables alternate Worker URLs", () => {
    expect(renderAgentAccess(deployment)).toEqual({
      url: false,
      bindings: {
        AGENT_POLICY_AUD: deployment.audience,
        AGENT_CLIENT_ID: deployment.clientId,
      },
    });
  });

  it.each([
    { stage: "preview" },
    { authMode: "password" },
    { customDomain: "" },
    { audience: "" },
    { clientId: "" },
  ])(
    "keeps the agent route disabled without the protected deployment: %j",
    (override) => {
      expect(renderAgentAccess({ ...deployment, ...override })).toEqual({
        url: undefined,
        bindings: { AGENT_POLICY_AUD: "", AGENT_CLIENT_ID: "" },
      });
    },
  );
});
