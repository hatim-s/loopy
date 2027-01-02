import { expect, expectTypeOf, test } from "bun:test";
import { type DiagnosticCode, graphSchema, graphTypeResolver, validateGraph } from "@loopy/core";
import { decode } from "../../core/_tests_/fixtures/decode";
import { approveDemoGraph } from "../../core/_tests_/fixtures/graphs";
import {
  and,
  archive,
  branch,
  code,
  defineCommand,
  eq,
  exists,
  fail,
  finally_,
  format,
  fs,
  git,
  gt,
  gte,
  in_,
  isNull,
  log,
  loopy,
  lt,
  lte,
  map,
  ne,
  net,
  not,
  now,
  or,
  parallel,
  type Ref,
  random,
  rescue,
  sh,
  size,
  sleep,
  subgraph,
  switch_,
  text,
  uuid,
  wait,
} from "../src/graph";
import type { AuthorValue } from "../src/graph/ref";
import { GraphBuildError } from "../src/graph-host";
import { argv } from "./fixtures/command-capture";

function compile(run: () => AuthorValue) {
  const result = loopy("test", { input: {}, run });
  expect(validateGraph(result)).toEqual([]);
  expect(decode(graphSchema)(result)).toEqual(result);

  return result;
}

function rejects(code: DiagnosticCode, run: () => void, message?: string) {
  try {
    run();
    throw new Error("Expected construction to fail.");
  } catch (error) {
    expect(error).toBeInstanceOf(GraphBuildError);

    if (error instanceof GraphBuildError) {
      expect(error.diagnostic.code).toBe(code);

      if (message !== undefined) {
        expect(error.diagnostic.message).toBe(message);
      }
    }
  }
}

test("approve-demo reproduces the canonical graph exactly", () => {
  const result = loopy("approve-demo", {
    input: { "subject?": "string" },
    run: ({ input }) => {
      const draft = code("draft", {
        in: { subject: input.get("subject") },
        out: { kind: "record", fields: { words: "number" } },
        module: "./draft.ts",
      });

      log("Draft ready");

      const approval = wait("approve", {
        timeout: "1h",
        payload: { kind: "record", fields: { approved: "boolean" } },
      });

      const applied = branch(eq(approval.get("approved"), true), {
        yes: () =>
          sh(["bun", "apply.ts", format("{n} words", { n: draft.get("words") })], {
            label: "apply",
          }),
        no: () => fail("Rejected"),
      });

      return { draft, applied };
    },
  });

  expect(validateGraph(result)).toEqual([]);
  expect(decode(graphSchema)(result)).toEqual(approveDemoGraph);
});

test("a sequence preserves nested values and joins the returned ref", () => {
  const graph = compile(() => {
    const output = code("work", {
      in: { nested: { count: 1 } },
      out: { kind: "record", fields: { words: "number" } },
      module: "./work.ts",
    });

    sleep("1m");
    log("hello", { ok: true });
    format("{n}", { n: 3 });

    return output;
  });

  expect(graph.nodes).toMatchObject([
    { kind: "code", in: { nested: { count: 1 } } },
    { kind: "sleep", duration: "1m" },
    { kind: "log", message: "hello", data: { ok: true } },
    { kind: "format", template: "{n}", values: { n: 3 } },
    { kind: "join", result: { kind: "value", value: { ref: graph.entry, path: [] } } },
  ]);
});

test("fail is terminal and never receives a scope join", () => {
  const graph = compile(() => fail("stop"));
  expect(graph.nodes[0]).toMatchObject({ kind: "fail", message: "stop" });
  expect<unknown>(graph.edges).toEqual([]);
});

test("branch carries each successful arm result in its own join", () => {
  const graph = compile(() => branch(lte(1, 1), { yes: () => "yes", no: () => 3 }));

  expect(graph.nodes.map((node) => node.kind)).toEqual(["branch", "join", "join", "join", "join"]);
  expect(graph.nodes[1]).toMatchObject({
    scope: "0:branch",
    result: { kind: "value", value: "yes" },
  });
  expect(graph.nodes[2]).toMatchObject({ scope: "0:branch", result: { kind: "value", value: 3 } });
  expect<unknown>(graph.edges).toEqual([
    { from: "1:join", to: "3:join", kind: "join" },
    { from: "2:join", to: "3:join", kind: "join" },
    { from: "3:join", to: "4:join", kind: "next" },
  ]);
});

