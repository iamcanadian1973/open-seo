import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { makeCloud } from "./selfhost-update-cloud.mjs";
import {
  checkRelease,
  checkSecretNames,
  runUpdate,
} from "./selfhost-update.mjs";

const original = { app: "app-before", audit: "audit-before" };
const latest = { ...original };
const plan = {
  targets: { database: "database", access: "access", audience: "audience" },
  original,
  names: { app: ["MAPS_KEY"], audit: ["AUDIT_KEY"] },
};
const metadata = {
  targets: { ...plan.targets },
  active: { ...original },
  versions: { app: [latest.app], audit: [latest.audit] },
};

test("deployment metadata rejects independent target or version drift", () => {
  checkRelease(plan, metadata, original, latest);
  assert.throws(() =>
    checkRelease(
      plan,
      { ...metadata, targets: { ...plan.targets, database: "elsewhere" } },
      original,
      latest,
    ),
  );
  assert.throws(() =>
    checkRelease(
      plan,
      {
        ...metadata,
        versions: { ...metadata.versions, audit: ["unexpected", latest.audit] },
      },
      original,
      latest,
    ),
  );
});

test("post-deploy lists cannot substitute one Worker's expected names for the other's", () => {
  assert.doesNotThrow(() =>
    checkSecretNames(plan.names.app, [
      { name: "MAPS_KEY", type: "secret_text" },
    ]),
  );
  assert.throws(() =>
    checkSecretNames(plan.names.audit, [
      { name: "MAPS_KEY", type: "secret_text" },
    ]),
  );
  assert.throws(() =>
    checkSecretNames(plan.names.audit, [{ name: "AUDIT_KEY" }]),
  );
});

test("preflight failure produces zero mutations", async () => {
  const writes = [];
  await assert.rejects(
    runUpdate(plan, {
      metadata: async () => ({
        ...metadata,
        active: { ...original, app: "wrong" },
      }),
      stageAssets: async () => writes.push("assets"),
      upload: async () => writes.push("upload"),
    }),
    /release metadata/,
  );
  assert.deepEqual(writes, []);
});

test("HQ 6091: an update can follow a saved version that never went live", async () => {
  const newest = { ...original, audit: "audit-unused" };
  const state = {
    targets: plan.targets,
    active: { ...original },
    versions: { app: [original.app], audit: [newest.audit, original.audit] },
  };
  const cloud = {
    metadata: async () => structuredClone(state),
    prepare: async () => {},
    saveRecovery: async () => {},
    stageAssets: async () => {},
    freeze: async () => ({ app: {}, audit: {} }),
    upload: async (role) => {
      state.versions[role].unshift(role + "-after");
      return role + "-after";
    },
    recordStaged: async () => {},
    migrate: async () => {},
    activate: async (role, id) => {
      state.active[role] = id;
    },
  };
  await assert.rejects(runUpdate(plan, cloud), /release metadata/);
  await runUpdate({ ...plan, newest }, cloud);
  assert.deepEqual(state.active, { app: "app-after", audit: "audit-after" });
});

