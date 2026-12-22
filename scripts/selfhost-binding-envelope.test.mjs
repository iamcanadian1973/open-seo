import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  freezeWorkerRequest,
  receiptPlainSettings,
} from "./selfhost-update-cloud.mjs";
import {
  bindingLayout,
  cloudflareResponse,
  runUpdate,
} from "./selfhost-update.mjs";

const marker = "synthetic_secret_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const reply = (result) =>
  JSON.stringify({ success: true, errors: [], messages: [], result });
const id = "123e4567-e89b-42d3-a456-426614174000";
const upload = (bindings) => reply({ id, resources: { bindings } });

test("the pinned Wrangler serializes both exact request bodies with retention and no credential values", async () => {
  const vendor = createRequire(import.meta.url)("wrangler");
  const worker = {
    main: { name: "index.js", content: "export default {};", type: "esm" },
    modules: [],
  };
  for (const role of ["audit", "app"]) {
    const original = { DB: "d1", PROVIDER_KEY: "secret_text" };
    if (role === "app") original.ASSETS = "assets";
    const token = role === "app" ? "synthetic.asset.token" : undefined;
    const request = await freezeWorkerRequest(
      vendor,
      worker,
      bindingLayout(role, original),
      token,
    );
    const form = await new Response(request.body, {
      headers: { "Content-Type": request.contentType },
    }).formData();
    const part = form.get("metadata");
    const metadata = JSON.parse(
      typeof part === "string" ? part : await part.text(),
    );
    assert.deepEqual(metadata.keep_bindings, [
      "plain_text",
      "json",
      "secret_text",
      "secret_key",
    ]);
    assert.deepEqual(
      metadata.bindings.find(({ name }) => name === "PROVIDER_KEY"),
      { name: "PROVIDER_KEY", type: "inherit" },
    );
    assert.equal(metadata.assets?.jwt, token);
    assert.equal(metadata.bindings.length, role === "app" ? 6 : 2);
    assert.equal(await form.get("index.js").text(), worker.main.content);
  }
});

test("both layouts retain exact existing names and only add the three app bindings", () => {
  const app = bindingLayout("app", {
    DB: "d1",
    KV: "kv_namespace",
    MAPS_KEY: "secret_text",
  });
  const audit = bindingLayout("audit", { DB: "d1", AUDIT_KEY: "secret_text" });
  assert.deepEqual(Object.keys(audit), ["DB", "AUDIT_KEY"]);
  assert.deepEqual(Object.keys(app), [
    "DB",
    "KV",
    "MAPS_KEY",
    "CSP_REPORT_RATE_LIMIT",
    "EMBED_RATE_LIMIT",
    "WEEKLY_REPORT_WORKFLOW",
  ]);
  assert.deepEqual(app.DB, { type: "inherit" });
  assert.deepEqual(app.CSP_REPORT_RATE_LIMIT.simple, { limit: 30, period: 60 });
});

test("HQ 6774: a later update keeps the three app bindings the first one added", () => {
  const live = {
    CSP_REPORT_RATE_LIMIT: "ratelimit",
    EMBED_RATE_LIMIT: "ratelimit",
    WEEKLY_REPORT_WORKFLOW: "workflow",
  };
  assert.deepEqual(bindingLayout("app", live), {
    CSP_REPORT_RATE_LIMIT: { type: "inherit" },
    EMBED_RATE_LIMIT: { type: "inherit" },
    WEEKLY_REPORT_WORKFLOW: { type: "inherit" },
  });
  assert.throws(
    () => bindingLayout("app", { EMBED_RATE_LIMIT: "plain_text" }),
    /another type/,
  );
});