test("map binds item and index, collects errors, and joins back to its owner", () => {
  const graph = compile(() =>
    map(
      code("files", {
        in: {},
        out: { kind: "record", fields: { paths: "string[]" } },
        module: "./files.ts",
      }).get("paths"),
      (item, index) => format("{index}:{item}", { index, item }),
      {
        onError: "collect",
      },
    ),
  );

  expect(graph.nodes[1]).toMatchObject({
    kind: "map",
    concurrency: 4,
    onError: "collect",
    item: "1:map:item",
    index: "1:map:index",
    body: "2:format",
  });
  expect(graph.nodes[2]).toMatchObject({
    values: { index: { ref: "1:map:index", path: [] }, item: { ref: "1:map:item", path: [] } },
  });
  expect<unknown>(graph.edges).toContainEqual({ from: "3:join", to: "1:map", kind: "join" });
  expect<unknown>(graph.edges).toContainEqual({ from: "1:map", to: "4:join", kind: "next" });
});

test("parallel expands two independent branches", () => {
  const graph = compile(() => parallel({ a: uuid, b: now }));
  expect(graph.nodes[0]).toMatchObject({ kind: "parallel", branches: { a: "1:uuid", b: "3:now" } });
  expect<unknown>(graph.edges).toEqual([
    { from: "1:uuid", to: "2:join", kind: "next" },
    { from: "2:join", to: "5:join", kind: "join" },
    { from: "3:now", to: "4:join", kind: "next" },
    { from: "4:join", to: "5:join", kind: "join" },
    { from: "5:join", to: "6:join", kind: "next" },
  ]);
});

test("finally records body and cleanup paths with the body result", () => {
  const graph = compile(() => finally_(uuid, () => log("cleanup")));
  expect(graph.nodes[0]).toMatchObject({ kind: "finally", body: "1:uuid", cleanup: "3:log" });
  expect(graph.nodes[2]).toMatchObject({
    kind: "join",
    result: { kind: "value", value: { ref: "1:uuid", path: [] } },
  });
});

test("rescue binds its error only in the handler", () => {
  const graph = compile(() =>
    rescue(
      () => fail("failed"),
      (error) => log(error.get("message")),
    ),
  );

  expect(graph.nodes[0]).toMatchObject({
    kind: "rescue",
    body: "1:fail",
    handler: "2:log",
    error: "0:rescue:error",
  });
  expect(graph.nodes[2]).toMatchObject({
    message: { ref: "0:rescue:error", path: ["message"] },
  });
});

test("switch records literal cases and default", () => {
  const graph = compile(() => switch_(uuid(), { first: () => 1, default: () => 2 }));
  expect(graph.nodes[1]).toMatchObject({
    kind: "switch",
    cases: { first: "2:join" },
    default: "3:join",
  });
});

test("subgraphs expand inline with nested prefixes and shared allocation", () => {
  const inner = subgraph("inner", uuid);
  const outer = subgraph("outer", () => ({ id: inner(), time: now() }));
  const graph = compile(outer);
  expect(graph.nodes.map((node) => String(node.id))).toEqual([
    "0:outer/inner/uuid",
    "1:outer/now",
    "2:join",
  ]);
});

test("command argv, flags and options preserve symbolic values", () => {
  const graph = compile(() => {
    const value = uuid();

    return git.commit(
      { flags: { message: value } },
      { label: "commit", cwd: value, env: { ID: value }, stdin: value },
    );
  });

  expect(graph.nodes[1]).toMatchObject({
    argv: ["git"],
    flags: { message: { ref: "0:uuid", path: [] } },
    options: {
      cwd: { ref: "0:uuid", path: [] },
      env: { ID: { ref: "0:uuid", path: [] } },
      stdin: { ref: "0:uuid", path: [] },
    },
  });
});

