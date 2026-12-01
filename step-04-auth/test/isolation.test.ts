import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, type ConnectedUser, mcp, signInAndConnect, signUpAndConnect } from "./helpers";

// Proves each user's notes stay their own, even inside one company, and that
// list_company_members is for admins only. Everything runs locally.

// Ana owns her personal company. Ben signs up (his own personal company) and
// is then added to Ana's company as a member, and connects for Ana's company.
// Zoe is in a different company altogether.
let ana: ConnectedUser;
let ben: ConnectedUser; // connected for Ana's company, as a member
let zoe: ConnectedUser;
let anaNoteId: string;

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

  const created = await callTool(ana.accessToken, "create_note", {
    title: "Call with Karachi Foods",
    body: "Asked for the March price list.",
    category: "call",
  });
  anaNoteId = created.structuredContent!.id;
});

describe("setup", () => {
  it("connects Ben for Ana's company as a member", () => {
    expect(ben.orgId).toBe(ana.orgId);
    expect(ben.userId).not.toBe(ana.userId);
  });

  it("stores the note under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const key = `org:${ana.orgId}:user:${ana.userId}:note:${anaNoteId}`;
    expect(await env.NOTES.get(key, "json")).toMatchObject({ id: anaNoteId });
  });
});

describe("one user can't reach another user's notes", () => {
  // Ben shares Ana's company; Zoe doesn't. Neither may see Ana's note.
  for (const [who, user] of [
    ["a member of the same company", () => ben],
    ["a user in another company", () => zoe],
  ] as const) {
    it(`hides it from list_notes for ${who}`, async () => {
      const result = await callTool(user().accessToken, "list_notes", { limit: 50 });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent!.notes.map((n: { id: string }) => n.id)).not.toContain(anaNoteId);
    });

    it(`answers get_note with "not found" for ${who}`, async () => {
      const result = await callTool(user().accessToken, "get_note", { id: anaNoteId });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("No note has the id");
      expect(result.content[0].text).not.toContain("Karachi");
    });

    it(`refuses delete_note for ${who}, and the note survives`, async () => {
      const result = await callTool(user().accessToken, "delete_note", { id: anaNoteId });
      expect(result.isError).toBe(true);
      const stillThere = await callTool(ana.accessToken, "get_note", { id: anaNoteId });
      expect(stillThere.structuredContent!.title).toBe("Call with Karachi Foods");
    });

    it(`leaves it out of resources/list for ${who}`, async () => {
      const { body } = await mcp(user().accessToken, "resources/list", {});
      const uris = body.result.resources.map((r: { uri: string }) => r.uri);
      expect(uris).not.toContain(`note://${anaNoteId}`);
    });

    it(`answers resources/read with "not found" for ${who}`, async () => {
      const uri = `note://${anaNoteId}`;
      const { body } = await mcp(user().accessToken, "resources/read", { uri }, uri);
      expect(body.error?.code).toBe(-32602);
      expect(JSON.stringify(body)).not.toContain("Karachi");
    });
  }

  it("still lets Ana list, read and attach her own note", async () => {
    const list = await callTool(ana.accessToken, "list_notes", { limit: 50 });
    expect(list.structuredContent!.notes.map((n: { id: string }) => n.id)).toContain(anaNoteId);
    const uri = `note://${anaNoteId}`;
    const listed = await mcp(ana.accessToken, "resources/list", {});
    expect(listed.body.result.resources.map((r: { uri: string }) => r.uri)).toContain(uri);
    const read = await mcp(ana.accessToken, "resources/read", { uri }, uri);
    expect(read.body.result.contents[0].text).toContain("March price list");
  });

  it("keeps Ben's own notes separate from Ana's in the same company", async () => {
    const created = await callTool(ben.accessToken, "create_note", {
      title: "Ben's follow-up",
      body: "Send samples on Friday.",
      category: "follow_up",
    });
    const benNoteId = created.structuredContent!.id;
    const anaList = await callTool(ana.accessToken, "list_notes", { limit: 50 });
    expect(anaList.structuredContent!.notes.map((n: { id: string }) => n.id)).not.toContain(benNoteId);
    expect((await callTool(ana.accessToken, "get_note", { id: benNoteId })).isError).toBe(true);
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
