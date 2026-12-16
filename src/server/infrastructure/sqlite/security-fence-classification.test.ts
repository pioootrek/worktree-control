import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifyFenceWitness, type FenceObservation } from "./security-fence-classification";
import { envelope } from "./security-fence-record";

// Independent wire fixtures. The checksum covers the schema's field order.
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const wire = (payload: unknown) => Buffer.from(JSON.stringify({ payload, sha256: sha(payload) }));
const without = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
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
// Recomputes the tuple digest, so each change below is the only difference.
const prepare = (change: Record<string, unknown> = {}) => {
  const fields: Record<string, unknown> = { ...announced, state: "prepared", policy, owner, ...change };
  const { base, nextEpoch: next, nonce: once, policy: final, owner: finalOwner } = fields;
  return { ...fields, digest: sha(["worktree-control/security-fence/ordinary/v3", base, next, once, final, finalOwner]) };
};
const prepared = prepare();

type Facts = Omit<FenceObservation, "pendingOperation">;
const observe = (record: Facts, pendingOperation: FenceObservation["pendingOperation"] = "none"): FenceObservation => ({
  binding: record.binding, file: record.file, installation: record.installation, epoch: record.epoch,
  policy: record.policy, owner: record.owner, restore: record.restore, pendingOperation,
});
const refused = (reason: string) => ({ kind: "refused", reason });
const candidate = { kind: "prepared_candidate" };

