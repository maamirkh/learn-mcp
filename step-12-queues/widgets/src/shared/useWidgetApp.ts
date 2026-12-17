// The one hook every widget uses to talk to its host (Claude, ChatGPT or any
// other MCP Apps host). It wraps the standard ext-apps React API: it connects,
// keeps the latest tool result, and applies the host's theme (light or dark),
// style variables and safe-area insets. Nothing in here is client-specific.
import { useApp, useHostStyleVariables, type App, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { applySafeArea, type ToolResult } from "./host";

export interface WidgetApp {
  app: App | null;
  isConnected: boolean;
  error: Error | null;
  /** The latest tool result the host sent, or null before the first one. */
  toolResult: ToolResult | null;
  /** The arguments the model called the tool with, when the host sends them. */
  toolArguments: Record<string, unknown> | null;
  hostContext: McpUiHostContext | undefined;
}

export function useWidgetApp(name: string, version = "1.0.0"): WidgetApp {
  const [toolResult, setToolResult] = useState<ToolResult | null>(null);
  const [toolArguments, setToolArguments] = useState<Record<string, unknown> | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version },
    capabilities: {},
    // Listeners go on before connect(): the host may send the tool result
    // straight after the handshake, and a late listener would miss it.
    onAppCreated: (created) => {
      created.addEventListener("toolinput", (input) => setToolArguments(input.arguments ?? {}));
      created.addEventListener("toolresult", (result) => setToolResult(result));
      // The App merges each partial update into its own context before it
      // calls listeners, so reading it back gives the whole, current context.
      created.addEventListener("hostcontextchanged", () => setHostContext(created.getHostContext()));
    },
  });

  // After the handshake, start from the context the host sent with it.
  useEffect(() => {
    if (app && isConnected) setHostContext(app.getHostContext());
  }, [app, isConnected]);

  // Theme (data-theme and color-scheme) and the host's CSS variables.
  useHostStyleVariables(app, hostContext);

  useEffect(() => {
    applySafeArea(hostContext?.safeAreaInsets);
  }, [hostContext?.safeAreaInsets]);

  return { app, isConnected, error, toolResult, toolArguments, hostContext };
}
