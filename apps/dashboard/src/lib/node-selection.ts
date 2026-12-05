import { useEffect, useRef } from "react";

/**
 * A page's node selection lives in its `node` search param. Escape clears it unless an inner
 * control, such as an open dialog, already handled the key.
 */
export function useNodeSelection(
  selected: string | null,
  setNode: (id: string | undefined) => void,
) {
  const onClear = useRef(setNode);
  onClear.current = setNode;
  const active = selected !== null;

  const select = (id: string | null) => setNode(id ?? undefined);

  useEffect(() => {
    if (!active) {
      return;
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        onClear.current(undefined);
      }
    };

    document.addEventListener("keydown", onKey);

    return () => document.removeEventListener("keydown", onKey);
  }, [active]);

  return select;
}