test("credentials, unexpected values, failures and malformed replies never escape", () => {
  const parse = cloudflareResponse("upload", {
    AUTH_MODE: "cloudflare_access",
  });
  assert.deepEqual(
    parse(
      200,
      upload([
        { name: "MAPS_KEY", type: "secret_text" },
        { name: "AUTH_MODE", type: "plain_text", text: "cloudflare_access" },
      ]),
    ),
    {
      id,
      bindings: [
        { name: "MAPS_KEY", type: "secret_text" },
        { name: "AUTH_MODE", type: "plain_text" },
      ],
    },
  );
  const bodies = [
    upload([{ name: "MAPS_KEY", type: "secret_text", text: marker }]),
    upload([{ name: "AUTH_MODE", type: "plain_text", text: marker }]),
    JSON.stringify({ success: false, errors: [{ message: marker }] }),
    "{ broken " + marker,
  ];
  for (const body of bodies) {
    assert.throws(
      () => parse(200, body),
      (error) => error.message === "Cloudflare upload response was rejected.",
    );
  }
  assert.throws(
    () =>
      cloudflareResponse("secrets")(
        200,
        reply([{ name: "AUDIT_KEY", type: "secret_text", value: marker }]),
      ),
    (error) => error.message === "Cloudflare secrets response was rejected.",
  );
});

test("configured Alchemy plain vars accept safe overrides and reject unknown names or credential-shaped values", () => {
  const settings = receiptPlainSettings({ targets: {} });
  const config = readFileSync(
    new URL("../deploy/alchemy/alchemy.run.ts", import.meta.url),
    "utf8",
  );
  const [dataEnv] = config.split("const dataEnv = {")[1].split("\n};");
  const configuredNames = [...dataEnv.matchAll(/(\w+):\s+optionalVar\(/g)].map(
    ([, name]) => name,
  );
  assert.ok(configuredNames.includes("SERP_PROVIDER"));
  for (const name of configuredNames)
    assert.equal(typeof settings[name], "function", name);

  const parse = cloudflareResponse("upload", settings);
  const values = {
    SERP_PROVIDER: "cloro",
    OPENROUTER_BASE_URL: "https://models.example/v1",
    OPENROUTER_MODEL: "openai/gpt-5.6-luna",
  };
  const entries = Object.entries(values).map(([name, text]) => ({
    name,
    type: "plain_text",
    text,
  }));
  assert.deepEqual(
    parse(200, upload(entries)).bindings,
    entries.map(({ name, type }) => ({ name, type })),
  );
  assert.throws(
    () =>
      parse(
        200,
        upload([{ name: "UNKNOWN_VAR", type: "plain_text", text: marker }]),
      ),
    (error) =>
      /unreviewed plain variable/.test(error.message) &&
      !error.message.includes(marker),
  );
  for (const [name, text] of [
    ["SERP_PROVIDER", marker],
    ["OPENROUTER_MODEL", marker],
    ["OPENROUTER_BASE_URL", "https://models.example/v1?token=" + marker],
  ]) {
    assert.throws(
      () => parse(200, upload([{ name, type: "plain_text", text }])),
      (error) => error.message === "Cloudflare upload response was rejected.",
    );
  }
});

// Field names and value types match what Cloudflare returns for a saved
// version of each live Worker. The values are made up.
test("HQ 6091: the upload reply Cloudflare really sends is accepted for both Workers", () => {
  const team = "example.cloudflareaccess.com";
  const database = "33fca003-e923-44a6-95e9-909716b7ed81";
  const audience = "3".repeat(64);
  const parse = cloudflareResponse(
    "upload",
    receiptPlainSettings({ team, targets: { audience } }),
  );
  const db = { name: "DB", type: "d1", id: database, database_id: database };
  const workflow = {
    name: "SITE_AUDIT_WORKFLOW",
    type: "workflow",
    workflow_name: "site-audit-workflow-selfhost",
    class_name: "SiteAuditWorkflow",
  };
  const audit = [
    db,
    { name: "BROWSER", type: "browser", version: 2 },
    {
      name: "AUDIT_SCRATCHPAD",
      type: "durable_object_namespace",
      namespace_id: "4".repeat(32),
      class_name: "AuditScratchpad",
    },
    workflow,
    { name: "DATAFORSEO_API_KEY", type: "secret_text" },
  ];
  const signIn = {
    name: "TEAM_DOMAIN",
    type: "plain_text",
    text: "https://" + team,
  };
  const app = [
    db,
    { ...workflow, script_name: "open-seo-selfhost-audit" },
    {
      name: "AUDIT_ENGINE",
      type: "service",
      service: "open-seo-selfhost-audit",
      environment: "production",
    },
    {
      name: "MCP_RATE_LIMIT",
      type: "ratelimit",
      namespace_id: "1001",
      simple: { limit: 30, period: 60 },
    },
    { name: "ASSETS", type: "assets" },
    signIn,
    { name: "POLICY_AUD", type: "json", json: audience },
  ];
  for (const bindings of [audit, app]) {
    assert.deepEqual(
      parse(200, upload(bindings)).bindings,
      bindings.map(({ name, type }) => ({ name, type })),
    );
  }
  for (const binding of [
    { ...db, database_id: marker },
    { name: "BROWSER", type: "browser", version: marker },
    { ...signIn, text: "https://other.cloudflareaccess.com" },
  ]) {
    assert.throws(
      () => parse(200, upload([binding])),
      (error) => error.message === "Cloudflare upload response was rejected.",
    );
  }
});

test("the Wrangler transport rejects an echoed key before CLI diagnostics", async (t) => {
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.end(
      upload([{ name: "MAPS_KEY", type: "secret_text", text: marker }]),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const script = [
    'import { createRequire } from "node:module";',
    'import { cloudflareResponse } from "./scripts/selfhost-update.mjs";',
    'const wrangler = createRequire(import.meta.url)("wrangler");',
    'try { await wrangler.openSeoRequest({}, "/test", { method: "POST" }, undefined, () => cloudflareResponse("upload")); }',
    "catch (error) { console.error(error.message); process.exitCode = 42; }",
  ].join("\n");
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        env: {
          PATH: process.env.PATH,
          CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:" + server.address().port,
          CLOUDFLARE_API_TOKEN: "synthetic-only",
          WRANGLER_LOG: "debug",
          WRANGLER_WRITE_LOGS: "false",
        },
      },
    ),
    (error) =>
      error.code === 42 &&
      /Cloudflare upload response was rejected/.test(error.stderr) &&
      !(error.stdout + error.stderr).includes(marker),
  );
});

