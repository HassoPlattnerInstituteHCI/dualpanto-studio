// DualPanto Studio – app controller: wires project, editors, stage, devices and runtime.

import { Emulator } from './panto/emulator.js';
import { SerialDevice, DEVICE_PROFILES } from './panto/webserial.js';
import { Runtime } from './panto/runtime.js';
import { VoiceInput } from './panto/voice.js';
import { TEMPLATES } from './editor/templates.js';
import {
  createProject, normalize, loadAll, saveAll, getCurrentId, setCurrentId,
  exportProject, importProjectFile, uniqueLevelName, levelScriptTemplate, uid,
} from './editor/project.js';
import {
  listAssets, putAsset, deleteAsset, deleteProjectAssets, assetUrl, assetUrlMap, getAsset, replaceAsset,
  formatBytes, isAudioFile, storageInfo, rememberFolder, forgetFolder, recentFolders,
} from './editor/assets.js';
import {
  supportsFolders, pickFolder, ensurePermission, readProjectFromFolder, writeProjectToFolder,
  folderSnapshot, snapshotsDiffer, releaseAssets, hasProjectFile,
} from './editor/folder.js';
import { createCodeEditor } from './editor/code-editor.js';
import { h } from './editor/dom.js';
import { openSoundEditor } from './editor/sound-editor.js';
import { openCalibrationPage } from './editor/calibration-page.js';
import { Recorder, recordingSupported, microphones, micErrorText } from './editor/recorder.js';
import { LevelEditor, TOOLS } from './editor/level-editor.js';
import { Stage } from './editor/stage.js';
import { fitView, drawWorld } from './editor/renderer.js';
import { workAreaFor } from './panto/areas.js';
import { loadVoices, voicesFor, makeUtterance, ttsSettings, ttsSupported, hasVoice, findVoice } from './panto/tts.js';
import {
  PIPER_VOICES, DEFAULT_PIPER_VOICE, piper, piperVoice, piperSupported, storedPiperVoices, removePiperVoice, splitSentences,
} from './panto/piper.js';
import { API_DTS, API_HTML } from './editor/api-docs.js';
import { FREESOUND_API_TOKEN } from './editor/freesound-config.js';
import { ask, askText } from './editor/dialogs.js';
import { renderLauncher, setLauncherLocked, drawLauncherPreviews } from './editor/launcher.js';
import { loadCatalog } from './launcher/catalog.js';

/** Shown in the console at startup – makes it obvious when the browser serves an old copy. */
export const BUILD = '2026-10-22 · new layout';

const $ = (sel, root = document) => root.querySelector(sel);

const app = {
  projects: [],
  project: null,
  levelId: null, // level shown in the canvas and the properties panel
  codeTarget: 'main', // code editor shows the 'main' script or the selected 'level' script
  emulator: null,
  serial: null,
  device: null,
  runtime: null,
  code: null,
  levelEditor: null,
  stage: null,
  showDeviceLog: false,
  folder: null, // { handle, name, snapshot, autoSave }
  folderDirty: false,
};

// Resizable workspace panels. Store pixel sizes locally so each user keeps their layout.
function setupResizeHandles() {
  const root = document.documentElement;
  const config = {
    sidebar: { property: '--sidebar-width', initial: 240, min: 180, max: () => innerWidth * 0.32, sign: 1 },
    right: { property: '--right-width', initial: 35, min: 300, max: () => innerWidth * 0.58, sign: -1, percent: true, container: '.workspace' },
    levels: { property: '--levels-height', initial: 42, min: 110, max: () => $('.sidebar').clientHeight - 150, sign: 1, percent: true, container: '.sidebar', vertical: true },
    code: { property: '--code-height', initial: 42, min: 100, max: () => $('.right').clientHeight - 140, sign: 1, percent: true, container: '.right', vertical: true },
  };
  for (const [key, item] of Object.entries(config)) {
    try {
      const stored = localStorage.getItem(`studio-layout-${key}`);
      if (stored && Number.isFinite(Number(stored))) root.style.setProperty(item.property, `${stored}${item.percent ? '%' : 'px'}`);
    } catch { /* Private browsing may disable storage. */ }
  }
  for (const handle of document.querySelectorAll('[data-resize]')) {
    const item = config[handle.dataset.resize];
    handle.addEventListener('pointerdown', (event) => {
      if (innerWidth <= 980) return;
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const vertical = !!item.vertical;
      const size = () => (vertical ? $(item.container).clientHeight : $(item.container).clientWidth);
      const start = vertical ? event.clientY : event.clientX;
      const computed = getComputedStyle(root).getPropertyValue(item.property).trim();
      let initial = parseFloat(computed) || item.initial;
      if (item.percent) initial = size() * initial / 100;
      const move = (e) => {
        const delta = ((vertical ? e.clientY : e.clientX) - start) * item.sign;
        const value = Math.max(item.min, Math.min(item.max(), initial + delta));
        const stored = item.percent ? value / size() * 100 : value;
        root.style.setProperty(item.property, `${stored}${item.percent ? '%' : 'px'}`);
        try { localStorage.setItem(`studio-layout-${handle.dataset.resize}`, String(stored)); } catch { /* optional */ }
      };
      const end = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    });
  }
}

// ---------------------------------------------------------------------------
// scripts: "main" is the project script, "level:<id>" the script of one level

const fileKey = (level) => (level ? `level:${level.id}` : 'main');

function scriptOf(key) {
  if (key === 'main') return app.project.script;
  return app.project.levels.find((l) => `level:${l.id}` === key)?.script ?? '';
}

function setScript(key, value) {
  if (key === 'main') app.project.script = value;
  else {
    const level = app.project.levels.find((l) => `level:${l.id}` === key);
    if (level) level.script = value;
  }
}

/** Copies what is currently in the editor back into the project. */
function syncScripts() {
  if (!app.code) return;
  for (const key of ['main', ...app.project.levels.map((l) => `level:${l.id}`)]) {
    if (!app.code.has(key)) continue;
    const v = app.code.getValue(key);
    if (typeof v === 'string') setScript(key, v);
  }
}

function openScript(key) {
  app.code?.open(key, scriptOf(key));
}

// ---------------------------------------------------------------------------
// persistence

let saveTimer = null;
let folderTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  app.folderDirty = true;
  saveTimer = setTimeout(saveNow, 400);
  if (app.folder?.autoSave) {
    clearTimeout(folderTimer);
    folderTimer = setTimeout(() => saveToFolder({ silent: true }), 1200);
  }
  renderSaveState('saving');
}
function saveNow() {
  clearTimeout(saveTimer);
  if (!app.project) return;
  app.project.updated = Date.now();
  const i = app.projects.findIndex((p) => p.id === app.project.id);
  if (i >= 0) app.projects[i] = app.project;
  else app.projects.unshift(app.project);
  const ok = saveAll(app.projects);
  if (!ok) {
    $('#save-state').dataset.state = 'dirty';
    $('#save-state').textContent = 'Not saved (storage full?)';
    return;
  }
  renderSaveState();
}

/** Shows where the project is stored and whether everything is written. */
function renderSaveState(mode) {
  const el = $('#save-state');
  if (!app.folder) {
    el.dataset.state = '';
    el.textContent = mode === 'saving' ? 'Saving …' : '✓ Saved';
    el.title = 'Saved in this browser. Under "All projects" in the project menu you can move it into a folder.';
    return;
  }
  const dirty = app.folderDirty;
  el.dataset.state = dirty ? 'dirty' : 'folder';
  el.textContent = dirty ? 'Not saved' : '✓ Saved';
  el.title = dirty ? `Not yet written to the folder "${app.folder.name}" (Ctrl/⌘ + S)` : `All files in the folder "${app.folder.name}" are up to date.`;
}

function openProject(project, { keepFolder = false } = {}) {
  stopRun();
  if (!keepFolder && app.folder) {
    clearInterval(app.folderWatch);
    app.folder = null;
    renderFolderUi();
  }
  app.project = normalize(project);
  app.project.folderSlugs = project.folderSlugs ?? {};
  if (!app.projects.some((p) => p.id === app.project.id)) app.projects.unshift(app.project);
  setCurrentId(app.project.id);
  renderProjectName();
  // Throw away the old project's editor documents: "main" has the same name in the new
  // project, and a leftover document would overwrite its script.
  app.code?.reset();
  app.levelId = app.project.levels[0]?.id ?? null;
  app.codeTarget = 'main';
  renderSidebar();
  showLevel();
  showCode();
  saveNow();
  clearConsole();
  if (!keepFolder) syncAssetList();
  else renderSounds();
  if (!$('#tab-speech').hidden) renderTts();
  app.folderDirty = false;
  renderSaveState();
  log('info', `Project "${app.project.name}" opened.`);
}

// ---------------------------------------------------------------------------
// sidebar

// ---- reordering levels: drag a card, or Alt+↑/↓; the top level is the one the program starts with ----

const LEVEL_DRAG_TYPE = 'application/x-dualpanto-level'; // not 'Files', so the sound drop zone ignores it
let draggedLevelId = null;

/** Moves a level so that it ends up before the level that is now at `toIndex` (levels.length = to the end). */
function moveLevel(id, toIndex) {
  const levels = app.project.levels;
  const from = levels.findIndex((l) => l.id === id);
  const to = toIndex > from ? toIndex - 1 : toIndex;
  if (from < 0 || to === from || to < 0 || to >= levels.length) return;
  levels.splice(to, 0, ...levels.splice(from, 1));
  scheduleSave();
  renderSidebar();
  if (to === 0) log('info', `The program now starts with "${levels[0].name}".`);
}

/** Removes the drop line; `all` also un-fades the dragged card (when the drag ends). */
function clearDropMarks(all = true) {
  for (const li of document.querySelectorAll('#level-list .level-item')) li.classList.remove('drop-before', 'drop-after', ...(all ? ['dragging'] : []));
}

