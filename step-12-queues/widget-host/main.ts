// A local MCP Apps host for looking at the widgets on their own, before any
// real client (book field guide F1). Dev only: it is served by Vite from this
// folder and is never part of the Worker or the generated bundles module.
//
// It loads a built bundle from dist/widgets into a sandboxed iframe (scripts
// only, no same-origin, as a real host does), connects to it with the
// standard ext-apps AppBridge over postMessage, sends a sample tool input and
// result, answers the widget's own tool calls from fixtures, and logs every
// message in both directions.
import { AppBridge, PostMessageTransport, type McpUiHostContext, type McpUiStyles } from "@modelcontextprotocol/ext-apps/app-bridge";
import ORDER_FORM_HTML from "../dist/widgets/order-form.html?raw";
import ORDERS_TABLE_HTML from "../dist/widgets/orders-table.html?raw";
import SALES_CHART_HTML from "../dist/widgets/sales-chart.html?raw";
import { ALL_WIDGETS, type CallMode, type WidgetFixtures } from "./fixtures";

const BUNDLES: Record<WidgetFixtures["widget"], string> = {
  "orders-table": ORDERS_TABLE_HTML,
  "sales-chart": SALES_CHART_HTML,
  "order-form": ORDER_FORM_HTML,
};

// A small set of host style variables, as a host might send them. "none"
// sends no variables at all, to check the widgets' own fallbacks.
const VARIABLES: Record<"light" | "dark", Partial<Record<string, string>>> = {
  light: {
    "--color-background-primary": "#ffffff",
    "--color-background-secondary": "#f4f4f2",
    "--color-text-primary": "#1f1e1d",
    "--color-text-secondary": "#5e5d59",
    "--color-text-danger": "#b42318",
    "--color-text-info": "#2c5ea8",
    "--color-border-primary": "#d9d8d3",
    "--font-sans": "system-ui, sans-serif",
  },
  dark: {
    "--color-background-primary": "#262624",
    "--color-background-secondary": "#30302e",
    "--color-text-primary": "#f5f4ef",
    "--color-text-secondary": "#b7b5a9",
    "--color-text-danger": "#ff8a80",
    "--color-text-info": "#8ab4f8",
    "--color-border-primary": "#4a4945",
    "--font-sans": "system-ui, sans-serif",
  },
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const widgetSelect = $<HTMLSelectElement>("widget");
const fixtureSelect = $<HTMLSelectElement>("fixture");
const callsSelect = $<HTMLSelectElement>("calls");
const themeSelect = $<HTMLSelectElement>("theme");
const varsCheckbox = $<HTMLInputElement>("vars");
const frameBox = $<HTMLDivElement>("frame");
const logBox = $<HTMLOListElement>("log");

let bridge: AppBridge | null = null;
let iframe: HTMLIFrameElement | null = null;

function log(direction: "host → widget" | "widget → host" | "note", data: unknown) {
  const li = document.createElement("li");
  li.className = direction === "note" ? "note" : direction === "host → widget" ? "out" : "in";
  const head = document.createElement("strong");
  head.textContent = `${new Date().toISOString().slice(11, 23)} ${direction} `;
  const body = document.createElement("code");
  body.textContent = typeof data === "string" ? data : JSON.stringify(data);
  li.append(head, body);
  logBox.prepend(li);
  // Also on the console, so a headless browser run can read it.
  console.log(`[widget-host] ${direction} ${body.textContent}`);
}

const currentWidget = () => ALL_WIDGETS.find((w) => w.widget === widgetSelect.value)!;
const currentFixture = () => currentWidget().fixtures.find((f) => f.id === fixtureSelect.value)!;
const theme = () => (themeSelect.value === "dark" ? "dark" : "light");

function hostContext(): McpUiHostContext {
  const t = theme();
  return {
    theme: t,
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "web",
    locale: "en-US",
    ...(varsCheckbox.checked ? { styles: { variables: VARIABLES[t] as McpUiStyles } } : {}),
  };
}

function fillFixtures() {
  const w = currentWidget();
  fixtureSelect.replaceChildren(
    ...w.fixtures.map((f) => {
      const o = document.createElement("option");
      o.value = f.id;
      o.textContent = f.label;
      return o;
    }),
  );
  callsSelect.value = w.fixtures[0]!.calls;
}

async function mount() {
  await bridge?.close().catch(() => {});
  iframe?.remove();
  document.documentElement.dataset.theme = theme();

  const w = currentWidget();
  const fixture = currentFixture();
  log("note", `mount ${w.widget} / ${fixture.id} (calls: ${callsSelect.value}, theme: ${theme()}, host variables: ${varsCheckbox.checked})`);

  iframe = document.createElement("iframe");
  iframe.title = w.title;
  // Scripts only: no same-origin, no forms, no popups, as strict as a real host.
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.srcdoc = BUNDLES[w.widget];
  frameBox.append(iframe);
  const win = iframe.contentWindow!;

  bridge = new AppBridge(
    null,
    { name: "stockroom-widget-host", version: "0.0.0" },
    { serverTools: {}, updateModelContext: { text: {} }, logging: {} },
    { hostContext: hostContext() },
  );

  bridge.oncalltool = async (params) => {
    const mode = callsSelect.value as CallMode;
    if (params.name !== w.callbackTool) throw new Error(`The test host has no fixture for ${params.name}.`);
    if (mode === "reject") throw new Error("Simulated network failure.");
    // A short delay, so "submitting" and "loading" states are visible.
    await new Promise((r) => setTimeout(r, 600));
    return mode === "isError" ? w.callResults.isError : w.callResults.success(params.arguments ?? {});
  };
  bridge.onupdatemodelcontext = async () => ({});
  bridge.addEventListener("sizechange", ({ height }) => {
    if (iframe && typeof height === "number") iframe.style.height = `${Math.ceil(height)}px`;
  });
  bridge.addEventListener("initialized", () => {
    void bridge!.sendToolInput({ arguments: fixture.toolInput });
    void bridge!.sendToolResult(fixture.result);
  });

  const transport = new PostMessageTransport(win, win);
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    log("host → widget", message);
    return send(message, options);
  };
  await bridge.connect(transport);
}

