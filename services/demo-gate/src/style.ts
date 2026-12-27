import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * The one stylesheet the passphrase and arrival pages use. It is written into
 * each page as its single `<style>` element, so a visitor with no passphrase
 * yet gets it from the page itself. The page's Content-Security-Policy allows
 * exactly this text by its hash (see GATE_STYLE_SOURCE), and the edge may
 * replace that policy with the trial site's, which allows inline styles.
 *
 * It holds only the rules those pages need, taken from the public site's shell
 * and doors styles. Its one font is the Jost face, served from the gate's own
 * address below, which needs no passphrase.
 */
export const FONT_PATH = '/__gate/jost.woff2';

/** The font file, read once at start-up from the `assets` folder beside `src` and `dist`. */
export const GATE_FONT: Buffer = readFileSync(new URL('../assets/jost.woff2', import.meta.url));

export const GATE_STYLESHEET = `@font-face {
  font-family: 'Jost';
  src: url('${FONT_PATH}') format('woff2');
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}
:root {
  --blue: #3255a4;
  --strong-blue: #1f3c8f;
  --pink: #ff48b0;
  --yellow: #ffe800;
  --ink: #000;
  --paper: #fafaf7;
  --sans: 'Jost', 'Futura', 'Century Gothic', 'Avenir Next', system-ui, sans-serif;
  --edge-l: max(16px, env(safe-area-inset-left, 0px));
  --edge-r: max(16px, env(safe-area-inset-right, 0px));
}
* {
  box-sizing: border-box;
}
html {
  min-height: 100vh;
  background: var(--paper);
  background-image: radial-gradient(rgba(50, 85, 164, 0.07) 1px, transparent 1.2px);
  background-size: 5px 5px;
}
body {
  margin: 0;
  min-height: 0;
  background: none;
  color: var(--ink);
  font: 400 1.0625rem/1.6 var(--sans);
  overflow-wrap: anywhere;
}
main {
  width: 100%;
  max-width: 46rem;
  margin: 0 auto;
  padding: 2.5rem var(--edge-r) 4rem var(--edge-l);
}
body > main:first-child {
  width: auto;
  max-width: 34rem;
  min-height: 0;
  margin: 3.5rem auto 4rem;
  padding: 2rem 1.75rem 2.25rem;
  background: var(--paper);
  border: 2px solid var(--ink);
  box-shadow: 0.4rem 0.4rem 0 var(--pink);
}
body > main:first-child::before {
  content: 'PublicPress';
  display: block;
  width: max-content;
  background: var(--blue);
  color: var(--paper);
  font: 700 1.25rem/1 var(--sans);
  letter-spacing: -0.01em;
  padding: 0.5rem 0.7rem 0.55rem;
  box-shadow: 0.25rem 0.25rem 0 var(--pink);
  margin: 0 0 1.75rem;
}
h1 {
  margin: 0 0 1.25rem;
  color: var(--strong-blue);
  font: 700 clamp(2rem, 6vw, 3rem) / 1.08 var(--sans);
  letter-spacing: -0.015em;
}
body > main:first-child > h1 {
  margin-top: 0;
}
p {
  margin: 0 0 1rem;
}
h1 + p {
  font-size: 1.1875rem;
  line-height: 1.5;
}
a {
  color: var(--blue);
  text-decoration: underline;
  text-decoration-color: var(--pink);
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
}
a:focus-visible {
  background: var(--yellow);
  color: var(--ink);
  outline: none;
}
form {
  margin: 0;
}
main form {
  display: grid;
  gap: 1.1rem;
  margin: 1.5rem 0;
}
label {
  display: grid;
  gap: 0.35rem;
  font: 500 1rem/1.3 var(--sans);
}
input {
  width: 100%;
  min-width: 0;
  font: 400 1rem/1.4 var(--sans);
  color: var(--ink);
  background: var(--paper);
  border: 2px solid var(--ink);
  border-radius: 0;
  padding: 0.65rem 0.85rem;
}
input:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}
button {
  justify-self: start;
  display: inline-block;
  background: var(--blue);
  color: var(--paper);
  border: 0;
  border-radius: 999px;
  font: 500 1.0625rem/1.3 var(--sans);
  padding: 0.75rem 1.6rem;
  cursor: pointer;
  box-shadow: 0.25rem 0.25rem 0 var(--pink);
}
button:hover,
button:focus-visible {
  background: var(--ink);
  color: var(--paper);
  outline: none;
}
button:focus-visible {
  outline: 2px solid var(--ink);
  outline-offset: 3px;
}
main button:active {
  transform: translate(0.2rem, 0.2rem);
  box-shadow: 0 0 0 var(--pink);
}
[role='alert'] {
  margin: 0 0 1.5rem;
  padding: 0.9rem 1.1rem;
  font: 500 1.0625rem/1.5 var(--sans);
  background: var(--paper);
  border: 2px solid var(--blue);
  box-shadow: 0.3rem 0.3rem 0 var(--ink);
}
body > main:first-child > h1 + [role='alert']:last-child {
  margin: 0;
  padding: 0;
  border: 0;
  box-shadow: none;
  background: none;
  font-weight: 400;
  font-size: 1.1875rem;
  line-height: 1.5;
}
@media (max-width: 43rem) {
  body > main:first-child {
    margin: 1.25rem var(--edge-r) 2.5rem var(--edge-l);
    padding: 1.5rem 1.1rem 1.75rem;
  }
}
`;

/**
 * The policy's `style-src` source for the stylesheet: the SHA-256 of the exact
 * text between the page's style tags, so no other inline style runs.
 */
export const GATE_STYLE_SOURCE = `'sha256-${createHash('sha256').update(GATE_STYLESHEET, 'utf8').digest('base64')}'`;