function renderSidebar() {
  const p = app.project;
  const list = $('#level-list');
  list.replaceChildren();
  p.levels.forEach((level, i) => {
    const active = app.levelId === level.id;
    const canvas = h('canvas', { class: 'thumb', 'aria-hidden': 'true' });
    const item = h(
      'li',
      { class: 'level-item' + (active ? ' active' : ''), draggable: 'true' },
      h('span', { class: 'level-num', 'aria-hidden': 'true' }, String(i + 1)),
      h(
        'button',
        { class: 'level-open', onclick: () => selectLevel(level.id), 'aria-current': active ? 'true' : 'false',
          title: 'Drag to change the order (or Alt+↑ / Alt+↓)',
          onkeydown: (e) => {
            if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
            e.preventDefault();
            moveLevel(level.id, e.key === 'ArrowUp' ? i - 1 : i + 2);
            document.querySelectorAll('#level-list .level-open')[p.levels.indexOf(level)]?.focus();
          } },
        canvas,
        // name and badges lie on the preview, so a card is only as tall as its picture
        h('span', { class: 'level-label' },
          h('span', { class: 'level-name' }, level.name),
          level === p.levels.find((l) => !l.previewOnly) ? h('span', { class: 'badge', title: 'The program starts with the top playable level' }, 'Start') : null,
          level.previewOnly ? h('span', { class: 'badge badge-muted', title: 'Only a picture for the launcher: skipped when playing' }, 'Preview only')
            : level.launcherPreview ? h('span', { class: 'badge badge-muted', title: 'The launcher shows this level on the tile' }, 'Preview') : null)
      ),
      h(
        'div',
        { class: 'level-actions' },
        h('button', { class: 'icon-btn', title: 'Duplicate', 'aria-label': `Duplicate ${level.name}`, onclick: () => duplicateLevel(level) }, iconCopy()),
        h('button', { class: 'icon-btn', title: 'Delete', 'aria-label': `Delete ${level.name}`, onclick: () => deleteLevel(level) }, iconTrash())
      )
    );
    item.addEventListener('dragstart', (e) => {
      draggedLevelId = level.id;
      e.dataTransfer.setData(LEVEL_DRAG_TYPE, level.id);
      e.dataTransfer.effectAllowed = 'move';
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => {
      draggedLevelId = null;
      clearDropMarks();
    });
    // the upper half of a card drops before it, the lower half after it
    const before = (e) => e.clientY < item.getBoundingClientRect().top + item.offsetHeight / 2;
    item.addEventListener('dragover', (e) => {
      if (!draggedLevelId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const b = before(e);
      if (item.classList.contains(b ? 'drop-before' : 'drop-after')) return;
      clearDropMarks(false);
      item.classList.add(b ? 'drop-before' : 'drop-after');
    });
    item.addEventListener('drop', (e) => {
      if (!draggedLevelId) return;
      e.preventDefault();
      const id = draggedLevelId;
      draggedLevelId = null;
      clearDropMarks();
      moveLevel(id, before(e) ? i : i + 1);
    });
    list.append(item);
    requestAnimationFrame(() => drawThumb(canvas, level));
  });
  if (!p.levels.length) list.append(h('li', { class: 'empty' }, 'No levels yet. Apps don\'t necessarily need one.'));
}

function drawThumb(canvas, level) {
  const view = fitView(canvas, bounds(), 3);
  const areas = app.device?.profile?.areas;
  drawWorld(canvas.getContext('2d'), view, { objects: level.objects, spawn: null, areas, workArea: workAreaFor(level.view) }, { grid: false, labels: false });
}

function refreshThumbs() {
  const items = [...document.querySelectorAll('#level-list .thumb')];
  items.forEach((c, i) => app.project.levels[i] && drawThumb(c, app.project.levels[i]));
}

function currentLevel() {
  return app.project.levels.find((l) => l.id === app.levelId) ?? null;
}

/** Shows a level in the canvas and the properties panel. */
function selectLevel(id) {
  app.levelId = id;
  renderSidebar();
  showLevel();
  if (app.codeTarget === 'level') showCode();
}

/** Switches the code editor between the main script and the selected level's script. */
function selectCode(target) {
  app.codeTarget = target === 'level' && currentLevel() ? 'level' : 'main';
  renderSidebar();
  showCode();
}

function showLevel() {
  const level = currentLevel();
  $('#view-level').hidden = !level;
  $('#view-empty').hidden = !!level;
  $('.center-head').hidden = !level;
  renderAreaModes();
  if (level) {
    if (app.levelEditor.level !== level) app.levelEditor.setLevel(level);
    renderProps(app.levelEditor.selected);
    requestAnimationFrame(() => app.levelEditor.draw());
  } else {
    app.levelEditor.setLevel(null);
    renderProps(null);
  }
}

function showCode() {
  const level = currentLevel();
  if (app.codeTarget === 'level' && !level) app.codeTarget = 'main';
  const onLevel = app.codeTarget === 'level';
  for (const b of document.querySelectorAll('#code-target button')) {
    b.setAttribute('aria-checked', b.dataset.code === app.codeTarget);
    if (b.dataset.code === 'level') {
      // says which level's script it is, so the header needs no extra title
      b.textContent = level ? `Level: ${level.name}` : 'Level';
      b.disabled = !level;
      b.title = level ? `Script of the level "${level.name}"` : 'Select a level first';
    }
  }
  openScript(onLevel ? fileKey(level) : 'main');
  requestAnimationFrame(() => app.code?.layout());
}

function renderAreaModes() {
  const mode = currentLevel()?.view ?? 'full';
  const select = $('#area-mode');
  if (select) select.value = mode;
  // square and rhombus are shown fixed in place: nothing to zoom or pan
  $('.zoom-group').hidden = mode !== 'full';
}

/** The level's work area: square, rhombus or the full reachable areas (keys 1, 2, 0 on the canvas). */
function setAreaMode(mode) {
  const outside = app.levelEditor.setAreaMode(mode);
  if (outside) log('warn', `${outside} object${outside > 1 ? 's lie' : ' lies'} (partly) outside the ${mode} and ${outside > 1 ? 'are' : 'is'} cut off. Move ${outside > 1 ? 'them' : 'it'} inside or switch back to "Full area".`);
  if (outside) selectTab('console');
}

async function clearLevel() {
  const level = currentLevel();
  if (!level?.objects.length) return;
  const n = level.objects.length;
  const question = n === 1 ? `Remove the object from "${level.name}"?` : `Remove all ${n} objects from "${level.name}"?`;
  if (!(await ask(question, { ok: 'Remove all', danger: true }))) return;
  app.levelEditor.clearObjects();
}

function addLevel() {
  const name = uniqueLevelName(app.project);
  // new levels start with the square: most levels need no more, and it is reachable by both handles
  const level = { id: uid('l'), name, intro: '', spawn: {}, view: 'square', objects: [], script: levelScriptTemplate(name) };
  app.project.levels.push(level);
  scheduleSave();
  selectLevel(level.id);
}

function duplicateLevel(level) {
  const copy = JSON.parse(JSON.stringify(level));
  copy.id = uid('l');
  copy.name = uniqueLevelName(app.project, level.name + ' copy');
  copy.objects.forEach((o) => (o.id = uid('o')));
  app.project.levels.splice(app.project.levels.indexOf(level) + 1, 0, copy);
  scheduleSave();
  selectLevel(copy.id);
}

async function deleteLevel(level) {
  if (!(await ask(`Delete level "${level.name}"?`, { ok: 'Delete', danger: true }))) return;
  const i = app.project.levels.indexOf(level);
  app.project.levels = app.project.levels.filter((l) => l !== level);
  app.code?.forget(fileKey(level));
  scheduleSave();
  if (app.levelId === level.id) {
    // show the neighbour, like deleting a slide
    app.levelId = (app.project.levels[i] ?? app.project.levels[i - 1])?.id ?? null;
    showLevel();
    showCode();
  }
  renderSidebar();
}

// ---------------------------------------------------------------------------
// project folder (File System Access API, see editor/folder.js)

async function connectFolder(handle, { read = true } = {}) {
  if (!(await ensurePermission(handle))) {
    log('warn', 'This does not work without write access to the folder.');
    return false;
  }
  if (read) {
    const project = await readProjectFromFolder(handle);
    stopRun();
    releaseAssets(app.project);
    openProject(project, { keepFolder: true });
  }
  app.folder = { handle, name: handle.name, autoSave: true, snapshot: await folderSnapshot(handle) };
  app.folderDirty = false;
  await rememberFolder(app.project.id, handle, handle.name).catch((e) => {
    log('warn', 'Could not remember the folder for later: ' + e.message);
  });
  renderSaveState();
  renderFolderUi();
  startFolderWatch();
  log('info', `Folder "${handle.name}" connected. Changes are written to it automatically.`);
  return true;
}

async function openFolder(handle) {
  try {
    const dir = handle ?? (await pickFolder());
    if (!(await ensurePermission(dir))) return log('warn', 'Access to the folder was not allowed.');
    if (await hasProjectFile(dir)) return void (await connectFolder(dir));
    if (!(await ask(`There is no project in "${dir.name}" yet.\n\nSave "${app.project.name}" there?`, { ok: 'Save here' }))) return;
    await connectFolder(dir, { read: false });
    await saveToFolder();
  } catch (e) {
    if (e.name === 'AbortError') return;
    log('error', 'Could not open the folder: ' + e.message);
  }
}

async function saveAsFolder() {
  try {
    const dir = await pickFolder();
    if (!(await ensurePermission(dir))) return log('warn', 'Access to the folder was not allowed.');
    await connectFolder(dir, { read: false });
    await saveToFolder();
  } catch (e) {
    if (e.name === 'AbortError') return;
    log('error', 'Cannot save: ' + e.message);
  }
}

async function saveToFolder({ silent = false } = {}) {
  if (!app.folder) return saveNow();
  clearTimeout(folderTimer);
  syncScripts();
  saveNow();
  try {
    const { written, removed } = await writeProjectToFolder(app.folder.handle, app.project);
    app.folder.snapshot = await folderSnapshot(app.folder.handle);
    app.folderDirty = false;
    renderSaveState();
    if (!silent) {
      const parts = [];
      if (written.length) parts.push(`${written.length} file${written.length > 1 ? 's' : ''} written`);
      if (removed.length) parts.push(`${removed.length} deleted`);
      log('info', `Folder "${app.folder.name}": ${parts.join(', ') || 'nothing changed'}.`);
    }
  } catch (e) {
    log('error', 'Writing to the folder failed: ' + e.message);
  }
}

async function reloadFromFolder({ auto = false } = {}) {
  if (!app.folder) return;
  try {
    const project = await readProjectFromFolder(app.folder.handle, { projectId: app.project.id });
    stopRun();
    releaseAssets(app.project);
    openProject(project, { keepFolder: true });
    app.folder.snapshot = await folderSnapshot(app.folder.handle);
    app.folderDirty = false;
    renderSaveState();
    log('info', auto ? `Folder "${app.folder.name}" was changed outside – reloaded.` : 'Project reloaded from the folder.');
  } catch (e) {
    log('error', 'Reload failed: ' + e.message);
  }
}

function disconnectFolder() {
  if (!app.folder) return;
  const name = app.folder.name;
  forgetFolder(app.project.id).catch(() => {});
  app.folder = null;
  clearInterval(app.folderWatch);
  app.folderWatch = null;
  renderSaveState();
  renderFolderUi();
  log('info', `Folder "${name}" disconnected. The project stays in browser storage.`);
}

/** Notices when someone else (git pull, the other computer) changed the files. */
function startFolderWatch() {
  clearInterval(app.folderWatch);
  app.folderWatch = setInterval(async () => {
    if (!app.folder || document.visibilityState !== 'visible') return;
    try {
      const snap = await folderSnapshot(app.folder.handle);
      if (!snapshotsDiffer(app.folder.snapshot, snap)) return;
      app.folder.snapshot = snap;
      if (app.folderDirty || app.runtime?.running) {
        log('warn', 'The folder was changed outside. "Projects → Reload from folder" fetches that state but overwrites your unsaved changes.');
        return;
      }
      await reloadFromFolder({ auto: true });
    } catch {
      // folder gone (unmounted, deleted) – stop watching quietly
      clearInterval(app.folderWatch);
    }
  }, 4000);
}

function renderFolderUi() {
  $('#btn-reload-folder').hidden = !app.folder;
  $('#btn-close-folder').hidden = !app.folder;
}

async function renderFolderList() {
  const list = $('#folder-list');
  list.replaceChildren();
  if (!supportsFolders()) {
    list.append(h('li', { class: 'empty muted small' }, 'This browser does not support folders. Use Chrome or Edge on desktop.'));
    $('#btn-open-folder').disabled = true;
    $('#btn-save-folder').disabled = true;
    return;
  }
  const recent = await recentFolders().catch(() => []);
  for (const entry of recent.slice(0, 5)) {
    const current = app.folder?.handle === entry.handle;
    list.append(
      h('li', { class: 'project-row folder-row' + (current ? ' current' : '') },
        h('button', { class: 'project-open', onclick: () => { $('#dlg-open').close(); openFolder(entry.handle); } },
          h('strong', {}, entry.name),
          h('span', { class: 'muted' }, `Folder · last opened ${new Date(entry.opened).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}`)),
        current ? h('span', { class: 'badge' }, 'open') : h('button', { class: 'icon-btn', title: 'Remove from list', onclick: async () => { await forgetFolder(entry.id); renderFolderList(); } }, iconTrash()))
    );
  }
}

// ---------------------------------------------------------------------------
// sounds (stored in IndexedDB, see editor/assets.js)

function soundSnippet(name) {
  return `sound.play(${JSON.stringify(name)});`;
}

function renderSounds() {
  const list = $('#sound-list');
  list.replaceChildren();
  const assets = app.project.assets ?? [];
  if (!assets.length) {
    list.append(h('li', { class: 'empty' }, 'No sounds yet. Drop MP3 or WAV files here, or use "+ Add sound".'));
  }
  for (const a of assets) {
    const playing = app.preview?.id === a.id;
    const item = h(
      'li',
      { class: 'sound-item' },
      h('button', {
        class: 'icon-btn', title: playing ? 'Stop' : 'Listen', 'aria-label': `${playing ? 'Stop' : 'Play'} ${a.name}`,
        onclick: () => togglePreview(a),
      }, playing ? '■' : '▶'),
      h('button', {
        class: 'sound-meta', title: a.source ? `${a.name} · ${a.author ?? 'Unknown author'} · ${a.license ?? ''} · click to insert sound.play("${a.name}")` : `${a.name} – click to insert sound.play("${a.name}") into the script`,
        onclick: () => insertSnippet(soundSnippet(a.name)),
      }, h('span', { class: 'sound-name' }, a.name), h('span', { class: 'sound-size' }, formatBytes(a.size))),
      h('div', { class: 'sound-actions' },
        h('button', { class: 'icon-btn', title: 'Edit: cut, volume, fades', 'aria-label': `Edit ${a.name}`, onclick: () => editSound(a) }, iconEdit()),
        h('button', { class: 'icon-btn', title: 'Delete', 'aria-label': `Delete ${a.name}`, onclick: () => removeSound(a) }, iconTrash()))
    );
    list.append(item);
  }
  updateStorageInfo();
}

function togglePreview(a) {
  if (app.preview?.id === a.id) {
    app.preview.audio.pause();
    app.preview = null;
    renderSounds();
    return;
  }
  app.preview?.audio.pause();
  assetUrl(a.id).then((url) => {
    if (!url) return log('error', `"${a.name}" is no longer stored.`);
    const audio = new Audio(url);
    audio.onended = () => {
      if (app.preview?.id === a.id) app.preview = null;
      renderSounds();
    };
    audio.play().catch((e) => log('warn', 'Cannot play: ' + e.message));
    app.preview = { id: a.id, audio };
    renderSounds();
  });
}

/** Puts a snippet into whichever script the code editor shows. */
function insertSnippet(snippet) {
  if (app.codeTarget === 'level' && currentLevel()) return appendToLevelScript(snippet);
  syncScripts();
  const base = (app.project.script ?? '').replace(/\s*$/, '');
  app.project.script = (base ? base + '\n\n' : '') + snippet + '\n';
  app.code?.setValue('main', app.project.script);
  scheduleSave();
  selectCode('main');
  app.code?.revealLine(app.project.script.split('\n').length - 1);
}

// ---------------------------------------------------------------------------
// speech output settings (Sounds → TTS), stored in project.settings.tts

let ttsVoices = [];
let ttsVoicesLoaded = false; // the list is fetched once; "voiceschanged" updates it
const piperDownloads = new Map(); // voice id -> progress 0..1 while downloading

async function renderTts() {
  if (!ttsVoicesLoaded) {
    ttsVoices = await loadVoices();
    ttsVoicesLoaded = true;
  }
  const settings = ttsSettings(app.project);
  const lang = app.project.settings.lang ?? 'en-US';
  const own = voicesFor(ttsVoices, lang);
  const status = $('#tts-status');
  const usePiper = settings.engine === 'piper';
  for (const b of document.querySelectorAll('#tts-engine button')) b.setAttribute('aria-checked', b.dataset.engine === settings.engine);
  $('#tts-piper').hidden = !usePiper;
  $('#tts-system').hidden = usePiper;
  $('#tts-pitch-field').hidden = usePiper; // Piper voices have no pitch control
  if (usePiper) {
    await renderPiperVoices(settings);
  } else if (!ttsSupported() || !ttsVoices.length) {
    status.dataset.state = 'none';
    status.replaceChildren(
      'This browser has no speech voices, so speak() only shows the caption. ',
      'On Linux, Chromium gets its voices from speech-dispatcher: install it (',
      h('code', {}, 'sudo apt install speech-dispatcher espeak-ng'),
      ') and start Chromium with ', h('code', {}, '--enable-speech-dispatcher'), '. Google Chrome on Windows and macOS has voices built in.'
    );
  } else {
    status.dataset.state = 'ok';
    const active = findVoice(ttsVoices, settings.voice, lang);
    status.textContent = `${own.length} ${langLabel(lang)} voice${own.length === 1 ? '' : 's'} on this computer. Speaking with: ${active?.name ?? 'browser default'}.`;
  }
  const sel = $('#tts-voice');
  const label = (v) => `${v.name} (${v.lang}${v.localService ? '' : ', online'})`;
  const auto = findVoice(ttsVoices, '', lang);
  sel.replaceChildren(
    h('option', { value: '' }, `Automatic${auto ? ` – ${auto.name}` : ''}`),
    ...own.map((v) => h('option', { value: v.name }, label(v)))
  );
  // a voice chosen on another computer stays selected, marked as missing
  if (settings.voice && !hasVoice(ttsVoices, settings.voice)) sel.append(h('option', { value: settings.voice }, `${settings.voice} (not on this computer)`));
  sel.value = settings.voice;
  sel.disabled = !ttsVoices.length;
  $('#tts-rate').value = settings.rate;
  $('#tts-rate-out').textContent = `${(+settings.rate).toFixed(2)}×`;
  $('#tts-pitch').value = settings.pitch;
  $('#tts-pitch-out').textContent = `${(+settings.pitch).toFixed(2)}`;
}

/** Downloaded voices: pick one, download or remove it. */
async function renderPiperVoices(settings) {
  const stored = await storedPiperVoices().catch(() => new Set());
  const current = piperVoice(settings.piperVoice) ?? piperVoice(DEFAULT_PIPER_VOICE);
  const status = $('#tts-status');
  if (!piperSupported()) {
    status.dataset.state = 'none';
    status.textContent = 'This browser cannot run downloaded voices. The built-in voice speaks.';
  } else if (stored.has(current.id)) {
    status.dataset.state = 'ok';
    status.textContent = `${current.label} is downloaded – this project speaks with it on this computer.`;
  } else {
    status.dataset.state = 'none';
    status.textContent = `${current.label} is not downloaded on this computer yet, so the built-in voice speaks. Download it below (about ${Math.round(current.mb)} MB, once).`;
  }
  const list = $('#tts-piper-list');
  list.replaceChildren(
    ...PIPER_VOICES.map((v) => {
      const radio = h('input', { type: 'radio', name: 'piper-voice', value: v.id, checked: v.id === current.id, 'aria-label': v.label });
      radio.addEventListener('change', () => {
        setTts({ piperVoice: v.id });
        renderTts();
      });
      const progress = piperDownloads.get(v.id);
      let action;
      if (progress != null) action = h('span', {}, `Downloading … ${Math.round(progress * 100)} %`);
      else if (stored.has(v.id)) {
        action = h('span', { class: 'piper-voice-action' }, '✓ downloaded',
          h('button', { class: 'link-btn', onclick: () => removePiper(v) }, 'Remove'));
      } else {
        action = h('button', { class: 'btn btn-secondary btn-sm', onclick: () => downloadPiper(v) }, `Download ${Math.round(v.mb)} MB`);
      }
      return h('li', { class: 'piper-voice' + (v.id === current.id ? ' selected' : '') },
        radio,
        h('label', {},
          h('span', { class: 'piper-voice-name' }, v.label),
          h('span', { class: 'piper-voice-meta' }, `${v.accent} · ${v.license}`)),
        h('span', { class: 'piper-voice-action' }, action));
    })
  );
  // clicking the name selects the voice too
  for (const li of list.children) li.querySelector('label').addEventListener('click', () => li.querySelector('input').click());
}

async function downloadPiper(v) {
  piperDownloads.set(v.id, 0);
  renderTts();
  try {
    await piper.download(v.id, (loaded, total) => {
      piperDownloads.set(v.id, total ? loaded / total : 0);
      const row = [...$('#tts-piper-list').children].find((li) => li.querySelector('input').value === v.id);
      const label = row?.querySelector('.piper-voice-action span');
      if (label) label.textContent = `Downloading … ${Math.round((loaded / (total || loaded)) * 100)} %`;
    });
    log('info', `Voice "${v.label}" downloaded. It stays in this browser.`);
  } catch (e) {
    log('error', `Downloading the voice "${v.label}" failed: ${e.message}`);
  } finally {
    piperDownloads.delete(v.id);
    renderTts();
  }
}

async function removePiper(v) {
  if (!(await ask(`Remove the voice "${v.label}" from this browser? It can be downloaded again any time.`, { ok: 'Remove', danger: true }))) return;
  await removePiperVoice(v.id);
  log('info', `Voice "${v.label}" removed from this browser.`);
  renderTts();
}

const langLabel = (lang) => ({ en: 'English', de: 'German' })[String(lang).split('-')[0]] ?? lang;

function setTts(patch) {
  app.project.settings.tts = { ...ttsSettings(app.project), ...patch };
  scheduleSave();
}

let previewToken = 0;
let previewSource = null;
let previewCtx = null;

function stopPreview() {
  previewToken++;
  try {
    previewSource?.stop();
  } catch {}
  previewSource = null;
  if (ttsSupported()) speechSynthesis.cancel();
}

async function previewTts() {
  stopPreview();
  const token = previewToken;
  const text = $('#tts-text').value.trim() || 'Hello.';
  const settings = ttsSettings(app.project);
  const v = piperVoice(settings.piperVoice) ?? piperVoice(DEFAULT_PIPER_VOICE);
  if (settings.engine === 'piper' && piperSupported() && (await storedPiperVoices()).has(v.id)) {
    const btn = $('#tts-play');
    btn.textContent = 'Loading …';
    try {
      previewCtx ??= new AudioContext();
      await previewCtx.resume();
      for (const sentence of splitSentences(text)) {
        const { samples, sampleRate } = await piper.synth(sentence, { voice: v.id, rate: settings.rate });
        if (token !== previewToken) return;
        btn.textContent = '▶ Play';
        const buffer = previewCtx.createBuffer(1, samples.length, sampleRate);
        buffer.copyToChannel(samples, 0);
        previewSource = previewCtx.createBufferSource();
        previewSource.buffer = buffer;
        previewSource.connect(previewCtx.destination);
        await new Promise((resolve) => {
          previewSource.onended = resolve;
          previewSource.start();
        });
      }
    } catch (e) {
      log('error', `Preview failed: ${e.message}`);
    } finally {
      btn.textContent = '▶ Play';
    }
    return;
  }
  if (!ttsSupported()) return;
  speechSynthesis.speak(makeUtterance(text, { voices: ttsVoices, settings, lang: app.project.settings.lang ?? 'en-US' }));
}

const SOUND_VIEW_TITLES = { record: 'Record', library: 'Find online' };

/** The Sounds tab shows the project's sounds ('list'), or 'record' / 'library' to add one. */
function selectSoundTab(key) {
  for (const p of document.querySelectorAll('[data-sound-panel]')) p.hidden = p.dataset.soundPanel !== key;
  const adding = key !== 'list';
  $('#btn-sound-back').hidden = !adding;
  $('#sound-head-title').hidden = !adding;
  $('#sound-head-title').textContent = SOUND_VIEW_TITLES[key] ?? '';
  $('#add-sound').hidden = adding;
  if (key === 'record') prepareRecordTab();
  if (key === 'library') $('#freesound-query').focus();
}

function toggleAddSoundMenu(open = $('#add-sound-menu').hidden) {
  $('#add-sound-menu').hidden = !open;
  $('#btn-add-sound').setAttribute('aria-expanded', open);
  if (open) $('#add-sound-menu .menu-item').focus();
}

async function addSounds(files) {
  const list = [...files];
  if (!list.length) return;
  for (const file of list) {
    if (!isAudioFile(file)) {
      log('warn', `"${file.name}" is not an audio file – skipped.`);
      continue;
    }
    const name = freeSoundName(file.name);
    if (name !== file.name) log('info', `Name already taken, saved as "${name}".`);
    try {
      const meta = await storeSound(file, name);
      log('info', `Sound "${meta.name}" saved (${formatBytes(meta.size)}). Play it with sound.play("${meta.name}").`);
    } catch (e) {
      log('error', 'Saving failed: ' + e.message);
    }
  }
  saveNow();
  selectSoundTab('list');
  renderSounds();
}

/** A sound name that is not taken yet ("door.wav", "door-2.wav", …). */
function freeSoundName(name, exceptId) {
  const taken = new Set((app.project.assets ?? []).filter((x) => x.id !== exceptId).map((x) => x.name));
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 2;
  while (taken.has(`${stem}-${i}${ext}`)) i++;
  return `${stem}-${i}${ext}`;
}

const asWavName = (name) => name.replace(/\.[^.]+$/, '') + '.wav';

/** Stores audio as a new sound of the project. */
async function storeSound(blob, name) {
  const meta = await putAsset(app.project.id, blob, { name });
  app.project.assets = [...(app.project.assets ?? []), meta];
  return meta;
}

/** A sound got a new file name: update the scripts and the "Play on touch" fields. */
function renameSoundReferences(oldName, newName) {
  if (oldName === newName) return;
  renameInScript(oldName, newName);
  for (const level of app.project.levels) {
    for (const o of level.objects) if (o.sound === oldName) o.sound = newName;
  }
}

async function editSound(a) {
  if (app.preview?.id === a.id) togglePreview(a);
  try {
    const rec = await getAsset(a.id);
    if (!rec) return log('error', `"${a.name}" is no longer stored.`);
    await openSoundEditor({
      name: a.name,
      blob: rec.blob,
      onSave: async (wav) => {
        const name = freeSoundName(asWavName(a.name), a.id);
        const meta = await replaceAsset(a.id, wav, { name, type: 'audio/wav' });
        app.project.assets = app.project.assets.map((x) => (x.id === a.id ? meta : x));
        renameSoundReferences(a.name, name);
        scheduleSave();
        renderSounds();
        log('info', name === a.name ? `Sound "${name}" saved.` : `Sound saved as "${name}" (WAV); scripts updated.`);
      },
      onSaveCopy: async (wav) => {
        const name = freeSoundName(asWavName(a.name).replace(/\.wav$/, '-edit.wav'));
        await storeSound(wav, name);
        scheduleSave();
        renderSounds();
        log('info', `Edited copy saved as "${name}". Play it with sound.play("${name}").`);
      },
    });
  } catch (e) {
    log('error', `Cannot edit "${a.name}": ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// recording (Sounds → Record): record, then trim and save in the sound editor

const MAX_RECORD_SECONDS = 30;
const rec = { state: 'idle', recorder: null, timer: 0, countdown: 0 };

function setRecState(state, status) {
  rec.state = state;
  const b = $('#rec-btn');
  b.dataset.state = state;
  b.textContent = state === 'recording' ? '■' : '●';
  const label = { idle: 'Start recording', countdown: 'Cancel', recording: 'Stop recording', busy: 'Please wait' }[state];
  b.setAttribute('aria-label', label);
  b.title = label;
  b.disabled = state === 'busy';
  if (status != null) $('#rec-status').textContent = status;
  if (state !== 'recording') $('#rec-level').style.width = '0';
}

/** "recording-1.wav", "recording-2.wav", … whichever is free. */
function nextRecordingName() {
  const taken = new Set((app.project.assets ?? []).map((a) => a.name));
  let i = 1;
  while (taken.has(`recording-${i}.wav`)) i++;
  return `recording-${i}.wav`;
}

/** Fresh microphone list, and a free name if the current one is taken by now. */
function prepareRecordTab() {
  renderMics();
  const name = asWavName($('#rec-name').value.trim() || 'x');
  if ((app.project.assets ?? []).some((a) => a.name === name)) $('#rec-name').value = nextRecordingName();
}

async function renderMics() {
  const sel = $('#rec-mic');
  const current = sel.value;
  const list = await microphones().catch(() => []);
  sel.replaceChildren(
    h('option', { value: '' }, 'Default microphone'),
    // names only appear once access was allowed
    ...list.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => h('option', { value: d.deviceId }, d.label || `Microphone ${i + 1}`))
  );
  if ([...sel.options].some((o) => o.value === current)) sel.value = current;
}

function toggleRecording() {
  if (rec.state === 'countdown') {
    clearInterval(rec.countdown);
    setRecState('idle', 'Cancelled.');
  } else if (rec.state === 'recording') {
    finishRecording();
  } else if (rec.state === 'idle') {
    if (!recordingSupported()) return setRecState('idle', 'This browser cannot record audio.');
    if (!$('#rec-countdown').checked) return startRecording();
    let n = 3;
    setRecState('countdown', 'Get ready …');
    $('#rec-btn').textContent = String(n);
    rec.countdown = setInterval(() => {
      n--;
      if (n > 0) $('#rec-btn').textContent = String(n);
      else {
        clearInterval(rec.countdown);
        startRecording();
      }
    }, 1000);
  }
}

async function startRecording() {
  setRecState('busy', 'Starting the microphone …');
  const recorder = new Recorder();
  try {
    await recorder.start({
      deviceId: $('#rec-mic').value || undefined,
      onLevel: (v) => ($('#rec-level').style.width = `${Math.round(v * 100)}%`),
    });
  } catch (e) {
    return setRecState('idle', micErrorText(e));
  }
  rec.recorder = recorder;
  setRecState('recording', 'Recording … press ■ to stop.');
  renderMics();
  rec.timer = setInterval(() => {
    const sec = rec.recorder?.seconds ?? 0;
    $('#rec-time').textContent = `${sec.toFixed(1)} s / ${MAX_RECORD_SECONDS} s`;
    if (sec >= MAX_RECORD_SECONDS) finishRecording();
  }, 100);
}

async function finishRecording() {
  clearInterval(rec.timer);
  const recorder = rec.recorder;
  rec.recorder = null;
  if (!recorder) return;
  setRecState('busy', 'Opening the editor …');
  const blob = await recorder.stop();
  $('#rec-time').textContent = `0.0 s / ${MAX_RECORD_SECONDS} s`;
  setRecState('idle', blob?.size ? 'Press ● to record.' : 'Nothing was recorded.');
  if (!blob?.size) return;
  const wanted = asWavName($('#rec-name').value.trim() || nextRecordingName());
  try {
    await openSoundEditor({
      name: wanted,
      blob,
      title: `New recording: ${wanted}`,
      saveLabel: 'Add to sounds',
      unsaved: true,
      mono: true,
      onSave: async (wav) => {
        const name = freeSoundName(wanted);
        await storeSound(wav, name);
        scheduleSave();
        renderSounds();
        $('#rec-name').value = nextRecordingName();
        selectSoundTab('list');
        log('info', `Recording saved as "${name}". Play it with sound.play("${name}").`);
      },
    });
  } catch (e) {
    setRecState('idle', `The recording could not be opened: ${e.message}`);
  }
}

async function removeSound(a) {
  if (!(await ask(`Delete sound "${a.name}"?`, { ok: 'Delete', danger: true }))) return;
  if (app.preview?.id === a.id) {
    app.preview.audio.pause();
    app.preview = null;
  }
  await deleteAsset(a.id);
  app.project.assets = (app.project.assets ?? []).filter((x) => x.id !== a.id);
  saveNow();
  renderSounds();
  log('info', `Sound "${a.name}" deleted.`);
}

async function updateStorageInfo() {
  const assets = app.project.assets ?? [];
  const own = assets.reduce((n, a) => n + (a.size ?? 0), 0);
  const { usage, quota } = await storageInfo();
  const parts = [];
  if (assets.length) parts.push(`${assets.length} Sound${assets.length > 1 ? 's' : ''}, ${formatBytes(own)}`);
  if (quota) parts.push(`Browser storage: ${formatBytes(usage)} of ${formatBytes(quota)}`);
  $('#storage-info').textContent = parts.join(' · ');
}

/** Sounds of the project may be missing after an import or a cleared database. */
async function syncAssetList() {
  try {
    const stored = await listAssets(app.project.id);
    const byId = new Map(stored.map((a) => [a.id, a]));
    const before = (app.project.assets ?? []).length;
    app.project.assets = (app.project.assets ?? []).filter((a) => byId.has(a.id)).map((a) => byId.get(a.id));
    for (const a of stored) if (!app.project.assets.some((x) => x.id === a.id)) app.project.assets.push(a);
    if (before !== app.project.assets.length) saveNow();
  } catch (e) {
    log('warn', 'Sound storage not available: ' + e.message);
  }
  renderSounds();
}

// ---------------------------------------------------------------------------
// level properties panel

/**
 * Top of the properties panel: a small caption ("LEVEL", "WALL") with the action button on the
 * right, and below it the name as a large title that is edited in place.
 */
function propsTitle(caption, input, action, hint) {
  input.classList.add('props-name-input');
  input.setAttribute('aria-label', `${caption} name`);
  return h('div', { class: 'props-title' },
    h('div', { class: 'side-head props-caption' }, h('span', {}, caption), action),
    h('label', { class: 'props-name', title: hint ?? '' }, input, h('span', { class: 'props-name-edit', 'aria-hidden': 'true' }, '✎')));
}

/** One label/value row of the compact properties grid; the hint shows on hover. */
function propRow(label, value, hint) {
  return [h('span', { class: 'field-label', title: hint ?? '' }, label), h('div', { class: 'props-value', title: hint ?? '' }, value)];
}

function renameInScript(oldName, newName) {
  if (!oldName || oldName === newName) return;
  syncScripts();
  const swap = (text) => text.split(`"${oldName}"`).join(`"${newName}"`).split(`'${oldName}'`).join(`'${newName}'`);
  let touched = 0;
  for (const key of ['main', ...app.project.levels.map((l) => `level:${l.id}`)]) {
    const before = scriptOf(key);
    const after = swap(before);
    if (after === before) continue;
    setScript(key, after);
    app.code?.setValue(key, after);
    touched++;
  }
  if (touched) log('info', `Renamed "${oldName}" to "${newName}" (${touched} script${touched > 1 ? 's' : ''} updated).`);
}

function snippetFor(obj) {
  if (!obj.name) return null;
  const name = JSON.stringify(obj.name);
  if (obj.type === 'zone') {
    return `level.zone(${name}).onEnter(() => {\n  speak("You found it!");\n});`;
  }
  if (obj.type === 'entity') {
    if (obj.kind === 'item') {
      return `level.entity(${name}).onCollect(() => {
  state.score = (state.score ?? 0) + 1;
  speak("Collected: " + state.score);
});`;
    }
    if (obj.kind === 'enemy') {
      const x = Math.round(obj.x);
      const y = Math.round(obj.y);
      return `const enemy = level.entity(${name});
// walks back and forth; speed in mm/s
enemy.patrol([[${x}, ${y}], [${Math.min(290, x + 60)}, ${y}]], { speed: 40 });
enemy.onTouch(() => {
  speak("Caught!");
  panto.loadLevel(panto.level.name);   // start over
});`;
    }
    return `const target = level.entity(${name});
target.onTouch(() => speak("Found it!"));
// target.follow(me, { speed: 30 });   // follows the Me handle
// target.attachTo("it");              // It keeps moving there`;
  }
  if (obj.type === 'graph') {
    return `const graph = level.object(${name});
graph.onEnter((handle) => speak("On the path"));
graph.onLeave((handle) => speak("Off the path"));
// graph.setSinks(8, 1.5);   // nodes feel like dips`;
  }
  return `const obj = level.object(${name});\nobj.disable(); // e.g. open a door`;
}

/** Appends a snippet to the current level's script and opens it. */
function appendToLevelScript(snippet) {
  const level = currentLevel();
  if (!level) return;
  syncScripts();
  const base = (level.script ?? '').replace(/\s*$/, '');
  level.script = (base ? base + '\n\n' : '') + snippet + '\n';
  app.code?.setValue(fileKey(level), level.script);
  scheduleSave();
  selectCode('level');
  app.code?.revealLine(level.script.split('\n').length - 1);
}

function renderProps(obj) {
  const panel = $('#props');
  panel.replaceChildren();
  const ed = app.levelEditor;
  const level = currentLevel();
  if (!level) return;

  if (!obj) {
    const name = h('input', { type: 'text', value: level.name });
    name.addEventListener('change', () => {
      const v = name.value.trim();
      if (!v || app.project.levels.some((l) => l !== level && l.name === v)) {
        name.value = level.name;
        return log('warn', 'Level names must be unique and not empty.');
      }
      renameInScript(level.name, v);
      level.name = v;
      scheduleSave();
      renderSidebar();
      showCode();
    });
    const intro = h('textarea', { rows: 1, placeholder: 'e.g. "Level 1. Find the exit."' }); // grows with its text
    intro.value = level.intro ?? '';
    intro.addEventListener('input', () => {
      level.intro = intro.value;
      scheduleSave();
    });
    const sp = level.spawn ?? {};
    /** Small number field for one coordinate; the value is kept inside the work area like a drag. */
    const coordInput = (k, axis, label) => {
      const input = h('input', { type: 'number', class: 'coord-input', step: 1, value: Math.round(sp[k][axis]),
        title: `${label} start ${axis} in mm`, 'aria-label': `${label} start ${axis} in mm` });
      input.addEventListener('change', () => {
        const v = parseFloat(input.value);
        if (Number.isFinite(v)) {
          ed.snapshot();
          sp[k] = ed._snap({ ...sp[k], [axis]: v }, false);
          // live: saves and redraws without rebuilding this panel, so Tab to the next field still works
          ed.onChange?.({ live: true });
          ed.draw();
          refreshThumbs();
        }
        input.value = Math.round(sp[k][axis]);
      });
      return input;
    };
    const spawnInfo = (k, label) =>
      sp[k]
        ? h('span', { class: 'spawn-row' }, label, coordInput(k, 'x', label), coordInput(k, 'y', label),
          h('button', { class: 'link-btn', title: `Remove the start of ${label}`, 'aria-label': `Remove the start of ${label}`,
            onclick: () => { ed.snapshot(); delete level.spawn[k]; ed.changed(); renderProps(null); } }, '×'))
        : h('span', { class: 'spawn-row', title: `Click on the canvas with the tool "Start ${label}" to set it` }, label, h('span', { class: 'spawn-unset' }, 'not set'));
    const test = h('button', { class: 'btn btn-secondary btn-sm', title: 'Run the program starting at this level',
      onclick: () => run({ startLevel: level.name }) }, '▶ Test');
    const area = h('select', { id: 'area-mode', 'aria-label': 'Work area' },
      h('option', { value: 'square' }, 'Square'),
      h('option', { value: 'rhombus' }, 'Rhombus'),
      h('option', { value: 'full' }, 'Full area'));
    area.value = level.view ?? 'full';
    area.addEventListener('change', () => setAreaMode(area.value));
    const count = level.objects.length;
    // launcher: which level the tile shows, and levels that exist only for that picture
    const launcherCheck = (key, label, title, onChange) => {
      const c = h('input', { type: 'checkbox', checked: !!level[key] });
      c.addEventListener('change', () => {
        onChange(c.checked);
        scheduleSave();
        renderSidebar();
        renderProps(null);
      });
      return h('label', { class: 'check', title }, c, label);
    };
    const launcherRow = [
      launcherCheck('launcherPreview', 'Preview', 'The launcher shows this level on the tile of this game. One level per project.', (on) => {
        for (const l of app.project.levels) delete l.launcherPreview;
        if (on) level.launcherPreview = true;
      }),
      launcherCheck('previewOnly', 'Preview only', 'Only a picture for the launcher: skipped when the program is played', (on) => {
        if (on) level.previewOnly = true;
        else delete level.previewOnly;
      }),
    ];
    panel.append(
      propsTitle('Level', name, test, 'The name of the level; scripts load it by this name.'),
      h('div', { class: 'props-grid' },
        ...propRow('Area', area, 'The part both handles can reach that this level uses: the largest square or rhombus inside it, or all of it. Keys 1, 2 and 0 on the canvas.'),
        ...propRow('Says', intro),
        ...propRow('Start', [spawnInfo('me', 'Me'), spawnInfo('it', 'It')], 'Where the handles move to when the level loads'),
        ...propRow('Launcher', h('span', { class: 'launcher-checks' }, ...launcherRow),
          'Without a choice the launcher shows the first playable level.')),
      h('p', { class: 'muted small props-count' }, `${count} object${count === 1 ? '' : 's'}. ${count ? 'Select one to edit it.' : 'Pick a tool above to add one.'}`),
      // native append() would print a missing button as "null"
      ...(count ? [h('button', { class: 'btn btn-danger btn-sm', title: 'Undo brings them back', onclick: clearLevel }, 'Remove all objects')] : [])
    );
    return;
  }

  const typeLabel = obj.type === 'entity'
    ? { enemy: 'Enemy', item: 'Item', ball: 'Ball' }[obj.kind] ?? 'Object'
    : { wall: 'Wall', rail: 'Rail', graph: 'Graph', zone: 'Zone' }[obj.type];
  const nameIn = h('input', { type: 'text', value: obj.name ?? '', placeholder: obj.type === 'wall' || obj.type === 'rail' ? 'optional, e.g. Door' : obj.type === 'graph' ? 'e.g. Maze' : 'e.g. Goal' });
  let before = obj.name;
  nameIn.addEventListener('input', () => ed.update(obj, { name: nameIn.value }, { history: false }));
  nameIn.addEventListener('focus', () => {
    before = obj.name;
    ed.snapshot();
  });
  nameIn.addEventListener('change', () => {
    renameInScript(before, nameIn.value);
    if (obj.type === 'entity' && obj.kind === 'ball' && before !== nameIn.value) {
      for (const target of currentLevel()?.objects ?? []) {
        if (target.bounceBall === before) target.bounceBall = nameIn.value;
      }
      ed.changed();
    }
    before = nameIn.value;
  });
  const del = h('button', { class: 'btn btn-danger btn-sm', onclick: () => ed.deleteSelected() }, 'Delete');
  const grid = h('div', { class: 'props-grid' });
  panel.append(propsTitle(typeLabel, nameIn, del, 'The script finds the object by this name.'), grid);

  const check = (label, key, hint, def = false) => {
    const c = h('input', { type: 'checkbox', checked: obj[key] ?? def });
    c.addEventListener('change', () => ed.update(obj, { [key]: c.checked }));
    return propRow('', h('label', { class: 'check' }, c, label), hint);
  };
  const range = (label, key, { min, max, step = 1, unit = ' mm', hint, initial } = {}) => {
    const value = obj[key] ?? initial ?? min;
    const r = h('input', { type: 'range', min, max, step, value });
    const out = h('output', {}, `${value}${unit}`);
    r.addEventListener('pointerdown', () => ed.snapshot());
    r.addEventListener('input', () => {
      out.textContent = `${r.value}${unit}`;
      ed.update(obj, { [key]: +r.value }, { history: false });
    });
    return propRow(label, h('div', { class: 'range-row' }, r, out), hint);
  };
  const select = (label, key, options, def) => {
    const s = h('select', {}, options.map(([v, l]) => h('option', { value: v, selected: (obj[key] ?? def) === v }, l)));
    s.addEventListener('change', () => ed.update(obj, { [key]: s.value }));
    return propRow(label, s);
  };
  const ballBounce = () => {
    const balls = app.levelEditor?.level?.objects?.filter((o) => o.type === 'entity' && o.kind === 'ball' && o.id !== obj.id) ?? [];
    const s = h('select', {}, [['', 'Never'], ...balls.map((b) => [b.name, b.name])]
      .map(([value, label]) => h('option', { value, selected: (obj.bounceBall ?? '') === value }, label)));
    s.addEventListener('change', () => {
      ed.update(obj, { bounceBall: s.value });
      renderProps(obj);
    });
    return propRow('Ball', s, 'The ball that bounces off this object');
  };

  if (obj.type === 'wall') {
    grid.append(
      ...select('Handles', 'handles', [['both', 'Both handles'], ['me', 'Me only'], ['it', 'It only']], 'both'),
      ...ballBounce(),
      ...check('Closed shape', 'closed'),
      ...check('Passable', 'passable', 'Can be pushed through'),
      ...check('Active on start', 'enabled', null, true)
    );
  } else if (obj.type === 'rail') {
    grid.append(
      ...range('Strength', 'strength', { min: 2, max: 20, initial: 6, hint: 'Capture width: how far you have to move away from the rail to leave it.' }),
      ...select('Handles', 'handles', [['both', 'Both handles'], ['me', 'Me only'], ['it', 'It only']], 'both'),
      ...ballBounce(),
      ...check('Active on start', 'enabled', null, true)
    );
  } else if (obj.type === 'graph') {
    const nodes = obj.points?.length ?? 0;
    const entries = (obj.points ?? []).filter((q) => q.entry !== false).length;
    const setAll = (entry) => {
      ed.update(obj, { points: obj.points.map((q) => ({ ...q, entry })) });
      renderProps(obj);
    };
    grid.append(
      ...propRow('Nodes', h('span', { class: 'muted' }, `${nodes} nodes, ${obj.edges?.length ?? 0} edges, ${entries} entr${entries === 1 ? 'y' : 'ies'}`),
        'Draw with the Graph tool. Shift+click a node to make it an entry or not.'),
      ...propRow('Entries', [
        h('button', { class: 'link-btn', onclick: () => setAll(true) }, 'All nodes'),
        h('button', { class: 'link-btn', onclick: () => setAll(false) }, 'None'),
      ], 'The handle gets on the graph near an entry node (filled dot).'),
      ...range('Capture', 'capture', { min: 1, max: 20, step: 0.5, initial: 5, hint: 'How close to an entry node the handle has to get to be caught (dashed circle).' }),
      ...range('Junction', 'junction', { min: 0, max: 15, step: 0.5, initial: 4, hint: 'Within this distance of a node the handle can turn into another edge. Keep it below half of the shortest edge.' }),
      ...range('Breakaway', 'breakaway', { min: 0, max: 40, step: 1, initial: 15, hint: 'Pulling this far off the edge leaves the graph. 0: never.' }),
      ...range('Sink radius', 'sinkRadius', { min: 0, max: 30, step: 0.5, initial: 0, hint: 'Nodes feel like dips that pull the handle in within this distance along the edges. 0: off.' }),
      ...range('Sink depth', 'sinkDepth', { min: -5, max: 5, step: 0.25, initial: 1.5, hint: 'How strongly the dips pull. Negative: bumps that push away from the nodes.' }),
      ...select('Handles', 'handles', [['both', 'Both handles'], ['me', 'Me only'], ['it', 'It only']], 'both'),
      ...check('Active on start', 'enabled', null, true),
      ...propRow('', h('span', { class: 'muted small' }, 'Felt on a device with protocol revision 7 firmware (haptic graphs) and in the emulator; sinks only on the device.'))
    );
  } else if (obj.type === 'entity') {
    const kindSel = h('select', {}, [['enemy', 'Enemy'], ['item', 'Item'], ['marker', 'Marker'], ['ball', 'Ball']]
      .map(([v, l]) => h('option', { value: v, selected: (obj.kind ?? 'marker') === v }, l)));
    kindSel.addEventListener('change', () => {
      const patch = { kind: kindSel.value };
      if (kindSel.value === 'ball') {
        Object.assign(patch, {
          speed: obj.speed ?? 20, angle: obj.angle ?? 0, serveAngle: obj.serveAngle ?? 0.6,
          bounceSpeedup: obj.bounceSpeedup ?? 1.02, bounceAngle: obj.bounceAngle ?? 1,
          bounceHandles: obj.bounceHandles ?? ['me', 'it'],
          handleBounceWidth: obj.handleBounceWidth ?? 16, handleBounceDepth: obj.handleBounceDepth ?? 5,
          moving: obj.moving ?? false,
        });
      }
      ed.update(obj, patch);
      renderProps(obj); // other kind, other options
    });
    const say = h('textarea', { rows: 1, placeholder: obj.kind === 'item' ? 'e.g. "Coin!"' : 'e.g. "Ouch!"' });
    say.value = obj.speak ?? '';
    say.addEventListener('focus', () => ed.snapshot());
    say.addEventListener('input', () => ed.update(obj, { speak: say.value }, { history: false }));
    const sounds = app.project.assets ?? [];
    const sndSel = h('select', {}, [
      h('option', { value: '', selected: !obj.sound }, '– no sound –'),
      ...sounds.map((a) => h('option', { value: a.name, selected: obj.sound === a.name }, a.name)),
    ]);
    sndSel.addEventListener('change', () => ed.update(obj, { sound: sndSel.value }));
    // Native Element.append() stringifies null into visible "null" text, so
    // discard controls that do not apply to this entity kind.
    const isBall = obj.kind === 'ball';
    const bounces = obj.kind !== 'ball' && obj.bounceBall;
    const handleChecks = ['me', 'it'].map((handle) => {
      const input = h('input', { type: 'checkbox', checked: (obj.bounceHandles ?? []).includes(handle) });
      input.addEventListener('change', () => {
        const values = new Set(obj.bounceHandles ?? []);
        if (input.checked) values.add(handle); else values.delete(handle);
        ed.update(obj, { bounceHandles: [...values] });
      });
      return h('label', { class: 'check' }, input, handle === 'me' ? 'Me' : 'It');
    });
    const rows = [
      propRow('Kind', kindSel, 'Enemies and items react to handle touch. Ball is moved by the runtime physics engine.'),
      range('Radius', 'r', { min: 4, max: 40, hint: isBall ? 'The ball size used by physics collisions.' : 'How close the handle has to get for onTouch to fire.' }),
      !isBall && propRow('Says', say, 'Spoken on touch'),
      !isBall && propRow('Sound', sndSel, sounds.length ? 'Played on touch' : 'Add sounds in the Sounds tab.'),
      !isBall && select('Reacts to', 'handle', [['me', 'Me handle'], ['it', 'It handle'], ['both', 'Both']], 'me'),
      ballBounce(),
      bounces && range('Bounce w', 'bounceWidth', { min: 1, max: 40, initial: obj.r ?? 10, hint: 'Bounce width' }),
      bounces && range('Bounce d', 'bounceDepth', { min: 1, max: 20, initial: obj.r ?? 10, hint: 'Bounce depth' }),
      isBall && range('Speed', 'speed', { min: 1, max: 100, unit: ' mm/s' }),
      isBall && range('Launch', 'angle', { min: 0, max: 6.28, step: 0.05, unit: ' rad', hint: 'Launch angle' }),
      isBall && range('Spread', 'serveAngle', { min: 0, max: 1.5, step: 0.05, unit: ' rad', hint: 'Serve spread' }),
      isBall && range('Speedup', 'bounceSpeedup', { min: 1, max: 1.5, step: 0.01, unit: '×', hint: 'Speed increase per bounce' }),
      isBall && range('Paddle', 'bounceAngle', { min: 0, max: 1.5, step: 0.05, unit: ' rad', hint: 'Paddle bounce angle' }),
      isBall && range('Hit width', 'handleBounceWidth', { min: 1, max: 40, hint: 'Handle bounce width' }),
      isBall && range('Hit depth', 'handleBounceDepth', { min: 1, max: 20, hint: 'Handle bounce depth' }),
      isBall && propRow('Bounces', handleChecks, 'Bounces off these handles'),
      !isBall && check('Tangible', 'solid', 'Unchecked, the object is only visible and reacts to touch. Checked, the runtime creates a round wall; moving objects are only re-sent when they stop.'),
      obj.kind === 'item' && check('Disappears when collected', 'vanish', null, true),
      isBall && check('Moving on start', 'moving', 'Start this ball immediately when the level loads.'),
      check('Visible on start', 'enabled', null, true),
    ];
    grid.append(...rows.filter(Boolean).flat());
  } else if (obj.type === 'zone') {
    const say = h('textarea', { rows: 1, placeholder: 'Optional, e.g. "You reached the goal."' });
    say.value = obj.speak ?? '';
    say.addEventListener('focus', () => ed.snapshot());
    say.addEventListener('input', () => ed.update(obj, { speak: say.value }, { history: false }));
    grid.append(
      ...propRow('Says', say, 'Spoken on enter'),
      ...select('Reacts to', 'handle', [['me', 'Me handle'], ['it', 'It handle'], ['both', 'Both']], 'me'),
      ...ballBounce(),
      ...check('Active on start', 'enabled', null, true)
    );
  }

  const snippet = snippetFor(obj);
  panel.append(
    snippet == null
      ? h('p', { class: 'muted small' }, 'Give the object a name to use it in the script.')
      : h('div', { class: 'snippet' },
      h('div', { class: 'snippet-head' }, h('span', {}, 'In the level script'),
        h('span', { class: 'snippet-actions' },
          h('button', { class: 'link-btn', onclick: () => appendToLevelScript(snippet) }, 'Insert'),
          h('button', {
            class: 'link-btn',
            onclick: (e) => {
              navigator.clipboard?.writeText(snippet);
              e.target.textContent = 'Copied';
              setTimeout(() => (e.target.textContent = 'Copy'), 1200);
            },
          }, 'Copy'))),
      h('pre', {}, snippet))
  );
}

// ---------------------------------------------------------------------------
// console

function clearConsole() {
  $('#console-list').replaceChildren();
  $('#run-console-list').replaceChildren();
  renderRunConsoleCount();
}

function renderRunConsoleCount() {
  const rows = $('#run-console-list').children;
  const errors = $('#run-console-list').querySelectorAll('.log-error').length;
  $('#run-console-count').textContent = rows.length ? `${rows.length} line${rows.length > 1 ? 's' : ''}${errors ? ` · ${errors} error${errors > 1 ? 's' : ''}` : ''}` : '';
}

function log(level, text, line, source) {
  if (level === 'device' && !app.showDeviceLog) return;
  const list = $('#console-list');
  const icon = { error: '✕', warn: '!', speech: '🔊', device: '⌁', info: '›', log: '›' }[level] ?? '›';
  const row = h('li', { class: `log log-${level}` }, h('span', { class: 'log-icon', 'aria-hidden': 'true' }, icon), h('span', { class: 'log-text' }, text));
  if (line || source) {
    const key = source?.levelId ? `level:${source.levelId}` : 'main';
    const where = source && source.id !== 'main' ? ` in ${source.label}` : '';
    const open = () => {
      stopRun();
      if (source?.levelId) {
        selectLevel(source.levelId);
        selectCode('level');
      } else selectCode('main');
      if (line) app.code?.revealLine(line);
    };
    row.append(h('button', { class: 'link-btn log-line', onclick: open }, line ? `Line ${line}${where}` : `open${where}`));
    if (line) app.code?.markError(key, line, text);
  }
  list.append(row);
  while (list.children.length > 400) list.firstChild.remove();
  list.scrollTop = list.scrollHeight;
  // the fullscreen run view has its own copy of the console
  const runList = $('#run-console-list');
  const copy = row.cloneNode(true);
  const link = row.querySelector('.log-line');
  copy.querySelector('.log-line')?.replaceWith(h('button', { class: 'link-btn log-line', onclick: () => link.click() }, link?.textContent));
  runList.append(copy);
  while (runList.children.length > 200) runList.firstChild.remove();
  runList.scrollTop = runList.scrollHeight;
  renderRunConsoleCount();
  if (level === 'error') {
    selectTab('console');
    $('#run-console').open = true;
  }
}

function selectTab(tab) {
  for (const b of document.querySelectorAll('.tab')) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  }
  $('#tab-sounds').hidden = tab !== 'sounds';
  $('#tab-speech').hidden = tab !== 'speech';
  $('#tab-console').hidden = tab !== 'console';
  if (tab === 'speech') renderTts();
}

function formatDuration(seconds) {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

let freesoundQuery = '';
let freesoundPage = 1;
let freesoundHasMore = false;
let freesoundLoading = false;

async function searchFreesound(query, page = 1, append = false) {
  const token = FREESOUND_API_TOKEN.trim();
  const status = $('#freesound-status');
  if (!token) { status.textContent = 'No shared token configured. Set FREESOUND_API_TOKEN in src/editor/freesound-config.js.'; return; }
  const params = new URLSearchParams({ query, page_size: '15', sort: 'score',
      fields: 'id,name,duration,license,username,previews,filesize', page: String(page) });
  freesoundLoading = true;
  $('#btn-freesound-more').disabled = true;
  $('#btn-freesound-more').textContent = 'Loading…';
  status.textContent = 'Searching Freesound…';
  if (!append) $('#freesound-results').replaceChildren();
  try {
    const res = await fetch(`https://freesound.org/apiv2/search/?${params}`, { headers: { Authorization: `Token ${token}` } });
    if (!res.ok) throw new Error(res.status === 401 ? 'Token rejected. Check the API token and try again.' : `Freesound returned HTTP ${res.status}.`);
    const data = await res.json();
    renderFreesoundResults(data.results ?? []);
    freesoundQuery = query;
    freesoundPage = page;
    freesoundHasMore = !!data.next;
    $('#btn-freesound-more').hidden = !freesoundHasMore;
    const loaded = $('#freesound-results').querySelectorAll('.freesound-result').length;
    status.textContent = data.count != null ? `Showing ${loaded} of ${data.count} results.` : `Showing ${loaded} results.`;
  } catch (e) {
    status.textContent = `${e.message} Check your connection and Freesound API access.`;
  } finally {
    freesoundLoading = false;
    $('#btn-freesound-more').disabled = false;
    $('#btn-freesound-more').textContent = 'Load more';
  }
}

function renderFreesoundResults(results) {
  const root = $('#freesound-results');
  if (!results.length) { root.append(h('p', { class: 'muted small' }, 'No sounds found.')); return; }
  for (const sound of results) {
    const previewUrl = sound.previews?.['preview-hq-mp3'] ?? sound.previews?.['preview-lq-mp3'];
    const title = sound.name || `Sound ${sound.id}`;
    const row = h('article', { class: 'freesound-result' },
      h('div', { class: 'freesound-result-info' },
        h('span', { class: 'freesound-result-title' }, title),
        h('span', { class: 'freesound-result-meta' }, `${sound.username ?? 'Unknown author'} · ${formatDuration(sound.duration)}`)),
      previewUrl ? h('audio', { controls: true, preload: 'none', src: previewUrl, 'aria-label': `Preview ${title}` }) : h('span', { class: 'muted small' }, 'No preview'),
      h('button', { class: 'btn btn-secondary', disabled: !previewUrl, onclick: () => importFreesoundSound(sound, previewUrl) }, 'Import'));
    root.append(row);
  }
}

async function importFreesoundSound(sound, previewUrl) {
  const button = [...$('#freesound-results').querySelectorAll('button')].find((b) => b.parentElement?.querySelector('.freesound-result-title')?.textContent === sound.name);
  if (button) { button.disabled = true; button.textContent = 'Importing…'; }
  try {
    const response = await fetch(previewUrl);
    if (!response.ok) throw new Error(`Preview download failed (HTTP ${response.status}).`);
    const blob = await response.blob();
    const safeName = (sound.name || `sound-${sound.id}`).replace(/[\\/:*?"<>|]+/g, '-').slice(0, 90);
    const file = new File([blob], `freesound-${sound.id}-${safeName}.mp3`, { type: blob.type || 'audio/mpeg' });
    if (!isAudioFile(file)) throw new Error('Freesound returned an unsupported audio format.');
    const taken = new Set((app.project.assets ?? []).map((a) => a.name));
    let name = file.name, i = 2;
    while (taken.has(name)) name = `freesound-${sound.id}-${safeName}-${i++}.mp3`;
    const meta = await putAsset(app.project.id, file, { name, source: 'Freesound',
      sourceUrl: `https://freesound.org/s/${sound.id}/`, author: sound.username ?? '', license: sound.license ?? '' });
    app.project.assets = [...(app.project.assets ?? []), meta];
    saveNow(); renderSounds();
    $('#freesound-status').textContent = `Imported “${name}” (${formatBytes(meta.size)}). Click it under "Upload" to insert sound.play(…).`;
  } catch (e) {
    $('#freesound-status').textContent = `Import failed: ${e.message}`;
  } finally {
    if (button?.isConnected) { button.disabled = false; button.textContent = 'Import'; }
  }
}


// ---------------------------------------------------------------------------
// microphone (voice input)

const VOICE_LABEL = { off: '🎤 off', listening: '🎤 listening', paused: '🎤 paused', error: '🎤 blocked' };
const VOICE_TITLE = {
  off: 'The program is not listening. Click to start the microphone.',
  listening: 'The microphone is on. Click to turn it off.',
  paused: 'Short pause (the recogniser restarts in a moment, or the app is speaking).',
  error: 'No access to the microphone – allow it in the browser, left of the address bar.',
};

// ---- debug column (run view, blind mode off): buttons for voice input and debug.button() ----

let debugRenderQueued = false;
/** Re-renders once per frame: a level can register dozens of voice inputs at once. */
function queueDebugPanel() {
  if (debugRenderQueued) return;
  debugRenderQueued = true;
  requestAnimationFrame(() => {
    debugRenderQueued = false;
    renderDebugPanel();
  });
}

/**
 * Text that matches a voice.command pattern: the first of "(a|b)", and placeholders like
 * {target} asked for in a dialog. null if cancelled.
 */
async function textForPattern(pattern) {
  let text = '';
  for (const part of String(pattern).split(/(\{[^}]*\}|\([^)]*\))/).filter(Boolean)) {
    if (part.startsWith('{') && part.endsWith('}')) {
      const [name, type = 'text'] = part.slice(1, -1).split(':').map((x) => x.trim());
      const value = await askText(`"${pattern}"\nValue for ${name}${type === 'text' ? '' : ` (${type})`}:`, { ok: 'Say it' });
      if (value == null) return null;
      text += value;
    } else if (part.startsWith('(') && part.endsWith(')')) {
      text += part.slice(1, -1).split('|')[0];
    } else {
      text += part;
    }
  }
  return text;
}

function renderDebugPanel() {
  const panel = $('#debug-panel');
  const rt = app.runtime;
  const v = rt?.voice;
  const button = (label, onclick, title = '') => h('button', { class: 'debug-btn', title, onclick: () => { onclick(); $('#stage').focus(); } }, label);
  const voice = [];
  if (v) {
    for (const c of v._commands) {
      if (c.fallback) continue; // "*" catches anything – nothing to press
      voice.push(button(c.raw, async () => {
        const text = await textForPattern(c.raw);
        if (text != null) v.simulate(text);
      }, c.slots.length ? 'Asks for the placeholder values' : `Says "${textForPatternPreview(c.raw)}"`));
    }
    for (const i of v._intents) voice.push(button(i.name, () => v.simulateIntent(i.name), `Intent – as if you said "${i.examples[0]}"`));
    for (const options of v._listenOptions) for (const o of options) voice.push(button(o, () => v.simulate(o), `Says "${o}"`));
  }
  const custom = rt ? [...rt._debugButtons].map((b) => button(b.label, () => b.fn())) : [];
  const section = (title, items) => (items.length ? [h('div', { class: 'debug-title' }, title), ...items] : []);
  panel.replaceChildren(
    h('div', { class: 'debug-head' }, 'Debug'),
    ...section('Voice', voice),
    ...section('Script', custom),
  );
  // only shown when the program has something to press
  panel.hidden = !voice.length && !custom.length;
}

/** The pattern with the first alternatives, placeholders left as they are – for tooltips. */
const textForPatternPreview = (pattern) => String(pattern).replace(/\(([^|)]*)[^)]*\)/g, '$1');

function renderVoice(info) {
  const pill = $('#voice-status');
  const v = app.runtime?.voice;
  // visible as soon as a project uses voice input
  const used = !!v && (v.state !== 'off' || v._commands?.size || v._intents?.size || v._text?.size || v._partial?.size);
  pill.hidden = !used;
  const state = v?.state ?? 'off';
  pill.dataset.state = state;
  pill.textContent = VOICE_LABEL[state] ?? VOICE_LABEL.off;
  pill.title = VOICE_TITLE[state] ?? '';
  if (info?.text && !info.partial) pill.title = `Last understood: "${info.text}"`;
}

function toggleVoice() {
  const v = app.runtime?.voice;
  if (!v) return;
  if (v.isListening || v.state === 'paused') v.stop();
  else v.start();
  renderVoice();
}

/**
 * Tells the console how recognition works in this browser.
 *
 * Deliberately WITHOUT `SpeechRecognition.available()`: the call is experimental and, in
 * a Chromium without a speech recognition service, crashes the renderer (white page, no
 * try/catch helps). To find out, call voice.localAvailable() in a script.
 */
function reportVoiceSupport() {
  if (!VoiceInput.supported) {
    log('info', 'Voice input: not available in this browser (only Chrome and Edge on desktop).');
    return;
  }
  log('info', 'Voice input: available. In Chrome, recognition runs on a server – the audio goes over the network and it does not work offline. voice.localAvailable() checks whether this browser can also recognise on the device.');
}

// ---------------------------------------------------------------------------
// devices

function bounds() {
  return app.device?.bounds ?? DEVICE_PROFILES.ember;
}

function attachDevice(device) {
  app.device = device;
  device.on('position', (hs) => app.stage.setPositions(hs));
  updateDeviceUi();
}

function updateDeviceUi() {
  const serial = app.device?.kind === 'serial';
  for (const pill of [$('#device-status'), $('#run-device')]) {
    pill.dataset.state = serial ? (app.device.connected ? 'connected' : 'waiting') : 'emulator';
    pill.textContent = serial ? (app.device.connected ? 'DualPanto connected' : 'Connecting …') : 'Emulator';
  }
  $('#stage-hint').hidden = serial;
  setLauncherLocked(!(serial && app.device.connected));
}

/** Launcher (start page) or App Designer (#designer), from the URL – so a reload stays in the same view. */
function showView() {
  const view = location.hash === '#designer' ? 'designer' : 'launcher';
  const changed = document.documentElement.dataset.view !== view;
  document.documentElement.dataset.view = view;
  $('#workspace').inert = view !== 'designer';
  if (changed && view === 'launcher') drawLauncherPreviews(); // screens had no size while hidden
  if (changed && view === 'designer') {
    // the editor was hidden: redraw the canvases at their size
    requestAnimationFrame(() => {
      app.levelEditor?.draw();
      app.code?.layout();
    });
  }
}

async function toggleDevice() {
  if (app.device?.kind === 'serial') {
    stopRun();
    await app.serial.disconnect();
    app.serial = null;
    app.emulator.start();
    attachDevice(app.emulator);
    log('info', 'Disconnected. Emulator active.');
    return;
  }
  if (!SerialDevice.isSupported()) {
    log('warn', 'This browser does not support Web Serial. Please use Chrome or Edge on desktop.');
    return;
  }
  stopRun();
  const serial = new SerialDevice({ profile: DEVICE_PROFILES[app.project.settings.device] ?? DEVICE_PROFILES.ember, resetOnConnect: app.resetOnConnect });
  serial.verbose = app.showDeviceLog;
  serial.on('log', (e) => log(e.level, e.text));
  serial.on('status', () => updateDeviceUi());
  serial.on('pidCalibrated', reportMotorTuning);
  try {
    $('#device-status').dataset.state = 'waiting';
    $('#device-status').textContent = 'Connecting …';
    const p = serial.connect();
    app.serial = serial;
    await p;
    app.emulator.stop();
    attachDevice(serial);
  } catch (e) {
    if (e.name !== 'NotFoundError') log('error', e.message);
    try { await serial.disconnect(); } catch {}
    app.serial = null;
    updateDeviceUi();
  }
}

// ---------------------------------------------------------------------------
// device menu: self-test, calibration, connection options

app.resetOnConnect = true;

function runSelfTest() {
  selectTab('console');
  log('info', 'Self-test: creating a wall. Then move the Me handle slowly across it.');
  run({ project: { id: app.project.id, name: 'Self-test', script: SELFTEST_SCRIPT, levels: [], settings: { ...app.project.settings, boundary: false } } });
}

function toggleDeviceMenu(open = $('#device-menu').hidden) {
  const menu = $('#device-menu');
  const btn = $('#device-status');
  if (!open) {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  const serial = app.device?.kind === 'serial' && app.device.connected ? app.device : null;
  const item = (label, onclick, { mark = '', disabled = false, title = '' } = {}) =>
    h('button', { class: 'menu-item', role: 'menuitem', disabled, title, onclick: () => { toggleDeviceMenu(false); onclick(); } },
      h('span', { class: 'check-mark', 'aria-hidden': 'true' }, mark), label);
  const hint = (text) => h('div', { class: 'menu-hint' }, text);
  // replaceChildren() would print a missing hint as "null"
  const connected = app.device?.kind === 'serial';
  menu.replaceChildren(...[
    item(connected ? 'Disconnect' : 'Connect DualPanto', toggleDevice, {
      disabled: !connected && !SerialDevice.isSupported(),
      title: connected ? 'Back to the emulator' : 'Pick the serial port of the DualPanto (CP210x / SLAB_USBtoUART)',
    }),
    !SerialDevice.isSupported() ? hint('Connecting needs Chrome or Edge on desktop (Web Serial).') : null,
    h('div', { class: 'menu-sep', role: 'separator' }),
    item('Self-test', runSelfTest, { title: 'Create and enable a single test wall' }),
    item('Home handles', homeHandles, { disabled: !serial, title: 'Push both handles into the gap at the front and correct the encoders' }),
    item('Calibration', openCalibration, { disabled: !serial, title: 'Homing, move test, PID tuning and damping, step by step' }),
    item('Calibrate handle direction', calibrateDirection, { disabled: !serial }),
    item('Tune motors', tuneMotors, { disabled: !serial?.canTuneMotors }),
    item('Calibrate handle position', calibratePosition, { title: 'Needs the separate calibration firmware' }),
    item('Update firmware', () => window.open(FIRMWARE_UPLOADER_URL, '_blank', 'noopener'), { title: 'Opens the DualPanto web uploader' }),
    !serial ? hint('Calibration needs a connected DualPanto.')
      : !serial.canTuneMotors ? hint(`Tuning the motors needs firmware with protocol revision 7 (this one: ${serial.revision}).`) : null,
    h('div', { class: 'menu-sep', role: 'separator' }),
    item('Reset on connect', () => {
      app.resetOnConnect = !app.resetOnConnect;
      log('info', app.resetOnConnect ? 'The device restarts when connecting (recommended).' : 'The device no longer restarts when connecting.');
    }, { mark: app.resetOnConnect ? '✓' : '', title: 'Restart the device when connecting (recommended)' }),
    item('Boundary wall on start', () => {
      app.project.settings.boundary = !app.project.settings.boundary;
      scheduleSave();
      log('info', app.project.settings.boundary ? 'The edge of the Me area will be created as a wall on start.' : 'The edge of the Me area is no longer created as a wall.');
    }, { mark: app.project.settings.boundary ? '✓' : '', title: 'Create the edge of the Me area as a wall on start (many packets – leave off for testing)' }),
  ].filter(Boolean));
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('.menu-item:not(:disabled)')?.focus();
}

/** Asks before a calibration (text: a string or elements); resolves with true when confirmed. */
function confirmCalibration(title, text, go, cancel = 'Cancel') {
  const dlg = $('#dlg-calibrate');
  $('#calibrate-title').textContent = title;
  $('#calibrate-text').replaceChildren(...(typeof text === 'string' ? [h('p', {}, text)] : text));
  $('#calibrate-go').textContent = go;
  $('#calibrate-cancel').textContent = cancel;
  return new Promise((resolve) => {
    const done = (ok) => {
      $('#calibrate-go').onclick = null;
      dlg.onclose = null;
      resolve(ok);
    };
    $('#calibrate-go').onclick = () => {
      done(true);
      dlg.close();
    };
    dlg.onclose = () => done(false);
    dlg.showModal();
  });
}

/** The calibration page: automatic calibration step by step (editor/calibration-page.js). */
function openCalibration() {
  if (!app.device?.connected) return;
  stopRun();
  openCalibrationPage({ device: app.device, log });
}

async function homeHandles() {
  const ok = await confirmCalibration('Home handles',
    'Let go of the handles and keep the workspace free. Both handles push back into the gap at the front of the device, then the encoders are corrected. Takes about 5 s from in front of the gap, up to 40 s from far away.',
    'Home');
  const device = app.device;
  if (!ok || !device?.connected) return;
  stopRun();
  const pending = new Set([0, 1]);
  const names = ['Me', 'It'];
  const done = () => {
    off();
    clearTimeout(timer);
  };
  const off = device.on('homingEnded', ({ index, result }) => {
    if (!pending.delete(index)) return;
    if (result === 'homed') log('ok', `${names[index] ?? index} homed (the correction is in the device log).`);
    else if (result === 'unsupported') log('warn', 'This firmware can\'t home.');
    else log('error', `${names[index] ?? index}: homing ${result}${result === 'failed' ? ', the encoders are as before. Is the handle near the gap, and the gap free?' : '.'}`);
    if (!pending.size) done();
  });
  const timer = setTimeout(() => {
    done();
    if (pending.size) log('warn', 'No answer to the homing: this firmware doesn\'t know the command (0xAE).');
  }, 90_000);
  log('info', 'Homing both handles …');
  device.home();
}

async function calibrateDirection() {
  const ok = await confirmCalibration('Calibrate handle direction',
    'Turn both handles so they point in their reference direction, then press Calibrate. Only the direction is calibrated, not the position.',
    'Calibrate');
  if (!ok || !app.device?.connected) return;
  stopRun();
  app.device.calibrateDirection();
  selectTab('console');
  log('info', 'Handle direction calibrated: the current direction is now the reference.');
}

async function tuneMotors() {
  const ok = await confirmCalibration('Tune motors',
    'The device moves both handles on its own and tunes its motor control, for up to about 4 minutes. Let go of the handles and keep the area clear. Starting a program or moving a handle cancels it. The result is saved on the device.',
    'Start tuning');
  if (!ok || !app.device?.connected) return;
  stopRun();
  app.device.tuneMotors();
  selectTab('console');
  log('info', 'Tuning the motors … let go of the handles (up to about 4 minutes).');
}

const FIRMWARE_UPLOADER_URL = 'https://hassoplattnerinstitutehci.github.io/dualpanto-web-uploader/';
const CALIBRATION_FIRMWARE_URL = 'https://github.com/HassoPlattnerInstituteHCI/dualpantoframework/tree/BIS/calibrationFirmware';

/**
 * The position of the linkages can't be calibrated over the normal protocol: it needs the
 * separate calibration firmware, which stores the encoder zeros on the device. This guides
 * through it and links to the firmware.
 */
async function calibratePosition() {
  const code = (t) => h('code', {}, t);
  const open = await confirmCalibration('Calibrate handle position', [
    h('p', {}, 'The position is calibrated with a separate firmware that has to be uploaded to the DualPanto once. It saves the result on the device; afterwards the normal firmware goes back on.'),
    h('ol', {},
      h('li', {}, 'Download the dualpantoframework repository and open the folder ', code('calibrationFirmware'), ' in PlatformIO (VS Code).'),
      h('li', {}, 'Put both handles in their start position. The calibration takes the position at start-up as zero.'),
      h('li', {}, 'Upload the calibration firmware and open the serial monitor (115200 baud).'),
      h('li', {}, 'When it says "saved zero positions": rotate both handles clockwise three times, then back a bit.'),
      h('li', {}, 'Wait for "Calibration finished!".'),
      h('li', {}, 'Put the normal firmware back on (Device → Update firmware opens the web uploader) and connect in the studio.')),
  ], 'Open calibration firmware', 'Close');
  if (open) window.open(CALIBRATION_FIRMWARE_URL, '_blank', 'noopener');
}

function reportMotorTuning({ index, result, p, i, d }) {
  const handle = index === 0 ? 'Me' : 'It';
  const gains = `P ${p.toFixed(3)}, I ${i.toFixed(3)}, D ${d.toFixed(3)}`;
  if (result === 'calibrated') log('info', `Motors of ${handle} tuned and saved: ${gains}.`);
  else if (result === 'failed') log('warn', `Tuning the motors of ${handle} failed; the previous settings are kept (${gains}).`);
  else log('warn', `Tuning the motors of ${handle} was canceled; the previous settings are kept.`);
}

// ---------------------------------------------------------------------------
// run / stop

let captionTimer = null;

const SELFTEST_SCRIPT = `// Self-test: a single wall across the middle of the Me area.
speak("Self-test. A wall runs across the middle. Move slowly from bottom to top.");
const wall = panto.wall([[130, 105], [260, 105]], { name: "Test wall", persistent: true });
log("Test wall created, device ID " + wall.id);
me.onMove((p) => {
  if (!state.above && p.y < 100) { state.above = true; sound.tick(); log("above the wall: " + Math.round(p.y) + " mm"); }
  if (state.above && p.y > 112) state.above = false;
});
`;

async function run({ startLevel, project: override } = {}) {
  stopRun();
  app.lastRun = { startLevel, project: override }; // Restart runs the same again
  syncScripts();
  saveNow();
  app.code?.clearErrors();
  const project = override ?? JSON.parse(JSON.stringify(app.project));
  if (startLevel) project.startLevel = startLevel;
  project.assetUrls = await assetUrlMap(app.project); // name -> blob URL
  const rt = new Runtime({ device: app.device, project });
  app.runtime = rt;
  rt.on('log', (e) => log(e.level, e.text, e.line, e.source));
  rt.on('speech', (text) => {
    clearTimeout(captionTimer);
    captionTimer = setTimeout(() => (rt.caption = ''), Math.max(2500, text.length * 75));
  });
  rt.on('stopped', () => {
    updateRunUi();
    renderVoice();
  });
  rt.on('voice', (info) => renderVoice(info));
  rt.on('debug', queueDebugPanel);
  rt.on('level', (level) => ($('#run-level').textContent = level?.name ? `Level: ${level.name}` : ''));
  $('#run-title').textContent = project.name;
  $('#run-level').textContent = '';
  $('#run-console-list').replaceChildren();
  $('#run-console').open = false;
  renderRunConsoleCount();
  const started = rt.start();
  updateRunUi();
  renderVoice();
  renderDebugPanel();
  $('#stage').focus();
  await started;
}

function stopRun() {
  app.runtime?.stop();
  app.runtime = null;
  updateRunUi();
}

/** While the app runs it takes the whole window; Stop or Esc goes back to the editor. */
function updateRunUi() {
  const running = !!app.runtime?.running;
  const wasRunning = !$('#run-view').hidden;
  $('#run-view').hidden = !running;
  $('#workspace').inert = running || document.documentElement.dataset.view !== 'designer';
  document.querySelector('.topbar').inert = running;
  document.body.classList.toggle('is-running', running);
  if (wasRunning && !running) {
    // back in the editor: canvases were hidden, redraw them at their size
    requestAnimationFrame(() => {
      app.levelEditor?.draw();
      app.code?.layout();
    });
  }
}

// ---------------------------------------------------------------------------
// dialogs

function openNewDialog() {
  const dlg = $('#dlg-new');
  const grid = $('#template-grid');
  grid.replaceChildren(
    ...TEMPLATES.map((t) =>
      h('button', {
        class: 'template-card',
        onclick: () => {
          dlg.close();
          openProject(createProject(t.key));
        },
      }, h('strong', {}, t.title), h('span', {}, t.description))
    )
  );
  dlg.showModal();
}

function openProjectsDialog() {
  updateStorageInfo();
  renderFolderList();
  const dlg = $('#dlg-open');
  const list = $('#project-list');
  const render = () => {
    list.replaceChildren(
      ...app.projects.map((p) =>
        h('li', { class: 'project-row' + (p.id === app.project.id ? ' current' : '') },
          h('button', { class: 'project-open', onclick: () => { dlg.close(); openProject(p); } },
            h('strong', {}, p.name), h('span', { class: 'muted' }, `${p.levels.length} level${p.levels.length === 1 ? '' : 's'} · changed ${new Date(p.updated).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}`)),
          p.id === app.project.id ? h('span', { class: 'badge' }, 'open') :
            h('button', {
              class: 'icon-btn', title: 'Delete', 'aria-label': `Delete ${p.name}`,
              onclick: async () => {
                if (!(await ask(`Delete project "${p.name}" permanently?`, { ok: 'Delete', danger: true }))) return;
                app.projects = app.projects.filter((x) => x !== p);
                saveAll(app.projects);
                await deleteProjectAssets(p.id).catch(() => {});
                render();
              },
            }, iconTrash()))
      )
    );
  };
  render();
  dlg.showModal();
}

// ---------------------------------------------------------------------------
// project switcher (top bar): the open project, recent ones, rename, new, all projects

function renderProjectName() {
  $('#project-name').textContent = app.project.name;
}

/** Renames in place: the name in the top bar becomes a text field. Enter or leaving it saves, Esc cancels. */
function renameProject() {
  toggleProjectMenu(false);
  const btn = $('#project-switch');
  if (btn.hidden) return; // already renaming
  const input = h('input', { type: 'text', class: 'project-rename', value: app.project.name, maxlength: 80, 'aria-label': 'Project name' });
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== app.project.name) {
      app.project.name = name;
      renderProjectName();
      scheduleSave();
    }
    input.remove();
    btn.hidden = false;
    btn.focus();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    finish(e.key === 'Enter');
  });
  input.addEventListener('blur', () => finish(true));
  btn.hidden = true;
  btn.after(input);
  input.focus();
  input.select();
}

