import { describe, expect, it } from "vitest";
import { isRetiredLinkFragment } from "./retired-link";

describe("isRetiredLinkFragment", () => {
  it.each(["#token=secret", "token=secret", "#token=", "#token=a%20b", "#view=tests&token=secret", "#token=one&token=two", "#%74oken=secret"])("finds the secret in %s", hash => {
    expect(isRetiredLinkFragment(hash)).toBe(true);
  });

  it.each(["", "#", "#overview", "#token", "#token-rotation", "#installation-token", "#token&section=2", "#section=token", "#access-token=1", "#%E0%A4%A", "#%=1"])("keeps %s", hash => {
    expect(isRetiredLinkFragment(hash)).toBe(false);
  });
});
