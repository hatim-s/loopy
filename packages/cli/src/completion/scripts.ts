export const COMPLETION_SHELLS = ["zsh", "bash"] as const;

export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

export type CompletionCandidate = {
  readonly value: string;
  readonly description?: string;
};

export function isCompletionShell(value: string): value is CompletionShell {
  return COMPLETION_SHELLS.some((shell) => shell === value);
}

function sanitizeLine(value: string): string {
  return value.replaceAll(/[\t\r\n]+/g, " ").trim();
}

export function formatCandidates(
  shell: CompletionShell,
  candidates: readonly CompletionCandidate[],
): string {
  const lines: string[] = [];

  for (const candidate of candidates) {
    const value = sanitizeLine(candidate.value);

    if (!value) {
      continue;
    }

    if (shell === "zsh" && candidate.description) {
      const description = sanitizeLine(candidate.description);
      lines.push(description ? `${value}\t${description}` : value);
    } else {
      lines.push(value);
    }
  }

  return lines.join("\n");
}

const ZSH_SCRIPT = `#compdef loopy

_loopy() {
  local -a lines described input
  local cmd cword line value desc
  input=("\${(@Q)words}")
  cmd="\${input[1]:-loopy}"
  cword=$(( CURRENT - 1 ))
  if (( \${+PREFIX} )); then
    input[CURRENT]="$PREFIX"
  fi

  lines=("\${(@f)\$("$cmd" __complete zsh "$cword" -- "\${input[@]}" 2>/dev/null)}")

  for line in "\${lines[@]}"; do
    if [[ -z "$line" ]]; then
      continue
    fi

    if [[ "$line" == *$'\\t'* ]]; then
      value="\${line%%$'\\t'*}"
      desc="\${line#*$'\\t'}"
      described+=("\${value//:/\\\\:}:\${desc}")
    else
      described+=("\${line//:/\\\\:}")
    fi
  done

  if (( \${#described} > 0 )); then
    _describe -V -t loopy 'loopy' described
  fi
}

if [ "$funcstack[1]" = "_loopy" ]; then
  _loopy "$@"
elif (( $+functions[compdef] )); then
  compdef _loopy loopy
fi`;

const BASH_SCRIPT = `# bash completion for loopy
_loopy_completion() {
  local cmd cword line
  cmd="\${1:-loopy}"
  cword="$COMP_CWORD"
  COMPREPLY=()

  while IFS= read -r line; do
    if [[ -n "$line" ]]; then
      # Bash 3 can pass the whole option in COMP_WORDS while Readline replaces only the value.
      if [[ "\${COMP_WORDS[COMP_CWORD]}" == --*=* && "$2" != --*=* ]]; then
        line="\${line#*=}"
      fi
      COMPREPLY+=("$line")
    fi
  done < <("$cmd" __complete bash "$cword" -- "\${COMP_WORDS[@]}" 2>/dev/null)
}

complete -o default -F _loopy_completion loopy`;

export function completionScript(shell: CompletionShell): string {
  return shell === "zsh" ? ZSH_SCRIPT : BASH_SCRIPT;
}
