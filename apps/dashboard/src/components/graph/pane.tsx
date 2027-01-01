import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { GraphModel } from "../../lib/graph";

const GraphCanvas = lazy(() => import("./canvas"));

/**
 * The graph inside a page pane. It measures the pane before mounting the canvas, because the
 * first view depends on how much room there is. Selection belongs to the page, so the code view
 * and the graph always point at the same node.
 */
export function GraphPane(props: {
  model: GraphModel;
  entry: string;
  /** Remounts the canvas, which reframes it. Use the revision. */
  revision: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { model, entry, revision, selected, onSelect } = props;
  const box = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const element = box.current;

    if (!element) {
      return;
    }

    const observer = new ResizeObserver(([entryBox]) => {
      const rect = entryBox?.contentRect;

      // Only the first size matters; later resizes keep the reader's pan and zoom.
      if (rect && rect.width > 0 && rect.height > 0) {
        setPane({ width: rect.width, height: rect.height });
        observer.disconnect();
      }
    });

    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  return (
    <div ref={box} className="relative h-full min-h-[360px] w-full">
      {pane !== null && model.nodes.length > 0 && (
        <Suspense fallback={<p className="p-4 text-muted">Loading the graph.</p>}>
          <GraphCanvas
            key={revision}
            model={model}
            entry={entry}
            selected={selected}
            onSelect={onSelect}
            pane={pane}
          />
        </Suspense>
      )}
      {model.nodes.length === 0 && (
        <p className="grid h-full place-items-center text-muted">
          This revision has no nodes to draw.
        </p>
      )}
    </div>
  );
}