test("the executable preflight reports an unreadable plan without loading credentials", () => {
  const result = spawnSync(
    process.execPath,
    [
      "scripts/selfhost-update.mjs",
      "preflight",
      "missing-synthetic-plan.json",
      "unused-synthetic-recovery.json",
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /OpenSEO stopped while attempting to read the reviewed plan/,
  );
  assert.equal(result.stdout, "");
});

test("ordinary installs still require a provider credential", () => {
  const source = readFileSync(
    new URL("./selfhost-deploy-preflight.mjs", import.meta.url),
    "utf8",
  );
  const { scripts } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.match(
    scripts["deploy:selfhost"],
    /^node scripts\/selfhost-deploy-preflight\.mjs && /,
  );
  assert.match(
    source,
    /!env\.DATAFORSEO_API_KEY\?\.trim\(\) && !env\.TREG_API_TOKEN\?\.trim\(\)/,
  );
});

function cronFixture(
  appSource = { bindings: { ASSETS: "assets" }, workflows: ["app-flow"] },
) {
  const crons = ["*/5 * * * *", "17 3 * * *"];
  const appHost = "seo.digitalfusionstudios.com";
  const plan = {
    accountId: "synthetic-account",
    zoneId: "synthetic-zone",
    original,
    source: {
      app: appSource,
      audit: { bindings: {}, workflows: ["audit-flow"] },
    },
    names: { app: ["APP_KEY"], audit: ["AUDIT_KEY"] },
    team: "synthetic.cloudflareaccess.com",
    targets: {
      ...metadata.targets,
      appDomains: [appHost],
      auditDomains: [],
      appRoutes: [],
      auditRoutes: [],
      appWorkersDev: false,
      auditWorkersDev: false,
      appPreviews: false,
      auditPreviews: false,
    },
  };
  const recovery = {
    original,
    appCrons: crons,
    bookmark: "synthetic-bookmark",
    staged: { app: "app-after", audit: "audit-after" },
  };
  const state = {
    crons: [...crons].reverse(),
    active: { ...original },
    hasAppSecret: true,
    // Live Cloudflare has no weekly report workflow yet.
    missingWorkflow: "weekly-report-workflow-selfhost",
    query: () => assert.fail("unexpected SQL"),
  };
  const actions = [];
  const vendor = {
    async openSeoRequest(_cfg, resource, options, query, guard) {
      const { method, body } = options;
      const role = resource.includes("selfhost-audit") ? "audit" : "app";
      let result;
      if (method === "PUT" && resource.endsWith("/schedules")) {
        assert.equal(role, "app");
        const schedules = JSON.parse(body);
        actions.push(["update schedules", schedules]);
        state.crons = schedules.map(({ cron }) => cron);
        result = { schedules };
      } else if (resource.endsWith("/schedules")) {
        result = {
          schedules:
            role === "app" ? state.crons.map((cron) => ({ cron })) : [],
        };
      } else if (resource.endsWith("/time_travel/bookmark")) {
        actions.push("bookmark");
        result = { bookmark: "01234567-89ab" };
      } else if (resource.endsWith("/time_travel/restore")) {
        actions.push("restore database");
        assert.equal(query.get("bookmark"), recovery.bookmark);
        result = {};
      } else if (resource.endsWith("/deployments")) {
        if (method === "POST") {
          actions.push("restore " + role);
          result = JSON.parse(body);
          state.active[role] = result.versions[0].version_id;
          if (state.switchReply)
            return state.switchReply(guard(method, resource));
        } else {
          result = {
            deployments: [
              {
                versions: [{ version_id: state.active[role], percentage: 100 }],
              },
            ],
          };
        }
      } else if (resource.endsWith("/versions")) {
        // Two earlier failed updates left versions that never went live.
        const ids = [recovery.staged[role], "unused-2", "unused-1"];
        result = {
          items: [...ids, original[role]]
            .slice(0, Number(query.get("per_page")))
            .map((id) => ({ id })),
        };
      } else if (resource.endsWith("/subdomain")) {
        result = { enabled: false, previews_enabled: false };
      } else if (resource.endsWith("/workers/domains")) {
        result = [{ service: "open-seo-selfhost", hostname: appHost }];
      } else if (resource.includes("/" + state.missingWorkflow + "/")) {
        const errors = [{ code: 10200, message: "workflow.not_found" }];
        return guard(method, resource)(
          404,
          JSON.stringify({
            success: false,
            errors,
            messages: [],
            result: null,
          }),
        );
      } else if (
        resource.endsWith("/workers/routes") ||
        resource.endsWith("/instances")
      ) {
        result = [];
      } else if (resource.endsWith("/secrets")) {
        result =
          role === "app" && !state.hasAppSecret
            ? []
            : plan.names[role].map((name) => ({ name, type: "secret_text" }));
      } else if (resource.endsWith("/d1/database/database/query")) {
        result = state.query(JSON.parse(body).sql);
      } else if (resource.endsWith("/d1/database/database")) {
        result = {
          uuid: plan.targets.database,
          name: "open-seo-db-selfhost",
          version: "production",
        };
      } else if (resource.endsWith("/access/apps/access")) {
        result = {
          id: plan.targets.access,
          aud: plan.targets.audience,
          type: "self_hosted",
          domain: "open-seo-selfhost.example.workers.dev",
          destinations: [
            { type: "public", uri: "open-seo-selfhost.example.workers.dev" },
            { type: "public", uri: appHost },
          ],
        };
      } else {
        assert.equal(resource, "/accounts/" + plan.accountId);
        result = { id: plan.accountId };
      }
      return guard(method, resource)(
        200,
        JSON.stringify({ success: true, result }),
      );
    },
  };
  const cloud = makeCloud(plan, () => {}, {
    vendor,
    wait: async (ms) => actions.push(["drain", ms]),
    // Live Access answers non-browser requests with 401 (Managed OAuth).
    fetchGate: async (_url, { headers }) =>
      headers?.accept === "text/html"
        ? Response.redirect("https://" + plan.team)
        : new Response(null, { status: 401 }),
  });
  return { actions, cloud, crons, recovery, state };
}

test("the two app schedules stay paused through verification and are restored exactly", async () => {
  const { actions, cloud, crons, recovery, state } = cronFixture();
  assert.deepEqual(await cloud.readOriginalSchedules(), crons);
  await cloud.pauseSchedules(crons);
  await cloud.bookmark();
  assert.deepEqual(state.crons, []);
  state.active = { ...recovery.staged };
  state.hasAppSecret = false;
  await assert.rejects(cloud.verify(recovery), /Missing secret names: APP_KEY/);
  assert.deepEqual(state.crons, []);
  state.hasAppSecret = true;
  await cloud.verify(recovery);
  await cloud.verify(recovery);
  assert.deepEqual(actions, [
    ["update schedules", []],
    ["drain", 1_800_000],
    "bookmark",
    ["update schedules", crons.map((cron) => ({ cron }))],
  ]);
  assert.deepEqual(state.crons, crons);
});

test("rollback pauses the schedules again and restores them only after the original release", async () => {
  const { actions, cloud, crons, recovery, state } = cronFixture();
  state.active = { ...recovery.staged };
  await cloud.rollback(recovery);
  assert.deepEqual(state.crons, []);
  assert.equal(recovery.restored, true);
  await cloud.restoreSchedules(recovery);
  assert.deepEqual(actions, [
    ["update schedules", []],
    ["drain", 1_800_000],
    "restore database",
    "restore audit",
    "restore app",
    ["update schedules", crons.map((cron) => ({ cron }))],
  ]);
});

test("HQ 6091: rollback stops if a workflow of the original release is missing", async () => {
  const { actions, cloud, recovery, state } = cronFixture();
  state.active = { ...recovery.staged };
  state.missingWorkflow = "app-flow";
  await assert.rejects(cloud.rollback(recovery), /workflow metadata/);
  assert.ok(!actions.includes("restore database"));
});

test("HQ 6774: a second update can follow the first, which never created the report workflow", async () => {
  const { cloud, recovery, state } = cronFixture({
    bindings: {
      ASSETS: "assets",
      CSP_REPORT_RATE_LIMIT: "ratelimit",
      EMBED_RATE_LIMIT: "ratelimit",
      WEEKLY_REPORT_WORKFLOW: "workflow",
    },
    // The second capture reads the workflow name off the live binding.
    workflows: ["app-flow", "weekly-report-workflow-selfhost"],
  });
  state.crons = [];
  await cloud.bookmark();
  state.active = { ...recovery.staged };
  await cloud.rollback(recovery);
  assert.equal(recovery.restored, true);
});

// The reply that stopped the live update was not saved. These are the two cases
// that fit what was seen: the switch applied, but the reply was rejected or lost.
test("HQ 6091: a Worker switch is judged by what is live, not by its reply", async () => {
  const { cloud, state } = cronFixture();
  state.switchReply = (read) =>
    read(
      200,
      JSON.stringify({
        success: true,
        errors: [],
        messages: [{ code: 1, message: "synthetic note" }],
        result: {},
      }),
    );
  await cloud.activate("audit", "audit-after");
  state.switchReply = () => {
    throw new TypeError("fetch failed");
  };
  await cloud.activate("app", "app-after");

  // Refused and not applied: the update must still stop.
  state.switchReply = (read) => {
    state.active.app = original.app;
    return read(403, "");
  };
  await assert.rejects(
    cloud.activate("app", "app-after"),
    /activation response was rejected/,
  );
});

// The live database: the first 69 migrations, listed in Alchemy's layout.
function liveDatabase() {
  const folder = new URL("../drizzle/sqlite/", import.meta.url);
  const files = readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE d1_migrations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const add = db.prepare("INSERT INTO d1_migrations VALUES (?, ?, ?)");
  for (const [index, name] of files.slice(0, 69).entries()) {
    db.exec(readFileSync(new URL(name, folder), "utf8"));
    add.run(String(index + 1).padStart(5, "0"), name, "2026-01-02 03:04:05");
  }
  // D1 runs each request as one transaction.
  const query = (sql) => {
    if (/^\s*SELECT/i.test(sql))
      return [{ success: true, results: db.prepare(sql).all(), meta: {} }];
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return [{ success: true, results: [], meta: {} }];
  };
  return { db, files, query };
}

test("HQ 6091: Wrangler applies the pending migrations to the live list's Alchemy layout", async (t) => {
  const { cloud, state } = cronFixture();
  const { db, files, query } = liveDatabase();
  const list = () =>
    db
      .prepare("SELECT id, name, applied_at FROM d1_migrations ORDER BY id")
      .all()
      .map(({ id, name, applied_at }) => [Number(id), name, applied_at]);
  const before = list();
  state.crons = [];
  state.query = query;

  // The real Wrangler talks to this stand-in for Cloudflare's D1 endpoint.
  const server = createServer(async (request, response) => {
    const chunks = await request.toArray();
    let status = 200;
    let reply;
    try {
      assert.match(request.url, /\/d1\/database\/database\/query$/);
      const { sql } = JSON.parse(Buffer.concat(chunks).toString());
      reply = { success: true, errors: [], messages: [], result: query(sql) };
    } catch ({ message }) {
      status = 400;
      reply = { success: false, errors: [{ code: 7500, message }] };
    }
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = { ...process.env };
  t.after(() => {
    process.env = env;
    return new Promise((resolve) => server.close(resolve));
  });
  Object.assign(process.env, {
    CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:" + server.address().port,
    CLOUDFLARE_API_TOKEN: "synthetic-only",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
  });

  await cloud.migrate();
  const after = list();
  assert.deepEqual(after.slice(0, 69), before);
  assert.deepEqual(
    after.map(([, name]) => name),
    files,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("schedule recovery can resume before a bookmark and refuses to overwrite schedule drift", async () => {
  const { actions, cloud, crons, recovery, state } = cronFixture();
  const interrupted = { original, appCrons: recovery.appCrons };
  state.crons = [crons[0]];
  await assert.rejects(cloud.pauseSchedules(crons));
  await assert.rejects(cloud.restoreSchedules(interrupted));
  assert.deepEqual(actions, []);
  state.crons = [];
  await cloud.restoreSchedules(interrupted);
  assert.deepEqual(state.crons, crons);
});