describe("ordinary fence witness classification (unmounted)", () => {
  it.each([original, upgraded, after])("recognizes confirmed format $format and refuses pending or rolled-back images", record => {
    expect(classifyFenceWitness(wire(record), observe(record))).toEqual({ kind: "current" });
    expect(classifyFenceWitness(wire({ ...record, state: "pending" }), observe(record))).toEqual(refused("pending"));
    expect(classifyFenceWitness(wire(record), observe({ ...record, epoch: "f".repeat(64) }))).toEqual(refused("epoch"));
    expect(classifyFenceWitness(wire(record), observe({ ...record, owner: "other" }))).toEqual(refused("owner"));
  });

  it("keeps the active historical reader unchanged and closed to both new phases", () => {
    for (const payload of [original, upgraded]) {
      expect(envelope.parse(JSON.parse(wire(payload).toString()))).toEqual({ payload, sha256: sha(payload) });
    }
    for (const payload of [announced, prepared]) {
      expect(() => envelope.parse(JSON.parse(wire(payload).toString()))).toThrow();
    }
  });

  it("never infers commit from announcement or rollback from the old epoch", () => {
    for (const image of [original, after, { ...after, epoch: "0".repeat(64) }]) {
      expect(classifyFenceWitness(wire(announced), observe(image))).toEqual(refused("unprepared"));
    }
    expect(classifyFenceWitness(wire(prepared), observe(original))).toEqual(refused("old_epoch"));
    expect(classifyFenceWitness(wire(after), observe(original))).toEqual(refused("epoch"));
    expect(classifyFenceWitness(wire(prepare({ nextEpoch: original.epoch })), observe(after))).toEqual(refused("reused_epoch"));
  });

  it("recognizes the exact prepared post-state repeatedly without altering the input", () => {
    const bytes = wire(prepared);
    const observed = Object.freeze(observe(after));
    for (let i = 0; i < 2; i++) {
      expect(classifyFenceWitness(bytes, observed)).toEqual(candidate);
    }
    expect(bytes).toEqual(wire(prepared));
    expect(observed).toEqual(observe(after));
  });

  it("recognizes a prepared post-state over a format 1 base and with unchanged policy and owner", () => {
    const fromV1 = { ...original, epoch: nextEpoch };
    expect(classifyFenceWitness(wire(prepare({ base: original })), observe({ ...fromV1, policy, owner }))).toEqual(candidate);
    expect(classifyFenceWitness(wire(prepare({ base: original, policy: original.policy, owner: original.owner })), observe(fromV1)))
      .toEqual(candidate);
    const unchanged = prepare({ policy: upgraded.policy, owner: upgraded.owner });
    expect(classifyFenceWitness(wire(unchanged), observe({ ...upgraded, epoch: nextEpoch }))).toEqual(candidate);
    expect(classifyFenceWitness(wire(unchanged), observe(after))).toEqual(refused("policy"));
    expect(classifyFenceWitness(wire(unchanged), observe({ ...upgraded, epoch: nextEpoch, owner }))).toEqual(refused("owner"));
    expect(classifyFenceWitness(wire(prepare({ base: original })), observe(fromV1))).toEqual(refused("policy"));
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
    expect(classifyFenceWitness(wire(prepared), observe({ ...after, ...change }))).toEqual(refused(reason));
  });

  it("binds the base, upgrade, nonce, next epoch and final policy and owner independently of the envelope", () => {
    for (const change of [
      { base: { ...upgraded, epoch: "e".repeat(64) } },
      { base: { ...upgraded, upgrade: { ...upgraded.upgrade, plan: "e".repeat(64) } } },
      { nonce: "e".repeat(64) }, { nextEpoch: "e".repeat(64) }, { owner: null }, { policy: original.policy },
    ]) {
      expect(classifyFenceWitness(wire({ ...prepared, ...change }), observe(after))).toEqual(refused("digest"));
    }
  });

  it("rejects pending maintenance and upgrade evidence even inside an ordinary transaction", () => {
    for (const base of [original, upgraded]) {
      const pending = { ...base, receipt, state: "pending" };
      expect(classifyFenceWitness(wire(prepare({ base: pending })), observe(after))).toEqual(refused("unconfirmed_base"));
      expect(classifyFenceWitness(wire({ ...announced, base: pending }), observe(after))).toEqual(refused("unconfirmed_base"));
    }
  });

  it("lets an independently observed pending operation outrank a valid ordinary witness", () => {
    for (const operation of ["maintenance", "upgrade", "restore"] as const) {
      const reason = refused(`${operation}_pending`);
      expect(classifyFenceWitness(wire(prepared), observe(after, operation))).toEqual(reason);
      expect(classifyFenceWitness(wire(after), observe(after, operation))).toEqual(reason);
      expect(classifyFenceWitness(null, observe(after, operation))).toEqual(reason);
    }
    expect(classifyFenceWitness(wire(prepared), observe(after, "none"))).toEqual(candidate);
  });

  it("refuses an observation outside its closed shape and values", () => {
    const valid = observe(after) as Record<string, unknown>;
    for (const observation of [
      ...["ordinary", "quarantine", "", "None", null].map(pendingOperation => ({ ...valid, pendingOperation })),
      ...Object.keys(valid).map(key => without(valid, key)),
      { ...valid, state: "confirmed" }, { ...valid, owner: "" }, { ...valid, epoch: "short" },
      { ...valid, file: { device: 12 } }, { ...valid, policy: { ...policy, extra: 1 } }, { ...valid, restore: "not-a-uuid" },
      { ...after, pendingOperation: "none" }, after, null,
    ]) {
      expect(classifyFenceWitness(wire(prepared), observation as unknown as FenceObservation)).toEqual(refused("observation"));
    }
  });

  it("rejects wrong purposes, unknown fields, mixed phases and unsupported formats", () => {
    for (const change of [
      ...["maintenance", "upgrade", "restore", "quarantine", "Ordinary", null].map(purpose => ({ purpose })),
      { format: 4 }, { format: 2 }, { extra: 1 }, { state: "announced" }, { state: "confirmed" }, { state: "pending" },
      { nonce: "short" }, { policy: { ...policy, extra: 1 } }, { owner: "" }, { base: prepared }, { base: announced },
    ]) {
      expect(classifyFenceWitness(wire(prepare(change)), observe(after))).toEqual(refused("malformed"));
    }
    expect(classifyFenceWitness(wire({ ...announced, purpose: "upgrade" }), observe(after))).toEqual(refused("malformed"));
    expect(classifyFenceWitness(wire({ ...announced, digest: prepared.digest }), observe(after))).toEqual(refused("malformed"));
  });

  it("refuses each missing field with the exact malformed reason", () => {
    for (const key of Object.keys(prepared)) {
      expect(classifyFenceWitness(wire(without(prepared, key)), observe(after))).toEqual(refused("malformed"));
    }
    for (const key of Object.keys(announced)) {
      expect(classifyFenceWitness(wire(without(announced, key)), observe(after))).toEqual(refused("malformed"));
    }
    for (const base of [original, upgraded]) {
      for (const key of Object.keys(base)) {
        expect(classifyFenceWitness(wire(prepare({ base: without(base, key) })), observe(after))).toEqual(refused("malformed"));
        expect(classifyFenceWitness(wire(without(base, key)), observe(base))).toEqual(refused("malformed"));
      }
    }
    const bytes = JSON.stringify({ payload: prepared, sha256: sha(prepared) });
    expect(classifyFenceWitness(Buffer.from(JSON.stringify({ payload: prepared })), observe(after))).toEqual(refused("malformed"));
    expect(classifyFenceWitness(Buffer.from(JSON.stringify({ sha256: sha(prepared) })), observe(after))).toEqual(refused("malformed"));
    expect(classifyFenceWitness(Buffer.from(bytes), observe(after))).toEqual(candidate);
  });

  it("bounds and strictly decodes bytes before returning a classification", () => {
    const valid = wire(prepared).toString();
    expect(classifyFenceWitness(null, observe(after))).toEqual(refused("missing"));
    expect(classifyFenceWitness(Buffer.from(valid.padEnd(4096)), observe(after))).toEqual(candidate);
    expect(classifyFenceWitness(Buffer.from(valid.padEnd(4097)), observe(after))).toEqual(refused("oversized"));
    expect(classifyFenceWitness(Buffer.from(valid.replace(nonce, "e".repeat(64))), observe(after))).toEqual(refused("checksum"));
    for (const bytes of [
      Buffer.from([0xff]), Buffer.from("{"), Buffer.from(valid.replace('"format":3', '"format":3,"for\\u006dat":3')),
      Buffer.from(valid.replace('{"payload"', '{"extra":0,"payload"')),
    ]) {
      expect(classifyFenceWitness(bytes, observe(after))).toEqual(refused("malformed"));
    }
  });
});
