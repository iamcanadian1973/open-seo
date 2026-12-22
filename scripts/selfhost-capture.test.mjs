import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { captureRelease } from "./selfhost-capture.mjs";
import { parsePlan } from "./selfhost-update-cloud.mjs";

const accountId = "1".repeat(32);
const zoneId = "2".repeat(32);
const audience = "3".repeat(64);
const database = "33fca003-e923-44a6-95e9-909716b7ed81";
const access = "c72eb012-6288-49bf-afc8-cd101fe3d6c5";
const versions = {
  app: "737ed23b-b9a3-45e5-9e85-9df12bf21c02",
  audit: "46a5b954-ee42-4b31-98ac-1c4ecc88d59a",
};
const unusedAudit = "5d0c1f6e-7f0b-4c39-9d57-0f3a4b1c2d3e";
const host = "seo.digitalfusionstudios.com";
// Shape of the live Access app: the custom hostname is the second destination.
const accessApp = {
  id: access,
  type: "self_hosted",
  domain: "open-seo-selfhost.example.workers.dev",
  destinations: [
    { type: "public", uri: "open-seo-selfhost.example.workers.dev" },
    { type: "public", uri: host },
  ],
};
const plainMarker = "synthetic-plaintext-do-not-emit";
const jsonMarker = "synthetic-json-do-not-emit";
const tokenMarker = "ghp_SyntheticNeverKeep123456789";

const bindings = {
  DB: { type: "d1", database_id: database },
  KV: { type: "kv_namespace", namespace_id: "4".repeat(32) },
  R2: { type: "r2_bucket", bucket_name: "open-seo-bucket-selfhost" },
  SITE_AUDIT_WORKFLOW: {
    type: "workflow",
    workflow_name: "site-audit-workflow-selfhost",
    class_name: "SiteAuditWorkflow",
  },
  DATAFORSEO_API_KEY: { type: "secret_text" },
};
const appBindings = {
  OAUTH_KV: { type: "kv_namespace", namespace_id: "5".repeat(32) },
  AUDIT_ENGINE: { type: "service", service: "open-seo-selfhost-audit" },
  RANK_CHECK_WORKFLOW: {
    type: "workflow",
    workflow_name: "rank-check-workflow-selfhost",
    class_name: "RankCheckWorkflow",
  },
  AI_VISIBILITY_WORKFLOW: {
    type: "workflow",
    workflow_name: "ai-visibility-workflow-selfhost",
    class_name: "AiVisibilityWorkflow",
  },
  LOCAL_RANK_WORKFLOW: {
    type: "workflow",
    workflow_name: "local-rank-workflow-selfhost",
    class_name: "LocalRankWorkflow",
  },
  ASSETS: { type: "assets" },
  SAM_CHAT: { type: "durable_object_namespace", class_name: "SamChat" },
  MCP_RATE_LIMIT: { type: "ratelimit", namespace_id: "1001" },
  AUTH_RATE_LIMIT: { type: "ratelimit", namespace_id: "1002" },
  SAVE_KEYWORDS_RATE_LIMIT: { type: "ratelimit", namespace_id: "1003" },
  GOOGLE_CLIENT_ID: { type: "plain_text", text: plainMarker },
  GOOGLE_CLIENT_SECRET: { type: "secret_text" },
  GOOGLE_MAPS_API_KEY: { type: "secret_text" },
  OPENROUTER_API_KEY: { type: "secret_text" },
  BETTER_AUTH_SECRET: { type: "secret_text" },
  TEAM_DOMAIN: { type: "plain_text", text: plainMarker },
  POLICY_AUD: { type: "plain_text", text: plainMarker },
  JSON_SETTING: { type: "json", json: { nested: [jsonMarker] } },
};
const auditBindings = {
  BROWSER: { type: "browser" },
  AUDIT_SCRATCHPAD: {
    type: "durable_object_namespace",
    class_name: "AuditScratchpad",
  },
};

