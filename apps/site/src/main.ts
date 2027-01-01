import { mountPond } from "./lib/pond/pond";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles/site.css";

const cover = document.querySelector("main");

const words = document.querySelector<HTMLElement>(".words");

const canvas = document.querySelector("canvas");

const button = document.querySelector("button");

const command = document.getElementById("command")?.textContent;

if (!cover || !words || !canvas || !button || !command) {
  throw new Error("The landing page is incomplete. Reload to try again.");
}

let reset = 0;

button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(command);
  } catch {
    return; // If access is denied, the command is still on screen to select.
  }

  // Reset the animation first so a second copy sends another ring.
  delete button.dataset.copied;
  void button.offsetWidth;
  button.dataset.copied = "";
  clearTimeout(reset);
  reset = window.setTimeout(() => delete button.dataset.copied, 1800);
});

const stop = mountPond({ cover, words, canvas });

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) {
    clearTimeout(reset);
    stop();
  }
});
