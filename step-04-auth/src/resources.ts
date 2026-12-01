import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { ownerOf } from "./identity";
import { getNote, listNotes, noteId, type Note } from "./notes";

// A resource is data the host app or user chooses to attach, unlike a tool,
// which the model chooses to call. Each note is published at note://<id>, so a
// rep can attach an account's notes to a chat on purpose.
//
// From step 4 a note:// URI only means something to its owner: resources/list
// shows only the caller's notes, and resources/read looks the id up under the
// caller's own key prefix, so another user's note id reads as "not found".

const NOTE_URI_PREFIX = "note://";

// resources/list returns every note in one response, so we cap it to keep the
// result small enough for a host's picker and a model's context. KV is read one
// page at a time until the cap. (The tools still reach every note through
// list_notes and its cursor.)
const MAX_LISTED_NOTES = 100;
const KV_PAGE_SIZE = 50;

export function noteUri(id: string): string {
  return NOTE_URI_PREFIX + id;
}

// The note as markdown: easy for a person to read in a preview and for a model
// to read once attached.
function noteAsMarkdown(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `- Category: ${note.category}`,
    `- Created: ${note.createdAt}`,
    `- Id: ${note.id}`,
    "",
    note.body,
  ].join("\n");
}

export function registerResources(server: McpServer): void {
  server.registerResource(
    "note",
    // One template covers every note. `list` makes resources/list show each
    // note, not just the pattern in resources/templates/list.
    new ResourceTemplate("note://{id}", {
      list: async (ctx) => {
        const owner = ownerOf(ctx);
        const resources = [];
        let cursor: string | undefined;
        do {
          const page = await listNotes(owner, KV_PAGE_SIZE, cursor);
          for (const note of page.notes) {
            resources.push({
              uri: noteUri(note.id),
              name: note.title,
              title: note.title,
              description: `${note.category} note, created ${note.createdAt}`,
              mimeType: "text/markdown",
            });
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor && resources.length < MAX_LISTED_NOTES);
        return { resources: resources.slice(0, MAX_LISTED_NOTES) };
      },
    }),
    {
      title: "Account note",
      description:
        "One Stockroom account note (a sales call, meeting, follow-up or price request) as markdown: " +
        "title, category, created date and the full text.",
      mimeType: "text/markdown",
      // Notes change whenever a rep adds or deletes one, and from step 4 they are
      // per-user, so no shared cache should keep a copy.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables, ctx) => {
      // The template variable arrives as text from the client, so check it is a
      // note id before using it as a KV key. A bad id is "not found", like a missing one.
      const parsed = noteId.safeParse(variables.id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}.`);

      let note: Note | null;
      try {
        note = await getNote(ownerOf(ctx), parsed.data);
      } catch (error) {
        // Log the real KV error for us; the client gets the SDK's generic internal error.
        console.error(`KV error while reading ${uri.href}:`, error);
        throw error;
      }
      // The spec says a missing resource is an error (-32602), never empty contents.
      // Someone else's note gets the same answer, so it never confirms the id exists.
      if (!note) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted.`);

      return {
        contents: [{ uri: noteUri(note.id), mimeType: "text/markdown", text: noteAsMarkdown(note) }],
      };
    },
  );
}
