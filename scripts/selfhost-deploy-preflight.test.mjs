import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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
