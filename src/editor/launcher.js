// Launcher: the start page with the games and apps to play, and the way into the App Designer.
// The markup lives in index.html (#launcher); this fills the tiles and switches the lock.
// Each tile has a "screen" with a still preview of the game. On hover or keyboard focus the screen
// plays the real game, silently, in its own emulator (startLivePreview – the screensaver can reuse it).

import { h } from './dom.js';
import { fitView, drawWorld, cssVar } from './renderer.js';
import { previewLevel } from '../launcher/catalog.js';
import { Emulator } from '../panto/emulator.js';
import { Runtime } from '../panto/runtime.js';

const $ = (sel) => document.querySelector(sel);

/** Neon colors for the preview screens (hex, the renderer derives transparent shades from them). */
const NEON = {
  bg: '#05060b', area: '#05060b', grid: '#05060b',
  wall: '#36f1ff', passable: '#1f6f80', rail: '#ff4fd8', graph: '#ffd23f', zone: '#3d7bff',
  enemy: '#ff3b5c', item: '#39ff88', ball: '#ffffff', me: '#ff9a1f', it: '#b07cff',
  text: '#cfe8ff', muted: '#05060b', select: '#ff9a1f', // muted = background: hides the work-area border
};

/** What a preview shows: the level marked "Launcher preview" (else the first playable one). */
function previewObjects(entry) {
  return previewLevel(entry.project())?.objects ?? [];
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

/** arcade: neon on black; plain look: the editor's own colors */
function screenPalette() {
  const bg = cssVar('--stage-bg', '#eeebe4');
  return arcade() ? NEON : { area: bg, muted: bg }; // muted = background: hides the work-area border
}

function drawPreview(canvas, objects) {
  if (!canvas.clientWidth) return; // launcher hidden: drawn when it is shown
  const focus = boundingBox(objects);
  const bounds = { width: 400, height: 300 };
  const view = fitView(canvas, bounds, 10, focus ? { focus } : {});
  drawWorld(canvas.getContext('2d'), view, { objects, spawn: null }, { grid: false, labels: false, palette: screenPalette() });
}

// ---- live preview: the real game in the tile, silent, in its own emulator ----
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const LIVE_DELAY_MS = 300; // passing over a tile with the mouse doesn't start anything
let live = null; // { tile, device, rt, raf }
let pending = null; // { tile, timer }

const MIN_RUN_MS = 2000; // a game that ends sooner is broken: show the still picture instead of looping

/** Plays the tile's game in its screen until stopLivePreview(), starting over whenever it finishes. */
export function startLivePreview(tile) {
  if (live?.tile === tile) return;
  stopLivePreview();
  if (reducedMotion.matches || !tile.canvas.clientWidth) return;
  playLive(tile);
}

function playLive(tile) {
  const project = tile.entry.project();
  const device = new Emulator();
  device.connect();
  const rt = new Runtime({ device, project, silent: true });
  let finished = false; // nextLevel() past the last level
  rt.on('finished', () => (finished = true));
  const startedAt = performance.now();
  // the same zoom as the still picture of the level that is played, so the screen doesn't jump
  // (an app without a playable level, like Voice notes, zooms to its preview level instead)
  const played = project.levels?.find((l) => !l.previewOnly) ?? previewLevel(project);
  let focus = boundingBox(played?.objects ?? []);
  let focusLevel = null; // re-zoomed when the game loads another level (Pac-Man's levels grow)
  live = { tile, device, rt, raf: 0 };
  const frame = () => {
    if (live?.rt !== rt) return;
    if (!tile.canvas.clientWidth) return stopLivePreview(); // launcher hidden
    if (!rt.running || finished) {
      // the game is over (it stopped, or ran past its last level): start over, forever
      if (performance.now() - startedAt < MIN_RUN_MS) return stopLivePreview();
      endLive();
      return playLive(tile);
    }
    const level = rt.level?.data;
    if (level && level !== focusLevel) {
      focusLevel = level;
      focus = boundingBox(level.objects ?? []) ?? focus;
    }
    const view = fitView(tile.canvas, device.bounds, 10, focus ? { focus } : {});
    const scene = { objects: [...rt.objects.values()], handles: device.handles, spawn: null };
    drawWorld(tile.canvas.getContext('2d'), view, scene, { grid: false, labels: false, handleScale: 0.5, palette: screenPalette() });
    live.raf = requestAnimationFrame(frame);
  };
  tile.el.classList.add('live');
  rt.start().catch(() => {}); // script errors stay inside the preview
  live.raf = requestAnimationFrame(frame);
}

/** Stops the running game and its emulator; returns its tile. */
function endLive() {
  const { tile, device, rt, raf } = live;
  live = null;
  cancelAnimationFrame(raf);
  rt.stop();
  device.disconnect();
  return tile;
}

/** Stops the live preview (if any) and puts the still picture back. */
export function stopLivePreview() {
  clearTimeout(pending?.timer);
  pending = null;
  if (!live) return;
  const tile = endLive();
  tile.el.classList.remove('live');
  drawPreview(tile.canvas, tile.objects);
}

/** Starts the preview after a short pause on the tile; null stops it. */
function hoverTile(tile) {
  if (tile === (pending?.tile ?? live?.tile ?? null)) return;
  stopLivePreview();
  if (tile) pending = { tile, timer: setTimeout(() => startLivePreview(tile), LIVE_DELAY_MS) };
}

/** The tile under the pointer. Hit-tested by position, because locked tiles are inert and get no events. */
function tileAt(x, y) {
  return tiles.find((t) => {
    const r = t.el.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }) ?? null;
}

function bindLivePreview() {
  const library = $('.launcher-library');
  library.addEventListener('pointermove', (e) => hoverTile(tileAt(e.clientX, e.clientY)));
  library.addEventListener('pointerleave', () => hoverTile(null));
  library.addEventListener('focusin', (e) => hoverTile(tiles.find((t) => t.el === e.target) ?? null));
  library.addEventListener('focusout', (e) => { if (!library.contains(e.relatedTarget)) hoverTile(null); });
  reducedMotion.addEventListener('change', () => reducedMotion.matches && stopLivePreview());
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

let tiles = []; // { entry, el, canvas, objects }
let bound = false;

/** Fills the Games and Apps columns from the catalog (src/launcher/). onPlay(entry) starts one. */
export function renderLauncher(entries, onPlay) {
  stopLivePreview();
  tiles = [];
  const tile = (e) => {
    const canvas = h('canvas', { class: 'launcher-screen', 'aria-hidden': 'true' });
    const el = h('button', { class: 'launcher-tile', onclick: () => { stopLivePreview(); onPlay(e); } },
      h('span', { class: 'launcher-screen-wrap' }, canvas),
      h('strong', {}, e.title),
      h('span', { class: 'launcher-desc' }, e.description));
    tiles.push({ entry: e, el, canvas, objects: previewObjects(e) });
    return el;
  };
  if (!bound) { bindLivePreview(); bound = true; }
  $('#launcher-games').replaceChildren(...entries.filter((e) => e.kind === 'game').map(tile));
  $('#launcher-apps').replaceChildren(...entries.filter((e) => e.kind === 'app').map(tile));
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
  requestAnimationFrame(() => tiles.forEach((t) => t !== live?.tile && drawPreview(t.canvas, t.objects)));
}

/** Locked until a DualPanto is connected: the tiles can't be reached, the overlay says why. */
export function setLauncherLocked(locked) {
  $('#launcher-cols').inert = locked;
  $('#launcher-lock').hidden = !locked;
  $('.launcher-library').classList.toggle('locked', locked);
}
