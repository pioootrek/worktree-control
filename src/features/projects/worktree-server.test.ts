import { describe, expect, it } from "vitest";

import { serverAddress } from "./worktree-server";

type Input = Parameters<typeof serverAddress>[0];
const server = (tlsMode: string | null) => ({ project: { port: 3000 }, configuration: tlsMode === null ? null : { tlsMode } }) as unknown as Input;

describe("serverAddress", () => {
  it("uses the server's own protocol and port, and nothing of the dashboard's address but the host", () => {
    expect(serverAddress(server("off"), "http://switcher.test/?pair=code#view")).toBe("http://switcher.test:3000/");
    expect(serverAddress(server("generated"), "http://switcher.test:4000")).toBe("https://switcher.test:3000/");
    expect(serverAddress(server("off"), "https://switcher.test")).toBe("http://switcher.test:3000/");
  });

  it("guesses no protocol while the configuration is unknown", () => {
    expect(serverAddress(server(null), "http://switcher.test")).toBeNull();
  });
});
