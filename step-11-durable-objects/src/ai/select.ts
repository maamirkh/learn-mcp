// Which embedder this Worker uses: the real model through the AI binding, or
// the offline test embedder when EMBEDDER=test (set only by vitest.config.ts).
//
// The test embedder's vectors mean nothing outside tests, so a deployed
// Worker refuses it: if EMBEDDER=test ever reached production, search would
// fail loudly instead of quietly returning poor matches.
import { EMBEDDING_MODEL, type Embedder, EmbeddingError, testEmbedder, workersAiEmbedder } from "./embedder";

type EmbedderEnv = { AI?: Ai; EMBEDDER?: unknown; BETTER_AUTH_URL?: unknown };

/** True for a local or test address (http://..., or https://localhost). */
function isLocal(url: string): boolean {
  return /^http:\/\//.test(url) || /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url);
}

export function embedderFor(env: EmbedderEnv): Embedder {
  if (env.EMBEDDER === "test") {
    if (!isLocal(String(env.BETTER_AUTH_URL ?? ""))) {
      throw new EmbeddingError("EMBEDDER=test is for tests only and is refused on a deployed Worker.");
    }
    return testEmbedder();
  }
  const ai = env.AI;
  if (!ai) throw new EmbeddingError("The AI binding is missing from this Worker's configuration.");
  return workersAiEmbedder((input) => ai.run(EMBEDDING_MODEL, input) as Promise<{ data?: unknown }>);
}