test("refs cannot escape a branch or cross parallel siblings", () => {
  let leaked: Ref<string> | undefined;
  rejects("out_of_scope_ref", () =>
    compile(() => {
      branch(lte(1, 1), {
        yes: () => {
          leaked = uuid();

          return leaked;
        },
        no: () => null,
      });

      return log("leaked", leaked);
    }),
  );
  rejects("out_of_scope_ref", () =>
    compile(() =>
      parallel({
        a: () => {
          leaked = uuid();

          return leaked;
        },
        b: () => log("leaked", leaked),
      }),
    ),
  );
});

test("refs cannot cross builders, including input refs", () => {
  let foreign: Ref<string> | undefined;
  loopy("first", {
    input: { value: "string" },
    run: ({ input }) => {
      foreign = input.get("value");

      return null;
    },
  });
  rejects("out_of_scope_ref", () => compile(() => log("foreign", foreign)));
});

test("an enclosing earlier ref is visible within nested scopes", () => {
  const graph = compile(() => {
    const id = uuid();

    return parallel({
      a: () => branch(eq(id, "x"), { yes: () => id, no: () => null }),
      b: () => id,
    });
  });

  expect(graph.nodes[0]?.kind).toBe("uuid");
});

test("labels are unique per scope and builders restore activation after errors", () => {
  rejects(
    "duplicate_label",
    () =>
      compile(() => {
        wait("same", { payload: { kind: "record", fields: {} } });

        return wait("same", { payload: { kind: "record", fields: {} } });
      }),
    "Label 'same' is already used in this scope. Give each step in a scope its own label.",
  );
  rejects("inactive_builder", uuid);
  rejects("inactive_builder", () => compile(() => compile(uuid).name));
  expect(compile(uuid).nodes[0]?.kind).toBe("uuid");
  expect(
    compile(() =>
      parallel({
        a: () => wait("same", { payload: { kind: "record", fields: {} } }),
        b: () => wait("same", { payload: { kind: "record", fields: {} } }),
      }),
    ).nodes,
  ).toHaveLength(7);
});

test("declared predicate types reject mismatched operands where a branch uses them", () => {
  rejects("predicate_type", () =>
    compile(() => {
      const n = code("n", {
        in: {},
        out: { kind: "record", fields: { n: "number" } },
        module: "./n.ts",
      });

      // @ts-expect-error Runtime validation also protects untyped callers.
      return branch(eq(n.get("n"), "wrong"), { yes: () => 1, no: () => 0 });
    }),
  );
  rejects("predicate_type", () =>
    compile(() => {
      // @ts-expect-error Runtime validation also protects untyped callers.
      return branch(in_(uuid(), [1]), { yes: () => 1, no: () => 0 });
    }),
  );
});

test("predicates serialize the closed vocabulary and size only in comparisons", () => {
  const graph = compile(() => {
    const value = uuid();

    return branch(
      and(
        eq(value, "a"),
        ne(value, "b"),
        lt(1, 2),
        lte(1, 2),
        gt(size(value), 0),
        gte(2, 1),
        exists(value),
        isNull(value),
        in_(value, ["a"]),
        or(not(eq(value, "b"))),
      ),
      { yes: () => 1, no: () => 0 },
    );
  });

  expect(graph.nodes[1]).toMatchObject({
    predicate: {
      op: "and",
      predicates: expect.arrayContaining([
        { op: "gt", left: { ref: "0:uuid", path: [], size: true }, right: 0 },
      ]),
    },
  });
  rejects("invalid_size", () =>
    compile(() => {
      // @ts-expect-error size markers cannot be values.
      return log("bad", size(uuid()));
    }),
  );
});

