import { useId } from "react";
import type { WorkspaceText } from "../lib/workspace";

// The forms check the path themselves, so native required validation stays off.
/** Shows its issue only once the reader has tried to submit. */
export function WorkspaceField(props: {
  value: string;
  parsed: WorkspaceText;
  showIssue: boolean;
  onChange: (value: string) => void;
  form?: string;
}) {
  const { value, parsed, showIssue, onChange, form } = props;
  const hint = useId();
  const invalid = showIssue && !parsed.valid;

  return (
    <label className="block space-y-1">
      <span className="block text-xs text-muted">Workspace, the directory its steps run in</span>
      <input
        value={value}
        form={form}
        aria-required
        placeholder="/path/to/project"
        spellCheck={false}
        autoComplete="off"
        aria-invalid={invalid}
        aria-describedby={invalid ? hint : undefined}
        onChange={(event) => onChange(event.target.value)}
        className="field field-mono block w-full"
      />
      {invalid && (
        <span id={hint} className="block text-xs text-danger">
          {parsed.issue}
        </span>
      )}
    </label>
  );
}
