import type { PutLoopyBody, SourceArtifact } from "@loopy/contract";
import type { DiagnosticCode, Graph } from "@loopy/core";
import type { CallSyntax } from "@loopy/sdk/graph-host";
import type { StepNotice } from "./step-notices";

/** The only module specifier that binds trusted builder calls in author source. */
export const SDK_SPECIFIER = "@hatimcodes/loopy";

export type CompilerDiagnosticCode =
  | DiagnosticCode
  | "dynamic_code"
  | "options_not_literal"
  | "unknown_sdk_call"
  | "default_loopy"
  | "source_error"
  | "evaluation_failed"
  | "bundle_failed"
  | "syntax_error"
  | "literal_required"
  | "synchronous_run"
  | "invalid_binding"
  | "literal_key"
  | "module_path"
  | "module_default"
  | "invalid_callback"
  | "forbidden_call"
  | "forbidden_expression"
  | "invalid_reference"
  | "await_forbidden"
  | "template_reference"
  | "forbidden_statement"
  | "module_import"
  | "cyclic_import"
  | "sdk_alias"
  | "module_effect";

export type CompilerDiagnostic = {
  code: CompilerDiagnosticCode;
  message: string;
  file: string;
  line: number;
  column: number;
};

export type Bundle = PutLoopyBody["bundles"][number];

export type CompileResult =
  | {
      ok: true;
      graph: Graph;
      bundles: Bundle[];
      revision: string;
      sourceArtifact: SourceArtifact;
      notices: StepNotice[];
    }
  | { ok: false; diagnostics: CompilerDiagnostic[] };

export type SourceCall = {
  kind: NonNullable<CallSyntax["source"]>;
  label: string;
  start: number;
  end: number;
};

export type AuthorModule = {
  file: string;
  source: string;
  evaluated: string;
  sourceCalls: SourceCall[];
};
