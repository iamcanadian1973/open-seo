import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import {
  isSelfhostAccessApp,
  makeCloud,
  parsePlan,
  selfhostDomain,
  selfhostWorkers,
} from "./selfhost-update-cloud.mjs";
import { checkRelease, cloudflareResponse } from "./selfhost-update.mjs";

const require = createRequire(import.meta.url);
const zoneName = selfhostDomain.slice(selfhostDomain.indexOf(".") + 1);
const accountIdPattern = /^[a-f0-9]{32}$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bindingName = /^[a-z_][a-z_0-9]{0,63}$/i;
const typeName = /^[a-z][a-z_0-9]{0,31}$/;
const resourceName = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const namespaceId = /^(?:[a-f0-9]{32}|\d{1,12})$/i;
const tokenPrefix =
  /\b(?:sk|rk|pk|ghp|gho|ghs|github_pat|xox[baprs]|AIza|eyJ|bearer)[-_\s]?[a-z0-9_-]{12,}/i;
const opaqueToken = /[a-z0-9]{30,}/i;

// Only fields that identify a target may cross the response boundary.
const targetFields = {
  d1: { database_id: uuid, id: uuid },
  kv_namespace: { namespace_id: namespaceId },
  r2_bucket: {
    bucket_name: resourceName,
    jurisdiction: /^(?:eu|fedramp|fedramp-high)$/,
  },
  durable_object_namespace: {
    namespace_id: namespaceId,
    class_name: bindingName,
    script_name: resourceName,
    environment: resourceName,
  },
  service: {
    service: resourceName,
    environment: resourceName,
    entrypoint: bindingName,
  },
  workflow: {
    workflow_name: resourceName,
    class_name: bindingName,
    script_name: resourceName,
  },
  ratelimit: { namespace_id: namespaceId },
};
const requiredTarget = {
  kv_namespace: "namespace_id",
  r2_bucket: "bucket_name",
  service: "service",
  workflow: "workflow_name",
  ratelimit: "namespace_id",
};

function insist(condition) {
  if (!condition) throw new Error("OpenSEO capture metadata was rejected.");
}

function safeField(value, pattern) {
  return (
    typeof value === "string" &&
    pattern.test(value) &&
    !tokenPrefix.test(value) &&
    (pattern === namespaceId || pattern === uuid || !opaqueToken.test(value))
  );
}

function projectVersion(version, expectedId) {
  insist(version?.id === expectedId && Array.isArray(version.bindings));
  const names = new Set();
  const bindings = [];
  const bindingTargets = [];
  const workflows = [];
  for (const binding of version.bindings) {
    const { name, type } = binding;
    insist(
      safeField(name, bindingName) &&
        safeField(type, typeName) &&
        !names.has(name),
    );
    names.add(name);
    bindings.push([name, type]);
    if (type === "plain_text" || type === "json") continue;
    if (type === "secret_text" || type === "secret_key") {
      const allowed =
        type === "secret_key"
          ? ["name", "type", "algorithm", "format", "usages"]
          : ["name", "type"];
      insist(Object.keys(binding).every((key) => allowed.includes(key)));
      continue;
    }
    if (type === "browser" || type === "assets") continue;
    insist(Object.hasOwn(targetFields, type));
    const target = {};
    for (const [field, pattern] of Object.entries(targetFields[type])) {
      if (!Object.hasOwn(binding, field)) continue;
      insist(safeField(binding[field], pattern));
      target[field] = binding[field];
    }
    if (Object.hasOwn(requiredTarget, type))
      insist(Boolean(target[requiredTarget[type]]));
    insist(Object.keys(target).length > 0);
    if (type === "workflow") workflows.push(target.workflow_name);
    bindingTargets.push([name, target]);
  }

  const targets = Object.fromEntries(bindingTargets);
  const database = targets.DB?.database_id ?? targets.DB?.id;
  insist(
    safeField(database, uuid) && (!targets.DB.id || targets.DB.id === database),
  );
  return {
    database,
    bindings: Object.fromEntries(bindings),
    workflows,
    bindingTargets: targets,
  };
}

