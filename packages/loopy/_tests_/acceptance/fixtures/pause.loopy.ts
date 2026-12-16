import { loopy, sh } from "@hatimcodes/loopy";

export default loopy("acceptance-pause", {
  input: {},
  run: () => {
    sh(
      [
        "sh",
        "-c",
        "echo first >> pause-effects; for step in $(seq 300); do test -f finish-first && exit 0; sleep 0.05; done; exit 1",
      ],
      { label: "first" },
    );
    sh(
      [
        "sh",
        "-c",
        "echo second >> pause-effects; for step in $(seq 300); do test -f finish-second && exit 0; sleep 0.05; done; exit 1",
      ],
      { label: "second" },
    );
    sh(["sh", "-c", "echo third >> pause-effects"], { label: "third" });

    return "resumed";
  },
});
