// Step 10: Skills over MCP (the io.modelcontextprotocol/skills extension).
//
// A skill is packaged know-how: a SKILL.md (a name, a description, then the
// instructions) plus optional files. A client that supports the extension:
//   1. calls skills/list and shows the model only each skill's name and
//      description (progressive disclosure: short metadata up front);
//   2. when a task needs one, calls skills/get for its file list (each file
//      with a SHA-256 digest and size), asks the user to approve it, and
//      reads the files with resources/read (skill://<skill>/<file>);
//   3. asks the user to approve it AGAIN when a digest changes. The extension
//      has no version field: the digests are the version.
//
// What the SDK's SkillsExtension does for us: registers skills/list and
// skills/get, the skill:// resource template for resources/read, declares the
// capability, checks every entry we hand it (name rules, digests, paths) and
// adds the cache fields. What WE decide, in this file: WHICH skills this
// caller may see (the shared one, plus their own company's playbook), and the
// cache scope.
//
// Why cacheScope "private": the list and the playbook depend on who is
// asking. A result marked public could be kept by a shared cache and handed to
// a user of another company. ttlMs 0 means "don't reuse it at all".
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { CacheHint } from "@modelcontextprotocol/server";
import SHARED_SKILL_MD from "../skills/monthly-sales-review/SKILL.md?raw";
import SHARED_TEMPLATE_MD from "../skills/monthly-sales-review/references/report-template.md?raw";
import { PLAYBOOK_SKILL, renderPlaybookSkill, type StoredPlaybook } from "./playbook";

// The shared skill's files, keyed by their path inside the skill's folder.
// Bundled into the Worker as text by Vite (the "?raw" on the imports).
export const SHARED_SKILL = {
  name: "monthly-sales-review",
  files: { "SKILL.md": SHARED_SKILL_MD, "references/report-template.md": SHARED_TEMPLATE_MD } as Record<string, string>,
};

export const PRIVATE_CACHE: CacheHint = { ttlMs: 0, cacheScope: "private" };

interface Built {
  entry: Skill;
  files: Record<string, string>;
}

const build = async (name: string, files: Record<string, string>): Promise<Built> => ({ entry: await skillEntry(name, files), files });

// The file at `uri`, if it belongs to this skill.
function fileOf(skill: Built, uri: string): string | undefined {
  const root = skill.entry.uri.slice(0, -"SKILL.md".length); // skill://<name>/
  return uri.startsWith(root) ? skill.files[uri.slice(root.length)] : undefined;
}

// Builds the skills extension for ONE request. buildServer() runs per request
// with the caller's tenant context, so `loadPlaybook` reads only the caller's
// company (forTenant + row-level security). Nothing is kept between requests.
export function skillsForCaller(loadPlaybook: () => Promise<StoredPlaybook | null>): SkillsExtension {
  let shared: Promise<Built> | undefined;
  let playbook: Promise<Built | null> | undefined;
  const sharedSkill = () => (shared ??= build(SHARED_SKILL.name, SHARED_SKILL.files));
  const playbookSkill = () =>
    (playbook ??= loadPlaybook().then((p) => (p ? build(PLAYBOOK_SKILL, { "SKILL.md": renderPlaybookSkill(p) }) : null)));
  // Only touch the database when the request is about the playbook.
  const candidates = async (uri?: string): Promise<Built[]> => {
    if (uri?.startsWith(`skill://${SHARED_SKILL.name}/`)) return [await sharedSkill()];
    const [s, p] = await Promise.all([sharedSkill(), playbookSkill()]);
    return p ? [s, p] : [s];
  };

  const source: SkillSource = {
    // A company with no playbook yet sees only the shared skill.
    list: async () => ({ skills: (await candidates()).map((b) => b.entry) }),
    get: async (uri) => (await candidates(uri)).find((b) => b.entry.uri === uri)?.entry,
    read: async (uri) => {
      for (const skill of await candidates(uri)) {
        const text = fileOf(skill, uri);
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };
  return new SkillsExtension({ source, cacheHint: PRIVATE_CACHE });
}
