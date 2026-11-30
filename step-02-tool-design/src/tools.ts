import type { McpServer } from "@modelcontextprotocol/server";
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

const listNotesOutput = z.object({
  notes: z.array(noteSummarySchema),
  nextCursor: z.string().nullable(),
});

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

export function registerTools(server: McpServer): void {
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
    async ({ limit, cursor }) => {
      let result: Awaited<ReturnType<typeof listNotes>>;
      try {
        result = await listNotes(limit, cursor);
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
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await getNote(id);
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
    async ({ title, body, category }) => {
      let note: Note;
      try {
        note = await createNote({ title, body, category });
      } catch (error) {
        // A failed write may still have landed, so retrying blindly could make a duplicate.
        return storageError(
          "save the note",
          error,
          "It may or may not have been saved: call list_notes to check before trying again.",
        );
      }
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
    async ({ id }) => {
      let deleted: boolean;
      try {
        deleted = await deleteNote(id);
      } catch (error) {
        // Deleting is idempotent, so a retry is safe.
        return storageError(`delete note ${id}`, error);
      }
      if (!deleted) return noteNotFound(id);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );
}