function fakeCloud({ unsafe = false, unusedBindings, moreApps = [] } = {}) {
  const reads = [];
  const vendor = {
    async openSeoRequest(_cfg, resource, { method, body }, _query, guard) {
      assert.equal(method, "GET");
      assert.equal(body, undefined);
      reads.push(resource);
      const role = resource.includes("selfhost-audit") ? "audit" : "app";
      const unused =
        role === "audit" && resource.endsWith("/versions/" + unusedAudit);
      const version = unused ? unusedAudit : versions[role];
      let result;
      if (resource === "/zones") {
        result = [
          {
            id: zoneId,
            name: host.split(".").slice(1).join("."),
            account: { id: accountId },
          },
        ];
      } else if (resource.endsWith("/deployments")) {
        result = {
          deployments: [
            { versions: [{ version_id: version, percentage: 100 }] },
          ],
        };
      } else if (resource.endsWith("/versions/" + version)) {
        const entries = {
          ...bindings,
          ...(role === "app" ? appBindings : auditBindings),
          ...(unsafe && role === "audit"
            ? { R2: { type: "r2_bucket", bucket_name: tokenMarker } }
            : {}),
          ...(unused ? unusedBindings : {}),
        };
        result = {
          id: version,
          bindings: Object.entries(entries).map(([name, binding]) => ({
            name,
            ...binding,
          })),
          env: { EXTRA: { type: "json", json: jsonMarker } },
        };
      } else if (resource.endsWith("/versions")) {
        const items = [{ id: version }];
        if (role === "audit" && unusedBindings)
          items.unshift({ id: unusedAudit });
        result = { items };
      } else if (resource.endsWith("/access/apps")) {
        result = [accessApp, ...moreApps];
      } else if (resource.endsWith("/access/organizations")) {
        result = { auth_domain: "example.cloudflareaccess.com" };
      } else if (resource.endsWith("/access/apps/" + access)) {
        result = { ...accessApp, aud: audience };
      } else if (resource.endsWith("/d1/database/" + database)) {
        result = {
          uuid: database,
          name: "open-seo-db-selfhost",
          version: "production",
        };
      } else if (resource.endsWith("/workers/domains")) {
        result = [{ service: "open-seo-selfhost", hostname: host }];
      } else if (resource.endsWith("/workers/routes")) {
        result = [];
      } else if (resource.endsWith("/subdomain")) {
        result = { enabled: false, previews_enabled: false };
      } else {
        assert.equal(resource, "/accounts/" + accountId);
        result = { id: accountId };
      }
      return guard(
        method,
        resource,
        body,
      )(200, JSON.stringify({ success: true, result }));
    },
  };
  return { vendor, reads };
}

