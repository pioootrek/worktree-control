import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n/provider";

import { DiffView, FieldDiffView } from "./diff-view";

const render = (view: ReactElement) => renderToStaticMarkup(createElement(I18nProvider, null, createElement(TooltipProvider, null, view)));

describe("DiffView", () => {
  it("tells a change by sign and words, not only by colour", () => {
    const markup = render(createElement(DiffView, { label: "Port", before: "port 3000", after: "port 3001" }));
    expect(markup).toContain("Added: 1, removed: 1");
    expect(markup).toContain("Changed from:");
    expect(markup).toMatch(/<del [^>]*>3000<\/del>/);
    expect(markup).toMatch(/<ins [^>]*>3001<\/ins>/);
  });

  it("folds the unchanged lines away from a difference", () => {
    const common = Array.from({ length: 20 }, (_, index) => `line-${index}.`).join("\n");
    const markup = render(createElement(DiffView, { label: "File", before: `${common}\nold`, after: `${common}\nnew` }));
    expect(markup).toContain("Show unchanged lines (17)");
    expect(markup).not.toContain("line-16.");
    expect(markup).toContain("line-17.");
  });

  it("tells equal texts from texts with other line endings", () => {
    expect(render(createElement(DiffView, { label: "File", before: "a", after: "a" }))).toContain("No differences.");
    expect(render(createElement(DiffView, { label: "File", before: "a\r\n", after: "a\n" }))).toContain("Only line endings differ.");
  });
});

describe("FieldDiffView", () => {
  it("tells that a secret changed without its value", () => {
    const markup = render(createElement(FieldDiffView, {
      label: "Environment", before: { TOKEN: "old-secret", HOST: "a" }, after: { TOKEN: "new-secret", HOST: "" }, masked: ["TOKEN"],
    }));
    expect(markup).toContain("Hidden value changed");
    expect(markup).toContain("(hidden)");
    expect(markup).toContain("(empty)");
    expect(markup).not.toContain("secret");
  });

  it("puts a hidden value only on the side that has it", () => {
    const side = (before: Record<string, string>, after: Record<string, string>) => {
      const markup = render(createElement(FieldDiffView, { label: "Environment", before, after, masked: ["TOKEN"] }));
      return [markup.indexOf('class="hidden bg-muted/50 '), markup.indexOf("Hidden value")].map(at => at >= 0 ? at : null);
    };
    const [emptyBefore, added] = side({}, { TOKEN: "a" });
    expect(emptyBefore).toBeLessThan(added!);
    const [emptyAfter, removed] = side({ TOKEN: "a" }, {});
    expect(emptyAfter).toBeGreaterThan(removed!);
  });
});
