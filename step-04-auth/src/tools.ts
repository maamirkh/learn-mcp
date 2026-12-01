import { fromJsonSchema, type JsonSchemaType, type McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  noteBody,
  noteCategory,
  noteId,
  noteSchema,
  noteSummarySchema,
  noteTitle,
  type Note,
} from "./notes";
import { listCompanyMembers } from "./company";
import { getIdentity, ownerOf } from "./identity";

// Tool names, descriptions and schemas are prompts for the model:
// they tell it when to call a tool and what to pass. Each description says
// when to use the tool and which sibling tool to use instead.

const listNotesInput = z.object({
  limit: z
    .number()
    .int({ error: "The limit must be a whole number from 1 to 50." })
    .min(1, { error: "The limit must be at least 1." })
    .max(50, { error: "The limit can be at most 50. Use nextCursor to get more notes." })
    .default(20)
    .describe("How many note summaries to return, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe("The nextCursor from a previous list_notes call, to get the next page. Leave it out for the first page."),
});

// get_my_access returns ids and the role the server looked up, nothing secret.
const myAccessOutput = z.object({
  userId: z.string(),
  orgId: z.string(),
  role: z.enum(["admin", "member"]),
});

const listCompanyMembersOutput = z.object({
  orgId: z.string(),
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(["admin", "member"]),
      joinedAt: z.string(),
    }),
  ),
  truncated: z.boolean(),
});

// nextCursor is a string while more notes remain, and null on the last page.
const nextCursorSchema = z.string().nullable();

const listNotesOutputZod = z.object({
  notes: z.array(noteSummarySchema),
  nextCursor: nextCursorSchema,
});

type ListNotesOutput = z.infer<typeof listNotesOutputZod>;

// Zod writes a nullable string as `type: ["string", "null"]`. That is valid JSON
// Schema, but some MCP clients warn about or reject a `type` array, while
// `anyOf` is understood everywhere. So we convert the Zod schema to JSON Schema
// ourselves (with the same draft the SDK uses), replace just the nextCursor
// property with an anyOf, and hand the result to the SDK with fromJsonSchema,
// which also checks every list_notes result against it. nextCursor stays in
// `required`, so the last page must send null rather than leave it out.
// (Zod's `override` hook can't do this: Zod turns anyOf back into a type array
// after the hook runs.)
const listNotesOutputJson = z.toJSONSchema(listNotesOutputZod, { target: "draft-2020-12", io: "output" });
listNotesOutputJson.properties = {
  ...listNotesOutputJson.properties,
  nextCursor: { anyOf: [{ type: "string" }, { type: "null" }] },
};
// The cast only bridges Zod's JSON Schema type and the SDK's; both describe plain JSON Schema.
const listNotesOutput = fromJsonSchema<ListNotesOutput>(listNotesOutputJson as JsonSchemaType);

const deleteNoteOutput = z.object({
  id: z.string(),
  deleted: z.boolean(),
});

// Annotations are hints for the host (Claude, ChatGPT), not rules the server
// enforces. Every tool sets all four, so no host has to assume the worst case.
// Read tools change nothing, so a host may run them without asking.
// openWorldHint is false everywhere: the tools only touch this server's own KV.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

// ----- Errors -----
// A tool error is a normal result with isError: true. The model reads the text
// and can try again, so every message says what went wrong and what to do next.
// (Invalid input never reaches these handlers: the SDK checks it against the
// schema first and returns the schema's messages as a tool error.)

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The admin-only tool's answer to a member: the tool equivalent of HTTP 403.
// It says what is missing and what to do, so the model can explain it.
function forbidden(tool: string) {
  return toolError(
    `403 Forbidden: ${tool} needs the admin role in this company, and you are a member. ` +
      "Ask a company admin to run it, or to give you the admin role.",
  );
}

// Note "not found" covers both a note that doesn't exist and one that belongs
// to someone else, so the answer never confirms that another user's note exists.
function noteNotFound(id: string) {
  return toolError(
    `No note has the id '${id}'. It may have been deleted. Call list_notes to see the notes that exist and their ids.`,
  );
}

// If KV fails, the SDK would otherwise send the raw exception text to the model,
// which may expose internal details and gives it nothing to act on. Log the real
// error for us, and give the model a safe message it can act on.
function storageError(action: string, error: unknown, nextStep = "Try again in a moment.") {
  console.error(`KV error while trying to ${action}:`, error);
  return toolError(`Couldn't ${action} because note storage failed. ${nextStep}`);
}

