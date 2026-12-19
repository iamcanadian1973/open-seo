import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import {
  bindingLayout,
  checkSecretNames,
  cloudflareResponse,
} from "./selfhost-update.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const roles = ["audit", "app"];
const workers = { app: "open-seo-selfhost", audit: "open-seo-selfhost-audit" };
const host = "seo.digitalfusionstudios.com";
const known = {
  app: [
    "DB",
    "KV",
    "OAUTH_KV",
    "R2",
    "AUDIT_ENGINE",
    "SITE_AUDIT_WORKFLOW",
    "RANK_CHECK_WORKFLOW",
    "AI_VISIBILITY_WORKFLOW",
    "LOCAL_RANK_WORKFLOW",
    "ASSETS",
    "SAM_CHAT",
    "MCP_RATE_LIMIT",
    "AUTH_RATE_LIMIT",
    "SAVE_KEYWORDS_RATE_LIMIT",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_MAPS_API_KEY",
    "OPENROUTER_API_KEY",
    "BETTER_AUTH_SECRET",
    "TEAM_DOMAIN",
    "POLICY_AUD",
  ],
  audit: [
    "DB",
    "KV",
    "R2",
    "BROWSER",
    "AUDIT_SCRATCHPAD",
    "SITE_AUDIT_WORKFLOW",
  ],
};

const cfId = z.string().regex(/^[a-f0-9]{32}$/i);
const audience = z.string().regex(/^[a-f0-9]{64}$/i);
const names = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,63}$/);
const bindingType = z.string().regex(/^[a-z][a-z_0-9]{0,31}$/);
const suffixName = z.string().regex(/^[a-z0-9-]{1,64}$/i);
const bookmark = z.string().regex(/^[a-f0-9-]{12,128}$/i);
const workflows = {
  app: [
    "rank-check-workflow-selfhost",
    "ai-visibility-workflow-selfhost",
    "local-rank-workflow-selfhost",
  ],
  audit: ["site-audit-workflow-selfhost"],
};
const optionalPlainNames = [
  "BYPASS_EMAIL_VERIFICATION",
  "OPENROUTER_BASE_URL",
  "OPENROUTER_MODEL",
  "META_PIXEL_ID",
  "LOOPS_TRANSACTIONAL_VERIFY_EMAIL_ID",
  "LOOPS_TRANSACTIONAL_RESET_PASSWORD_ID",
  "LOOPS_TRANSACTIONAL_INVITATION_ID",
  "LOOPS_PRODUCT_UPDATES_LIST_ID",
  "LOOPS_TRANSACTIONAL_ACCOUNT_DELETION_ID",
  "POSTHOG_PUBLIC_KEY",
  "POSTHOG_HOST",
  "POSTHOG_PROJECT_ID",
  "TURNSTILE_SITE_KEY",
  "TRUSTPILOT_BUSINESS_UNIT_ID",
  "TRUSTPILOT_BUSINESS_USER_ID",
];
const pair = (value) => z.strictObject({ app: value, audit: value });
const target = z.strictObject({
  database: z.uuid(),
  access: z.uuid(),
  audience,
  appDomains: z.array(z.literal(host)).length(1),
  auditDomains: z.tuple([]),
  appRoutes: z.array(z.string().max(150)),
  auditRoutes: z.array(z.string().max(150)),
  appWorkersDev: z.boolean(),
  auditWorkersDev: z.boolean(),
  appPreviews: z.boolean(),
  auditPreviews: z.boolean(),
});
const baseline = z.strictObject({
  accountId: cfId,
  zoneId: cfId,
  original: pair(z.uuid()),
  targets: target,
  source: pair(
    z.strictObject({
      database: z.uuid(),
      bindings: z.record(names, bindingType),
      workflows: z.array(suffixName),
    }),
  ),
  team: z.string().regex(/^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/i),
});
const journal = z.strictObject({
  original: pair(z.uuid()),
  database: z.uuid(),
  staged: pair(z.uuid()).optional(),
  bookmark,
  capturedAt: z.iso.datetime(),
  restored: z.boolean().optional(),
});

