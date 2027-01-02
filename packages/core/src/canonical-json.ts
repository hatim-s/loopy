import type { JsonInput } from "./json";
import { isRecord } from "./validation";

export function canonicalJson(value: JsonInput | undefined): string {
  // A graph repeats the same field names for every node. Escape each name once per document.
  const names = new Map<string, string>();

  function encode(item: JsonInput | undefined): string {
    if (Array.isArray(item)) {
      return `[${item.map(encode).join(",")}]`;
    }

    if (isRecord(item)) {
      let fields = "";

      for (const key of Object.keys(item).sort()) {
        const field = item[key];

        if (field === undefined) {
          continue;
        }

        let name = names.get(key);

        if (name === undefined) {
          name = `${JSON.stringify(key)}:`;
          names.set(key, name);
        }

        fields += (fields ? "," : "") + name + encode(field);
      }

      return `{${fields}}`;
    }

    const encoded = JSON.stringify(item);

    if (encoded === undefined) {
      throw new Error("Canonical JSON requires a JSON value.");
    }

    return encoded;
  }

  return encode(value);
}
