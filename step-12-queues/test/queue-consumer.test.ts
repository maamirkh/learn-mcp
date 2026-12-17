// The Worker's queue() handler (Step 12) in the real Workers runtime, with
// this step's cloudflare.config.ts: the order-import queue is bound as a
// producer, and queue() routes each batch by its queue's name. What the
// consumer writes is tested on Postgres in test/node/order-imports.test.ts;
// here no message ever reaches a database, because each one is refused (or
// left for retry) before that.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { describe, expect, it } from "vitest";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../src/imports/message";

const message = (id: string, body: unknown) => ({ id, timestamp: Date.now(), attempts: 1, body });

describe("the order-import queues", () => {
  it("binds the producer from cloudflare.config.ts", () => {
    expect(typeof env.ORDER_IMPORTS.sendBatch).toBe("function");
  });

  it("acks messages on both queues that can never succeed, without touching a database", async () => {
    for (const queue of [ORDER_IMPORTS_QUEUE, ORDER_IMPORTS_DLQ]) {
      const batch = createMessageBatch(queue, [
        message("not-an-import", { hello: "world" }),
        // Right shape, but its envelope is not a strict tenant envelope.
        message("bad-envelope", { v: 1, tenant: { orgId: "org-1", userId: "u", requestId: "x", role: "owner" }, importId: crypto.randomUUID(), rows: [{ row: 1, fields: [] }] }),
      ]);
      const ctx = createExecutionContext();
      await worker.queue(batch, env);
      const result = await getQueueResult(batch, ctx);
      expect(result.explicitAcks.sort(), queue).toEqual(["bad-envelope", "not-an-import"]);
      expect(result.retryMessages, queue).toEqual([]);
    }
  });

  it("leaves a batch from a queue it does not consume to be retried, unread", async () => {
    const batch = createMessageBatch("some-other-queue", [message("m1", { v: 1 })]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryBatch.retry).toBe(true);
    expect(result.explicitAcks).toEqual([]);
  });
});
