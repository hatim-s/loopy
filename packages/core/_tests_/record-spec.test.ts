import { expect, test } from "bun:test";
import {
  decodeJsonText,
  encodeInlineOutput,
  FIELD_TYPES,
  type FieldType,
  type Json,
  MAX_OUTPUT_BYTES,
  parseFieldText,
  recordField,
  recordFields,
} from "../src";

test("inline outputs count UTF-8 bytes including JSON quotes and escapes", () => {
  const exact = "é".repeat((MAX_OUTPUT_BYTES - 2) / 2);
  expect(encodeInlineOutput(exact)).toBe(JSON.stringify(exact));
  expect(encodeInlineOutput(`${exact}x`)).toBeUndefined();
  expect(encodeInlineOutput("\n".repeat(MAX_OUTPUT_BYTES / 2))).toBeUndefined();
  expect(encodeInlineOutput(null)).toBe("null");
});

const samples: [FieldType, Json][] = [
  ["string", "hello"],
  ["number", 2],
  ["boolean", true],
  ["json", { nested: [null, true] }],
  ["string[]", ["a", "b"]],
  ["number[]", [1, 2]],
  ["boolean[]", [true, false]],
  ["json[]", [null, 1, "a", { nested: [] }]],
];

test("field text parses to the value of every field type", () => {
  expect(samples.map(([kind]) => kind)).toEqual([...FIELD_TYPES]);

  for (const [kind, value] of samples) {
    const text = kind === "string" ? String(value) : JSON.stringify(value);

    expect(parseFieldText(kind, text)).toEqual({ ok: true, value });
  }
});

test("field text rejects malformed JSON, wrong kinds and loose scalars", () => {
  expect(parseFieldText("json", "{bad")).toEqual({ ok: false, reason: "json" });
  // JSON.parse reads these as Infinity, which would be stored as null.
  expect(parseFieldText("json", "1e400")).toEqual({ ok: false, reason: "json" });
  expect(parseFieldText("json[]", "[1e400]")).toEqual({ ok: false, reason: "json" });

  for (const [kind, text] of [
    ["string[]", "[1]"],
    ["number[]", '["1"]'],
    ["boolean[]", '["true"]'],
    ["json[]", "{}"],
    ["number", " "],
    ["number", "12abc"],
    ["boolean", "yes"],
  ] as const) {
    expect(parseFieldText(kind, text)).toEqual({ ok: false, reason: "kind" });
  }
});

test("a trailing ? marks a record field optional and drops from its key", () => {
  expect(recordFields({ name: "string", "count?": "number" })).toEqual([
    { key: "name", optional: false, kind: "string" },
    { key: "count", optional: true, kind: "number" },
  ]);
  expect(recordField({ "count?": "string", count: "number" }, "count")).toBe("string");
  expect(recordField({ count: "number", "count?": "string" }, "count")).toBe("number");
  expect(recordField({ "count??": "number" }, "count?")).toBe("number");
  expect(recordField({ "count?": "string" }, "count?")).toBeUndefined();
});

test("JSON text decodes with the HTTP body rule: any nesting, finite numbers only", () => {
  const deep = `${"[".repeat(40)}1${"]".repeat(40)}`;

  expect(JSON.stringify(decodeJsonText(deep))).toBe(deep);
  expect(() => decodeJsonText("1e400")).toThrow();
  expect(() => decodeJsonText('{"nested":[{"n":1e400}]}')).toThrow();
  expect(() => decodeJsonText("{")).toThrow();
});
