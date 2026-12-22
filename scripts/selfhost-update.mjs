import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const roles = ["audit", "app"];
const managedSecrets = new Set(["secret_text", "secret_key"]);
const valueTypes = new Set(["plain_text", "json", ...managedSecrets]);
const bindingName = /^[A-Za-z_][A-Za-z_0-9]{0,63}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const targetName = /^[a-z][a-z0-9-]{0,62}$/i;
const resourceId = /^(?:[a-f0-9]{32}|\d{1,12})$/i;
export const weeklyReportWorkflow = "weekly-report-workflow-selfhost";
const bindingFields = {
  id: (value) => uuid.test(value) || resourceId.test(value),
  database_id: (value) => uuid.test(value),
  version: (value) => Number.isInteger(value),
  namespace_id: (value) => uuid.test(value) || resourceId.test(value),
  bucket_name: (value) => targetName.test(value),
  class_name: (value) => bindingName.test(value),
  script_name: (value) => targetName.test(value),
  environment: (value) => targetName.test(value),
  service: (value) => targetName.test(value),
  entrypoint: (value) => bindingName.test(value),
  workflow_name: (value) => targetName.test(value),
  jurisdiction: (value) => ["eu", "fedramp", "fedramp-high"].includes(value),
  simple: (value) =>
    value &&
    typeof value === "object" &&
    Object.keys(value).every(
      (key) =>
        ["limit", "period", "mitigation_timeout"].includes(key) &&
        Number.isInteger(value[key]),
    ),
};

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

export function bindingLayout(role, existing) {
  const entries = Object.entries(existing).map(([name, type]) => {
    invariant(
      bindingName.test(name) && typeof type === "string",
      "Invalid binding record.",
    );
    return [
      name,
      { type: role === "app" && name === "ASSETS" ? "assets" : "inherit" },
    ];
  });
  const layout = Object.fromEntries(entries);
  if (role === "app") {
    const additions = {
      CSP_REPORT_RATE_LIMIT: {
        type: "ratelimit",
        namespace_id: "1004",
        simple: { limit: 30, period: 60 },
      },
      EMBED_RATE_LIMIT: {
        type: "ratelimit",
        namespace_id: "1005",
        simple: { limit: 60, period: 60 },
      },
      WEEKLY_REPORT_WORKFLOW: {
        type: "workflow",
        name: weeklyReportWorkflow,
        class_name: "WeeklyReportWorkflow",
      },
    };
    // The first update added these. A later one keeps them as they are.
    for (const [name, addition] of Object.entries(additions)) {
      if (!Object.hasOwn(existing, name)) layout[name] = addition;
      else
        invariant(
          existing[name] === addition.type,
          "An app addition has another type in the source version.",
        );
    }
  }
  return layout;
}

function nameType(entry) {
  if (
    !entry ||
    typeof entry.name !== "string" ||
    !bindingName.test(entry.name) ||
    typeof entry.type !== "string"
  ) {
    throw new Error("Invalid binding entry.");
  }
  return { name: entry.name, type: entry.type };
}

function secretList(entries) {
  if (!Array.isArray(entries)) throw new Error("Invalid secret list.");
  const names = new Set();
  return entries.map((entry) => {
    const item = nameType(entry);
    if (
      !managedSecrets.has(item.type) ||
      Object.keys(entry).some((key) => key !== "name" && key !== "type") ||
      names.has(item.name)
    ) {
      throw new Error("Invalid secret list.");
    }
    names.add(item.name);
    return item;
  });
}

class MissingSecretNames extends Error {}
class UnknownPlainSetting extends Error {}
class CloudflareAccessDenied extends Error {}

export function checkSecretNames(expected, entries) {
  const names = new Set(secretList(entries).map(({ name }) => name));
  const missing = expected.filter((name) => !names.has(name));
  if (missing.length) {
    throw new MissingSecretNames(
      "Missing secret names: " +
        missing.filter((name) => bindingName.test(name)).join(", "),
    );
  }
}

