import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in this Worker's memory. Cloudflare runs many
// copies of the Worker and can stop any of them at any time, so a note kept in a
// variable would vanish or be invisible to the copy that answers the next call.
// `env` from "cloudflare:workers" is read inside each function, at request time.

// The fixed list of categories. An enum stops the model inventing new ones.
export const NOTE_CATEGORIES = ["call", "meeting", "follow_up", "price_request", "other"] as const;

// ----- Keys: one owner per note -----
// From step 4 every note belongs to one user in one company, and its KV key
// says so: org:<orgId>:user:<userId>:note:<noteId>. Every read, write and list
// goes through notePrefix(), so a note can only ever be found under its own
// owner's prefix. The owner always comes from the verified token (getIdentity),
// never from tool arguments, so guessing another user's note id finds nothing.

/** Whose notes we are working with: the caller, from their verified identity. */
export type NoteOwner = { orgId: string; userId: string };

function notePrefix(owner: NoteOwner): string {
  // The ids come from our own auth database, but we still refuse a ":" so an
  // id can never stretch into another key's segment.
  for (const part of [owner.orgId, owner.userId]) {
    if (!part || part.includes(":")) throw new Error("Invalid owner id for a notes key.");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

function noteKey(owner: NoteOwner, id: string): string {
  return notePrefix(owner) + id;
}

// ----- Schemas (shared by the tool inputs and outputs) -----
// When input is invalid, the MCP SDK returns these messages to the model as a
// tool error, so each one says what was wrong and how to fix the call.

export const noteId = z
  .uuid({ error: "The id must be a note id (a UUID) from list_notes or create_note. Call list_notes to find it." })
  .describe("The note's id, a UUID returned by create_note or list_notes.");

export const noteTitle = z
  .string()
  .trim()
  .min(1, { error: "The title is empty. Give the note a short title." })
  .max(120, { error: "The title is longer than 120 characters. Shorten it and put the details in the body." })
  .describe("A short title, e.g. 'Call with Ali at Karachi Foods'. 1 to 120 characters.");

export const noteBody = z
  .string()
  .trim()
  .min(1, { error: "The body is empty. Put the note's text in the body." })
  .max(4000, { error: "The body is longer than 4,000 characters. Summarise it, or split it into several notes." })
  .describe("The full text of the note. 1 to 4,000 characters.");

export const noteCategory = z
  .enum(NOTE_CATEGORIES, {
    error: `The category must be one of: ${NOTE_CATEGORIES.join(", ")}. Use 'other' if none fits.`,
  })
  .describe(
    "What kind of note this is: 'call', 'meeting', 'follow_up', 'price_request' or 'other'.",
  );

export const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  category: z.enum(NOTE_CATEGORIES),
  createdAt: z.string(),
});

export const noteSummarySchema = noteSchema.omit({ body: true });

export type Note = z.infer<typeof noteSchema>;
export type NoteSummary = z.infer<typeof noteSummarySchema>;

// The summary is also saved as KV metadata, so listing notes needs one KV call
// instead of one read per note. KV metadata is capped at 1,024 bytes, which the
// 120-character title keeps us well under.
type NoteMetadata = Omit<NoteSummary, "id">;

// ----- KV helpers -----

export async function createNote(
  owner: NoteOwner,
  input: Pick<Note, "title" | "body" | "category">,
): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    ...input,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = {
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
  };
  await env.NOTES.put(noteKey(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(owner, id), "json");
}

// Returns true if a note was deleted, false if there was no note with that id.
export async function deleteNote(owner: NoteOwner, id: string): Promise<boolean> {
  const key = noteKey(owner, id);
  // KV's delete succeeds even for a missing key, so check first to report it.
  const existing = await env.NOTES.get(key);
  if (existing === null) return false;
  await env.NOTES.delete(key);
  return true;
}

// One page of summaries. KV lists keys in lexicographic order, and the keys are
// random UUIDs, so the order means nothing (not newest first).
export async function listNotes(
  owner: NoteOwner,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  // Only this owner's prefix is ever listed, so other users' notes never appear.
  const prefix = notePrefix(owner);
  const page = await env.NOTES.list<NoteMetadata>({ prefix, limit, cursor });
  const notes: NoteSummary[] = page.keys.map((key) => ({
    id: key.name.slice(prefix.length),
    title: key.metadata?.title ?? "(untitled)",
    category: key.metadata?.category ?? "other",
    createdAt: key.metadata?.createdAt ?? "",
  }));
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}