test("both final forms pass before either upload and a failed first upload blocks SQL", async () => {
  const actions = [];
  const original = { app: "app-before", audit: "audit-before" };
  const plan = { targets: {}, original };
  await assert.rejects(
    runUpdate(plan, {
      metadata: async () => ({
        targets: {},
        active: original,
        versions: { app: [original.app], audit: [original.audit] },
      }),
      prepare: async () => actions.push("prepare"),
      stageAssets: async () => actions.push("assets"),
      freeze: async () => {
        actions.push("freeze both");
        return { app: {}, audit: {} };
      },
      saveRecovery: async () => actions.push("recovery"),
      upload: async (role) => {
        actions.push(role);
        throw new Error("upload rejected");
      },
      migrate: async () => actions.push("SQL"),
      activate: async () => actions.push("activate"),
    }),
    /upload rejected/,
  );
  assert.deepEqual(actions, [
    "prepare",
    "recovery",
    "assets",
    "freeze both",
    "audit",
  ]);
});

test("an intervening version blocks the second upload and SQL", async () => {
  const writes = [];
  const original = { app: "app-before", audit: "audit-before" };
  const plan = { targets: {}, original };
  await assert.rejects(
    runUpdate(plan, {
      metadata: async () => ({
        targets: {},
        active: original,
        versions: {
          app: [original.app],
          audit: writes.length
            ? ["audit-after", "intervening", original.audit]
            : [original.audit],
        },
      }),
      prepare: async () => ({}),
      stageAssets: async () => ({}),
      freeze: async () => ({ app: {}, audit: {} }),
      saveRecovery: async () => {},
      upload: async (role) => {
        writes.push(role);
        return "audit-after";
      },
      migrate: async () => writes.push("SQL"),
      activate: async () => writes.push("activate"),
    }),
    /release metadata/,
  );
  assert.deepEqual(writes, ["audit"]);
});
