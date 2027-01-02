import { expect, test } from "bun:test";
import { recordFields } from "@loopy/contract";
import { coerceInput, initialValues, parseJsonInput } from "../src/lib/input-form";

const fields = recordFields({
  name: "string",
  "count?": "number",
  loud: "boolean",
  "quiet?": "boolean",
});

test("required booleans default to false and empty optional fields stay out of the submitted object", () => {
  expect(coerceInput(fields, { ...initialValues(fields), name: "Ada" })).toEqual({
    valid: true,
    value: { name: "Ada", loud: false },
  });

  expect(
    coerceInput(fields, { name: " Ada ", count: " 2.5 ", loud: "true", quiet: "false" }),
  ).toEqual({
    valid: true,
    value: { name: " Ada ", count: 2.5, loud: true, quiet: false },
  });
});

test("an empty required field and a malformed number both produce field errors", () => {
  expect(coerceInput(fields, { name: "  ", count: "12abc", loud: "false", quiet: "" })).toEqual({
    valid: false,
    issues: [
      { key: "name", message: "Required." },
      { key: "count", message: "Enter a number." },
    ],
  });
});

test("the JSON editor accepts any JSON value and rejects text that is not JSON", () => {
  expect(parseJsonInput('{"a":[1,true,null]}')).toEqual({
    valid: true,
    value: { a: [1, true, null] },
  });
  expect(parseJsonInput("{a:1}")).toEqual({ valid: false });
});
