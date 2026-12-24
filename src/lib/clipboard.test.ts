import { afterEach, describe, expect, it, vi } from "vitest";

import { writeClipboard } from "./clipboard";

describe("writeClipboard", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("writes the exact text", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await expect(writeClipboard(" /repo/a b\n")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(" /repo/a b\n");
  });

  it("reports a page without a clipboard, as on plain HTTP", async () => {
    vi.stubGlobal("navigator", {});
    await expect(writeClipboard("main")).resolves.toBe(false);
  });

  it("reports a refused write", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => { throw new Error("NotAllowedError"); }) } });
    await expect(writeClipboard("main")).resolves.toBe(false);
  });
});
