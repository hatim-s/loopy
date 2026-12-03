import { type Ref, sh, subgraph, uuid } from "loopy";
import { writeRetry, writeTimeout } from "./options";

export const pushUacode = subgraph(
  "push-uacode",
  (cwd: Ref<string>, refspec: Ref<string>, lease: Ref<string>) =>
    sh(
      [
        "sh",
        "-c",
        `set -eu
destination=$(git remote get-url --push --all origin && printf x)
newline='
'
case "$destination" in
  "https://github.com/unify-apps/uacode$newline"x|"https://github.com/unify-apps/uacode.git$newline"x|\\
  "git@github.com:unify-apps/uacode$newline"x|"git@github.com:unify-apps/uacode.git$newline"x|\\
  "ssh://git@github.com/unify-apps/uacode$newline"x|"ssh://git@github.com/unify-apps/uacode.git$newline"x)
    ;;
  *)
    printf '%s\\n' 'Origin must have exactly one effective push URL for unify-apps/uacode on github.com. Check pushurl and URL rewrite settings.' >&2
    exit 1
    ;;
esac
destination=\${destination%"$newline"x}
pin="loopy-push://$1"
# Git rewrites the pin once. Pushing the resolved URL directly could rewrite it again.
exec git -c "url.$destination.insteadOf=$pin" -c "url.$destination.pushInsteadOf=$pin" \\
  push --no-follow-tags --recurse-submodules=no "$3" "$pin" "$2"`,
        "push-uacode",
        uuid(),
        refspec,
        lease,
      ],
      { cwd, label: "push", retry: writeRetry, timeout: writeTimeout },
    ),
);
