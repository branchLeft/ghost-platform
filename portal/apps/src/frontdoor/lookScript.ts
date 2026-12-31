/// <reference lib="dom" />

/**
 * The one script of ours on the form's page: it draws a sketch of the visitor's trial site in the
 * "How it looks" step, from the answers already in the form. It only reads the form and writes
 * the sketch; the form works without it. Every visitor word is written with `textContent`.
 *
 * The function is written in TypeScript and served as text: `LOOK_SCRIPT` is its own source, so
 * nothing helper-shaped may live outside it.
 */

export const LOOK_SCRIPT_PATH = '/request-look.js';

export function drawLook(): void {
  const DEFAULT_COLOUR = '#3255a4';
  const form = document.querySelector<HTMLFormElement>('form[action="/request"]');
  const site = document.getElementById('look-site');
  const shown = document.getElementById('look-shown');
  if (form === null || site === null) return;

  type Answer = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  const field = (name: string): Answer | null => form.querySelector<Answer>(`[name="${name}"]`);
  const text = (name: string): string => (field(name)?.value ?? '').trim();
  const make = (tag: string, cls: string, words: string): HTMLElement => {
    const node = document.createElement(tag);
    if (cls !== '') node.className = cls;
    node.textContent = words;
    return node;
  };
  // Black or white words on the visitor's colour, whichever reads better.
  const onColour = (hex: string): string => {
    const lin = [1, 3, 5].map((i) => {
      const v = parseInt(hex.substring(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]! > 0.3 ? '#15171a' : '#ffffff';
  };
  const selectedWords = (name: string): string => {
    const choice = field(name);
    return choice instanceof HTMLSelectElement
      ? (choice.selectedOptions[0]?.textContent ?? '')
      : '';
  };

  const draw = (): void => {
    const name = text('publicationName') || 'Your publication';
    let say = text('description');
    if (say.length > 90) say = say.slice(0, 88).replace(/\s+\S*$/, '') + '\u2026';
    say = say || 'What it covers, in your words';
    const typed = text('accentColour');
    const colour = /^#[0-9a-f]{6}$/i.test(typed) ? typed : DEFAULT_COLOUR;
    const casper = /casper/i.test(selectedWords('theme'));
    const serif = /lora|serif/i.test(selectedWords('font'));

    site.dataset.theme = casper ? 'casper' : 'source';
    site.style.setProperty('--accent', colour);
    site.style.setProperty('--on', onColour(colour));
    site.style.setProperty(
      '--face',
      serif
        ? "'Lora', Georgia, 'Times New Roman', serif"
        : "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif"
    );

    const head = make('div', 'head', '');
    const top = make('div', 'top', '');
    const links = make('div', 'links', '');
    links.append(make('span', '', 'Home'), make('span', '', 'About'));
    const right = make('div', 'right', '');
    right.append(make('span', '', 'Sign in'), make('span', 'sub', 'Subscribe'));
    const title = make(casper ? 'b' : 'div', 'name', name);
    top.append(links, casper ? make('div', '', '') : title, right);
    head.append(top);
    if (casper) {
      const hero = make('div', 'hero', '');
      hero.append(make('b', '', name), make('div', '', say));
      head.append(hero);
    }

    const parts: HTMLElement[] = [head];
    if (!casper) {
      const band = make('div', 'say', '');
      const join = make('div', 'join', '');
      join.append(make('span', '', 'you@example.com'), make('span', 'sub', 'Subscribe'));
      band.append(make('b', '', say), join);
      parts.push(band);
    }
    const posts = make('div', 'posts', '');
    for (let i = 0; i < 3; i += 1) {
      const post = make('div', 'post', '');
      post.append(document.createElement('i'), make('u', '', ''), make('u', '', ''));
      posts.append(post);
    }
    parts.push(posts);
    site.replaceChildren(...parts);
  };

  for (const name of ['publicationName', 'description', 'theme', 'font', 'accentColour']) {
    field(name)?.addEventListener('input', draw);
    field(name)?.addEventListener('change', draw);
  }
  draw();
  // Shown only now that the script has drawn it: with scripts off the sketch stays hidden.
  if (shown !== null) shown.hidden = false;
}

export const LOOK_SCRIPT: string = `(${drawLook.toString()})();`;
