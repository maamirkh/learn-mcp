// Skills over MCP (io.modelcontextprotocol/skills): what this server serves.
//
// The SDK's SkillsExtension (@modelcontextprotocol/server/ext/skills) does the
// protocol: it answers skills/list and skills/get, serves each file through
// resources/read under a skill:// resource template, and declares the
// extension in server/discover. What it can't know is our business rule:
// which skills a caller may see. That is this file. createServer
// (src/mcp/server.ts) builds a fresh McpServer per request, already bound to
// the verified caller, so a source built here serves exactly that caller's
// skills and nobody else's.
//
// Every answer is cached as private: the list depends on the caller (from
// Phase 4 it holds the caller's own company playbook), so no shared cache
// may hand it to anyone else.
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { SHARED_SKILL_FILES } from "./skills.generated";

/** Every skill URI starts here: skill://stockroom/<skill>/SKILL.md. */
export const SKILL_BASE_URI = "skill://stockroom/";

/** Never cached, and never shared between callers. */
export const SKILL_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

/** One skill to serve: its folder name and its files by path ("SKILL.md", "references/x.md"). */
export type SkillBundle = { name: string; files: Readonly<Record<string, string>> };

/** The shared skills, the same for every caller. They hold no company's data. */
export function sharedSkills(): SkillBundle[] {
  return Object.entries(SHARED_SKILL_FILES).map(([name, files]) => ({ name, files }));
}

const mimeTypeOf = (uri: string) => (uri.endsWith(".md") ? "text/markdown" : uri.endsWith(".json") ? "application/json" : "text/plain");

/**
 * A SkillSource over the given bundles. `bundles` runs at most once per
 * source, on first use, so a request that never asks for skills does no work.
 * The entries' digests come from skillEntry(), computed from the exact bytes
 * read() serves, so a client's check of size and SHA-256 always matches.
 */
export function skillSource(bundles: () => Promise<SkillBundle[]> | SkillBundle[]): SkillSource {
  let built: Promise<{ entries: Skill[]; files: Map<string, string> }> | undefined;
  const build = () =>
    (built ??= (async () => {
      const entries: Skill[] = [];
      const files = new Map<string, string>();
      for (const bundle of await bundles()) {
        entries.push(await skillEntry(bundle.name, { ...bundle.files }, { baseUri: SKILL_BASE_URI }));
        for (const [path, text] of Object.entries(bundle.files)) files.set(`${SKILL_BASE_URI}${bundle.name}/${path}`, text);
      }
      return { entries, files };
    })());

  return {
    async list() {
      return { skills: (await build()).entries };
    },
    async get(uri) {
      return (await build()).entries.find((s) => s.uri === uri);
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      const text = (await build()).files.get(uri);
      return text === undefined ? undefined : { text, mimeType: mimeTypeOf(uri) };
    },
  };
}

/** The skills extension for one request's server. */
export function skillsExtensionFor(bundles: () => Promise<SkillBundle[]> | SkillBundle[]): SkillsExtension {
  return new SkillsExtension({ source: skillSource(bundles), baseUri: SKILL_BASE_URI, cacheHint: SKILL_CACHE_HINT });
}
