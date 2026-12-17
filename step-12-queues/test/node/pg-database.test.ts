// pgDatabase (node-postgres, used by the Worker through Hyperdrive), with a
// fake client recording each statement: one client per transaction, the
// company set transaction-locally after BEGIN, COMMIT or ROLLBACK, and the
// client always closed.
import { describe, expect, it } from "vitest";
import { pgDatabase, type PgClientLike, withTenant } from "../../src/data/tenant-db";

function fakeClients(failOn?: RegExp) {
  const log: string[] = [];
  let made = 0;
  const make = (cs: string): PgClientLike => {
    made++;
    log.push(`new ${cs}`);
    return {
      connect: async () => void log.push("connect"),
      query: async (text, params) => {
        log.push(params ? `${text} ${JSON.stringify(params)}` : text);
        if (failOn?.test(text)) throw new Error("boom");
        return { rows: [] };
      },
      end: async () => void log.push("end"),
    };
  };
  return { log, make, made: () => made };
}

describe("pgDatabase with withTenant", () => {
  it("sets the company inside the transaction, transaction-locally, and commits", async () => {
    const f = fakeClients();
    await withTenant(pgDatabase("postgres://hyperdrive", f.make), "org_1", (q) => q("SELECT 1 FROM sales.orders WHERE org_id = $1", ["org_1"]), { readOnly: true });
    expect(f.log).toEqual([
      "new postgres://hyperdrive",
      "connect",
      "BEGIN",
      "SET TRANSACTION READ ONLY",
      `SELECT set_config('app.tenant_id', $1, true) ["org_1"]`,
      `SELECT 1 FROM sales.orders WHERE org_id = $1 ["org_1"]`,
      "COMMIT",
      "end",
    ]);
  });

  it("rolls back and closes the client when the work fails", async () => {
    const f = fakeClients(/FROM sales/);
    await expect(withTenant(pgDatabase("cs", f.make), "org_1", (q) => q("SELECT * FROM sales.orders"))).rejects.toThrow("boom");
    expect(f.log.slice(-2)).toEqual(["ROLLBACK", "end"]);
    expect(f.log).not.toContain("COMMIT");
  });

  it("uses a new client for every transaction", async () => {
    const f = fakeClients();
    const db = pgDatabase("cs", f.make);
    await withTenant(db, "org_1", async () => 1);
    await withTenant(db, "org_2", async () => 2);
    expect(f.made()).toBe(2);
  });
});