test("schemas determine output refs, unknown keys fail, and branch results form a union", () => {
  compile(() => {
    const output = code("typed", {
      in: {},
      out: { kind: "record", fields: { words: "number", "title?": "string" } },
      module: "./typed.ts",
    });

    expectTypeOf(output.get("words")).toEqualTypeOf<Ref<number>>();
    expectTypeOf(output.get("title")).toEqualTypeOf<Ref<string | undefined>>();

    const result = branch(lte(1, 1), { yes: () => output.get("words"), no: () => "none" });

    expectTypeOf(result).toEqualTypeOf<Ref<number | "none">>();
    rejects(
      "unresolved_ref",
      () => {
        // @ts-expect-error declared output has no unknown key.
        output.get("unknown");
      },
      "Field 'unknown' is not in this output. Available: words, title.",
    );

    return result;
  });
});

test("deferred predicates retain builder and lexical scope provenance", () => {
  let captured: ReturnType<typeof eq> | undefined;
  compile(() => {
    captured = eq(uuid(), "x");

    return null;
  });
  rejects("out_of_scope_ref", () =>
    compile(() => (captured ? branch(captured, { yes: () => 1, no: () => 0 }) : null)),
  );
  rejects("out_of_scope_ref", () =>
    compile(() => {
      branch(lte(1, 1), {
        yes: () => {
          captured = gt(size(uuid()), 0);

          return null;
        },
        no: () => null,
      });

      return captured ? branch(captured, { yes: () => 1, no: () => 0 }) : null;
    }),
  );
});

test("map and rescue bindings cannot escape their callbacks", () => {
  let item: Ref<string> | undefined;
  rejects("out_of_scope_ref", () =>
    compile(() => {
      map(
        code("files", {
          in: {},
          out: { kind: "record", fields: { paths: "string[]" } },
          module: "./files.ts",
        }).get("paths"),
        (entry) => {
          item = entry;

          return entry;
        },
        { onError: "fail", concurrency: 2 },
      );

      return log("escaped", item);
    }),
  );
  let errorMessage: Ref<string> | undefined;
  rejects("out_of_scope_ref", () =>
    compile(() => {
      rescue(
        () => fail("failed"),
        (error) => {
          errorMessage = error.get("message");

          return errorMessage;
        },
      );

      return log("escaped", errorMessage);
    }),
  );
});

test("subgraph invocations reuse labels without sharing their label namespace", () => {
  const task = subgraph("task", () =>
    code("work", { in: {}, out: { kind: "record", fields: {} }, module: "./work.ts" }),
  );

  const graph = compile(() => [task(), task()]);
  expect(graph.nodes.map((node) => String(node.id))).toEqual([
    "0:task/work",
    "1:task/work",
    "2:join",
  ]);
});

test("dynamic flags preserve all descriptor rendering rules for the executor", () => {
  const command = defineCommand({
    key: "flags",
    program: "tool",
    path: ["sub"],
    style: "equals",
    flagsAfterPositionals: true,
    positionalSeparator: true,
    flags: {
      enabled: { cli: "--enabled", kind: "boolean" },
      count: { cli: "-n", kind: "number", style: "attached" },
      tag: { cli: "--tag", kind: "string", repeatable: true },
      named: { cli: "--arg", kind: "string", pairs: true },
    },
  });

  const graph = compile(() => {
    const values = wait("values", {
      payload: { kind: "record", fields: { enabled: "boolean", count: "number", tag: "string" } },
    });

    return command({
      args: [values.get("tag")],
      flags: {
        enabled: values.get("enabled"),
        count: values.get("count"),
        tag: [values.get("tag"), "literal"],
        named: { name: values.get("tag") },
      },
    });
  });

  expect(graph.nodes[1]).toMatchObject({
    kind: "command",
    argv: ["tool", { ref: "0:values", path: ["tag"] }],
    flags: {
      enabled: { ref: "0:values", path: ["enabled"] },
      count: { ref: "0:values", path: ["count"] },
      tag: [{ ref: "0:values", path: ["tag"] }, "literal"],
      named: { name: { ref: "0:values", path: ["tag"] } },
    },
    flagSpec: {
      path: ["sub"],
      style: "equals",
      positionalSeparator: true,
      flagsAfterPositionals: true,
      flags: {
        enabled: { cli: "--enabled", kind: "boolean" },
        count: { cli: "-n", kind: "number", style: "attached" },
        tag: { cli: "--tag", kind: "string", repeatable: true },
        named: { cli: "--arg", kind: "string", pairs: true },
      },
    },
  });
  expect(graph.nodes.map((node) => node.kind)).toEqual(["wait", "command", "join"]);
  expect(
    argv(() =>
      command({ args: ["operand"], flags: { enabled: false, count: 7, tag: ["a", "b"] } }),
    ),
  ).toEqual([["tool", "sub", "--", "operand", "-n7", "--tag=a", "--tag=b"]]);
});

