import { describe, expect, it } from "vitest";
import {
  canonicalJson, describeUpgradeActs, normaliseUpgradeDecisions, parseUpgradePlan, structuralSteps, UPGRADE_ACT_DOMAINS, upgradeDomains, upgradePlanHash, type UpgradePlan,
} from "./upgrade-plan";
import { RECORD_IMPORT_ORIGINS, REPAIR_ORIGIN_ACT_DOMAIN } from "./project-id-repair-upgrade-acts";

/** The place of the import-origin domain in the plan: its registration, its strict schemas and its lines. No database. */
const DOMAINS = [REPAIR_ORIGIN_ACT_DOMAIN] as unknown as typeof UPGRADE_ACT_DOMAINS;
const PAYLOAD = { receipt: "0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03", digest: "d".repeat(64), mappings: 2, sources: 3 };
const REVIEW = { repair: "verified", mappings: 2, sources: 3 };
const plan = (change: Partial<UpgradePlan> = {}): UpgradePlan => ({ kind: "worktree-control/upgrade-plan", format: 2, binding: "a".repeat(64), installation: "b".repeat(64), base: "c".repeat(64),
  source: 49, target: 64, steps: structuralSteps(49, 64), decisions: { importOrigins: {} }, acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: PAYLOAD }], review: { importOrigins: REVIEW }, ...change });

describe("the import-origin domain in the upgrade plan", () => {
  it("is registered last and only from target 64, so every lower target keeps its domains", () => {
    expect(UPGRADE_ACT_DOMAINS.at(-1)).toBe(REPAIR_ORIGIN_ACT_DOMAIN);
    expect(UPGRADE_ACT_DOMAINS.filter(domain => domain.name === "importOrigins")).toHaveLength(1);
    for (const target of [50, 56, 63]) expect(upgradeDomains(target).map(domain => domain.name), String(target)).not.toContain("importOrigins");
    expect(upgradeDomains(64)).toEqual([...UPGRADE_ACT_DOMAINS]);
  });

  it("takes no decision", () => {
    expect(REPAIR_ORIGIN_ACT_DOMAIN.decisionKeys).toEqual([]);
    expect(normaliseUpgradeDecisions(undefined, 64)).toMatchObject({ importOrigins: {} });
    expect(normaliseUpgradeDecisions({}, 64, DOMAINS)).toEqual({ importOrigins: {} });
    expect(() => normaliseUpgradeDecisions({ importOrigins: {} }, 64)).toThrowError(expect.objectContaining({ code: "upgrade_decisions_invalid" }));
    expect(() => REPAIR_ORIGIN_ACT_DOMAIN.normalise({ from: "old project" })).toThrowError(expect.objectContaining({ code: "upgrade_decisions_invalid" }));
  });

  it("accepts the act and the review in their one shape, both under the plan's hash", () => {
    for (const value of [plan(), plan({ source: 64, steps: [] }), plan({ acts: [], review: { importOrigins: { repair: "absent" } } })]) {
      expect(canonicalJson(parseUpgradePlan(value, DOMAINS))).toBe(canonicalJson(value));
    }
    const hash = upgradePlanHash(plan());
    for (const change of [{ acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, digest: "e".repeat(64) } }] }, { review: { importOrigins: { ...REVIEW, sources: 4 } } }]) {
      expect(upgradePlanHash(parseUpgradePlan(plan(change), DOMAINS))).not.toBe(hash);
    }
  });

  it.each<[string, Partial<UpgradePlan>]>([
    ["a project ID in the act", { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, from: "old project" } }] }],
    ["a project ID in the review", { review: { importOrigins: { ...REVIEW, projects: ["old project"] } } }],
    ["a digest that is none", { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, digest: "old project" } }] }],
    ["a receipt that is no UUID", { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, receipt: "old project" } }] }],
    ["an act for no project", { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, mappings: 0 } }] }],
    ["counts beyond the evidence's bounds", { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...PAYLOAD, sources: 100_001 } }] }],
    ["counts beside an absent repair", { review: { importOrigins: { ...REVIEW, repair: "absent" } } }],
    ["a decision", { decisions: { importOrigins: { accept: true } } }],
    ["no review of the domain", { review: {} }],
    ["no decisions of the domain", { decisions: {} }],
    ["the domain below its target", { target: 63, steps: structuralSteps(49, 63) }],
  ])("refuses %s", (_name, change) => {
    expect(() => parseUpgradePlan(plan(change), DOMAINS)).toThrowError(expect.objectContaining({ code: "upgrade_plan_invalid" }));
  });

  it("describes the counts only, and says nothing without a repair", () => {
    expect(describeUpgradeActs(plan(), DOMAINS)).toEqual([
      "Record the import origins of 3 Hub source(s) of the 2 project(s) whose ID was repaired offline. Imported records keep their IDs, and origins already recorded stay as they are.",
      "Those sources take no new import into these projects.",
    ]);
    expect(describeUpgradeActs(plan({ review: { importOrigins: { ...REVIEW, sources: 0 } } }), DOMAINS)).toEqual([
      "No import origin is needed for the 2 project(s) whose ID was repaired offline: none of them had a Hub source."]);
    expect(describeUpgradeActs(plan({ acts: [], review: { importOrigins: { repair: "absent" } } }), DOMAINS)).toEqual([]);
  });
});
