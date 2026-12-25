import { describe, expect, it } from "vitest";
import {
  decodeProjectTransferResult, isProjectTransferId, parseProjectTransferInput, projectTransferIds, TRANSFER_DIRECTORY_LENGTH, TRANSFER_INVALID_INPUT,
} from "./project-transfer";

const records = { threads: 1, replies: 0, tasks: 2, memories: 0, relations: 0, attachments: 1, importSources: 0 };
const zero = Object.fromEntries(Object.keys(records).map(key => [key, 0])) as typeof records;
const bundle = { projectId: "project-1", format: 1, counts: { ...records, history: 5 }, bytes: 900 };

describe("project transfer contract (D3-10b)", () => {
  it("names the three operations", () => {
    expect([...projectTransferIds].sort()).toEqual(["knowledge.project_export", "knowledge.project_import", "project.create_from_import"]);
    for (const id of ["project.create", "toString", "__proto__", null]) expect(isProjectTransferId(id)).toBe(false);
  });

  it("takes an absolute directory and a project ID, and answers anything else with one fixed code", () => {
    expect(parseProjectTransferInput("knowledge.project_export", { projectId: "project-1", directory: "/srv/bundle" })).toEqual({ projectId: "project-1", directory: "/srv/bundle" });
    expect(parseProjectTransferInput("project.create_from_import", { directory: `/${"a".repeat(TRANSFER_DIRECTORY_LENGTH - 1)}` }).directory).toHaveLength(TRANSFER_DIRECTORY_LENGTH);
    const refused: Array<[Parameters<typeof parseProjectTransferInput>[0], unknown]> = [
      ["knowledge.project_export", { projectId: "project-1" }], ["knowledge.project_export", { directory: "/secret-path" }],
      ["knowledge.project_export", { projectId: "../project", directory: "/secret-path" }],
      ["knowledge.project_import", { projectId: "project-1", directory: "secret-path" }], ["knowledge.project_import", { projectId: "project-1", directory: "" }],
      ["knowledge.project_import", { projectId: "project-1", directory: "/secret\0path" }],
      ["knowledge.project_import", { projectId: "project-1", directory: "/secret-path", overwrite: true }],
      ["project.create_from_import", { projectId: "project-1", directory: "/secret-path" }],
      ["project.create_from_import", { directory: `/${"a".repeat(TRANSFER_DIRECTORY_LENGTH)}` }], ["project.create_from_import", ["/secret-path"]],
      ["project.create_from_import", new Proxy({}, { ownKeys() { throw new Error("/secret-path"); } })],
    ];
    for (const [index, [id, input]] of refused.entries()) expect(() => parseProjectTransferInput(id, input), `${id} ${index}`).toThrowError(new Error(TRANSFER_INVALID_INPUT));
  });

  it("decodes only the documented result and requires an import to account for every record", () => {
    expect(decodeProjectTransferResult("knowledge.project_export", bundle)).toEqual(bundle);
    expect(decodeProjectTransferResult("knowledge.project_import", { ...bundle, added: zero, present: records })).toMatchObject({ present: records });
    for (const [id, value] of [
      ["knowledge.project_export", { ...bundle, directory: "/secret-path" }], ["knowledge.project_export", { ...bundle, format: 3 }],
      ["project.create_from_import", { ...bundle, counts: records }], ["knowledge.project_import", bundle],
      ["knowledge.project_import", { ...bundle, added: records, present: records }], ["knowledge.project_import", { ...bundle, added: zero, present: zero }],
    ] as const) expect(() => decodeProjectTransferResult(id, value), id).toThrowError(new Error("malformed_result"));
  });
});
