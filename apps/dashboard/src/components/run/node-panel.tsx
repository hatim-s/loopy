import { executionKeyString, type NodeRun, type ScopeCountsView } from "@loopy/contract";
import type { ReactNode } from "react";
import type { GraphNodeModel } from "../../lib/graph";
import { nodeFacts } from "../../lib/node-facts";
import type { ExecutionSelection } from "../../lib/view-models";
import { KindGlyph } from "../graph/kind-glyph";
import { Icon, IconButton } from "../ui/icon";
import { Load } from "../ui/load";
import { StatusPill } from "../ui/status";
import { ExecutionCard } from "./execution-card";
import { type ItemPicker, ItemStrip, MapItems } from "./map-items";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-line px-4 py-3 first:border-t-0">
      <div className="flex items-baseline gap-2">
        <h3 className="text-xs font-semibold text-muted">{title}</h3>
      </div>
      {children}
    </section>
  );
}

/** The compiled node's settings. Closed on a run, where the execution matters more. */
function Definition({ node, open }: { node: GraphNodeModel; open: boolean }) {
  const facts = nodeFacts(node.node);

  if (facts.length === 0) {
    return null;
  }

  return (
    <details open={open} className="group border-t border-line px-4 py-3">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold text-muted hover:text-ink">
        <span className="-rotate-90 transition-transform group-open:rotate-0">
          <Icon name="chevron" size={12} />
        </span>
        Definition
      </summary>
      <dl className="mt-2 grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="truncate font-mono text-muted" title={label}>
              {label}
            </dt>
            <dd className="font-mono break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/**
 * Where the selected node sits relative to the map that runs it. `map`: the node is a map and
 * the picker lists its items. `inside`: the node runs per item of the picker's map.
 * `unreachable`: an enclosing map has no item open, so nothing can be listed.
 */
export type MapPlace =
  | { kind: "none" }
  | {
      kind: "map" | "inside";
      picker: ItemPicker;
      summary: ScopeCountsView | undefined;
      running: boolean;
    }
  | { kind: "unreachable" };

function Header({
  node,
  status,
  onClose,
}: {
  node: GraphNodeModel;
  status: NodeRun["status"] | null;
  onClose: () => void;
}) {
  return (
    <header className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-control bg-raised">
        <KindGlyph kind={node.node.kind} />
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-[15px]" title={node.title}>
          {node.title}
        </h2>
        <p className="truncate text-xs text-muted">
          {node.node.kind} <code>{node.id}</code>
        </p>
      </div>
      {status && <StatusPill status={status} small />}
      <IconButton
        icon="close"
        className="-mt-0.5 -mr-1.5"
        aria-label="Close node details"
        title="Close (Esc)"
        onClick={onClose}
      />
    </header>
  );
}

export function NodeDetails({ node, onClose }: { node: GraphNodeModel; onClose: () => void }) {
  return (
    <aside aria-label={`Node ${node.title}`} className="flex min-h-0 flex-1 flex-col">
      <Header node={node} status={null} onClose={onClose} />
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-line">
        <Definition node={node} open />
      </div>
    </aside>
  );
}

export function RunNodePanel(props: {
  runId: string;
  node: GraphNodeModel;
  selection: ExecutionSelection | null;
  place: MapPlace;
  openItem: number | null;
  onOpenItem: (index: number) => void;
  onSelectMap: () => void;
  onClose: () => void;
  now: number;
}) {
  const { runId, node, selection, place, openItem, onOpenItem, onSelectMap, onClose, now } = props;
  const status = node.state.kind === "ran" && selection !== null ? node.state.status : null;
  const inside = place.kind === "inside" ? place : null;

  const listing =
    place.kind === "map" || (place.kind === "inside" && openItem === null) ? place : null;

  return (
    <aside aria-label={`Node ${node.title}`} className="flex min-h-0 flex-1 flex-col">
      <Header node={node} status={status} onClose={onClose} />
      {inside && openItem !== null && (
        <ItemStrip
          picker={inside.picker}
          openIndex={openItem}
          onOpen={onOpenItem}
          onShowItems={onSelectMap}
        />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-line">
        {listing && (
          <Section title="Items">
            {listing.kind === "inside" && (
              <p className="text-xs text-muted">
                This node runs once per item. Pick an item to see its execution.
              </p>
            )}
            <MapItems
              picker={listing.picker}
              summary={listing.summary}
              running={listing.running}
              openIndex={openItem}
              onOpen={onOpenItem}
            />
          </Section>
        )}
        {place.kind === "unreachable" && (
          <Section title="Execution">
            <p className="text-xs text-muted">
              This node runs inside a map that is itself inside another map. Open an item of the
              outer map first.
            </p>
          </Section>
        )}
        {selection && (
          <Section
            title={
              selection.scope.length > 0
                ? `Execution in item #${selection.scope.at(-1)?.index}`
                : "Execution"
            }
          >
            <Load
              value={selection.row}
              pending={<p className="text-xs text-muted">Loading execution.</p>}
            >
              {(row) =>
                row ? (
                  <ExecutionCard
                    key={executionKeyString(row.execution.key)}
                    runId={runId}
                    row={row}
                    now={now}
                    openOutput={node.role !== "control"}
                  />
                ) : (
                  <p className="text-xs text-muted">No execution recorded for this node here.</p>
                )
              }
            </Load>
          </Section>
        )}
        <Definition node={node} open={false} />
      </div>
    </aside>
  );
}
