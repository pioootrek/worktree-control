import { describe, expect, it } from "vitest";
import { boundedFindings, UpgradeError, type UpgradeErrorCode, type UpgradeNextStep } from "./upgrade-contract";

type RepairCode = Extract<UpgradeErrorCode, `project_ids_${string}`>;
/** Every code of the project ID repair, with a next step its coordinator can give; the type keeps the list complete. */
const REPAIR: Readonly<Record<RepairCode, UpgradeNextStep>> = {
  project_ids_mapping_invalid: "project-ids inspect", project_ids_plan_invalid: "project-ids inspect", project_ids_plan_changed: "project-ids inspect",
  project_ids_schedule_refused: "project-ids inspect", project_ids_links_refused: "project-ids inspect", project_ids_evidence_refused: "none",
  project_ids_imports_refused: "project-ids imports", project_ids_backup_failed: "project-ids apply", project_ids_rehearsal_failed: "project-ids inspect",
  project_ids_witness_unchanged: "project-ids apply", project_ids_outcome_uncertain: "auth fence resume",
};
const cases = Object.entries(REPAIR) as [RepairCode, UpgradeNextStep][];

describe("the errors of the offline project ID repair", () => {
  it.each(cases)("%s is fixed one-line text with its next step, and names no upgrade as the failed action", (code, nextStep) => {
    const error = new UpgradeError(code, nextStep);
    expect(error).toMatchObject({ name: "UpgradeError", code, nextStep, committed: false });
    expect(error.message.startsWith(`${code}: `)).toBe(true);
    expect(error.message.endsWith(` Next step: ${nextStep}.`)).toBe(true);
    expect(error.message).toMatch(/^[ -~]+$/);
    expect(error.message).not.toMatch(/undefined|The upgrade|pre-upgrade|transaction committed\./);
  });

  it.each(cases.filter(([code]) => code !== "project_ids_outcome_uncertain"))("%s says what this command left unchanged", (code, nextStep) => {
    expect(new UpgradeError(code, nextStep).message).toMatch(/changed no project ID|nothing was changed|are unchanged/);
  });

  it("does not present an uncertain outcome as a refusal, and says when the commit is proven", () => {
    const open = new UpgradeError("project_ids_outcome_uncertain", "auth fence resume", false, "fenced"), proven = new UpgradeError("project_ids_outcome_uncertain", "auth fence resume", true, "fenced");
    for (const { message } of [open, proven]) {
      expect(message).toContain("while that is auth fence resume, do not run project-ids apply.");
      expect(message).not.toMatch(/changed no project ID|nothing was changed|unchanged/);
    }
    expect(open.message).toContain("The details say what is proven"); expect(open.message).not.toContain("committed");
    expect(proven.message).toContain(" The repair transaction committed. Next step: auth fence resume.");
    // A confirmed witness over a proven commit is confirmed by the same command, which the text allows.
    expect(new UpgradeError("project_ids_outcome_uncertain", "project-ids apply", true, "upgrade_needed").message).toMatch(/The repair transaction committed\. Next step: project-ids apply\.$/);
    // The upgrade keeps its own words.
    expect(new UpgradeError("upgrade_outcome_uncertain", "auth fence resume", true).message).toContain(" The schema transaction committed. Next step: auth fence resume.");
  });

  it("keeps findings and the cause of a failed backup out of the message", () => {
    const cause = new Error("ENOSPC: /fixture/secret"), details = boundedFindings([{ table: "knowledge_projects.id", id: "stored\u001bsecret", problem: "target_in_use" }], 1);
    const error = new UpgradeError("project_ids_backup_failed", "project-ids apply", false, undefined, details, { category: "capacity", cause });
    expect(error.backupCategory).toBe("capacity");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(new UpgradeError("project_ids_backup_failed", "project-ids apply").message);
    expect(JSON.stringify(error)).not.toMatch(/ENOSPC|fixture/);
    expect(error.details!.findings[0]!.id).toBe("stored\\u{1b}secret");
  });
});

describe("the refusal of project IDs outside the contract grammar", () => {
  it("names the repair commands and no longer says that there is none", () => {
    const { message } = new UpgradeError("upgrade_project_ids_invalid", "project-ids inspect", false, "upgrade_needed");
    for (const command of ["project-ids inspect --mapping FILE", "project-ids apply", "upgrade inspect"]) expect(message).toContain(command);
    expect(message).toContain("The upgrade never renames or drops a project.");
    expect(message).not.toMatch(/no command/);
  });
});