function uploadReceipt(result, plain) {
  const { id, resources } = result;
  if (!uuid.test(id) || !Array.isArray(resources?.bindings))
    throw new Error("Invalid upload receipt.");
  const names = new Set();
  const bindings = resources.bindings.map((binding) => {
    const entry = nameType(binding);
    if (names.has(entry.name)) throw new Error("Duplicate binding.");
    names.add(entry.name);
    for (const [field, value] of Object.entries(binding)) {
      if (field === "name" || field === "type") continue;
      if (valueTypes.has(entry.type)) {
        const isPlain =
          (entry.type === "plain_text" && field === "text") ||
          (entry.type === "json" && field === "json");
        if (isPlain && !Object.hasOwn(plain, entry.name)) {
          throw new UnknownPlainSetting(
            "The Worker upload returned an unreviewed plain variable. Ask Tim to check the expected variable names in the guide before retrying.",
          );
        }
        const expected = plain[entry.name];
        const knownValue =
          typeof expected === "function"
            ? typeof value === "string" && expected(value)
            : isDeepStrictEqual(expected, value);
        if (!isPlain || !knownValue) {
          throw new Error("Unexpected setting value.");
        }
      } else if (
        !Object.hasOwn(bindingFields, field) ||
        !bindingFields[field](value)
      ) {
        throw new Error("Unexpected binding metadata.");
      }
    }
    return entry;
  });
  return { id, bindings };
}

// Used inside Wrangler's response boundary before its debug/error formatting.
export function cloudflareResponse(
  stage,
  plain = {},
  project = (result) => result,
) {
  return (status, text) => {
    try {
      if (status === 204 && !text && stage === "assets") return {};
      // 10200 is "workflow not found". The update adds this workflow's binding
      // but never creates the workflow, so a missing one has nothing running.
      if (
        status === 404 &&
        stage === "new workflow metadata" &&
        JSON.parse(text).errors?.[0]?.code === 10200
      )
        return [];
      if (status < 200 || status >= 300) throw new Error("Failed request.");
      const response = JSON.parse(text);
      if (
        response?.success !== true ||
        response.errors?.length ||
        response.messages?.length ||
        !Object.hasOwn(response, "result")
      ) {
        throw new Error("Unconfirmed request.");
      }
      if (stage === "upload") return uploadReceipt(response.result, plain);
      if (stage === "secrets") return secretList(response.result);
      return project(response.result);
    } catch (error) {
      if (error instanceof UnknownPlainSetting) throw error;
      const message = "Cloudflare " + stage + " response was rejected.";
      if (status === 401 || status === 403) {
        throw new CloudflareAccessDenied(message);
      }
      throw new Error(message);
    }
  };
}

export function checkRelease(plan, observed, active, newest, previous = {}) {
  invariant(
    isDeepStrictEqual(observed.targets, plan.targets) &&
      roles.every(
        (role) =>
          observed.active[role] === active[role] &&
          observed.versions[role][0] === newest[role] &&
          (!previous[role] || observed.versions[role][1] === previous[role]),
      ),
    "Cloudflare release metadata differs from the reviewed release.",
  );
}

export async function runUpdate(plan, cloud) {
  const active = { ...plan.original };
  const newest = { ...(plan.newest ?? plan.original) };
  const previous = {};
  const refresh = async () =>
    checkRelease(plan, await cloud.metadata(), active, newest, previous);

  await refresh();
  const prepared = await cloud.prepare();
  await cloud.saveRecovery();
  await refresh();
  const assets = await cloud.stageAssets(prepared);
  const forms = await cloud.freeze(prepared, assets);
  invariant(
    forms.app && forms.audit,
    "Both final upload requests are required.",
  );

  for (const role of roles) {
    await refresh();
    const id = await cloud.upload(role, forms[role]);
    previous[role] = newest[role];
    newest[role] = id;
    await refresh();
  }

  await cloud.recordStaged(newest);
  await cloud.migrate();
  for (const role of roles) {
    await refresh();
    await cloud.activate(role, newest[role]);
    active[role] = newest[role];
  }
  await refresh();
}

