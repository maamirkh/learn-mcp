import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote, deleteNote, getNote, listNotes } from "./notes";

// ⚠️ A DELIBERATELY BADLY DESIGNED TOOL, kept only for comparison with the four
// tools in tools.ts (see "Bad tool vs. good tools" in NOTES.md). It is never registered:
// index.ts only calls registerTools, so this tool is not on the live server.
//
// What is wrong with it, on purpose:
// - A vague name ("notes") that says nothing about what it does.
// - No title, no description: the model has to guess when and how to call it.
// - One tool for reads AND writes, chosen by a free-text "action" string.
// - A loose schema: every field is an optional string with no limits or hints,
//   so "category" can be anything and "id" can be any text.
// - No annotations, so hosts must assume it might destroy data on every call,
//   even for a harmless read.
// - No outputSchema or structuredContent: just a bare string.
// - Errors are thrown, so the model gets a raw exception message.

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        title: z.string().optional(),
        body: z.string().optional(),
        category: z.string().optional(),
      }),
    },
    async ({ action, id, title, body, category }) => {
      if (action === "list") {
        const page = await listNotes(1000);
        return { content: [{ type: "text", text: JSON.stringify(page) }] };
      }
      if (action === "get") {
        const note = await getNote(id!);
        return { content: [{ type: "text", text: JSON.stringify(note) }] };
      }
      if (action === "create") {
        // The cast hides that category may be anything the model typed.
        // And "ok" throws away the new id, so the model can't refer to the note later.
        await createNote({
          title: title!,
          body: body!,
          category: category as "other",
        });
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "delete") {
        await deleteNote(id!);
        return { content: [{ type: "text", text: "ok" }] };
      }
      throw new Error("bad action");
    },
  );
}