async function temporaryRecord(t) {
  const directory = await mkdtemp(join(tmpdir(), "openseo-capture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "release.json");
}

test("capture saves only both version-pinned binding names, types and targets", async (t) => {
  const path = await temporaryRecord(t);
  const { vendor, reads } = fakeCloud();
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  await captureRelease(path, { vendor });
  const saved = await readFile(path, "utf8");
  const output = JSON.stringify(
    [...log.mock.calls, ...error.mock.calls].map(({ arguments: args }) => args),
  );
  assert.equal(log.mock.callCount(), 1);
  assert.equal(error.mock.callCount(), 0);
  for (const marker of [plainMarker, jsonMarker]) {
    assert.ok(!saved.includes(marker));
    assert.ok(!output.includes(marker));
  }
  const plan = parsePlan(JSON.parse(saved));
  assert.deepEqual(plan.original, versions);
  assert.equal(plan.source.app.bindings.GOOGLE_CLIENT_ID, "plain_text");
  assert.equal(plan.source.app.bindings.JSON_SETTING, "json");
  assert.equal(plan.source.app.bindings.EXTRA, undefined);
  assert.deepEqual(plan.source.app.bindingTargets.AUDIT_ENGINE, {
    service: "open-seo-selfhost-audit",
  });
  assert.deepEqual(plan.source.audit.bindingTargets.DB, {
    database_id: database,
  });
  assert.equal(
    reads.filter((resource) =>
      Object.values(versions).some((id) =>
        resource.endsWith("/versions/" + id),
      ),
    ).length,
    2,
  );
  await assert.rejects(captureRelease(path, { vendor }), { code: "EEXIST" });
  assert.equal(await readFile(path, "utf8"), saved);
});

test("HQ 6091: capture records a saved but unused version with the live settings", async (t) => {
  const path = await temporaryRecord(t);
  t.mock.method(console, "log", () => {});
  await captureRelease(path, fakeCloud({ unusedBindings: {} }));
  const plan = parsePlan(JSON.parse(await readFile(path, "utf8")));
  assert.deepEqual(plan.original, versions);
  assert.deepEqual(plan.newest, { ...versions, audit: unusedAudit });
});

test("HQ 6774: capture still finds the sign-in app once the agent door has its own", async (t) => {
  const path = await temporaryRecord(t);
  t.mock.method(console, "log", () => {});
  const agentApp = {
    id: "7d1c4b2a-1111-4222-8333-944455556666",
    type: "self_hosted",
    destinations: [{ type: "public", uri: host + "/mcp/agent" }],
  };
  await captureRelease(path, fakeCloud({ moreApps: [agentApp] }));
  const plan = parsePlan(JSON.parse(await readFile(path, "utf8")));
  assert.equal(plan.targets.access, access);
});

test("unsafe retained fields and a changed newest version prevent publishing a record", async (t) => {
  const path = await temporaryRecord(t);
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(captureRelease(path, fakeCloud({ unsafe: true })), {
    message: "Cloudflare Worker version response was rejected.",
  });
  await assert.rejects(
    captureRelease(
      path,
      fakeCloud({
        unusedBindings: { R2: { type: "r2_bucket", bucket_name: "elsewhere" } },
      }),
    ),
    /capture metadata was rejected/,
  );
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(log.mock.callCount(), 0);
});

test("HQ 6091: capture reports an Access denial without printing the provider body", async (t) => {
  const path = await temporaryRecord(t);
  const cli = fileURLToPath(new URL("./selfhost-update.mjs", import.meta.url));
  const preload = `
    import { createRequire } from "node:module";
    const require = createRequire(process.argv[1]);
    require.cache[require.resolve("wrangler")] = {
      exports: {
        openSeoRequest(_config, resource, { method, body }, _query, guard) {
          const project = guard(method, resource, body);
          if (resource === "/zones") {
            return project(200, ${JSON.stringify(
              JSON.stringify({
                success: true,
                result: [
                  {
                    id: zoneId,
                    name: host.split(".").slice(1).join("."),
                    account: { id: accountId },
                  },
                ],
              }),
            )});
          }
          if (resource.endsWith("/access/apps")) {
            return project(403, ${JSON.stringify(tokenMarker)});
          }
          throw new Error("Unexpected request in capture test.");
        },
      },
    };
  `;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      cli,
      "capture",
      path,
    ],
    { encoding: "utf8" },
  );
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.equal(
    stderr,
    "OpenSEO stopped while attempting to find the OpenSEO Cloudflare Access app (Cloudflare denied access). Tell the release manager before retrying.\n",
  );
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("HQ 6091: the printed recovery line signs in by itself and never shows the token", async (t) => {
  const plan = await temporaryRecord(t);
  const log = t.mock.method(console, "log", () => {});
  await captureRelease(plan, fakeCloud());
  log.mock.restore();
  const directory = dirname(plan);
  const recovery = join(directory, "recovery.json");
  await writeFile(
    recovery,
    JSON.stringify({
      original: versions,
      database,
      appCrons: ["*/5 * * * *", "17 3 * * *"],
    }),
  );
  const reader = join(directory, "token reader");
  const reference = "op://example-vault/example-item/credential";
  await writeFile(
    reader,
    `#!/bin/sh\n[ "$*" = "read ${reference}" ] && echo ${tokenMarker}\n`,
    { mode: 0o700 },
  );
  const preload = `
    import { createRequire } from "node:module";
    const require = createRequire(process.argv[1]);
    require.cache[require.resolve("wrangler")] = {
      exports: {
        openSeoRequest() {
          const signedIn = process.env.CLOUDFLARE_API_TOKEN === ${JSON.stringify(tokenMarker)};
          console.log(signedIn ? "signed in" : "not signed in");
          throw new Error("Stop before any request.");
        },
      },
    };
  `;
  const env = {
    PATH: process.env.PATH,
    NODE_OPTIONS:
      "--import=data:text/javascript," + encodeURIComponent(preload),
  };
  const cli = fileURLToPath(new URL("./selfhost-update.mjs", import.meta.url));
  const first = spawnSync(
    process.execPath,
    [cli, "restore-schedules", plan, recovery],
    {
      encoding: "utf8",
      env: {
        ...env,
        CLOUDFLARE_API_TOKEN: tokenMarker,
        OPENSEO_TOKEN_READER: reader,
        OPENSEO_TOKEN_REF: reference,
      },
    },
  );
  assert.equal(first.stdout, "signed in\n");
  assert.ok(!first.stderr.includes(tokenMarker));
  const line = first.stderr.trimEnd().split("\n").at(-1);
  // Paste the line into a shell that has no sign-in of its own.
  const pasted = spawnSync("sh", ["-c", line], { encoding: "utf8", env });
  assert.equal(pasted.stdout, "signed in\n");
  assert.equal(pasted.stderr, first.stderr);
});
