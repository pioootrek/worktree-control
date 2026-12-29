import { describe, expect, it } from "vitest";
import { parseBackupInput, RESTORE_CONFIRMATION } from "./backup-operations";
import { backupIdSchema, isMaintenanceBackupId } from "./backups";

const UUID = "3b241101-e2bb-4255-8caf-4136c566a962";
const maintenance = [`pre-migration-v28-${UUID}`, `pre-establishment-v12-${UUID}`, `pre-upgrade-v49-${UUID}`, `pre-project-id-repair-v49-${UUID}`, `pre-project-id-repair-v64-${UUID}`];

describe("the names of the backups in the catalogue", () => {
  it.each(maintenance)("takes %s as a maintenance backup", id => {
    expect(backupIdSchema.parse(id)).toBe(id);
    expect(isMaintenanceBackupId(id)).toBe(true);
  });

  it("takes an ordinary copy as a backup, but not as a maintenance one", () => {
    expect(backupIdSchema.parse(`backup-${UUID}`)).toBe(`backup-${UUID}`);
    expect(isMaintenanceBackupId(`backup-${UUID}`)).toBe(false);
  });

  it.each([
    `project-id-repair-v49-${UUID}`, `pre-project-id-v49-${UUID}`, `pre-project-id-repairs-v49-${UUID}`, `pre-project-id-repair-extra-v49-${UUID}`, `pre-repair-v49-${UUID}`,
    `Pre-project-id-repair-v49-${UUID}`, `pre-project-id-repair-${UUID}`, `pre-project-id-repair-v-${UUID}`, `pre-project-id-repair-v49-${UUID.slice(1)}`, `pre-project-id-repair-v49-${UUID}0`,
    `.pre-project-id-repair-v49-${UUID}.partial-abcdef`, ` pre-project-id-repair-v49-${UUID}`, `pre-project-id-repair-v49-${UUID}\n`, `../pre-project-id-repair-v49-${UUID}`, `pre-project-id-repair-v49-${UUID}/state.sqlite3`,
  ])("refuses the similar name %j", id => {
    expect(backupIdSchema.safeParse(id).success).toBe(false);
    expect(isMaintenanceBackupId(id)).toBe(false);
  });

  it("lets a repair backup be previewed, restored and sent like every other maintenance backup", () => {
    const backupId = `pre-project-id-repair-v49-${UUID}`;
    for (const [operation, input] of [
      ["backup.preview", { backupId }], ["backup.restore", { backupId, confirmation: RESTORE_CONFIRMATION }],
      ["backup.remote_reupload", { backupId }], ["backup.remote_retry", { backupId, generation: 1 }],
    ] as const) expect(parseBackupInput(operation, input), operation).toEqual(input);
  });
});