test("size rejects declared number fields", () => {
  rejects("invalid_size", () =>
    compile(() => {
      const output = wait("number", { payload: { kind: "record", fields: { count: "number" } } });

      // @ts-expect-error size accepts only string and array refs.
      return branch(gt(size(output.get("count")), 1), { yes: () => 1, no: () => 0 });
    }),
  );
});

test("raw shell identities and fs.ls's separate raw descriptor survive", () => {
  const graph = compile(() => ({
    line: sh.run("echo 'hello world'", { label: "line" }),
    ls: fs.ls.raw({}, { label: "raw-ls" }),
  }));

  expect(graph.nodes[0]).toMatchObject({ key: "sh.run", argv: ["echo", "hello world"] });
  expect(graph.nodes[1]).toMatchObject({
    key: "fs.ls",
    argv: ["ls"],
    parse: null,
    flags: {},
    flagSpec: { path: [] },
  });
});

test("collect maps infer success and failure outcomes while fail maps preserve values", () => {
  const result = loopy("map-types", {
    input: { names: "string[]", counts: "number[]", flags: "boolean[]", records: "json[]" },
    run: ({ input }) => {
      expectTypeOf(input.get("names")).toEqualTypeOf<Ref<string[]>>();
      expectTypeOf(input.get("counts")).toEqualTypeOf<Ref<number[]>>();
      expectTypeOf(input.get("flags")).toEqualTypeOf<Ref<boolean[]>>();
      const collected = map(input.get("names"), (item) => item, { onError: "collect" });
      expectTypeOf(collected).toEqualTypeOf<
        Ref<
          ({ ok: true; value: string } | { ok: false; error: { message: string; code: string } })[]
        >
      >();
      const plain = map(input.get("names"), (item) => item, { onError: "fail" });
      expectTypeOf(plain).toEqualTypeOf<Ref<string[]>>();

      return { collected, plain };
    },
  });

  expect(validateGraph(result)).toEqual([]);
});

test("command fields resolve in predicates and parser modules are recorded without execution", () => {
  const graph = compile(() => {
    const status = git.status();
    const response = net.curl({ args: ["https://example.com"] });
    const matches = text.grep({ args: ["needle", "file"] });
    const command = sh(["echo", "hello"]);
    const archived = archive.tar({ args: ["file"], flags: { list: true } });
    const file = fs.cat({ args: ["file"] });
    fs.ls();
    text.wc();
    defineCommand(
      { key: "custom", program: "echo", parse: "./not-executed.ts" },
      { kind: "value", type: "json" },
    )();

    return branch(
      and(
        gt(status.get("ahead"), 0),
        gt(size(status.get("untracked")), 0),
        eq(response.get("status"), 200),
        gt(size(matches.get("binaryMatches")), 0),
        eq(command.get("exitCode"), 0),
        eq(archived.get("exitCode"), 0),
        gt(size(file.get("stdout")), 0),
      ),
      { yes: () => format("{body}", { body: response.get("body") }), no: () => null },
    );
  });

  expect(graph.nodes[0]).toMatchObject({ id: "0:git.status", label: null });
  expect(graph.nodes[3]).toMatchObject({
    id: "3:sh.exec",
    label: null,
    argv: ["echo", "hello"],
    flags: {},
    parse: null,
  });
  expect(graph.nodes[6]).toMatchObject({ key: "fs.ls", argv: ["find", "."] });
  const commands = graph.nodes.filter((node) => node.kind === "command");
  expect(commands.map((node) => [node.key, node.parse?.module])).toEqual([
    ["git.status", null],
    ["net.curl", null],
    ["text.grep", null],
    ["sh.exec", undefined],
    ["archive.tar", undefined],
    ["fs.cat", undefined],
    ["fs.ls", null],
    ["text.wc", null],
    ["custom", "./not-executed.ts"],
  ]);
});

