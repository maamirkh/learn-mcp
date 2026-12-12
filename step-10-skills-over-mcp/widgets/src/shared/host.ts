// Small, pure helpers every widget shares. No React and no host-specific APIs
// (no window.openai): only the standard MCP Apps types, so they are easy to test.
import type { McpUiHostContext, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";

/** A standard MCP tool result, as the host passes it to the widget. */
export type ToolResult = McpUiToolResultNotification["params"];

export type SafeAreaInsets = NonNullable<McpUiHostContext["safeAreaInsets"]>;

const NO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/** The first text block of a tool result, or null when there is none. */
export function toolResultText(result: ToolResult | null | undefined): string | null {
  for (const block of result?.content ?? []) {
    if (block.type === "text") return block.text;
  }
  return null;
}

/**
 * The host's safe-area insets as CSS custom properties, so a widget's CSS can
 * pad around a phone's notch or the chat composer with var(--safe-area-top).
 * Missing or negative values become 0.
 */
export function safeAreaVariables(insets: SafeAreaInsets | undefined): Record<string, string> {
  const value = { ...NO_INSETS, ...insets };
  const px = (n: number) => `${Number.isFinite(n) && n > 0 ? Math.round(n) : 0}px`;
  return {
    "--safe-area-top": px(value.top),
    "--safe-area-right": px(value.right),
    "--safe-area-bottom": px(value.bottom),
    "--safe-area-left": px(value.left),
  };
}

/** Writes the safe-area variables onto an element (the document root by default). */
export function applySafeArea(insets: SafeAreaInsets | undefined, root: HTMLElement = document.documentElement): void {
  for (const [name, value] of Object.entries(safeAreaVariables(insets))) {
    root.style.setProperty(name, value);
  }
}
