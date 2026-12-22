import { expect } from "vitest";
import { z } from "zod";

// Requests and replies for the agent MCP route tests.
export const clientId = "synthetic-service-token.access";
export const projectId = "project-local";

export function request({
  token,
  modern = false,
  name,
  id = projectId,
  path = "/mcp/agent",
  args = {},
}: {
  token?: string;
  modern?: boolean;
  name?: string;
  id?: string;
  path?: string;
  args?: Record<string, string>;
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
        ...(name ? { name, arguments: { projectId: id, ...args } } : {}),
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
      content: z.unknown().optional(),
      structuredContent: z.unknown().optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).passthrough().optional(),
});

export async function rpc(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const sseData = text.split("\n").find((line) => line.startsWith("data: "));
  return rpcResponse.parse(JSON.parse(sseData ? sseData.slice(6) : text));
}
