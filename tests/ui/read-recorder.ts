import { expect, type Page } from "@playwright/test";

import { quiet } from "./event-fixture";

const OPERATIONS = "/api/operations/";

/** The reads the page sends, each as its operation and the registration or project it names. */
export function recordReads(page: Page) {
  let reads: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith(OPERATIONS)) return;
    const operation = pathname.slice(OPERATIONS.length);
    // The tab's binding, the stream itself and the lines of the log view are not reads of the hook.
    if (/^(coordination|events|runtime_logs)\./.test(operation)) return;
    const { registrationId, projectId } = (request.postDataJSON() ?? {}) as { registrationId?: string; projectId?: string };
    reads.push([operation, registrationId ?? projectId].filter(Boolean).join(" "));
  });
  return {
    /** The page sends exactly these reads, in any order, and then none; the next call starts from here. */
    async expect(expected: readonly string[]) {
      const sorted = [...expected].sort();
      await expect.poll(() => [...reads].sort()).toEqual(sorted);
      await quiet(page);
      expect([...reads].sort()).toEqual(sorted);
      reads = [];
    },
    sent: (): readonly string[] => reads,
    forget: () => { reads = []; },
  };
}
