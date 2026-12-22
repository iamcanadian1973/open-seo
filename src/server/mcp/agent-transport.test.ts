import type * as Jose from "jose";
import type * as Auth from "@/lib/auth";
import type * as Ga4Client from "@/server/lib/ga4Client";
import type * as GscServiceModule from "@/server/features/gsc/services/GscService";
import type * as GscClient from "@/server/lib/gscClient";
import { generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleOpenSeoAgentMcpRequest,
  handleSelfHostedOpenSeoMcpRequest,
} from "./transport";
import {
  clientId,
  projectId,
  request,
  rpc,
} from "./agent-transport-test-support";
import { registerOpenSeoTools } from "@/server/mcp/catalog";
import {
  showSearchConsolePerformanceTool,
  showSerpResultsTool,
} from "@/server/mcp/tools/widget-tools";
import { Ga4TokenError } from "@/server/lib/ga4Errors";
import { GscApiError } from "@/server/lib/gscErrors";

const issuer = "https://test-team.cloudflareaccess.com";
const audience = "agent-audience";
const humanAudience = "human-audience";
const foreignProjectId = "another-workspace-project";

const agentTools = [
  "get_google_analytics_page_performance",
  "get_project_google_connection_status",
  "get_rank_history",
  "get_rank_tracker",
  "get_search_console_performance",
  "list_projects",
];

// Every tool OpenSEO registers anywhere, so a new one is refused here by default.
const everyTool = [
  showSerpResultsTool.name,
  showSearchConsolePerformanceTool.name,
];
registerOpenSeoTools((tool) => everyTool.push(tool.name));

const settings = vi.hoisted(() => ({
  TEAM_DOMAIN: "",
  POLICY_AUD: "",
  AGENT_POLICY_AUD: "",
  AGENT_CLIENT_ID: "",
}));

const mocks = vi.hoisted(() => ({
  userResolver: vi.fn(),
  getProjectForOrganization: vi.fn(),
  getGa4Connection: vi.fn(),
  getGscConnection: vi.fn(),
  getGa4Property: vi.fn(),
  listGscSites: vi.fn(),
  ga4Client: vi.fn(),
  gscClient: vi.fn(),
  markToolCall: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: settings,
  waitUntil: (promise: Promise<unknown>) => void promise,
  DurableObject: class {
    readonly ctx = null;
  },
}));
vi.mock("jose", async (importOriginal) => {
  const jose = await importOriginal<typeof Jose>();
  return {
    ...jose,
    createRemoteJWKSet: () => () => Promise.resolve(keys.publicKey),
  };
});
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof Auth>()),
  usesBetterAuthServer: async () => false,
}));
vi.mock("@/middleware/ensure-user/delegated", () => ({
  resolveSharedWorkspaceContext: mocks.userResolver,
  resolveLocalNoAuthContext: vi.fn(),
}));
vi.mock("@/server/features/projects/repositories/ProjectRepository", () => ({
  ProjectRepository: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));
vi.mock("@/server/features/ga4/services/Ga4Service", () => ({
  Ga4Service: { getConnection: mocks.getGa4Connection },
}));
vi.mock(
  "@/server/features/gsc/services/GscService",
  async (importOriginal) => ({
    ...(await importOriginal<typeof GscServiceModule>()),
    GscService: { getConnection: mocks.getGscConnection },
  }),
);
vi.mock("@/server/lib/ga4Client", async (importOriginal) => ({
  ...(await importOriginal<typeof Ga4Client>()),
  createGa4AdminClient: mocks.ga4Client,
}));
vi.mock("@/server/lib/gscClient", async (importOriginal) => ({
  ...(await importOriginal<typeof GscClient>()),
  createGscClient: mocks.gscClient,
}));
vi.mock("@/server/lib/self-host-telemetry", () => ({
  incrementSelfHostMcpToolCallCount: mocks.markToolCall,
}));

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
const ctx: ExecutionContext = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
};

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
});

