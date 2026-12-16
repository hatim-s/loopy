import { useEffect, useRef } from "react";
import { CopyButton } from "./components/copy-button";
import { LoopMark } from "./components/loop-mark";
import { mountPond } from "./lib/pond/pond";

const INSTALL = "bun add -g @hatimcodes/loopy";

export function App() {
  const cover = useRef<HTMLElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!cover.current || !words.current || !canvas.current) {
      return;
    }

    return mountPond({ cover: cover.current, words: words.current, canvas: canvas.current });
  }, []);

  return (
    <main ref={cover} className="cover" aria-labelledby="title">
      <canvas ref={canvas} className="pond" aria-hidden="true" />
      <header className="bar">
        <div className="wordmark">
          <LoopMark />
          loopy
        </div>
        <nav aria-label="Site">
          <a href="https://github.com/hatim-s/loopy">GitHub</a>
        </nav>
      </header>
      <div ref={words} className="words">
        <h1 id="title">Work that keeps going.</h1>
        <p className="sub">
          Loopy runs code on your machine and keeps logs for you whenever you come back.
        </p>
        <CopyButton text={INSTALL} />
      </div>
      {/* A seal and one line at the foot of the pond, the way a print is signed. */}
      <footer className="bar colophon">
        <span className="seal">
          <LoopMark />
        </span>
        A runtime for your scripts
        <span className="licence">Apache-2.0</span>
      </footer>
    </main>
  );
}