// Messages from the widget, logged before the bridge handles them.
window.addEventListener("message", (e) => {
  if (iframe && e.source === iframe.contentWindow) log("widget → host", e.data);
});

widgetSelect.replaceChildren(
  ...ALL_WIDGETS.map((w) => {
    const o = document.createElement("option");
    o.value = w.widget;
    o.textContent = w.title;
    return o;
  }),
);
fillFixtures();

widgetSelect.addEventListener("change", () => {
  fillFixtures();
  void mount();
});
fixtureSelect.addEventListener("change", () => {
  callsSelect.value = currentFixture().calls;
  void mount();
});
callsSelect.addEventListener("change", () => log("note", `widget tool calls now answer: ${callsSelect.value}`));
// Theme and variables change live, as a host does, without reloading the widget.
for (const el of [themeSelect, varsCheckbox]) {
  el.addEventListener("change", () => {
    document.documentElement.dataset.theme = theme();
    bridge?.setHostContext(hostContext());
  });
}
$<HTMLButtonElement>("reload").addEventListener("click", () => void mount());
$<HTMLButtonElement>("resend").addEventListener("click", () => {
  // A second tool result, as when the model calls the tool again.
  void bridge?.sendToolResult(currentFixture().result);
});
$<HTMLButtonElement>("clear").addEventListener("click", () => logBox.replaceChildren());

// Deep links for quick checks: ?widget=order-form&fixture=member&theme=dark
// Unknown names are ignored, so a typo still shows the first widget.
const params = new URLSearchParams(location.search);
const wanted = ALL_WIDGETS.find((w) => w.widget === params.get("widget"));
if (wanted) {
  widgetSelect.value = wanted.widget;
  fillFixtures();
}
if (currentWidget().fixtures.some((f) => f.id === params.get("fixture"))) fixtureSelect.value = params.get("fixture")!;
if (["success", "isError", "reject"].includes(params.get("calls") ?? "")) callsSelect.value = params.get("calls")!;
else callsSelect.value = currentFixture().calls;
if (params.get("theme")) themeSelect.value = params.get("theme")!;
if (params.get("vars") === "0") varsCheckbox.checked = false;
void mount();