test("reserved value keys and opaque JSON comparisons are rejected", () => {
  rejects("unresolved_ref", () => compile(() => log("bad", { nested: { ref: "reserved" } })));
  rejects("predicate_type", () =>
    compile(() => {
      const value = code("opaque", {
        in: {},
        out: { kind: "record", fields: { value: "json" } },
        module: "./opaque.ts",
      });

      // @ts-expect-error Opaque JSON is not a scalar comparison operand.
      return branch(eq(value.get("value"), 1), { yes: () => true, no: () => false });
    }),
  );
});

for (const [kind, control] of [
  ["branch", () => branch(eq(uuid(), "yes"), { yes: uuid, no: uuid })],
  ["switch", () => switch_(uuid(), { first: uuid, default: uuid })],
  ["parallel", () => parallel({ a: uuid, b: now })],
  ["map", () => map(fs.ls(), (item) => item, { onError: "fail" })],
  ["rescue", () => rescue(uuid, (error) => error.get("message"))],
  ["finally", () => finally_(uuid, () => log("cleanup"))],
] as const) {
  test(`${kind} joins its result before the next executable node`, () => {
    const graph = compile(() => {
      const result = control();
      log("after");

      return result;
    });

    const after = graph.nodes.find((node) => node.kind === "log" && node.message === "after");
    const edge = graph.edges.find((edge) => edge.to === after?.id);
    const join = graph.nodes.find((node) => node.id === edge?.from);
    const owner = graph.nodes.find((node) => node.kind === kind);
    expect(edge?.kind).toBe("next");
    expect(join).toMatchObject({
      kind: "join",
      scope: null,
      result: { kind: "value", value: { ref: owner?.id, path: [] } },
    });
  });
}

test("parallel projections and rescue error fields retain their core types", () => {
  compile(() => {
    const result = parallel({ a: uuid, n: random });
    branch(and(eq(result.get("a"), "id"), gt(result.get("n"), 0)), {
      yes: () => true,
      no: () => false,
    });

    return rescue(
      () => fail("failed"),
      (error) => {
        expectTypeOf(error.get("message")).toEqualTypeOf<Ref<string>>();
        expectTypeOf(error.get("code")).toEqualTypeOf<Ref<string>>();

        return branch(eq(error.get("code"), "failed"), {
          yes: () => format("{message}", { message: error.get("message") }),
          no: () => log("failure data", error.get("data")),
        });
      },
    );
  });
});

for (const [kind, control] of [
  ["branch", () => branch(eq(uuid(), "yes"), { yes: () => fail("yes"), no: () => fail("no") })],
  ["switch", () => switch_(uuid(), { default: () => fail("default") })],
  ["parallel", () => parallel({})],
  ["failing parallel", () => parallel({ a: () => fail("a"), b: () => fail("b") })],
  [
    "rescue",
    () =>
      rescue(
        () => fail("body"),
        () => fail("handler"),
      ),
  ],
  [
    "finally",
    () =>
      finally_(
        () => fail("body"),
        () => fail("cleanup"),
      ),
  ],
] as const) {
  test(`${kind} with no successful arm tails keeps its join without plumbing diagnostics`, () => {
    compile(() => {
      control();

      return log("after");
    });
  });
}

test("a failing rescue body leaves a numeric handler result", () => {
  compile(() => {
    const result = rescue(
      () => fail("oops"),
      () => 3,
    );

    return branch(gt(result, 0), { yes: () => 1, no: () => 0 });
  });
});

