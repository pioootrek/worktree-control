import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  KNOWLEDGE_RECORD_ID_LENGTH, KNOWLEDGE_RECORD_KINDS, KNOWLEDGE_RECORD_REF_LENGTH, knowledgeRecordAddress, knowledgeRecordRef,
  type KnowledgeRecordRefKind,
} from "./knowledge-record";

describe("knowledgeRecordRef", () => {
  it("encodes project, kind and record ID as the canonical JSON array, frozen", () => {
    const ref = knowledgeRecordRef("project-a", "thread", "t-1");
    expect(ref).toEqual({ kind: "knowledge_record", id: '["project-a","thread","t-1"]' });
    expect(Object.isFrozen(ref)).toBe(true);
    expect(knowledgeRecordAddress(ref.id)).toEqual({ projectId: "project-a", kind: "thread", id: "t-1" });
    expect(Object.isFrozen(knowledgeRecordAddress(ref.id))).toBe(true);
  });

  it("never gives two different triples the same ID, whatever the record ID contains", () => {
    const ids = ["x", 'x","task","y', "x\\", '"', "\\\"", "a,b", "[]", "x\u0000", "\n", "zażółć", "😀", " x", "x "];
    const seen = new Map<string, string>();
    for (const project of ["project-a", "project-b", "a", "project-a.x"]) {
      for (const kind of KNOWLEDGE_RECORD_KINDS) {
        for (const id of ids) {
          const encoded = knowledgeRecordRef(project, kind, id).id;
          const triple = JSON.stringify([project, kind, id]);
          expect(seen.get(encoded), encoded).toBeUndefined();
          seen.set(encoded, triple);
          expect(encoded.length).toBeLessThanOrEqual(KNOWLEDGE_RECORD_REF_LENGTH);
          expect(knowledgeRecordAddress(encoded)).toEqual({ projectId: project, kind, id });
        }
      }
    }
    expect(seen.size).toBe(4 * KNOWLEDGE_RECORD_KINDS.length * ids.length);
  });

  it("bounds the encoding: the longest record ID of the most escaped characters still fits", () => {
    const project = "p".repeat(160), worst = "\u0001".repeat(KNOWLEDGE_RECORD_ID_LENGTH);
    const encoded = knowledgeRecordRef(project, "attachment", worst).id;
    expect(encoded.length).toBe(KNOWLEDGE_RECORD_REF_LENGTH);
    expect(knowledgeRecordAddress(encoded)?.id).toBe(worst);
    expect(knowledgeRecordAddress(`${encoded} `)).toBeNull();
  });

  it("refuses with TypeError what it cannot encode", () => {
    const bad: Array<[unknown, unknown, unknown]> = [
      ["", "thread", "t"], ["../p", "thread", "t"], ["team notes", "thread", "t"], ["p".repeat(161), "thread", "t"], [7, "thread", "t"],
      ["p", "threads", "t"], ["p", "registration", "t"], ["p", "", "t"], ["p", undefined, "t"], ["p", "__proto__", "t"],
      ["p", "thread", ""], ["p", "thread", "x".repeat(KNOWLEDGE_RECORD_ID_LENGTH + 1)], ["p", "thread", 7], ["p", "thread", null],
      ["p", "thread", "\uD800"], ["p", "thread", "a\uDC00"], ["p", "thread", "\uDBFFx"],
    ];
    for (const [project, kind, id] of bad) {
      expect(() => knowledgeRecordRef(project as string, kind as KnowledgeRecordRefKind, id as string), JSON.stringify([project, kind, id])).toThrow(TypeError);
    }
    expect(knowledgeRecordRef("p", "thread", "x".repeat(KNOWLEDGE_RECORD_ID_LENGTH)).id).toContain("x".repeat(KNOWLEDGE_RECORD_ID_LENGTH));
    // A project record whose ID is another project is well-formed: it resolves to not-found, never a programming error.
    expect(knowledgeRecordRef("project-a", "project", "project-b").id).toBe('["project-a","project","project-b"]');
  });
});

describe("knowledgeRecordAddress", () => {
  it("accepts only the exact spelling knowledgeRecordRef produces", () => {
    const malformed: unknown[] = [
      undefined, null, 7, "", "project-a", "[]", '["project-a","thread"]', '["project-a","thread","t",1]', '["project-a","thread","t","x"]',
      ' ["project-a","thread","t"]', '["project-a","thread","t"] ', '["project-a", "thread", "t"]', '["project-a","thr\\u0065ad","t"]',
      '["project-a","thread","\\u0074"]', '{"0":"project-a","1":"thread","2":"t"}', '["project-a","thread",7]', '[null,"thread","t"]',
      '["team notes","thread","t"]', '["project-a","registration","t"]', '["project-a","thread",""]', '["project-a","thread","\\ud800"]',
      `["project-a","thread","${"x".repeat(KNOWLEDGE_RECORD_ID_LENGTH + 1)}"]`, "x".repeat(KNOWLEDGE_RECORD_REF_LENGTH + 1), '["project-a","thread","t"', "not json",
      '[["project-a"],"thread","t"]', '["project-a","thread",["t"]]',
    ];
    for (const value of malformed) expect(knowledgeRecordAddress(value), String(value)).toBeNull();
  });
});

/**
 * Only the operations module builds or decodes Knowledge record references.
 * Its tests may import the helper; nothing outside the module may.
 */
it("is imported only inside the operations module", () => {
  const root = join(process.cwd(), "src"), operations = join(root, "server", "modules", "operations");
  const outside: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { if (path !== operations) walk(path); }
      else if ([".ts", ".tsx", ".mts", ".js", ".mjs"].includes(extname(entry.name)) && /knowledge-record["'/]|knowledge-record\.(?:ts|js)/.test(readFileSync(path, "utf8"))) {
        outside.push(relative(process.cwd(), path).split(sep).join("/"));
      }
    }
  };
  walk(root);
  expect(outside).toEqual([]);
  // The module's barrel does not re-export it either.
  expect(readFileSync(join(operations, "index.ts"), "utf8")).not.toMatch(/knowledge-record/);
});
