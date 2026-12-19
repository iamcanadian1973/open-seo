export function renderAgentAccess({
  stage,
  authMode,
  customDomain,
  audience,
  clientId,
}: {
  stage: string;
  authMode: string;
  customDomain: string;
  audience: string;
  clientId: string;
}) {
  const enabled =
    stage === "selfhost" &&
    authMode === "cloudflare_access" &&
    Boolean(customDomain && audience && clientId);
  return {
    // Access protects the custom hostname. The provider disables both
    // workers.dev and its version-preview URLs when url is false.
    url: enabled ? (false as const) : undefined,
    bindings: {
      AGENT_POLICY_AUD: enabled ? audience : "",
      AGENT_CLIENT_ID: enabled ? clientId : "",
    },
  };
}
