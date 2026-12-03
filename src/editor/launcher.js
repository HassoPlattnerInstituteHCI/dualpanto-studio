// Launcher: the start page with the games and apps to play, and the way into the App Designer.
// The markup lives in index.html (#launcher); this fills the tiles and switches the lock.

import { h } from './dom.js';

const $ = (sel) => document.querySelector(sel);

/** Template names may carry extras for the editor ("Maze (2 levels)"); the launcher shows the plain name. */
const plainName = (title) => title.replace(/\s*\(.*\)\s*$/, '');

/** Fills the Games and Apps columns. onPlay(template) starts one. */
export function renderLauncher(templates, onPlay) {
  const tile = (t) =>
    h('button', { class: 'launcher-tile', onclick: () => onPlay(t) },
      h('strong', {}, plainName(t.title)),
      h('span', {}, t.description));
  $('#launcher-games').replaceChildren(...templates.filter((t) => t.kind === 'game').map(tile));
  $('#launcher-apps').replaceChildren(...templates.filter((t) => t.kind === 'app').map(tile));
}

/** Locked until a DualPanto is connected: the tiles can't be reached, the overlay says why. */
export function setLauncherLocked(locked) {
  $('#launcher-cols').inert = locked;
  $('#launcher-lock').hidden = !locked;
  $('.launcher-library').classList.toggle('locked', locked);
}
