import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_CATEGORIES, noteCategory } from "./notes";

// A prompt is a message template the *user* picks, usually from a slash or "+"
// menu. Getting a prompt only builds messages: it reads no notes and changes
// nothing. The messages tell the model which tools and resources to use, so the
// model fetches the notes itself.
//
// Prompt arguments arrive as strings. The category is checked against the same
// fixed list as create_note, so a typo is rejected instead of matching nothing.
const summarizeNotesArgs = z.object({
  category: noteCategory
    .optional()
    .describe(
      `Only summarize notes in this category: ${NOTE_CATEGORIES.join(", ")}. Leave it empty to summarize every note.`,
    ),
});

function summarizeInstructions(category?: string): string {
  const scope = category
    ? `only my account notes in the '${category}' category`
    : "all of my account notes";
  return [
    `Summarize ${scope} from the Stockroom notes server.`,
    "",
    "How to gather the notes:",
    "1. Call the list_notes tool with limit 50. While nextCursor is not null, call it again with that cursor, until you have every note.",
    category
      ? `2. Keep only the notes whose category is '${category}'.`
      : "2. Keep every note.",
    "3. Read each note's full text, either with the get_note tool or by reading its note://<id> resource. If I have already attached some notes as note:// resources, use those and don't fetch them again.",
    "",
    "Then write the summary:",
    category
      ? "- Start with one sentence on how many notes you summarized."
      : "- Start with one sentence on how many notes you summarized, then group them by category.",
    "- For each note, give its title and one line on what matters for the account.",
    "- End with a list of follow-ups or promises to customers (for example price lists or deliveries), with any dates mentioned.",
    "- Only use what the notes say. If there are no matching notes, say so instead of inventing any.",
    "- This is read-only: do not create or delete notes.",
  ].join("\n");
}

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Summarize your Stockroom account notes, all of them or one category, " +
        "with the follow-ups and customer promises listed at the end.",
      argsSchema: summarizeNotesArgs,
    },
    ({ category }) => ({
      description: category ? `Summary of '${category}' notes` : "Summary of all notes",
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: summarizeInstructions(category) },
        },
      ],
    }),
  );
}
