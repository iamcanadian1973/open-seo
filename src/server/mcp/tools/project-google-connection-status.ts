import { z } from "zod";
import { Ga4Service } from "@/server/features/ga4/services/Ga4Service";
import {
  GscService,
  isExpectedGrantFailure,
} from "@/server/features/gsc/services/GscService";
import { AppError } from "@/server/lib/errors";
import { createGa4AdminClient } from "@/server/lib/ga4Client";
import { Ga4AdminApiError, Ga4TokenError } from "@/server/lib/ga4Errors";
import { createGscClient } from "@/server/lib/gscClient";
import { GscApiError } from "@/server/lib/gscErrors";
import { mcpResponse } from "@/server/mcp/formatters";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";

const state = z.enum([
  "connected",
  "reconnect_required",
  "property_unavailable",
]);
type ConnectionState = z.infer<typeof state>;

async function checkGa4(
  connection: NonNullable<Awaited<ReturnType<typeof Ga4Service.getConnection>>>,
): Promise<ConnectionState> {
  const client = createGa4AdminClient({
    userId: connection.connectedByUserId,
    ga4AccountId: connection.ga4AccountId,
  });
  try {
    await client.getProperty(connection.propertyId);
    return "connected";
  } catch (error) {
    if (
      error instanceof Ga4TokenError ||
      (error instanceof Ga4AdminApiError && error.status === 401)
    ) {
      return "reconnect_required";
    }
    if (
      error instanceof Ga4AdminApiError &&
      (error.status === 403 || error.status === 404)
    ) {
      return "property_unavailable";
    }
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      "Google Analytics connection check failed.",
    );
  }
}

async function checkGsc(
  connection: NonNullable<Awaited<ReturnType<typeof GscService.getConnection>>>,
): Promise<ConnectionState> {
  const client = createGscClient({
    userId: connection.connectedByUserId,
    gscAccountId: connection.gscAccountId ?? undefined,
  });
  try {
    const sites = await client.listSites();
    return sites.some(
      (site) =>
        site.siteUrl === connection.siteUrl &&
        site.permissionLevel !== "siteUnverifiedUser",
    )
      ? "connected"
      : "property_unavailable";
  } catch (error) {
    const apiDisabled = error instanceof GscApiError && error.apiDisabled;
    if (isExpectedGrantFailure(error) && !apiDisabled) {
      return "reconnect_required";
    }
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      "Search Console connection check failed.",
    );
  }
}

const bindingStatus = z.object({
  status: state,
  requiresReconnect: z.boolean(),
});

export const getProjectGoogleConnectionStatusTool = {
  name: "get_project_google_connection_status",
  config: {
    title: "Get project Google connection status",
    description:
      "Check the selected Google Analytics property and Search Console site through the project's saved Google connections. A null connection means the project has no binding. Uses no credits.",
    inputSchema: { projectId: projectIdSchema },
    outputSchema: z.object({
      googleAnalytics: bindingStatus
        .extend({ propertyId: z.string() })
        .nullable(),
      searchConsole: bindingStatus.extend({ siteUrl: z.string() }).nullable(),
    }),
    annotations: {
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async ({ projectId }: { projectId: string }) => {
    const [ga4, gsc] = await Promise.all([
      Ga4Service.getConnection(projectId),
      GscService.getConnection(projectId),
    ]);
    const [ga4State, gscState] = await Promise.all([
      ga4 ? checkGa4(ga4) : null,
      gsc ? checkGsc(gsc) : null,
    ]);
    const googleAnalytics =
      ga4 && ga4State
        ? {
            propertyId: ga4.propertyId,
            status: ga4State,
            requiresReconnect: ga4State === "reconnect_required",
          }
        : null;
    const searchConsole =
      gsc && gscState
        ? {
            siteUrl: gsc.siteUrl,
            status: gscState,
            requiresReconnect: gscState === "reconnect_required",
          }
        : null;
    return mcpResponse({
      text: [
        `Google Analytics: ${googleAnalytics?.status ?? "not connected"}`,
        `Search Console: ${searchConsole?.status ?? "not connected"}`,
      ].join("\n"),
      structuredContent: { googleAnalytics, searchConsole },
    });
  }),
};
