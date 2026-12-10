import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, type ConnectedUser, signInAndConnect, signUpAndConnect } from "./helpers";

// Proves list_company_members is for admins only and only ever shows the
// caller's own company. Everything runs locally. (The sales tools' company
// scoping is in their fixed SQL, src/sales.ts: every query takes the company
// from the verified token, and no tool accepts a company as input.)

// Ana owns her personal company. Ben signs up (his own personal company) and
// is then added to Ana's company as a member, and connects for Ana's company.
// Zoe is in a different company altogether.
let ana: ConnectedUser;
let ben: ConnectedUser; // connected for Ana's company, as a member
let zoe: ConnectedUser;

beforeAll(async () => {
  ana = await signUpAndConnect("Ana");
  const benPersonal = await signUpAndConnect("Ben");
  await env.DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
  )
    .bind(crypto.randomUUID(), ana.orgId, benPersonal.userId, new Date().toISOString())
    .run();
  ben = await signInAndConnect(benPersonal.email, ana.orgId);
  zoe = await signUpAndConnect("Zoe");
});

describe("setup", () => {
  it("connects Ben for Ana's company as a member", () => {
    expect(ben.orgId).toBe(ana.orgId);
    expect(ben.userId).not.toBe(ana.userId);
  });
});

describe("list_company_members", () => {
  it("lists the people in an admin's current company, and nobody else", async () => {
    const result = await callTool(ana.accessToken, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.orgId).toBe(ana.orgId);
    const members = result.structuredContent!.members as { userId: string; role: string }[];
    expect(members.map((m) => m.userId).sort()).toEqual([ana.userId, ben.userId].sort());
    expect(members.find((m) => m.userId === ana.userId)?.role).toBe("admin");
    expect(members.find((m) => m.userId === ben.userId)?.role).toBe("member");
    expect(members.map((m) => m.userId)).not.toContain(zoe.userId);
  });

  it("gives a member a clear 403 tool error", async () => {
    const result = await callTool(ben.accessToken, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^403 Forbidden: list_company_members needs the admin role/);
    expect(result.structuredContent).toBeUndefined();
  });

  it("can't be pointed at another company through its arguments", async () => {
    const result = await callTool(zoe.accessToken, "list_company_members", { orgId: ana.orgId });
    expect(result.structuredContent!.orgId).toBe(zoe.orgId);
    expect(result.structuredContent!.members.map((m: { userId: string }) => m.userId)).toEqual([zoe.userId]);
  });
});