function requireMatch(condition) {
  if (!condition)
    throw new Error("The reviewed OpenSEO release record did not match.");
}

export function parsePlan(input) {
  const plan = baseline.parse(input);
  const result = { ...plan, names: {} };
  for (const role of roles) {
    const { bindings, database } = plan.source[role];
    requireMatch(database === plan.targets.database && bindings.DB === "d1");
    requireMatch(known[role].every((name) => Object.hasOwn(bindings, name)));
    requireMatch(
      workflows[role].every((name) =>
        plan.source[role].workflows.includes(name),
      ),
    );
    result.names[role] = Object.entries(bindings)
      .filter(([, type]) => type === "secret_text" || type === "secret_key")
      .map(([name]) => name);
    requireMatch(
      ["DATAFORSEO_API_KEY", "TREG_API_TOKEN"].some((name) =>
        result.names[role].includes(name),
      ),
    );
    if (role === "app") {
      requireMatch(
        bindings.GOOGLE_CLIENT_ID === "plain_text" &&
          bindings.ASSETS === "assets",
      );
      requireMatch(
        known.app
          .filter((name) => /_KEY$|_SECRET$/.test(name))
          .every((name) => result.names.app.includes(name)),
      );
    }
  }
  return result;
}

export async function readRecovery(file, plan) {
  const recovery = journal.parse(JSON.parse(await readFile(file, "utf8")));
  requireMatch(
    isDeepStrictEqual(recovery.original, plan.original) &&
      recovery.database === plan.targets.database,
  );
  return recovery;
}