export async function captureRelease(
  file,
  { vendor = require("wrangler"), describe = () => {} } = {},
) {
  let config = {};
  const get = (stage, resource, query, project) => {
    describe(stage);
    return vendor.openSeoRequest(
      config,
      resource,
      { method: "GET" },
      query && new URLSearchParams(query),
      (method, path, body) => {
        insist(method === "GET" && path === resource && body === undefined);
        return cloudflareResponse(
          project ? "Worker version" : "capture metadata",
          {},
          project,
        );
      },
    );
  };

  const zones = await get("find the OpenSEO Cloudflare zone", "/zones", {
    name: zoneName,
  });
  insist(
    Array.isArray(zones) && zones.length === 1 && zones[0].name === zoneName,
  );
  const {
    id: zoneId,
    account: { id: accountId },
  } = zones[0];
  insist(
    typeof accountId === "string" &&
      accountIdPattern.test(accountId) &&
      typeof zoneId === "string" &&
      accountIdPattern.test(zoneId),
  );
  config = { account_id: accountId };
  const account = "/accounts/" + accountId;
  const apps = await get(
    "find the OpenSEO Cloudflare Access app",
    account + "/access/apps",
    { domain: selfhostDomain, exact: "true" },
  );
  // The agent door has its own Access app on a path under the same hostname.
  insist(Array.isArray(apps));
  const signInApps = apps.filter(isSelfhostAccessApp);
  insist(signInApps.length === 1);
  const access = signInApps[0].id;
  insist(safeField(access, uuid));
  const { auth_domain: team } = await get(
    "read the Cloudflare Access organization",
    account + "/access/organizations",
  );
  insist(safeField(team, /^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/i));

  const readVersion = (stage, role, id) => {
    insist(safeField(id, uuid));
    return get(
      stage,
      account + "/workers/workers/" + selfhostWorkers[role] + "/versions/" + id,
      undefined,
      (version) => projectVersion(version, id),
    );
  };
  const original = {};
  const source = {};
  for (const [role, worker] of Object.entries(selfhostWorkers)) {
    const { deployments } = await get(
      "identify the active " + role + " Worker version",
      account + "/workers/scripts/" + worker + "/deployments",
    );
    const traffic = deployments[0]?.versions;
    insist(traffic?.length === 1 && traffic[0].percentage === 100);
    const id = traffic[0].version_id;
    original[role] = id;
    source[role] = await readVersion(
      "check the " + role + " Worker binding metadata",
      role,
      id,
    );
  }

  describe("compare database and Worker targets");
  const database = source.app.database;
  insist(source.audit.database === database);
  const cloud = makeCloud(
    {
      accountId,
      zoneId,
      original,
      source,
      team,
      targets: { database, access },
    },
    describe,
    { vendor },
  );
  const observed = await cloud.metadata();
  // An upload inherits its bindings from the newest saved version, live or not.
  // A failed update can leave one that never went live, so it must hold every
  // live binding with the same target.
  const newest = {};
  for (const [role, live] of Object.entries(source)) {
    newest[role] = observed.versions[role][0];
    if (newest[role] === original[role]) continue;
    const unused = await readVersion(
      "compare the unused " + role + " Worker version with the live one",
      role,
      newest[role],
    );
    insist(
      Object.entries(live.bindings).every(
        ([name, type]) =>
          unused.bindings[name] === type &&
          isDeepStrictEqual(
            unused.bindingTargets[name],
            live.bindingTargets[name],
          ),
      ),
    );
  }
  const record = {
    accountId,
    zoneId,
    original,
    newest,
    source,
    team,
    targets: observed.targets,
  };
  const plan = parsePlan(record);
  checkRelease(plan, observed, original, newest);
  for (const route of [...plan.targets.appRoutes, ...plan.targets.auditRoutes])
    insist(safeField(route, /^[a-z0-9.*/_:-]{1,150}$/i));
  describe("save the local release record");
  await writeFile(file, JSON.stringify(record, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  console.log(
    "OpenSEO saved the names and targets for both Workers. Wait for Tim before deploying.",
  );
}
