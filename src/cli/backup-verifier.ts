import { z } from "zod";
import { backupCheckUnfinished, verifyBackupSnapshot } from "../server/infrastructure/sqlite/backup-verification";

// This child has no controller store, singleton ownership or transport listener.
// Its only SQLite connection belongs to a disposable verification clone.
process.once("message", value => {
  try {
    const input = z.object({ source: z.string(), scratch: z.string(), temporary: z.string(), maxBytes: z.number().int().positive() }).strict().parse(value);
    const manifest = verifyBackupSnapshot(input.source, input.scratch, input.temporary, input.maxBytes);
    process.send?.({ manifest }, () => process.disconnect?.());
  } catch (error) {
    process.exitCode = 1;
    // The parent gets a verdict on the copy, never the failure, which names files of the host.
    if (backupCheckUnfinished(error)) process.disconnect?.(); else process.send?.({ invalid: true }, () => process.disconnect?.());
  }
});
process.once("disconnect", () => { /* The child exits when no verification is active. */ });