test("a branch arm ending in fail after another node does not widen its result", () => {
  compile(() => {
    const result = branch(eq(uuid(), "yes"), {
      yes: () => {
        log("before failure");

        return fail("oops");
      },
      no: () => 3,
    });

    return branch(gt(result, 0), { yes: () => 1, no: () => 0 });
  });
});

test("a rescue accepts a map body ending in fail", () => {
  const result = loopy("failing-map", {
    input: { items: "string[]" },
    run: ({ input }) =>
      rescue(
        () => map(input.get("items"), () => fail("oops"), { onError: "fail" }),
        () => 3,
      ),
  });

  expect(validateGraph(result)).toEqual([]);
  expect(decode(graphSchema)(result)).toEqual(result);
});

test.each(["__proto__", "constructor", "prototype"])(
  "rejects reserved name %s at each author boundary",
  (label) => {
    const fields = { [label]: "string" } as const;
    const schema = { kind: "record", fields: {} } as const;
    const callbacks = { [label]: () => 1 };
    const error = `Label "${label}" is reserved`;

    const cases = {
      parallel: () => parallel(callbacks),
      switch: () => switch_(uuid(), { ...callbacks, default: () => 2 }),
      code: () => code(label, { in: {}, out: schema, module: "./a.ts" }),
      command: () => sh(["echo"], { label }),
      wait: () => wait(label, { payload: schema }),
      codeInputs: () => code("code", { in: { [label]: 1 }, out: schema, module: "./a.ts" }),
      outputFields: () =>
        code("code", { in: {}, out: { kind: "record", fields }, module: "./a.ts" }),
      waitFields: () => wait("wait", { payload: { kind: "record", fields } }),
      recordValues: () => ({ [label]: 1 }),
      mapRecords: () => map(fs.ls(), () => ({ [label]: 1 }), { onError: "fail" }),
    };

    for (const [site, run] of Object.entries(cases)) {
      expect(() => compile(run), site).toThrow(error);
    }

    expect(() => subgraph(label, uuid)).toThrow(error);
    expect(() => loopy("reserved", { input: fields, run: () => null })).toThrow(error);
  },
);

test("arm dictionaries contain only own callbacks", () => {
  const arms = { own: () => 1 };
  Object.setPrototypeOf(arms, { inherited: () => fail("unused") });
  const graph = compile(() => parallel(arms));
  expect(graph.nodes[0]).toMatchObject({ branches: { own: "1:join" } });
});

const failingParallel = () => parallel({ bad: () => fail("oops"), good: () => 1 });

for (const [kind, control] of [
  ["branch", () => branch(lte(1, 1), { yes: () => fail("yes"), no: () => fail("no") })],
  ["parallel", failingParallel],
] as const) {
  test(`an author reference to a non-returning ${kind} is unresolved`, () => {
    const graph = loopy("never-ref", { input: {}, run: () => log("author ref", control()) });
    const diagnostics = validateGraph(graph);
    expect(diagnostics.map(({ code }) => code)).toEqual(["unresolved_ref"]);
    expect(diagnostics[0]?.node).toBe(graph.nodes.find((node) => node.kind === "log")?.id);
    expect(graphTypeResolver(graph)({ ref: `0:${kind}`, path: [] })).toBe("never");
    expect(graph.nodes.find((node) => node.kind === "join" && node.scope === null)).toMatchObject({
      result: { kind: "none" },
    });
  });
}

for (const [kind, control] of [
  [
    "finally",
    () =>
      finally_(
        () => fail("oops"),
        () => log("cleanup"),
      ),
  ],
  ["parallel", failingParallel],
] as const) {
  test(`rescue resolves a non-returning ${kind} to its numeric handler`, () => {
    const graph = compile(() =>
      rescue(
        () => control(),
        () => 3,
      ),
    );

    const resolve = graphTypeResolver(graph);
    expect(resolve({ ref: `1:${kind}`, path: [] })).toBe("never");
    expect(resolve({ ref: "0:rescue", path: [] })).toBe("number");
    expect(
      graph.nodes.filter((node) => node.kind === "join" && node.result.kind === "none"),
    ).toHaveLength(2);
  });
}