export async function writeRecovery(file, recovery) {
  const directory = await mkdtemp(
    path.join(path.dirname(path.resolve(file)), ".openseo-recovery-"),
  );
  const temporary = path.join(directory, "recovery.json");
  try {
    await writeFile(temporary, JSON.stringify(recovery, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const json = (body) => ({
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const sorted = (entries) => [...entries].sort();
const keepTypes = ["json", "plain_text", "secret_key", "secret_text"];

function assemble(vendor, worker, layout, token) {
  const form = vendor.openSeoUploadForm(
    {
      ...worker,
      keepVars: true,
      keepSecrets: true,
      ...(token
        ? { assets: { jwt: token, routerConfig: { has_user_worker: true } } }
        : {}),
    },
    layout,
  );
  return form;
}

async function assertForm(form, worker, layout, token) {
  const value = form.get("metadata");
  const metadata = JSON.parse(
    typeof value === "string" ? value : await value.text(),
  );
  requireMatch(isDeepStrictEqual(sorted(metadata.keep_bindings), keepTypes));
  requireMatch(
    metadata.main_module === worker.main.name && form.has(worker.main.name),
  );
  requireMatch(Object.keys(layout).length === metadata.bindings.length);
  requireMatch(
    new Set(metadata.bindings.map(({ name }) => name)).size ===
      metadata.bindings.length,
  );
  for (const { name, ...binding } of metadata.bindings) {
    const declaration = layout[name];
    requireMatch(declaration?.type === binding.type);
    if (binding.type === "inherit")
      requireMatch(Object.keys(binding).length === 1);
    if (binding.type === "ratelimit") {
      requireMatch(
        binding.namespace_id === declaration.namespace_id &&
          isDeepStrictEqual(binding.simple, declaration.simple),
      );
    }
    if (binding.type === "workflow") {
      requireMatch(
        binding.workflow_name === declaration.name &&
          binding.class_name === declaration.class_name,
      );
    }
  }
  requireMatch(token ? metadata.assets?.jwt === token : !metadata.assets);
}

export async function freezeWorkerRequest(vendor, worker, layout, token) {
  const form = assemble(vendor, worker, layout, token);
  await assertForm(form, worker, layout, token);
  return vendor.openSeoSerializeForm(form);
}

function assetResponse(phase, hashes) {
  const response = cloudflareResponse("assets");
  return (status, raw) => {
    const { jwt, buckets } = response(status, raw);
    if (phase === "session") {
      requireMatch(
        Array.isArray(buckets) &&
          buckets.every(
            (bucket) =>
              Array.isArray(bucket) && bucket.every((hash) => hashes.has(hash)),
          ),
      );
      requireMatch(typeof jwt === "string" && /^[a-zA-Z0-9_.-]+$/.test(jwt));
      return { jwt, buckets };
    }
    if (!jwt && status === 202) return {};
    requireMatch(typeof jwt === "string" && /^[a-zA-Z0-9_.-]+$/.test(jwt));
    return { jwt };
  };
}

export function makeCloud(plan, describe) {
  const vendor = require("wrangler");
  requireMatch(typeof vendor.openSeoRequest === "function");
  const cfg = { account_id: plan.accountId };
  const account = "/accounts/" + plan.accountId;
  const workerPath = (role) => account + "/workers/scripts/" + workers[role];
  const d1 = account + "/d1/database/" + plan.targets.database;
  const assetDir = path.join(root, "dist/client");
  const layouts = Object.fromEntries(
    roles.map((role) => [
      role,
      bindingLayout(role, plan.source[role].bindings),
    ]),
  );
  const plain = {
    ...Object.fromEntries(optionalPlainNames.map((name) => [name, ""])),
    AUTH_MODE: "cloudflare_access",
    DATABASE_PROVIDER: "d1",
    BETTER_AUTH_URL: "https://" + host,
    AUDIT_BROWSER_RENDERING: "true",
    TEAM_DOMAIN: plan.team,
    POLICY_AUD: plan.targets.audience,
    ALCHEMY_PHASE: "runtime",
    ALCHEMY_STACK_NAME: "open-seo",
    ALCHEMY_STAGE: "selfhost",
    ALCHEMY_CLOUDFLARE_ACCOUNT_ID: plan.accountId,
  };
  const request = (name, resource, method = "GET", data, query) =>
    vendor.openSeoRequest(
      cfg,
      resource,
      { ...data, method },
      query,
      (actualMethod, actualResource) => {
        requireMatch(actualMethod === method && actualResource === resource);
        return cloudflareResponse(name, plain);
      },
    );

  async function getD1() {
    const database = await request("D1 metadata", d1);
    requireMatch(
      database.uuid === plan.targets.database &&
        database.name === "open-seo-db-selfhost" &&
        database.version !== "alpha",
    );
    return database.uuid;
  }

  async function metadata() {
    describe("check account, database, Access and Worker releases");
    const targetAccount = await request("account metadata", account);
    requireMatch(targetAccount.id === plan.accountId);
    const database = await getD1();
    const access = await request(
      "Access metadata",
      account + "/access/apps/" + plan.targets.access,
    );
    requireMatch(access.type === "self_hosted" && access.domain === host);
    const targets = { database, access: access.id, audience: access.aud };
    const active = {};
    const versions = {};
    const zoneRoutes = await request(
      "route metadata",
      "/zones/" + plan.zoneId + "/workers/routes",
    );

    for (const role of roles) {
      const prefix = workerPath(role);
      const { deployments } = await request(
        "deployment metadata",
        prefix + "/deployments",
      );
      const { items } = await request(
        "version metadata",
        prefix + "/versions",
        "GET",
        undefined,
        new URLSearchParams({ page: "1", per_page: "3" }),
      );
      const domains = await request(
        "domain metadata",
        account + "/workers/domains",
        "GET",
        undefined,
        new URLSearchParams({ service: workers[role] }),
      );
      const url = await request("URL settings", prefix + "/subdomain");
      const traffic = deployments[0]?.versions;
      requireMatch(traffic?.length === 1 && traffic[0].percentage === 100);
      active[role] = traffic[0].version_id;
      versions[role] = items.map(({ id }) => id);
      targets[role + "Domains"] = sorted(
        domains
          .filter(({ service }) => service === workers[role])
          .map(({ hostname }) => hostname),
      );
      targets[role + "Routes"] = sorted(
        zoneRoutes
          .filter(({ script }) => script === workers[role])
          .map(({ pattern }) => pattern),
      );
      targets[role + "WorkersDev"] = url.enabled;
      targets[role + "Previews"] = url.previews_enabled;
    }
    return { targets, active, versions };
  }

  async function checkGate() {
    describe("check the OpenSEO Access sign-in redirect");
    const response = await fetch("https://" + host + "/api/health", {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const location = response.headers.get("location");
    await response.body?.cancel();
    requireMatch(
      [301, 302, 303, 307, 308].includes(response.status) &&
        location &&
        new URL(location).hostname === plan.team,
    );
  }

  async function prepare() {
    describe("check both local binding layouts and the built file list");
    const builds = {};
    for (const [role, folder] of [
      ["app", "server"],
      ["audit", "open_seo_audit"],
    ]) {
      const directory = path.join(root, "dist", folder);
      const configPath = path.join(directory, "wrangler.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      requireMatch(config.no_bundle === true && config.main === "index.js");
      const entry = path.join(directory, config.main);
      builds[role] = {
        main: {
          name: config.main,
          filePath: entry,
          content: await readFile(entry),
          type: "esm",
        },
        modules: await vendor.openSeoModules(
          {
            configPath,
            file: entry,
            moduleRoot: directory,
            projectRoot: directory,
            format: "modules",
          },
          config.rules,
        ),
        compatibility_date: config.compatibility_date,
        compatibility_flags: config.compatibility_flags,
        placement:
          config.placement?.mode === "smart" ? { mode: "smart" } : undefined,
      };
      await assertForm(
        assemble(vendor, builds[role], layouts[role]),
        builds[role],
        layouts[role],
      );
    }
    const manifest = await vendor.openSeoAssetManifest(assetDir);
    requireMatch(Object.keys(manifest).length > 0);
    return { builds, manifest };
  }

  async function stageAssets({ manifest }) {
    describe("stage app files without switching traffic");
    const session = workerPath("app") + "/assets-upload-session";
    const upload = account + "/workers/assets/upload";
    const hashes = new Set(Object.values(manifest).map(({ hash }) => hash));
    const guard = (method, resource) => {
      requireMatch(method === "POST");
      if (resource === session) return assetResponse("session", hashes);
      requireMatch(
        resource === upload + "?base64=true" ||
          (resource.startsWith(upload + "/") &&
            hashes.has(resource.slice(upload.length + 1))),
      );
      return assetResponse("upload", hashes);
    };
    return (
      await vendor.openSeoAssetUpload(
        cfg,
        plan.accountId,
        assetDir,
        workers.app,
        manifest,
        guard,
      )
    ).jwt;
  }

  async function freeze({ builds }, token) {
    describe("check both exact Worker upload requests");
    requireMatch(typeof token === "string" && token.length > 0);
    const forms = {};
    for (const role of roles) {
      const worker = builds[role];
      const assetToken = role === "app" ? token : undefined;
      forms[role] = await freezeWorkerRequest(
        vendor,
        worker,
        layouts[role],
        assetToken,
      );
    }
    return forms;
  }

  async function upload(role, { body, contentType }) {
    describe("upload the " + role + " Worker version");
    const receipt = await request(
      "upload",
      workerPath(role) + "/versions",
      "POST",
      { headers: { "Content-Type": contentType }, body },
      new URLSearchParams({ bindings_inherit: "strict" }),
    );
    const actual = new Map(
      receipt.bindings.map(({ name, type }) => [name, type]),
    );
    for (const [name, binding] of Object.entries(layouts[role])) {
      const expected =
        binding.type === "inherit"
          ? plan.source[role].bindings[name]
          : binding.type;
      requireMatch(actual.get(name) === expected);
    }
    return receipt.id;
  }

  async function migrate() {
    describe("apply SQL to the reviewed D1 database");
    await checkWorkflows();
    await getD1();
    const directory = await mkdtemp(path.join(tmpdir(), "openseo-d1-"));
    const config = path.join(directory, "wrangler.json");
    try {
      await writeFile(
        config,
        JSON.stringify({
          account_id: plan.accountId,
          d1_databases: [
            {
              binding: "DB",
              database_id: plan.targets.database,
              database_name: "open-seo-db-selfhost",
              migrations_dir: path.join(root, "drizzle/sqlite"),
            },
          ],
        }),
        { mode: 0o600 },
      );
      await promisify(execFile)(
        process.execPath,
        [
          require.resolve("wrangler"),
          "d1",
          "migrations",
          "apply",
          "DB",
          "--remote",
          "--config",
          config,
        ],
        { cwd: directory },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function activate(role, id) {
    describe("switch the " + role + " Worker version");
    // Wrangler's ordinary versions deploy command downloads full version data.
    // The deployment endpoint accepts an immutable ID and returns metadata.
    const deployed = await request(
      "activation",
      workerPath(role) + "/deployments",
      "POST",
      json({
        strategy: "percentage",
        versions: [{ version_id: id, percentage: 100 }],
      }),
    );
    requireMatch(
      deployed.versions?.length === 1 &&
        deployed.versions[0].version_id === id &&
        deployed.versions[0].percentage === 100,
    );
  }

  async function checkWorkflows() {
    describe("check for background OpenSEO workflow writes");
    for (const role of roles) {
      // Closing browsers does not stop the five-minute audit/rank cron.
      // Require the owner to establish a quiet window. This command never
      // changes schedules and never restores D1 while a trigger is enabled.
      const { schedules } = await request(
        "schedule metadata",
        workerPath(role) + "/schedules",
      );
      requireMatch(Array.isArray(schedules) && schedules.length === 0);
      for (const workflow of plan.source[role].workflows) {
        for (const status of [
          "queued",
          "running",
          "paused",
          "waitingForPause",
          "waiting",
          "rollingBack",
        ]) {
          const instances = await request(
            "workflow metadata",
            account + "/workflows/" + workflow + "/instances",
            "GET",
            undefined,
            new URLSearchParams({ status, per_page: "1" }),
          );
          requireMatch(Array.isArray(instances) && instances.length === 0);
        }
      }
    }
  }

  async function recoveryBookmark() {
    await checkGate();
    await checkWorkflows();
    describe("record the D1 recovery bookmark");
    const result = await request("D1 bookmark", d1 + "/time_travel/bookmark");
    return bookmark.parse(result.bookmark);
  }

  async function verify(recovery) {
    describe("verify both active Workers and their secret names");
    const observed = await metadata();
    const expected = recovery.restored ? recovery.original : recovery.staged;
    requireMatch(
      expected &&
        isDeepStrictEqual(observed.active, expected) &&
        isDeepStrictEqual(observed.targets, plan.targets),
    );
    for (const role of roles) {
      describe("verify the " + role + " Worker secret names");
      const entries = await request("secrets", workerPath(role) + "/secrets");
      checkSecretNames(plan.names[role], entries);
    }
    await checkGate();
  }

  async function rollback(recovery) {
    describe("verify the recovery database and Worker versions");
    const observed = await metadata();
    requireMatch(
      isDeepStrictEqual(observed.targets, plan.targets) &&
        recovery.staged &&
        !recovery.restored,
    );
    for (const role of roles) {
      requireMatch(
        [recovery.original[role], recovery.staged[role]].includes(
          observed.active[role],
        ),
      );
      requireMatch(observed.versions[role].includes(recovery.original[role]));
    }
    await checkWorkflows();
    describe("restore the recorded D1 bookmark");
    await request(
      "D1 restore",
      d1 + "/time_travel/restore",
      "POST",
      { headers: { "Content-Type": "application/json" } },
      new URLSearchParams({ bookmark: recovery.bookmark }),
    );
    for (const role of roles) await activate(role, recovery.original[role]);
    recovery.restored = true;
  }

  return {
    metadata,
    prepare,
    stageAssets,
    freeze,
    upload,
    migrate,
    activate,
    bookmark: recoveryBookmark,
    verify,
    rollback,
  };
}