beforeEach(() => {
  Object.assign(settings, {
    TEAM_DOMAIN: issuer,
    POLICY_AUD: humanAudience,
    AGENT_POLICY_AUD: audience,
    AGENT_CLIENT_ID: clientId,
  });
  mocks.getProjectForOrganization.mockImplementation(
    async (id: string, organizationId: string) =>
      id === projectId && organizationId === "shared-workspace" ? { id } : null,
  );
  mocks.getGa4Connection.mockResolvedValue({
    propertyId: "properties/123",
    connectedByUserId: "ga4-owner",
    ga4AccountId: "ga4-account",
  });
  mocks.getGscConnection.mockResolvedValue({
    siteUrl: "sc-domain:example.test",
    connectedByUserId: "gsc-owner",
    gscAccountId: "gsc-account",
  });
  mocks.ga4Client.mockReturnValue({ getProperty: mocks.getGa4Property });
  mocks.gscClient.mockReturnValue({ listSites: mocks.listGscSites });
  mocks.getGa4Property.mockResolvedValue({});
  mocks.listGscSites.mockResolvedValue([
    { siteUrl: "sc-domain:example.test", permissionLevel: "siteOwner" },
    { siteUrl: "sc-domain:other.test", permissionLevel: "siteOwner" },
  ]);
  mocks.userResolver.mockResolvedValue({
    userId: "person",
    userEmail: "person@example.test",
    organizationId: "shared-workspace",
  });
});

async function signedToken({
  aud = audience,
  commonName = clientId,
  sub = "",
  email,
  exp = "5m",
}: {
  aud?: string;
  commonName?: string;
  sub?: string;
  email?: string;
  exp?: string | null;
} = {}) {
  const jwt = new SignJWT({ type: "app", common_name: commonName, email })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(issuer)
    .setAudience(aud)
    .setSubject(sub);
  if (exp !== null) jwt.setExpirationTime(exp);
  return jwt.sign(keys.privateKey);
}

