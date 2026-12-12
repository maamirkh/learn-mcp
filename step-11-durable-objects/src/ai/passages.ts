// Splitting a policy document into passages: one passage per numbered rule
// (book lesson 19.13). A rule is small enough to mean one thing, so its
// embedding points one clear way, and its number is what a citation names
// ("discounts, line 3").
//
// The format, used by the files in policies/ and by add_policy_document:
//
//   # Discounts                    <- the title (first line starting with #)
//   1. A rule, on one line.
//   2. A longer rule can continue
//      on the next lines.          <- joined to rule 2
//
// Erasable TypeScript with no imports, so Node can run it directly from the
// embed and eval scripts.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 50;
export const MAX_RULE_CHARS = 2_000;
export const MAX_TITLE_CHARS = 200;
export const SLUG_SHAPE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type PolicyPassage = { line: number; content: string };
export type ParsedPolicy = { title: string; passages: PolicyPassage[] };

export class PolicyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyFormatError";
  }
}

const RULE_START = /^\s*(\d{1,4})[.)]\s+(.*)$/;

/**
 * Parses a document. `fallbackTitle` is used when the text has no "# Title"
 * line. Throws PolicyFormatError with a message a person can act on.
 */
export function splitPolicy(text: string, fallbackTitle?: string): ParsedPolicy {
  if (typeof text !== "string" || text.trim() === "") throw new PolicyFormatError("The document is empty.");
  if (text.length > MAX_DOCUMENT_CHARS) throw new PolicyFormatError(`The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}.`);

  let title: string | undefined;
  const rules: { line: number; parts: string[] }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^#+\s+(.+)$/.exec(line);
    if (heading && title === undefined && rules.length === 0) {
      title = heading[1]!.trim();
      continue;
    }
    const rule = RULE_START.exec(raw);
    if (rule) {
      rules.push({ line: Number(rule[1]), parts: [rule[2]!.trim()] });
    } else if (rules.length > 0) {
      rules.at(-1)!.parts.push(line);
    }
    // Text before the first rule (an introduction) is not a rule: skipped.
  }

  title = (title ?? fallbackTitle ?? "").trim();
  if (!title) throw new PolicyFormatError('Give the document a title, as a first line like "# Discounts".');
  if (title.length > MAX_TITLE_CHARS) throw new PolicyFormatError(`The title is longer than ${MAX_TITLE_CHARS} characters.`);
  if (rules.length === 0) throw new PolicyFormatError('No numbered rules found. Write each rule on its own line starting with its number, like "1. ...".');
  if (rules.length > MAX_RULES) throw new PolicyFormatError(`The document has ${rules.length} rules; the limit is ${MAX_RULES}.`);

  const seen = new Set<number>();
  const passages = rules.map(({ line, parts }) => {
    if (line < 1 || line > 1000) throw new PolicyFormatError(`Rule numbers go from 1 to 1000 (found ${line}).`);
    if (seen.has(line)) throw new PolicyFormatError(`Rule ${line} appears twice.`);
    seen.add(line);
    const content = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!content) throw new PolicyFormatError(`Rule ${line} is empty.`);
    if (content.length > MAX_RULE_CHARS) throw new PolicyFormatError(`Rule ${line} is longer than ${MAX_RULE_CHARS} characters.`);
    return { line, content };
  });
  return { title, passages };
}

/**
 * The text that is embedded for a passage: the title in front of the rule,
 * so "Returns: within 30 days" and "Discounts: within 30 days" don't look
 * identical. The stored content is the rule alone.
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}