// `notify` publishes list-changed notifications. It only reaches clients that
// hold an open subscriptions/listen stream on this same Worker copy (see NOTES.md).
export function registerTools(server: McpServer, notify: ServerNotifier): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Returns one page of account note summaries (id, title, category, createdAt), without the note text. " +
        "The order is not meaningful: it is not by date. Use it when the user wants an overview of their notes " +
        "or needs a note's id. If nextCursor is not null, more notes remain: pass it as cursor to get the next page. " +
        "To read a note's full text, use get_note.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: READ_ONLY,
    },
    async ({ limit, cursor }, ctx) => {
      let result: Awaited<ReturnType<typeof listNotes>>;
      try {
        result = await listNotes(ownerOf(ctx), limit, cursor);
      } catch (error) {
        // A cursor that was edited, truncated or is very old is the usual cause.
        return cursor
          ? storageError("list the notes", error, "The cursor may be invalid or expired: call list_notes again without a cursor.")
          : storageError("list the notes", error);
      }
      const more = result.nextCursor ? " More notes remain; call again with the nextCursor." : "";
      const summary =
        result.notes.length === 0
          ? "No notes found."
          : `Showing ${result.notes.length} note(s).${more}`;
      return {
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(result.notes, null, 2)}` }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Returns one account note in full, including its text, by its id. " +
        "Use it when the user asks about a specific note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: noteSchema,
      annotations: READ_ONLY,
    },
    async ({ id }, ctx) => {
      let note: Note | null;
      try {
        note = await getNote(ownerOf(ctx), id);
      } catch (error) {
        return storageError(`read note ${id}`, error);
      }
      if (!note) return noteNotFound(id);
      return {
        content: [{ type: "text", text: JSON.stringify(note, null, 2) }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Saves a new account note, such as a summary of a sales call or a customer's request, and returns it with its new id. " +
        "Use it when the user asks to record, save or remember something about a customer account. " +
        "It always creates a new note; it does not edit an existing one.",
      inputSchema: z.object({ title: noteTitle, body: noteBody, category: noteCategory }),
      outputSchema: noteSchema,
      // Writes data but never overwrites or removes any, so it is not destructive.
      // Not idempotent: calling it twice creates two notes.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }, ctx) => {
      let note: Note;
      try {
        note = await createNote(ownerOf(ctx), { title, body, category });
      } catch (error) {
        // A failed write may still have landed, so retrying blindly could make a duplicate.
        return storageError(
          "save the note",
          error,
          "It may or may not have been saved: call list_notes to check before trying again.",
        );
      }
      // A new note means a new note:// resource, so the resource list changed.
      notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note '${note.title}' with id ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently deletes one account note by its id. It cannot be undone. " +
        "Use it only when the user asks to delete that specific note. If you don't know the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: deleteNoteOutput,
      // Removes data for good, so hosts should ask the user first. Idempotent:
      // a second call with the same id changes nothing more (it reports not found).
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      let deleted: boolean;
      try {
        deleted = await deleteNote(ownerOf(ctx), id);
      } catch (error) {
        // Deleting is idempotent, so a retry is safe.
        return storageError(`delete note ${id}`, error);
      }
      if (!deleted) return noteNotFound(id);
      // Its note:// resource is gone, so the resource list changed.
      notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "get_my_access",
    {
      title: "Show my sign-in and role",
      description:
        "Returns who the user is signed in as for this connection: their user id, the company they connected " +
        "for, and their current role in it ('admin' or 'member'). Use it when the user asks which account or " +
        "company they are using, or what they are allowed to do. It takes no input.",
      inputSchema: z.object({}),
      outputSchema: myAccessOutput,
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      // Everything here comes from the verified token and a fresh D1 lookup
      // (see src/identity.ts), never from what the model sends.
      const { userId, orgId, role } = getIdentity(ctx);
      return {
        content: [
          { type: "text", text: `Signed in as user ${userId}, for company ${orgId}, with the ${role} role.` },
        ],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "Admins only. Returns the people in the user's current company: name, email, role ('admin' or 'member') " +
        "and when they joined. Use it when an admin asks who is in their company or who has which role. " +
        "A member who calls it gets a 403 error: tell them to ask a company admin. It takes no input.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutput,
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      // The role was looked up in D1 for this request, so a demoted admin is
      // refused at once. The company is the one from the token, never an argument.
      const { orgId, role } = getIdentity(ctx);
      if (role !== "admin") return forbidden("list_company_members");
      let result: Awaited<ReturnType<typeof listCompanyMembers>>;
      try {
        result = await listCompanyMembers(orgId);
      } catch (error) {
        console.error("D1 error while listing company members:", error);
        return toolError("Couldn't list the company's members because the database failed. Try again in a moment.");
      }
      const cut = result.truncated ? ` Only the first ${result.members.length} are shown.` : "";
      const lines = result.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      return {
        content: [
          { type: "text", text: `${result.members.length} member(s) in this company.${cut}\n${lines.join("\n")}` },
        ],
        structuredContent: { orgId, ...result },
      };
    },
  );
}