describe("HQ 6039 read-only MCP", () => {
  it.each([false, true])(
    "limits tool registration and dispatch (modern: %s)",
    async (modern) => {
      const token = await signedToken();
      const send = (name?: string, id?: string) =>
        handleOpenSeoAgentMcpRequest(
          request({ token, modern, name, id }),
          {},
          ctx,
        ).then(rpc);
      const list = await send();
      expect(list.result?.tools).toHaveLength(agentTools.length);
      expect(list.result?.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(agentTools),
      );
      const refused = everyTool.filter((name) => !agentTools.includes(name));
      // These three can change a stuck record while looking like plain reads.
      expect(refused).toEqual(
        expect.arrayContaining([
          "get_local_rank_tracker",
          "get_ai_visibility_tracker",
          "get_ai_visibility_run",
        ]),
      );
      for (const tool of refused) {
        expect((await send(tool)).error?.message).toBe(
          `Tool ${tool} not found`,
        );
      }
      expect(mocks.getProjectForOrganization).not.toHaveBeenCalled();

      for (const tool of ["get_rank_tracker", "get_rank_history"]) {
        const foreign = await rpc(
          await handleOpenSeoAgentMcpRequest(
            request({
              token,
              modern,
              name: tool,
              id: foreignProjectId,
              args: { trackerId: "3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" },
            }),
            {},
            ctx,
          ),
        );
        expect(foreign.result?.content).toEqual([
          { type: "text", text: "NOT_FOUND" },
        ]);
      }

      const denied = await send(
        "get_project_google_connection_status",
        foreignProjectId,
      );
      expect(denied.result?.isError).toBe(true);
      expect(mocks.getGa4Connection).not.toHaveBeenCalled();
      expect(mocks.getGscConnection).not.toHaveBeenCalled();

      const allowed = await send("get_project_google_connection_status");
      expect(allowed.result?.structuredContent).toEqual({
        googleAnalytics: {
          propertyId: "properties/123",
          status: "connected",
          requiresReconnect: false,
        },
        searchConsole: {
          siteUrl: "sc-domain:example.test",
          status: "connected",
          requiresReconnect: false,
        },
      });
      expect(mocks.ga4Client).toHaveBeenCalledWith({
        userId: "ga4-owner",
        ga4AccountId: "ga4-account",
      });
      expect(mocks.gscClient).toHaveBeenCalledWith({
        userId: "gsc-owner",
        gscAccountId: "gsc-account",
      });
      expect(mocks.userResolver).not.toHaveBeenCalled();
      expect(mocks.markToolCall).not.toHaveBeenCalled();
    },
  );

  it("distinguishes a revoked Google grant from a missing site binding", async () => {
    mocks.getGa4Property.mockRejectedValueOnce(new Ga4TokenError("revoked"));
    mocks.listGscSites.mockResolvedValueOnce([
      { siteUrl: "sc-domain:other.test", permissionLevel: "siteOwner" },
    ]);
    const response = await handleOpenSeoAgentMcpRequest(
      request({
        token: await signedToken(),
        name: "get_project_google_connection_status",
      }),
      {},
      ctx,
    ).then(rpc);
    expect(response.result?.structuredContent).toEqual({
      googleAnalytics: {
        propertyId: "properties/123",
        status: "reconnect_required",
        requiresReconnect: true,
      },
      searchConsole: {
        siteUrl: "sc-domain:example.test",
        status: "property_unavailable",
        requiresReconnect: false,
      },
    });
  });

  it.each([
    { body: "PERMISSION_DENIED", requiresReconnect: true },
    { body: "SERVICE_DISABLED", requiresReconnect: false },
  ])(
    "classifies a Search Console 403 with $body",
    async ({ body, requiresReconnect }) => {
      mocks.listGscSites.mockRejectedValueOnce(
        new GscApiError(403, "denied", body),
      );
      const response = await handleOpenSeoAgentMcpRequest(
        request({
          token: await signedToken(),
          name: "get_project_google_connection_status",
        }),
        {},
        ctx,
      ).then(rpc);

      if (requiresReconnect) {
        expect(response.result?.structuredContent).toMatchObject({
          searchConsole: {
            siteUrl: "sc-domain:example.test",
            status: "reconnect_required",
            requiresReconnect: true,
          },
        });
      } else {
        expect(response.result?.isError).toBe(true);
        expect(response.result?.structuredContent).toBeUndefined();
      }
    },
  );

  it.each([
    ["missing assertion", null],
    ["malformed assertion", "invalid"],
    ["expired assertion", { exp: "-5m" }],
    ["missing expiration", { exp: null }],
    ["other client", { commonName: "replaced-service-token.access" }],
    [
      "human assertion",
      { aud: humanAudience, sub: "person", email: "person@example.test" },
    ],
    [
      "human identity with agent audience",
      { sub: "person", email: "person@example.test" },
    ],
  ] as const)("rejects %s before dispatch", async (_, claims) => {
    const token =
      claims === null
        ? undefined
        : typeof claims === "string"
          ? claims
          : await signedToken(claims);
    const response = await handleOpenSeoAgentMcpRequest(
      request({ token, name: "get_project_google_connection_status" }),
      {},
      ctx,
    );
    expect(response.status).toBe(401);
    expect(mocks.getProjectForOrganization).not.toHaveBeenCalled();
    expect(mocks.userResolver).not.toHaveBeenCalled();
  });

  it.each(["AGENT_POLICY_AUD", "AGENT_CLIENT_ID"] as const)(
    "disables the agent route when %s is absent and preserves human MCP",
    async (binding) => {
      settings[binding] = "";
      const denied = await handleOpenSeoAgentMcpRequest(
        request({ token: await signedToken() }),
        {},
        ctx,
      );
      expect(denied.status).toBe(401);
      const human = await signedToken({
        aud: humanAudience,
        sub: "person",
        email: "person@example.test",
      });
      const interactive = await handleSelfHostedOpenSeoMcpRequest(
        request({ token: human, path: "/mcp" }),
        "cloudflare_access",
        {},
        ctx,
      ).then(rpc);
      expect(interactive.result?.tools).toContainEqual(
        expect.objectContaining({ name: "create_project" }),
      );
      expect(mocks.userResolver).toHaveBeenCalledWith(
        "person",
        "person@example.test",
      );
    },
  );

  it("rejects agent assertions on the human route", async () => {
    await expect(
      handleSelfHostedOpenSeoMcpRequest(
        request({ token: await signedToken(), path: "/mcp" }),
        "cloudflare_access",
        {},
        ctx,
      ),
    ).rejects.toThrow(/audience mismatch/);
    expect(mocks.userResolver).not.toHaveBeenCalled();
  });
});
