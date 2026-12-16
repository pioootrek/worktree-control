import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyFenceWitness } from "./security-fence-classification";
import { envelope } from "./security-fence-record";

// Independent wire fixtures. The checksum covers the schema's field order.
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const wire = (payload: unknown) => Buffer.from(JSON.stringify({ payload, sha256: sha(payload) }));
const receipt = "4ad05c93-2d12-4aa3-993d-a896fc36173c";
const at = "2026-12-16T00:00:00.000Z";
const original = {
  format: 1, binding: "1".repeat(64), installation: "2".repeat(64), epoch: "3".repeat(64),
  state: "confirmed", file: { device: 12, inode: 34 }, policy: { mode: "token", generation: 1 },
  owner: null, restore: null, receipt: null, recoveredAt: null,
} as const;
const upgraded = {
  ...original, format: 2, receipt, recoveredAt: at,
  upgrade: { receipt: "5ad05c93-2d12-4aa3-993d-a896fc36173c", plan: "a".repeat(64), at },
} as const;
const nextEpoch = "4".repeat(64);
const nonce = "5".repeat(64);
const policy = { mode: "better-auth", generation: 2 } as const;
const owner = "new-owner";
const after = { ...upgraded, epoch: nextEpoch, policy, owner };
const announced = { format: 3, purpose: "ordinary", state: "announced", base: upgraded, nextEpoch, nonce };
const prepared = {
  ...announced, state: "prepared", policy, owner,
  digest: sha(["worktree-control/security-fence/ordinary/v3", upgraded, nextEpoch, nonce, policy, owner]),
};
const refused = (reason: string) => ({ kind: "refused", reason });

describe("ordinary fence witness classification (unmounted)", () => {
  it.each([original, upgraded, after])("recognizes confirmed format $format and refuses pending or rolled-back images", record => {
    expect(classifyFenceWitness(wire(record), record)).toEqual({ kind: "current" });
    expect(classifyFenceWitness(wire({ ...record, state: "pending" }), record)).toEqual(refused("pending"));
    expect(classifyFenceWitness(wire(record), { ...record, epoch: "f".repeat(64) })).toEqual(refused("epoch"));
    expect(classifyFenceWitness(wire(record), { ...record, owner: "other" })).toEqual(refused("owner"));
  });

  it("keeps the active historical reader closed to both new phases", () => {
    for (const payload of [announced, prepared]) {
      expect(() => envelope.parse(JSON.parse(wire(payload).toString()))).toThrow();
    }
  });

  it("never infers commit from announcement or rollback from the old epoch", () => {
    for (const image of [original, after, { ...after, epoch: "0".repeat(64) }]) {
      expect(classifyFenceWitness(wire(announced), image)).toEqual(refused("unprepared"));
    }
    expect(classifyFenceWitness(wire(prepared), original)).toEqual(refused("old_epoch"));
    expect(classifyFenceWitness(wire(after), original)).toEqual(refused("epoch"));
    expect(classifyFenceWitness(wire({ ...prepared, nextEpoch: original.epoch }), after)).toEqual(refused("reused_epoch"));
  });

  it("recognizes the exact prepared post-state repeatedly without altering the input", () => {
    const bytes = wire(prepared);
    for (let i = 0; i < 2; i++) {
      expect(classifyFenceWitness(bytes, Object.freeze(after))).toEqual({ kind: "prepared_candidate" });
    }
    expect(bytes).toEqual(wire(prepared));
  });

  it.each([
    ["binding", { binding: "a".repeat(64) }],
    ["file", { file: { ...original.file, device: 27 } }],
    ["file", { file: { ...original.file, inode: 33 } }],
    ["installation", { installation: "f".repeat(64) }],
    ["restore", { restore: receipt }],
    ["epoch", { epoch: "b".repeat(64) }],
    ["policy", { policy: { ...policy, generation: 1 } }],
    ["policy", { policy: { ...policy, mode: "token" } }],
    ["owner", { owner: null }],
  ] as const)("refuses a different %s after preparation", (reason, change) => {
    expect(classifyFenceWitness(wire(prepared), { ...after, ...change })).toEqual(refused(reason));
  });

  it("binds the base, upgrade, nonce, next epoch and final policy and owner independently of the envelope", () => {
    for (const change of [
      { base: { ...upgraded, epoch: "e".repeat(64) } },
      { base: { ...upgraded, upgrade: { ...upgraded.upgrade, plan: "e".repeat(64) } } },
      { nonce: "e".repeat(64) }, { nextEpoch: "e".repeat(64) }, { owner: null }, { policy: original.policy },
    ]) {
      expect(classifyFenceWitness(wire({ ...prepared, ...change }), after)).toEqual(refused("digest"));
    }
  });

  it("rejects pending maintenance and upgrade evidence even inside an ordinary preparation", () => {
    for (const base of [original, upgraded]) {
      const pending = { ...base, receipt, state: "pending" };
      expect(classifyFenceWitness(wire({ ...prepared, base: pending }), after)).toEqual(refused("unconfirmed_base"));
    }
  });

  it("rejects wrong purposes, unknown fields, mixed phases and unsupported formats", () => {
    for (const change of [
      ...["maintenance", "upgrade", "restore", "quarantine"].map(purpose => ({ purpose })),
      { format: 4 }, { extra: 1 }, { state: "announced" }, { state: "confirmed" }, { digest: undefined },
      { nonce: "short" }, { policy: { ...policy, extra: 1 } }, { base: { ...upgraded, upgrade: undefined } },
    ]) {
      expect(classifyFenceWitness(wire({ ...prepared, ...change }), after)).toEqual(refused("malformed"));
    }
  });

  it("bounds and strictly decodes bytes before returning a classification", () => {
    const valid = wire(prepared).toString();
    expect(classifyFenceWitness(null, after)).toEqual(refused("missing"));
    expect(classifyFenceWitness(Buffer.from(valid.padEnd(4096)), after)).toEqual({ kind: "prepared_candidate" });
    expect(classifyFenceWitness(Buffer.from(valid.padEnd(4097)), after)).toEqual(refused("oversized"));
    expect(classifyFenceWitness(Buffer.from(valid.replace(nonce, "e".repeat(64))), after)).toEqual(refused("checksum"));
    for (const bytes of [
      Buffer.from([0xff]), Buffer.from("{"), Buffer.from(valid.replace('"format":3', '"format":3,"for\\u006dat":3')),
      Buffer.from(valid.replace('{"payload"', '{"extra":0,"payload"')),
    ]) {
      expect(classifyFenceWitness(bytes, after)).toEqual(refused("malformed"));
    }
  });
});
