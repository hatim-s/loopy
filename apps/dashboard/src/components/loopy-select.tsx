import { loopyTarget } from "../lib/loopy-table";
import { useLoopyRows } from "../lib/ui-data";

type LoopyTarget = { slug?: string; workspace?: string };

function targetKey(target: LoopyTarget): string {
  return target.slug === undefined ? "" : JSON.stringify([target.workspace ?? null, target.slug]);
}

export function LoopySelect(props: {
  value: LoopyTarget;
  onChange: (target: LoopyTarget) => void;
}) {
  const { value, onChange } = props;
  const loopies = useLoopyRows();
  const rows = loopies.state === "ready" ? loopies.data : [];

  const shared = new Set(
    rows
      .filter((row, index) => rows.findIndex((other) => other.slug === row.slug) !== index)
      .map((row) => row.slug),
  );

  return (
    <select
      className="field"
      aria-label="Loopy"
      value={targetKey(value)}
      onChange={(event) =>
        onChange(
          rows.map(loopyTarget).find((target) => targetKey(target) === event.target.value) ?? {},
        )
      }
    >
      <option value="">All loopies</option>
      {rows.map((loopy) => (
        <option key={targetKey(loopyTarget(loopy))} value={targetKey(loopyTarget(loopy))}>
          {shared.has(loopy.slug) && loopy.scope !== "global"
            ? `${loopy.slug} (${loopy.workspace})`
            : loopy.slug}
        </option>
      ))}
    </select>
  );
}