async function main() {
  const [command, planFile, recoveryFile, ...extra] = process.argv.slice(2);
  if (
    ![
      "capture",
      "preflight",
      "deploy",
      "verify",
      "rollback",
      "restore-schedules",
    ].includes(command) ||
    !planFile ||
    (command === "capture" ? recoveryFile !== undefined : !recoveryFile) ||
    extra.length
  ) {
    console.error(
      "Usage: node scripts/selfhost-update.mjs capture <release.json>\n" +
        "       node scripts/selfhost-update.mjs <preflight|deploy|verify|rollback|restore-schedules> <reviewed-plan.json> <recovery.json>",
    );
    process.exitCode = 1;
    return;
  }

  // Set before Wrangler is loaded. Names, version metadata and recovery state
  // are the only reportable Cloudflare data. Never forward provider errors.
  process.env.WRANGLER_WRITE_LOGS = "false";
  process.env.WRANGLER_SEND_METRICS = "false";
  process.env.WRANGLER_LOG = "none";
  delete process.env.CLOUDFLARE_API_BASE_URL;

  let stage = "read the reviewed plan";
  const describe = (description) => {
    stage = description;
  };
  const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
  // The recovery line must work in a fresh terminal. It names where the token
  // is read from, never the token itself.
  const signInPrefix = () => {
    const { OPENSEO_TOKEN_READER: reader, OPENSEO_TOKEN_REF: reference } =
      process.env;
    if (!reader || !reference?.startsWith("op://")) return "";
    const [read, from] = [quote(reader), quote(reference)];
    return `OPENSEO_TOKEN_READER=${read} OPENSEO_TOKEN_REF=${from} CLOUDFLARE_API_TOKEN="$(${read} read ${from})" `;
  };
  const printScheduleRecovery = () => {
    const args = [
      process.execPath,
      resolve(process.argv[1]),
      "restore-schedules",
      resolve(planFile),
      resolve(recoveryFile),
    ];
    console.error(
      "If the update stops, ask Tim before running this schedule recovery command:",
    );
    const signIn = signInPrefix();
    if (process.env.CLOUDFLARE_API_TOKEN && !signIn) {
      console.error(
        "This line has no Cloudflare sign-in part. Ask Tim to add it first.",
      );
    }
    console.error(signIn + args.map(quote).join(" "));
  };
  let schedulesMayBePaused = false;
  try {
    if (command === "capture") {
      stage = "load the release capture tools";
      const { captureRelease } = await import("./selfhost-capture.mjs");
      await captureRelease(planFile, { describe });
      return;
    }
    const { makeCloud, parsePlan, readRecovery, writeRecovery } =
      await import("./selfhost-update-cloud.mjs");
    const plan = parsePlan(JSON.parse(await readFile(planFile, "utf8")));
    const cloud = makeCloud(plan, describe);
    if (command === "preflight") {
      await cloud.prepare();
      console.log(
        "Both Worker binding layouts and the app file list passed local preflight.",
      );
      return;
    }
    if (command === "deploy") {
      let recovery;
      await runUpdate(plan, {
        ...cloud,
        saveRecovery: async () => {
          const appCrons = await cloud.readOriginalSchedules();
          recovery = {
            original: plan.original,
            database: plan.targets.database,
            appCrons,
          };
          stage = "create the recovery file";
          await writeFile(
            recoveryFile,
            JSON.stringify(recovery, null, 2) + "\n",
            { mode: 0o600, flag: "wx" },
          );
          printScheduleRecovery();
          schedulesMayBePaused = true;
          console.log(
            "Pausing scheduled jobs. Allow 30 minutes before the database check.",
          );
          await cloud.pauseSchedules(appCrons);
          recovery.bookmark = await cloud.bookmark();
          recovery.capturedAt = new Date().toISOString();
          await writeRecovery(recoveryFile, recovery);
        },
        recordStaged: async (staged) => {
          recovery.staged = staged;
          await writeRecovery(recoveryFile, recovery);
        },
      });
      console.log(
        "Both Workers switched. Keep OpenSEO paused and run verification.",
      );
      return;
    }

    stage = "read the recovery file";
    const recovery = await readRecovery(recoveryFile, plan);
    schedulesMayBePaused = true;
    if (command === "restore-schedules") {
      await cloud.restoreSchedules(recovery);
      console.log(
        "Both scheduled jobs are back. Wait for Tim before reopening OpenSEO.",
      );
      return;
    }
    if (command === "rollback") {
      printScheduleRecovery();
      console.log(
        "Checking that scheduled jobs have had 30 minutes to finish before rollback.",
      );
      await cloud.rollback(recovery);
      await writeRecovery(recoveryFile, recovery);
      await cloud.restoreSchedules(recovery);
      console.log(
        "Original database, Workers and scheduled jobs restored. Keep OpenSEO paused and run verification.",
      );
      return;
    }
    await cloud.verify(recovery);
    console.log(
      "Both Workers passed verification and both scheduled jobs are back. Finish the app sign-in check before reopening.",
    );
  } catch (error) {
    if (command === "capture" && error instanceof CloudflareAccessDenied) {
      stage += " (Cloudflare denied access)";
    }
    console.error(
      "OpenSEO stopped while attempting to " +
        stage +
        (command === "capture"
          ? ". Tell the release manager before retrying."
          : ". Keep the app paused and tell the release manager."),
    );
    if (
      error instanceof MissingSecretNames ||
      error instanceof UnknownPlainSetting
    )
      console.error(error.message);
    if (error?.code === "EEXIST" && stage === "create the recovery file") {
      console.error(
        "Keep the existing recovery file. After Tim checks the failed attempt, use a new recovery file path to rerun deploy.",
      );
    }
    if (error?.code === "EEXIST" && command === "capture") {
      console.error(
        "The release record already exists. Keep it and ask Tim before capturing to a new path.",
      );
    }
    if (schedulesMayBePaused) printScheduleRecovery();
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  void main();
}