function toggleProjectMenu(open = $('#project-menu').hidden) {
  const menu = $('#project-menu');
  const btn = $('#project-switch');
  if (!open) {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  const item = (label, onclick, mark = '', meta = '') =>
    h('button', { class: 'menu-item', role: 'menuitem', onclick: () => { toggleProjectMenu(false); onclick(); } },
      h('span', { class: 'check-mark', 'aria-hidden': 'true' }, mark), label,
      meta ? h('span', { class: 'menu-meta' }, meta) : null);
  // the most recently changed projects saved in this browser; the rest are under "All projects"
  const RECENT = 8;
  const changed = (p) => new Date(p.updated).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' });
  const recent = app.projects
    .filter((p) => p.id !== app.project.id)
    .sort((a, b) => new Date(b.updated) - new Date(a.updated))
    .slice(0, RECENT);
  menu.replaceChildren(
    h('div', { class: 'menu-label' }, 'Projects'),
    item(app.project.name, () => {}, '✓'),
    ...recent.map((p) => item(p.name, () => openProject(p), '', changed(p))),
    h('div', { class: 'menu-sep', role: 'separator' }),
    item('Rename', renameProject),
    item('New project', openNewDialog),
    item('All projects', openProjectsDialog)
  );
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('.menu-item')?.focus();
}

// ---------------------------------------------------------------------------
// icons

function svg(path) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('width', '16');
  el.setAttribute('height', '16');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = path;
  return el;
}
const iconTrash = () => svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>');
const iconEdit = () => svg('<path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>');
const iconCopy = () => svg('<rect x="8" y="8" width="12" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" fill="none" stroke="currentColor" stroke-width="1.8"/>');

