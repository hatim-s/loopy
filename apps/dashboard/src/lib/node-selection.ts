import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

/**
 * A page's node selection lives in its `node` search param. Escape clears it unless an inner
 * control, such as an open dialog, already handled the key.
 */
export function useNodeSelection(
  selected: string | null,
  setNode: (id: string | undefined) => void,
) {
  const update = useRef(setNode);
  useLayoutEffect(() => {
    update.current = setNode;
  }, [setNode]);
  const active = selected !== null;

  const select = useCallback((id: string | null) => update.current(id ?? undefined), []);

  useEffect(() => {
    if (!active) {
      return;
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        select(null);
      }
    };

    document.addEventListener("keydown", onKey);

    return () => document.removeEventListener("keydown", onKey);
  }, [active, select]);

  return select;
}
