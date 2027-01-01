import type { ApiResult } from "../backend/backend";
import { loopyTarget } from "../lib/loopy-table";
import { useCatalog } from "../lib/ui-data";

type LoopyTarget = { slug?: string; workspace?: string };

function targetKey(target: LoopyTarget): string {
  return target.slug === undefined ? "" : JSON.stringify([target.workspace ?? null, target.slug]);
}

function options(rows: ApiResult<"catalog">) {
  const counts = new Map<string, number>();

  for (const { slug } of rows) {
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }

  return rows.map((row) => {
    const target = loopyTarget(row);
    const shared = counts.get(row.slug) !== 1 && row.scope !== "global";

    return {
      target,
      key: targetKey(target),
      label: shared ? `${row.slug} (${row.workspace})` : row.slug,
    };
  });
}

export function LoopySelect(props: {
  value: LoopyTarget;
  onChange: (target: LoopyTarget) => void;
}) {
  const { value, onChange } = props;

  const catalog = useCatalog(options);
  const rows = catalog.state === "ready" ? catalog.data : [];

  return (
    <select
      className="field"
      aria-label="Loopy"
      value={targetKey(value)}
      onChange={(event) =>
        onChange(rows.find((row) => row.key === event.target.value)?.target ?? {})
      }
    >
      <option value="">All loopies</option>
      {rows.map(({ key, label }) => (
        <option key={key} value={key}>
          {label}
        </option>
      ))}
    </select>
  );
}
