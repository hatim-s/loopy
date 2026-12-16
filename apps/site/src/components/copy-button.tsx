import { useEffect, useRef } from "react";

// A copy rolls "Copy" up and out and "Copied" in from below, and sends one ring out from the
// pill. The labels share one grid cell so the pill keeps its width.
export function CopyButton({ text }: { text: string }) {
  const button = useRef<HTMLButtonElement>(null);
  const reset = useRef(0);

  useEffect(() => () => clearTimeout(reset.current), []);

  async function copy() {
    const pill = button.current;

    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return; // Clipboard access can be refused. The command is still on screen to select.
    }

    // The button can be gone by the time the clipboard answers.
    if (!pill?.isConnected) {
      return;
    }

    // Clear the flag and read the layout first, so a second copy plays the ring again.
    delete pill.dataset.copied;
    void pill.offsetWidth;
    pill.dataset.copied = "";
    clearTimeout(reset.current);
    reset.current = window.setTimeout(() => delete pill.dataset.copied, 1800);
  }

  return (
    <button ref={button} className="access" type="button" onClick={copy}>
      {text}
      <span className="copy" aria-live="polite">
        <span className="todo">Copy</span>
        <span className="done">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8.5 6.4 11.6 13 4.6" />
          </svg>
          Copied
        </span>
      </span>
    </button>
  );
}
