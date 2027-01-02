import type { CompilerDiagnosticCode } from "../../src/types";

const builder = (run: string, declarations = "", name = '"invalid"') =>
  `import {loopy,code,log,wait,defineCommand,sh} from "@hatimcodes/loopy";
${declarations}
export default loopy(${name},{input:{},run:${run}});`;

const parser = (parse: string) =>
  builder(
    "()=>command()",
    `const command=defineCommand({key:"custom",program:"echo",parse:${parse}},{kind:"value",type:"number"});`,
  );

const options = '{in:{},out:{kind:"value",type:"number"},module:"./not-function.ts"}';

const wait = 'wait("duplicate",{payload:{kind:"record",fields:{}}})';

type Rejection = [code: CompilerDiagnosticCode, source: string, advice?: string];

export const rejected = {
  "options-identifier": [
    "options_not_literal",
    builder('()=>code("x",options)', `const options=${options};`),
  ],
  "parser-inline": ["module_path", parser("()=>1")],
  "parameter-computed": ["invalid_binding", builder("({[Math.random()]:input})=>null")],
  "parameter-default": ["invalid_binding", builder("({input=1})=>null")],
  "parameter-rest": ["invalid_binding", builder("({...rest})=>null")],
  "unknown-sdk-call": ["unknown_sdk_call", builder("()=>sh.toString()"), "sh.toString"],
  "parser-effect": ["module_path", parser('fetch("http://127.0.0.1:1")')],
  "default-export": [
    "default_loopy",
    'export default {graph:{version:1,name:"forged",input:{},nodes:[{id:"0:log",scope:null,label:null,kind:"log",message:"x",data:null}],edges:[],entry:"0:log",outputs:null,warnings:[]}};',
  ],
  "duplicate-label": ["duplicate_label", builder(`()=>{${wait};return ${wait};}`)],
  enum: ["module_effect", builder("()=>1", "enum SideEffect { value = Date.now() }")],
  namespace: [
    "module_effect",
    builder("()=>1", "namespace SideEffect { const value = Date.now(); }"),
  ],
  async: ["synchronous_run", builder("async () => 1")],
  await: ["await_forbidden", builder('() => { await log("x"); }')],
  if: ["forbidden_statement", builder('() => { if (true) { log("x"); } }'), "branch()"],
  for: ["forbidden_statement", builder('() => { for (const x of [1]) { log("x"); } }')],
  while: ["forbidden_statement", builder('() => { while (true) { log("x"); } }')],
  do: ["forbidden_statement", builder('() => { do { log("x"); } while (false); }')],
  switch: ["forbidden_statement", builder("() => { switch (1) { case 1: return 1; } }")],
  exception: ["forbidden_statement", builder('() => { try { log("x"); } catch { log("y"); } }')],
  template: ["template_reference", builder("({input}) => `${input}`")],
  call: ["forbidden_call", builder("() => Date.now()")],
  mutable: ["forbidden_statement", builder("() => { let value = 1; return value; }")],
  captured: ["module_effect", builder("() => count", "let count=0;")],
  label: [
    "literal_required",
    builder('() => { const label="x"; return wait(label,{payload:{kind:"record",fields:{}}}); }'),
  ],
  name: ["literal_required", builder("() => 1", 'const slug="invalid";', "slug")],
  key: ["literal_key", builder('() => { const key="x"; return {[key]: 1}; }')],
  "module-literal": [
    "module_path",
    builder(
      '() => { const path="./code.ts"; return code("x",{in:{},out:{kind:"value",type:"number"},module:path}); }',
    ),
  ],
  "module-relative": [
    "module_path",
    builder('() => code("x",{in:{},out:{kind:"value",type:"number"},module:"/tmp/code.ts"})'),
  ],
  "inline-function": ["invalid_callback", builder("() => ({callback: () => 1})")],
  spread: ["literal_key", builder("() => { const x={value:1}; return {...x}; }")],
  mutation: ["forbidden_expression", builder("() => { const x={value:1}; x.value=2; return x; }")],
  "constructor-call": ["synchronous_run", builder('loopy.constructor("return 1")')],
  "get-key": [
    "literal_required",
    builder('({input}) => { const key="x"; return input.get(key); }'),
  ],
  helper: [
    "forbidden_call",
    builder("({input})=>probe(input)", "function probe(value) {return value;}"),
    "subgraph(",
  ],
  method: ["forbidden_call", builder('({input})=>input.get("name").toUpperCase()'), "code()"],
} satisfies Record<string, Rejection>;
