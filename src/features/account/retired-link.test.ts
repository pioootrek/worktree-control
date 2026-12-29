import { describe, expect, it } from "vitest";
import { withoutRetiredLink } from "./retired-link";

const PAGE = "https://control.example/?view=tests&keep=a%20b";

describe("withoutRetiredLink", () => {
  it.each([
    ["#token=secret", ""],
    ["#token=", ""],
    ["#token=a%20b", ""],
    ["#token=a=b", ""],
    ["#token=%E0%A4%A", ""],
    ["#%74oken=secret", ""],
    ["#%74%6F%6b%65%6E=secret", ""],
    ["#token=one&token=two", ""],
    ["#view=tests&token=secret", "#view=tests"],
    ["#token=secret&view=tests", "#view=tests"],
    ["#overview&token=secret", "#overview"],
    ["#token&token=secret", "#token"],
    ["#a=%2f+%20&token=one&&%74oken=two&token=&access-token=1&b", "#a=%2f+%20&&access-token=1&b"],
  ])("takes the secrets alone out of %s", (fragment, kept) => {
    expect(withoutRetiredLink(PAGE + fragment)).toBe(PAGE + kept);
  });

  it.each(["", "#", "#overview", "#token", "#token-rotation", "#installation-token", "#token&section=2", "#section=token", "#access-token=1", "#%E0%A4%A", "#%=1"])("has nothing to take out of \"%s\"", fragment => {
    expect(withoutRetiredLink(PAGE + fragment)).toBeNull();
  });

  it("does not take a query for a link", () => {
    expect(withoutRetiredLink("https://control.example/?token=kept")).toBeNull();
    expect(withoutRetiredLink("https://control.example/?token=kept#token=secret")).toBe("https://control.example/?token=kept");
  });

  it("stays on the same host when the path begins with two slashes", () => {
    const address = withoutRetiredLink("https://control.example//other.example/path?keep=1#token=secret&section=2");
    expect(address).toBe("https://control.example//other.example/path?keep=1#section=2");
    expect(new URL(address!, "https://control.example//other.example/path").origin).toBe("https://control.example");
  });
});
