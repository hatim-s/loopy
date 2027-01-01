import type { GraphRevisionView, SourceArtifact } from "@loopy/contract";
import { type ReactNode, useMemo, useState } from "react";
import { sourceListing } from "../../lib/outline";
import type { NodeMark } from "../../lib/run-marks";
import type { Loaded } from "../../lib/view-models";
import { CodeView } from "./code-view";

/** Without captured source, the pane prints an outline of the compiled graph and says so. */
export function SourcePane(props: {
  source: Loaded<SourceArtifact>;
  graph: GraphRevisionView;
  marks: ReadonlyMap<string, NodeMark>;
  selected: string | null;
  onSelect: (id: string) => void;
  toolbar?: ReactNode;
}) {
  const { source, graph, marks, selected, onSelect, toolbar } = props;
  const artifact = source.state === "ready" ? source.data : undefined;
  const error = source.state === "error" ? source.error : undefined;
  const list = useMemo(() => sourceListing(graph, artifact, error), [graph, artifact, error]);
  const entryFile = list?.ranges.find((range) => range.nodeId === graph.graph.entry)?.fileId;
  const selectedFile = list?.ranges.find((range) => range.nodeId === selected)?.fileId;
  const [fileId, setFileId] = useState(selectedFile ?? null);
  const [followed, setFollowed] = useState(selectedFile);

  // Selecting a node in another file opens that file; a tab picked by hand holds until then.
  if (selectedFile !== followed) {
    setFollowed(selectedFile);

    if (selectedFile !== undefined) {
      setFileId(selectedFile);
    }
  }

  if (list === null) {
    return <p className="p-4 text-muted">Loading the source this revision pinned.</p>;
  }

  const file =
    list.files.find((item) => item.id === fileId) ??
    list.files.find((item) => item.id === entryFile) ??
    list.files[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 items-center gap-1 border-b border-line px-2">
        <div
          role="tablist"
          aria-label="Files"
          className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto"
        >
          {list.files.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === file?.id}
              onClick={() => setFileId(item.id)}
              className="h-7 shrink-0 cursor-pointer rounded-control px-2.5 font-mono text-xs text-muted hover:bg-raised hover:text-ink aria-selected:bg-raised aria-selected:text-ink"
            >
              {item.path}
            </button>
          ))}
        </div>
        {toolbar}
      </div>
      {list.outline !== null && (
        <p className="border-b border-line bg-sunken px-4 py-2 text-xs text-muted">
          {list.outline} This is an outline printed from the compiled graph, not the author's file.
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {file && (
          <CodeView
            file={file}
            ranges={list.ranges}
            marks={marks}
            selected={selected}
            onSelect={onSelect}
          />
        )}
      </div>
    </div>
  );
}