// ---------------------------------------------------------------------------
// init

async function init() {
  setupResizeHandles();
  app.projects = loadAll();
  const current = app.projects.find((p) => p.id === getCurrentId()) ?? app.projects[0];
  app.project = current ?? createProject('hello');
  if (!current) app.projects.unshift(app.project);
  setCurrentId(app.project.id);

  // devices
  app.emulator = new Emulator({ profile: DEVICE_PROFILES[app.project.settings.device] ?? DEVICE_PROFILES.ember });
  app.stage = new Stage({
    canvas: $('#stage'),
    getDevice: () => app.device,
    getRuntime: () => app.runtime,
    getPreviewLevel: () => currentLevel() ?? app.project.levels[0],
  });
  app.emulator.start();
  attachDevice(app.emulator);

  // level editor
  const toolbar = $('#tools');
  for (const t of TOOLS) {
    toolbar.append(h('button', {
      class: 'tool' + (t.key === 'select' ? ' active' : ''),
      'data-tool': t.key,
      title: `${t.hint}${t.shortcut ? ` (${t.shortcut})` : ''}`,
      'aria-pressed': t.key === 'select' ? 'true' : 'false',
      onclick: () => setTool(t.key),
    }, t.label));
  }
  const setTool = (key) => {
    app.levelEditor.setTool(key);
    for (const b of toolbar.querySelectorAll('.tool')) {
      const on = b.dataset.tool === key;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on);
    }
  };
  app.levelEditor = new LevelEditor({
    canvas: $('#level-canvas'),
    bounds: bounds(),
    areas: app.device?.profile?.areas,
    onChange: (info) => {
      scheduleSave();
      if (!info?.live) {
        refreshThumbs();
        renderAreaModes();
        const sel = app.levelEditor.selected;
        if (!sel) renderProps(null);
        // the graph tool changes nodes and edges: keep the counts current, unless a field is being edited
        else if (sel.type === 'graph' && !$('#props').contains(document.activeElement)) renderProps(sel);
      }
    },
    onSelect: (obj) => renderProps(obj),
  });
  app.levelEditor.onToolShortcut = setTool;
  app.levelEditor.onViewChange = (zoom) => {
    $('#btn-zoom-level').textContent = `${Math.round(zoom * 100)} %`;
  };
  $('#btn-zoom-in').addEventListener('click', () => app.levelEditor.zoomBy(1.25));
  $('#btn-zoom-out').addEventListener('click', () => app.levelEditor.zoomBy(1 / 1.25));
  $('#btn-zoom-level').addEventListener('click', () => app.levelEditor.resetView());
  $('#btn-zoom-fit').addEventListener('click', () => app.levelEditor.zoomToFit());
  $('#opt-snap').addEventListener('change', (e) => {
    app.levelEditor.snap = e.target.checked; // also shows or hides the grid
    app.levelEditor.draw();
  });
  $('#btn-undo').addEventListener('click', () => app.levelEditor.undo());
  $('#btn-redo').addEventListener('click', () => app.levelEditor.redo());
  app.levelEditor.onAreaKey = setAreaMode;

  let thumbFrame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(thumbFrame);
    thumbFrame = requestAnimationFrame(refreshThumbs);
  }).observe($('#level-list'));

  // top bar
  renderProjectName();
  $('#project-switch').addEventListener('click', () => toggleProjectMenu());
  $('#project-switch').addEventListener('dblclick', renameProject);
  document.addEventListener('pointerdown', (e) => {
    if (!$('#project-menu').hidden && !e.target.closest('.project-switch')) toggleProjectMenu(false);
  });
  $('#project-menu').addEventListener('keydown', (e) => {
    const items = [...$('#project-menu').querySelectorAll('.menu-item')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      toggleProjectMenu(false);
      $('#project-switch').focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  $('#btn-open-folder').addEventListener('click', () => {
    $('#dlg-open').close();
    openFolder();
  });
  $('#btn-save-folder').addEventListener('click', () => {
    $('#dlg-open').close();
    saveAsFolder();
  });
  $('#btn-reload-folder').addEventListener('click', () => {
    $('#dlg-open').close();
    reloadFromFolder();
  });
  $('#btn-close-folder').addEventListener('click', () => {
    $('#dlg-open').close();
    disconnectFolder();
  });
  $('#btn-export').addEventListener('click', async () => {
    syncScripts();
    const n = (app.project.assets ?? []).length;
    if (n) log('info', `Exporting project with ${n} sound${n > 1 ? 's' : ''} …`);
    await exportProject(app.project);
  });
  $('#btn-import').addEventListener('click', () => {
    $('#dlg-open').close();
    $('#file-import').click();
  });
  $('#file-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      openProject(await importProjectFile(file));
    } catch (err) {
      log('error', 'Import failed: ' + err.message);
    }
  });
  $('#btn-run').addEventListener('click', () => run());
  $('#btn-stop').addEventListener('click', stopRun);
  $('#btn-restart').addEventListener('click', () => run(app.lastRun));
  $('#btn-launcher-connect').addEventListener('click', toggleDevice);
  // launcher games/apps come from src/launcher/catalog.json (not from the templates). Each runs as a
  // copy; its own id keeps its saved state (e.g. high scores) apart
  loadCatalog()
    .then((entries) => renderLauncher(entries, (e) => run({ project: { ...e.project(), id: `launcher-${e.key}` } })))
    .catch((err) => log('error', err.message));
  window.addEventListener('hashchange', showView);
  window.addEventListener('resize', () => document.documentElement.dataset.view === 'launcher' && drawLauncherPreviews());
  showView();
  $('#voice-status').addEventListener('click', toggleVoice);
  $('#device-status').addEventListener('click', () => toggleDeviceMenu());
  document.addEventListener('pointerdown', (e) => {
    if (!$('#device-menu').hidden && !e.target.closest('.device-menu')) toggleDeviceMenu(false);
  });
  $('#device-menu').addEventListener('keydown', (e) => {
    const items = [...$('#device-menu').querySelectorAll('.menu-item:not(:disabled)')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      toggleDeviceMenu(false);
      $('#device-status').focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  $('#calibrate-cancel').addEventListener('click', () => $('#dlg-calibrate').close());
  for (const b of document.querySelectorAll('#code-target button')) b.addEventListener('click', () => selectCode(b.dataset.code));
  $('#btn-add-level').addEventListener('click', addLevel);
  $('#btn-add-level-empty').addEventListener('click', addLevel);
  $('#btn-add-sound').addEventListener('click', () => toggleAddSoundMenu());
  for (const b of document.querySelectorAll('#add-sound-menu [data-add]')) {
    b.addEventListener('click', () => {
      toggleAddSoundMenu(false);
      if (b.dataset.add === 'upload') $('#file-sound').click();
      else selectSoundTab(b.dataset.add);
    });
  }
  $('#add-sound-menu').addEventListener('keydown', (e) => {
    const items = [...$('#add-sound-menu').querySelectorAll('.menu-item')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      toggleAddSoundMenu(false);
      $('#btn-add-sound').focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  document.addEventListener('click', (e) => {
    if (!$('#add-sound-menu').hidden && !e.target.closest('.add-sound')) toggleAddSoundMenu(false);
  });
  $('#btn-sound-back').addEventListener('click', () => selectSoundTab('list'));
  // Esc in Record / Find online goes back to the list – not while recording, so nothing gets lost
  $('#tab-sounds').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || $('#btn-sound-back').hidden || !$('#add-sound-menu').hidden) return;
    if (rec.state !== 'idle') return;
    e.preventDefault();
    selectSoundTab('list');
    $('#btn-add-sound').focus();
  });
  $('#btn-help').addEventListener('click', () => $('#dlg-help').showModal());
  $('#rec-btn').addEventListener('click', toggleRecording);
  for (const b of document.querySelectorAll('#tts-engine button')) {
    b.addEventListener('click', () => {
      stopPreview();
      setTts({ engine: b.dataset.engine, piperVoice: ttsSettings(app.project).piperVoice || DEFAULT_PIPER_VOICE });
      renderTts();
    });
  }
  $('#tts-voice').addEventListener('change', (e) => {
    setTts({ voice: e.target.value });
    renderTts();
    previewTts();
  });
  for (const key of ['rate', 'pitch']) {
    const input = $(`#tts-${key}`);
    input.addEventListener('input', () => {
      $(`#tts-${key}-out`).textContent = key === 'rate' ? `${(+input.value).toFixed(2)}×` : (+input.value).toFixed(2);
      setTts({ [key]: +input.value });
    });
    input.addEventListener('change', previewTts);
  }
  $('#tts-play').addEventListener('click', previewTts);
  $('#tts-text').addEventListener('keydown', (e) => e.key === 'Enter' && previewTts());
  $('#tts-insert').addEventListener('click', () => insertSnippet(`speak(${JSON.stringify($('#tts-text').value.trim() || 'Hello.')});`));
  if (ttsSupported()) {
    speechSynthesis.addEventListener('voiceschanged', () => {
      ttsVoices = speechSynthesis.getVoices();
      if (!$('#tab-speech').hidden) renderTts();
    });
  }
  selectSoundTab('list');
  $('#file-sound').addEventListener('change', async (e) => {
    const files = [...e.target.files]; // copy: resetting the input empties the FileList
    e.target.value = '';
    await addSounds(files);
  });
  // sound files can be dropped anywhere on the Sounds tab
  const dropZone = $('#tab-sounds');
  for (const type of ['dragenter', 'dragover']) {
    dropZone.addEventListener(type, (e) => {
      if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
      e.preventDefault();
      selectSoundTab('list');
      $('[data-sound-panel="list"]').classList.add('dropping');
    });
  }
  for (const type of ['dragleave', 'drop']) dropZone.addEventListener(type, () => $('[data-sound-panel="list"]').classList.remove('dropping'));
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    await addSounds(e.dataTransfer?.files ?? []);
  });
  $('#btn-clear').addEventListener('click', clearConsole);
  $('#freesound-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const query = $('#freesound-query').value.trim();
    if (!query) { $('#freesound-status').textContent = 'Enter a search term.'; return; }
    searchFreesound(query);
  });
  $('#btn-freesound-more').addEventListener('click', () => {
    if (!freesoundLoading && freesoundHasMore) searchFreesound(freesoundQuery, freesoundPage + 1, true);
  });
  $('#opt-devicelog').addEventListener('change', (e) => {
    app.showDeviceLog = e.target.checked;
    if (app.serial) app.serial.verbose = e.target.checked; // log every obstacle packet
  });
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => selectTab(b.dataset.tab));
  for (const d of document.querySelectorAll('dialog')) {
    d.addEventListener('click', (e) => e.target === d && d.close());
    d.querySelector('[data-close]')?.addEventListener('click', () => d.close());
  }
  $('#api-doc').innerHTML = API_HTML;

  // Esc leaves the fullscreen run view. Capture phase: scripts don't get this key.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !app.runtime?.running || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stopRun();
  }, true);
  // B toggles blind mode while running: the stage goes dark, to try the program as a blind
  // person would. On by default; the choice stays until the page is reloaded. The key still
  // reaches the script.
  window.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'b' || e.repeat || e.metaKey || e.ctrlKey || e.altKey || !app.runtime?.running) return;
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"], dialog')) return;
    const blind = $('#run-view').classList.toggle('blind');
    log('info', blind ? 'Blind mode on: the stage is hidden. Press B to show it.' : 'Blind mode off.');
  });
  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    // zoom keys work while a level is open, even if the canvas has no focus
    const t = e.target;
    const typing = t && t.closest && t.closest('input, textarea, select, [contenteditable="true"], .monaco-editor, .menu');
    const designer = document.documentElement.dataset.view === 'designer';
    if (!typing && designer && !app.runtime?.running && currentLevel() && app.levelEditor?.handleViewKey(e)) {
      e.preventDefault();
      return;
    }
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      // while running: restart what runs; otherwise run the open project (designer only)
      if (app.runtime?.running) run(app.lastRun);
      else if (designer) run();
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      syncScripts();
      if (app.folder) saveToFolder();
      else saveNow();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    syncScripts();
    saveNow();
    if (app.folder && app.folderDirty) e.preventDefault();
  });

  app.levelId = app.project.levels[0]?.id ?? null;
  renderSidebar();
  showLevel();
  showCode();
  syncAssetList();
  renderSaveState();
  renderFolderUi();
  if (supportsFolders()) {
    // offer to reconnect the folder this project came from
    recentFolders()
      .then((list) => {
        const entry = list.find((x) => x.id === app.project.id);
        if (entry) log('info', `This project came from the folder "${entry.name}". Under "All projects" in the project menu you can reconnect it.`);
      })
      .catch(() => {});
  }
  log('info', `Welcome to DualPanto Studio (${BUILD}).`);
  reportVoiceSupport();
  console.info('DualPanto Studio', BUILD);

  // code editor (async, may load Monaco from a CDN)
  const dark = matchMedia('(prefers-color-scheme: dark)');
  app.code = await createCodeEditor($('#code'), {
    typeDefs: API_DTS,
    dark: dark.matches,
    onChange: (key, value) => {
      setScript(key, value);
      scheduleSave();
      if (key !== 'main') renderSidebar();
    },
  });
  showCode();
  dark.addEventListener('change', (e) => app.code.setTheme(e.matches));
  $('#code-loading')?.remove();
  window.__studio = app; // for debugging in the console
}

init();
