// The shared host helpers every widget uses.
import { describe, expect, it } from "vitest";
import { applySafeArea, safeAreaVariables, toolResultText } from "../src/shared/host";

describe("toolResultText", () => {
  it("returns the first text block, or null when there is none", () => {
    expect(toolResultText({ content: [{ type: "text", text: "hi" }] })).toBe("hi");
    expect(toolResultText({ content: [] })).toBeNull();
    expect(toolResultText(null)).toBeNull();
  });
});

describe("safe-area insets", () => {
  it("become pixel CSS variables, with missing or bad values as 0", () => {
    expect(safeAreaVariables({ top: 44, right: 0, bottom: 34.4, left: -5 })).toEqual({
      "--safe-area-top": "44px",
      "--safe-area-right": "0px",
      "--safe-area-bottom": "34px",
      "--safe-area-left": "0px",
    });
    expect(safeAreaVariables(undefined)["--safe-area-top"]).toBe("0px");
  });

  it("are written onto the document root", () => {
    applySafeArea({ top: 20, right: 0, bottom: 10, left: 0 });
    expect(document.documentElement.style.getPropertyValue("--safe-area-top")).toBe("20px");
    expect(document.documentElement.style.getPropertyValue("--safe-area-bottom")).toBe("10px");
  });
});
