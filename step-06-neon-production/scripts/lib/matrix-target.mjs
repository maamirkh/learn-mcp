// Picks the database the data matrix runs against, and refuses anything but
// the step-06-dev branch. Shared by scripts/matrix.mjs and vitest.matrix.config.ts.
//
// The matrix needs two connections to the same branch:
//   * the owner role, from .env.owner.dev, to create the fixture companies and
//     to run the planted-policy probe (always rolled back);
//   * the stockroom_app role, from .env (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
//     the string wrangler dev's local Hyperdrive already uses), for every probe
//     and every tool call.
//
// Safety checks, before anything connects:
//   * both strings point at the same Neon endpoint and database;
//   * that endpoint is not the one in .env.owner.stable (the step-06 branch),
//     and the two owner files don't point at the same branch;
//   * the app string's user is stockroom_app, and the owner string's isn't;
//   * no DATABASE_URL in the shell points somewhere else.
// There is no stable variant of any matrix command.
//
// For an offline run on a throwaway local Postgres, set MATRIX_LOCAL_OWNER_URL
// and MATRIX_LOCAL_APP_URL instead. They are accepted only for localhost, so
// they can never point at Neon. Nothing here prints a connection string.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { checkInherited, describe, fail, readTarget, redact as redactOwner } from "./target.mjs";

const projectDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const APP_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const APP_ROLE = "stockroom_app";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

let appPassword = "";

// Hides connection strings and both passwords from text before it is printed.
export function redact(text) {
  let out = redactOwner(text);
  if (appPassword) out = out.split(appPassword).join("***");
  return out;
}

function userOf(connectionString) {
  return decodeURIComponent(new URL(connectionString).username);
}

function localTargets() {
  const ownerUrl = process.env.MATRIX_LOCAL_OWNER_URL;
  const appUrl = process.env.MATRIX_LOCAL_APP_URL;
  if (!ownerUrl || !appUrl) fail("Set both MATRIX_LOCAL_OWNER_URL and MATRIX_LOCAL_APP_URL, or neither.");
  for (const [name, value] of [["MATRIX_LOCAL_OWNER_URL", ownerUrl], ["MATRIX_LOCAL_APP_URL", appUrl]]) {
    let host;
    try {
      host = new URL(value).hostname;
    } catch {
      fail(`${name} is not a valid URL. (Its value is not shown.)`);
    }
    if (!LOOPBACK.has(host)) fail(`${name} must point at a local Postgres (localhost). Refusing to run.`);
  }
  appPassword = decodeURIComponent(new URL(appUrl).password);
  if (userOf(appUrl) !== APP_ROLE) fail(`MATRIX_LOCAL_APP_URL must connect as ${APP_ROLE}.`);
  const branch = describe(appUrl, "MATRIX_LOCAL_APP_URL");
  return { ownerUrl, appUrl, offline: true, label: "local throwaway Postgres", endpoint: branch.endpoint, database: branch.database };
}

/** Returns the owner and app connection strings for step-06-dev, or exits. */
export function resolveMatrixTargets() {
  if (process.env.MATRIX_LOCAL_OWNER_URL || process.env.MATRIX_LOCAL_APP_URL) return localTargets();

  const dev = readTarget("dev"); // .env.owner.dev; exits if missing
  checkInherited(dev);

  const stablePath = join(projectDir, ".env.owner.stable");
  const stableUrl = existsSync(stablePath) ? parseEnv(readFileSync(stablePath, "utf8")).DATABASE_URL : undefined;
  const stable = stableUrl ? describe(stableUrl, ".env.owner.stable") : null;
  if (stable && stable.endpoint === dev.branch.endpoint) {
    fail(".env.owner.dev and .env.owner.stable point at the same Neon endpoint. The matrix only runs on step-06-dev. Nothing was run.");
  }

  const envPath = join(projectDir, ".env");
  if (!existsSync(envPath)) fail(`.env not found. It holds ${APP_KEY}, the ${APP_ROLE} string for step-06-dev.`);
  const appUrl = parseEnv(readFileSync(envPath, "utf8"))[APP_KEY];
  if (!appUrl) fail(`.env has no ${APP_KEY} line.`);
  const app = describe(appUrl, ".env");
  appPassword = decodeURIComponent(new URL(appUrl).password);

  if (stable && app.endpoint === stable.endpoint) {
    fail(`${APP_KEY} in .env points at the stable step-06 branch. The matrix only runs on step-06-dev. Nothing was run.`);
  }
  if (app.key !== dev.branch.key) {
    fail(`${APP_KEY} in .env (${app.key}) and .env.owner.dev (${dev.branch.key}) point at different branches or databases. Nothing was run.`);
  }
  if (userOf(appUrl) !== APP_ROLE) fail(`${APP_KEY} in .env must connect as ${APP_ROLE}, not as another role. Nothing was run.`);
  if (userOf(dev.connectionString) === APP_ROLE) fail(`.env.owner.dev must hold the owner role's string, not ${APP_ROLE}'s.`);

  return {
    ownerUrl: dev.connectionString,
    appUrl,
    offline: false,
    label: "step-06-dev branch",
    endpoint: dev.branch.endpoint,
    database: dev.branch.database,
  };
}
