// Turning text into embeddings (book lessons 19.13 and 19.14).
//
// An embedding is a list of numbers that places a piece of text on a "map of
// meaning": texts that mean similar things land close together. Search by
// meaning embeds the question and finds the passages whose embeddings are
// nearest (cosine distance, pgvector's <=> operator).
//
// One rule matters above all: a question and the passages it is compared
// with must be embedded by the SAME model. Two models draw two different
// maps, and a distance between points on different maps means nothing, even
// though the query still runs. So every stored vector records its model
// (embedding_model in migration 0010) and search compares only vectors made
// by the model the Worker uses now.
//
// Two embedders share one interface:
// - workersAiEmbedder: the real model, bge-m3 on Workers AI (1,024 numbers),
//   through the Worker's AI binding, or through the REST API from the embed
//   script on your machine (scripts/embed.mjs).
// - testEmbedder: deterministic and offline, for unit tests and CI. It
//   hashes words into 1,024 slots, so texts that share words point the same
//   way. It knows nothing about meaning (synonyms look unrelated), which is
//   exactly why the measured run uses the real model.
//
// Erasable TypeScript with no imports, so Node can run it directly from the
// embed and eval scripts.

/** The real model and its vector size (Cloudflare's bge-m3 model page). */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

/** The test embedder's model name. Never matches a real model's vectors. */
export const TEST_EMBEDDING_MODEL = "test-hash-v1";

/** Most texts embedded in one call: a whole document (50 rules) at most. */
export const MAX_BATCH = 50;

export interface Embedder {
  /** The model name stored next to every vector this embedder makes. */
  readonly model: string;
  /** One vector of DIMENSIONS numbers per text, in the same order. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/**
 * Fails loudly unless there is exactly one vector per text and every vector
 * has DIMENSIONS finite numbers. A wrong-sized vector would be refused by the
 * database anyway (vector(1024)); refusing here gives a clear message first.
 */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new EmbeddingError(`Expected ${expected} embedding(s), got ${Array.isArray(vectors) ? vectors.length : "none"}.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS) {
      throw new EmbeddingError(`Embedding ${i + 1} has ${Array.isArray(v) ? v.length : 0} numbers, not ${DIMENSIONS}.`);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new EmbeddingError(`Embedding ${i + 1} contains a value that is not a finite number.`);
    }
  });
  return vectors as number[][];
}

function checkTexts(texts: readonly string[]): void {
  if (texts.length === 0) throw new EmbeddingError("Nothing to embed.");
  if (texts.length > MAX_BATCH) throw new EmbeddingError(`At most ${MAX_BATCH} texts can be embedded at once.`);
  if (texts.some((t) => typeof t !== "string" || t.trim() === "")) throw new EmbeddingError("Every text to embed must be non-empty.");
}

/** What the AI binding (or the REST API's "result") returns for bge-m3 with { text }. */
type Bge3Result = { data?: unknown; shape?: unknown };

/**
 * The real embedder. `run` is the Worker's AI binding call, or the REST
 * call in the embed script; both take { text: [...] } and return { data }.
 */
export function workersAiEmbedder(run: (input: { text: string[] }) => Promise<Bge3Result>): Embedder {
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      checkTexts(texts);
      const result = await run({ text: [...texts] });
      return checkVectors(result?.data, texts.length);
    },
  };
}

// Common words that would make unrelated sentences look alike.
const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may me my of on or our so than that the their them then there these this to up was we what when where which who will with you your".split(" "),
);

/** Lowercase words, without stop words, with a light plural/tense trim. */
export function testTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

/** FNV-1a: a small, stable string hash. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The test embedding of one text: hashed words, normalized to length 1. */
export function testVector(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  for (const token of testTokens(text)) {
    const h = hash(token);
    v[h % DIMENSIONS]! += h & 0x80000000 ? -1 : 1;
  }
  const norm = Math.hypot(...v);
  // A text with no words left still needs a valid, non-zero vector.
  if (norm === 0) {
    v[0] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}

export function testEmbedder(): Embedder {
  return {
    model: TEST_EMBEDDING_MODEL,
    async embed(texts) {
      checkTexts(texts);
      return checkVectors(texts.map(testVector), texts.length);
    },
  };
}

/** A vector as pgvector's text form, for a $n::vector parameter. */
export function vectorLiteral(v: readonly number[]): string {
  return `[${v.join(",")}]`;
}
