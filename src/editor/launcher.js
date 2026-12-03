// Launcher: the start page with the games and apps to play, and the way into the App Designer.
// The markup lives in index.html (#launcher); this fills the tiles and switches the lock.
// Each tile has a "screen" with a still preview of the game. Later the screen can be driven live
// (preview on hover, screensaver) – it is just a canvas.

import { h } from './dom.js';
import { fitView, drawWorld, cssVar } from './renderer.js';

const $ = (sel) => document.querySelector(sel);

/** Neon colors for the preview screens (hex, the renderer derives transparent shades from them). */
const NEON = {
  bg: '#05060b', area: '#05060b', grid: '#05060b',
  wall: '#36f1ff', passable: '#1f6f80', rail: '#ff4fd8', graph: '#ffd23f', zone: '#3d7bff',
  enemy: '#ff3b5c', item: '#39ff88', ball: '#ffffff', me: '#ff9a1f', it: '#b07cff',
  text: '#cfe8ff', muted: '#05060b', select: '#ff9a1f', // muted = background: hides the work-area border
};

/** Template names may carry extras for the editor ("Maze (2 levels)"); the launcher shows the plain name. */
const plainName = (title) => title.replace(/\s*\(.*\)\s*$/, '');

/** What a preview shows: the first level plus the template's preview-only objects. */
function previewObjects(t) {
  return [...(t.project().levels?.[0]?.objects ?? []), ...t.preview];
}

/** Smallest rectangle (mm) around the objects, so small levels fill the screen. */
function boundingBox(objects) {
  const xs = [];
  const ys = [];
  for (const o of objects) {
    for (const p of o.points ?? []) { xs.push(p.x); ys.push(p.y); }
    if (o.x != null) {
      const w = o.w ?? o.r ?? 0;
      const hgt = o.h ?? o.r ?? 0;
      xs.push(o.x - (o.r ?? 0), o.x + w);
      ys.push(o.y - (o.r ?? 0), o.y + hgt);
    }
  }
  if (!xs.length) return null;
  const pad = 8;
  const x = Math.min(...xs) - pad;
  const y = Math.min(...ys) - pad;
  return { x, y, width: Math.max(...xs) + pad - x, height: Math.max(...ys) + pad - y };
}

function drawPreview(canvas, objects) {
  if (!canvas.clientWidth) return; // launcher hidden: drawn when it is shown
  const focus = boundingBox(objects);
  const bounds = { width: 400, height: 300 };
  const view = fitView(canvas, bounds, 10, focus ? { focus } : {});
  // arcade: neon on black; plain look: the editor's own colors
  const bg = cssVar('--stage-bg', '#eeebe4');
  const palette = arcade() ? NEON : { area: bg, muted: bg }; // muted = background: hides the work-area border
  drawWorld(canvas.getContext('2d'), view, { objects, spawn: null }, { grid: false, labels: false, palette });
}

// ---- look: arcade or plain, remembered in the browser ----
const LOOK_KEY = 'dualpanto:launcher-look';
const darkMode = matchMedia('(prefers-color-scheme: dark)');
// the arcade look exists only in dark mode (styles.css); in light mode the launcher looks like the Studio
const arcade = () => darkMode.matches && $('#launcher').classList.contains('arcade');
darkMode.addEventListener('change', () => drawLauncherPreviews());

function setLook(isArcade) {
  $('#launcher').classList.toggle('arcade', isArcade);
  $('#btn-look').setAttribute('aria-pressed', String(isArcade));
  try { localStorage.setItem(LOOK_KEY, isArcade ? 'arcade' : 'plain'); } catch {}
  drawLauncherPreviews();
}

let tiles = []; // { canvas, objects }

/** Fills the Games and Apps columns. onPlay(template) starts one. */
export function renderLauncher(templates, onPlay) {
  tiles = [];
  const tile = (t) => {
    const canvas = h('canvas', { class: 'launcher-screen', 'aria-hidden': 'true' });
    tiles.push({ canvas, objects: previewObjects(t) });
    return h('button', { class: 'launcher-tile', onclick: () => onPlay(t) },
      h('span', { class: 'launcher-screen-wrap' }, canvas),
      h('strong', {}, plainName(t.title)),
      h('span', { class: 'launcher-desc' }, t.description));
  };
  $('#launcher-games').replaceChildren(...templates.filter((t) => t.kind === 'game').map(tile));
  $('#launcher-apps').replaceChildren(...templates.filter((t) => t.kind === 'app').map(tile));
  let saved = null;
  try { saved = localStorage.getItem(LOOK_KEY); } catch {}
  $('#btn-look').onclick = () => setLook(!$('#launcher').classList.contains('arcade')); // the choice, not what is visible
  setLook(saved !== 'plain'); // arcade unless switched off before; also draws the previews
}

/** Rows so the fuller column fits: both columns get the same count, so all tiles are the same size. */
function fitRows() {
  const rowsFor = (grid) => {
    const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length || 1;
    return Math.ceil(grid.children.length / columns);
  };
  const rows = Math.max(1, rowsFor($('#launcher-games')), rowsFor($('#launcher-apps')));
  $('#launcher-cols').style.setProperty('--rows', rows);
}

/** Draws every preview screen at its current size (after showing the launcher or resizing). */
export function drawLauncherPreviews() {
  if (!$('#launcher').clientWidth) return; // hidden: done when it is shown
  fitRows();
  requestAnimationFrame(() => tiles.forEach((t) => drawPreview(t.canvas, t.objects)));
}

/** Locked until a DualPanto is connected: the tiles can't be reached, the overlay says why. */
export function setLauncherLocked(locked) {
  $('#launcher-cols').inert = locked;
  $('#launcher-lock').hidden = !locked;
  $('.launcher-library').classList.toggle('locked', locked);
}
