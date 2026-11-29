import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts for the model:
// they tell it when to call a tool and what to pass.

const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The person's name, exactly as they want to be greeted, e.g. 'Aamir'."),
});

const greetOutput = z.object({
  name: z.string(),
  greeting: z.string(),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "IANA timezone name such as 'Asia/Karachi' or 'Europe/London'. Leave it out for UTC.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string(),
  iso: z.string(),
  local: z.string(),
});

export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet a user",
      description:
        "Greets a person by name and welcomes them to Stockroom. Use it when the user asks to be greeted or says hello and gives their name.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name, greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time, in UTC or in a given IANA timezone. Use it when the user asks what time or date it is somewhere.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Intl throws a RangeError for unknown zones. Return a recoverable error
        // so the model can retry with a valid name instead of failing the call.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone '${zone}'. Use an IANA name like 'Europe/London' or 'Asia/Karachi'.`,
            },
          ],
        };
      }
      const iso = now.toISOString();
      return {
        // The UTC format already ends in "UTC", so only name other zones.
        content: [
          { type: "text", text: zone === "UTC" ? `It is ${local}.` : `It is ${local} (${zone}).` },
        ],
        structuredContent: { timezone: zone, iso, local },
      };
    },
  );
}
