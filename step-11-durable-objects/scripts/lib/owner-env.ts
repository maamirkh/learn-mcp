// Where an owner connection string comes from, shared by the Neon scripts:
// the environment variable (NEON_OWNER_DATABASE_URL for the shared database,
// NEON_OWNER_DATABASE_URL_<KEY> for a dedicated one), or else the
// git-ignored .env.neon-owner file in the step folder. Never a command-line
// argument, never printed.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const OWNER_ENV_NAME = "NEON_OWNER_DATABASE_URL";
export const OWNER_ENV_FILE = ".env.neon-owner";

/**
 * Reads KEY=VALUE lines; only `name` is used. The default is the shared
 * database's owner URL; a dedicated database has its own variable
 * (ownerEnvNameFor in src/data/database-map.ts).
 */
export async function readOwnerUrl(stepDir: string, name: string = OWNER_ENV_NAME): Promise<string | undefined> {
  // A variable that is set is the answer, even when it is empty: the file is
  // read only when the variable is absent. So NAME= means "none here" and
  // never falls back to the real .env.neon-owner (the CLI tests rely on this
  // to keep the developer's own credentials out of their runs).
  const fromEnv = process.env[name];
  if (fromEnv !== undefined) return fromEnv.trim() || undefined;
  let text: string;
  try {
    text = await readFile(join(stepDir, OWNER_ENV_FILE), "utf8");
  } catch {
    return undefined;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== name) continue;
    return line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return undefined;
}

/** The connection string and its decoded password, for redacting output. */
export function secretsOf(url: string | undefined): string[] {
  const out: string[] = [];
  if (!url) return out;
  out.push(url);
  try {
    const password = decodeURIComponent(new URL(url).password);
    if (password) out.push(password);
  } catch {}
  return out;
}
