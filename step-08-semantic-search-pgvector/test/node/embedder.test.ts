// The embedders and the rule splitter (src/ai), without any network.
import { describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, EMBEDDING_MODEL, EmbeddingError, TEST_EMBEDDING_MODEL, testEmbedder, testVector, workersAiEmbedder } from "../../src/ai/embedder";
import { MAX_RULES, PolicyFormatError, passageText, splitPolicy } from "../../src/ai/passages";
import { embedderFor } from "../../src/ai/select";

const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0) / (Math.hypot(...a) * Math.hypot(...b));
const ones = (n: number) => new Array<number>(n).fill(0.5);

describe("checkVectors", () => {
  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([ones(DIMENSIONS), ones(DIMENSIONS)], 2)).toHaveLength(2);
  });

  it("fails loudly on a wrong count, a wrong length or a value that is not a number", () => {
    expect(() => checkVectors([ones(DIMENSIONS)], 2)).toThrow(/Expected 2 embedding/);
    expect(() => checkVectors([ones(1023)], 1)).toThrow(/1023 numbers, not 1024/);
    expect(() => checkVectors([[...ones(1023), Number.NaN]], 1)).toThrow(/finite/);
    expect(() => checkVectors(undefined, 1)).toThrow(EmbeddingError);
  });
});

describe("workersAiEmbedder", () => {
  it("sends { text: [...] } and returns the model's data, checked", async () => {
    let sent: unknown;
    const e = workersAiEmbedder(async (input) => {
      sent = input;
      return { data: input.text.map(() => ones(DIMENSIONS)), shape: [input.text.length, DIMENSIONS] };
    });
    expect(e.model).toBe(EMBEDDING_MODEL);
    expect(await e.embed(["a", "b"])).toHaveLength(2);
    expect(sent).toEqual({ text: ["a", "b"] });
  });

  it("refuses a short answer from the model instead of storing it", async () => {
    const e = workersAiEmbedder(async () => ({ data: [ones(768)] }));
    await expect(e.embed(["a"])).rejects.toThrow(/768 numbers, not 1024/);
  });

  it("refuses empty input and oversized batches before calling the model", async () => {
    let calls = 0;
    const e = workersAiEmbedder(async () => {
      calls++;
      return { data: [] };
    });
    await expect(e.embed([])).rejects.toThrow(/Nothing to embed/);
    await expect(e.embed(["  "])).rejects.toThrow(/non-empty/);
    await expect(e.embed(new Array(51).fill("x"))).rejects.toThrow(/At most 50/);
    expect(calls).toBe(0);
  });
});

describe("testEmbedder", () => {
  it("is deterministic, 1,024 numbers long and normalized", async () => {
    const e = testEmbedder();
    expect(e.model).toBe(TEST_EMBEDDING_MODEL);
    const [a, b] = await e.embed(["Returns within 30 days", "Returns within 30 days"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
  });

  it("puts texts that share words closer than texts that don't", () => {
    const q = testVector("Can I return a product after 30 days?");
    const near = testVector("Customers may return unused products within 30 days of delivery.");
    const far = testVector("Approved trade customers pay invoices within 30 days of the invoice date.");
    expect(cosine(q, near)).toBeGreaterThan(cosine(q, far));
  });
});

describe("embedderFor", () => {
  it("uses the test embedder only for a local address", () => {
    expect(embedderFor({ EMBEDDER: "test", BETTER_AUTH_URL: "http://localhost" }).model).toBe(TEST_EMBEDDING_MODEL);
    expect(() => embedderFor({ EMBEDDER: "test", BETTER_AUTH_URL: "https://learn-mcp-step-08.example.workers.dev" })).toThrow(/refused on a deployed Worker/);
  });

  it("uses the AI binding otherwise, and says so when it is missing", async () => {
    expect(() => embedderFor({ BETTER_AUTH_URL: "https://x.example" })).toThrow(/AI binding is missing/);
    const ai = { run: async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => ones(DIMENSIONS)) }) } as unknown as Ai;
    const e = embedderFor({ AI: ai, BETTER_AUTH_URL: "https://x.example" });
    expect(e.model).toBe(EMBEDDING_MODEL);
    expect(await e.embed(["hello"])).toHaveLength(1);
  });
});

describe("splitPolicy", () => {
  it("makes one passage per numbered rule, joining continuation lines and skipping an introduction", () => {
    const doc = splitPolicy("# Returns\nThese rules apply to all stores.\n\n1. Return within 14 days.\n2. Rugs must come back\n   in their packaging.\n3) Refunds take 5 days.");
    expect(doc).toEqual({
      title: "Returns",
      passages: [
        { line: 1, content: "Return within 14 days." },
        { line: 2, content: "Rugs must come back in their packaging." },
        { line: 3, content: "Refunds take 5 days." },
      ],
    });
    expect(passageText(doc.title, doc.passages[0]!.content)).toBe("Returns: Return within 14 days.");
  });

  it("uses a fallback title when the text has none", () => {
    expect(splitPolicy("1. One rule.", "Credit terms").title).toBe("Credit terms");
  });

  it("refuses documents it can't cite reliably, with a message a person can act on", () => {
    expect(() => splitPolicy("")).toThrow(/empty/);
    expect(() => splitPolicy("1. A rule.")).toThrow(/title/);
    expect(() => splitPolicy("# Title\nJust prose, no rules.")).toThrow(/No numbered rules/);
    expect(() => splitPolicy("# T\n1. A.\n1. B.")).toThrow(/Rule 1 appears twice/);
    expect(() => splitPolicy(`# T\n${Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n")}`)).toThrow(/limit is 50/);
    expect(() => splitPolicy(`# T\n1. ${"x".repeat(2001)}`)).toThrow(/longer than 2000/);
    expect(() => splitPolicy("x".repeat(20_001))).toThrow(PolicyFormatError);
  });
});
