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
import { z } from "zod";
import { Ga4TokenError } from "@/server/lib/ga4Errors";
import { GscApiError } from "@/server/lib/gscErrors";

const issuer = "https://test-team.cloudflareaccess.com";
const audience = "agent-audience";
const humanAudience = "human-audience";
const clientId = "synthetic-service-token.access";
const projectId = "project-local";
const foreignProjectId = "another-workspace-project";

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

function request({
  token,
  modern = false,
  name,
  id = projectId,
  path = "/mcp/agent",
}: {
  token?: string;
  modern?: boolean;
  name?: string;
  id?: string;
  path?: string;
} = {}) {
  return new Request(`https://open-seo.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}),
      "CF-Access-Client-Id": clientId,
      ...(modern
        ? {
            "Mcp-Method": name ? "tools/call" : "tools/list",
            ...(name ? { "Mcp-Name": name } : {}),
            "MCP-Protocol-Version": "2026-07-28",
          }
        : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: name ? "tools/call" : "tools/list",
      params: {
        ...(name ? { name, arguments: { projectId: id } } : {}),
        ...(modern
          ? {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            }
          : {}),
      },
    }),
  });
}

const rpcResponse = z.object({
  result: z
    .object({
      tools: z.array(z.object({ name: z.string() }).passthrough()).optional(),
      isError: z.boolean().optional(),
      structuredContent: z.unknown().optional(),
    })
    .optional(),
  error: z.unknown().optional(),
});

async function rpc(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const sseData = text.split("\n").find((line) => line.startsWith("data: "));
  return rpcResponse.parse(JSON.parse(sseData ? sseData.slice(6) : text));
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
      expect(list.result?.tools).toHaveLength(4);
      expect(list.result?.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "get_google_analytics_page_performance",
          "get_project_google_connection_status",
          "get_search_console_performance",
          "list_projects",
        ]),
      );
      for (const tool of ["create_project", "get_serp_results", "whoami"]) {
        const denied = await send(tool);
        expect(denied.error ?? denied.result).toBeDefined();
        expect(denied.error !== undefined || denied.result?.isError).toBe(true);
      }
      expect(mocks.getProjectForOrganization).not.toHaveBeenCalled();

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
