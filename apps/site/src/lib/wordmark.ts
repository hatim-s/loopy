import { onDebouncedResize, reducedMotion } from "./motion";

const VISIBLE_HEIGHT_RATIO = 0.78;

export function mountWordmark(wm: HTMLElement, clip: HTMLElement) {
  if (reducedMotion()) {
    wm.querySelector(".bead")?.remove();
  }

  const maybeCtx = document.createElement("canvas").getContext("2d");

  if (!maybeCtx) {
    return () => {};
  }

  const ctx = maybeCtx;

  function fit() {
    wm.style.fontSize = "";
    wm.style.marginTop = "";
    clip.style.height = "";
    const cs = getComputedStyle(clip);
    const avail = clip.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const base = parseFloat(getComputedStyle(wm).fontSize);
    const fs = (base * avail) / wm.scrollWidth;
    wm.style.fontSize = `${fs.toFixed(2)}px`;
    ctx.font = `600 ${fs}px ${getComputedStyle(wm).fontFamily}`;
    const m = ctx.measureText("lp'd");
    const fbA = m.fontBoundingBoxAscent;
    const baseline = (wm.offsetHeight - (fbA + m.fontBoundingBoxDescent)) / 2 + fbA;
    const inkTop = baseline - m.actualBoundingBoxAscent;
    const inkBottom = baseline + m.actualBoundingBoxDescent;
    wm.style.marginTop = `${(-inkTop).toFixed(2)}px`;
    clip.style.height = `${((inkBottom - inkTop) * VISIBLE_HEIGHT_RATIO).toFixed(2)}px`;
  }

  const offResize = onDebouncedResize(fit);
  fit();
  let alive = true;
  document.fonts.ready.then(() => alive && fit());

  return () => {
    alive = false;
    offResize();
  };
}
