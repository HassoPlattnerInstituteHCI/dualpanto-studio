// Project model and persistence (browser localStorage + JSON import/export).

import { TEMPLATES } from './templates.js';
import { exportAssets, importAssets } from './assets.js';

const KEY_PROJECTS = 'dualpanto-web:projects';
const KEY_CURRENT = 'dualpanto-web:current';
export const FORMAT_VERSION = 1;

export const uid = (p = 'p') => p + Math.random().toString(36).slice(2, 10);

export function createProject(templateKey = 'hello') {
  const t = TEMPLATES.find((x) => x.key === templateKey) ?? TEMPLATES[0];
  const data = t.project();
  // Each copy of a template is a distinct project with its own level/object ids.
  data.levels = (data.levels ?? []).map((level) => ({
    ...level,
    id: uid('l'),
    objects: (level.objects ?? []).map((object) => ({ ...object, id: uid('o') })),
  }));
  return normalize({ ...data, id: uid('p'), template: t.key, created: Date.now() });
}

/** Fills in missing fields so older/imported projects keep working. */
export function normalize(p) {
  const project = {
    version: FORMAT_VERSION,
    id: p.id ?? uid('p'),
    name: p.name ?? 'Untitled',
    script: p.script ?? '',
    levels: (p.levels ?? []).map((l) => ({
      id: l.id ?? uid('l'),
      name: l.name ?? 'Level',
      intro: l.intro ?? '',
      script: l.script ?? '',
      spawn: l.spawn ?? {},
      // work area: 'full' (both curved areas), 'square' or 'rhombus', see panto/areas.js;
      // older zoom presets ('both', 'single') show the full area
      view: l.view === 'square' || l.view === 'rhombus' ? l.view : 'full',
      objects: (l.objects ?? []).map((o) => ({ id: o.id ?? uid('o'), ...o })),
      // launcher: the level shown on the game's tile / a level only for that picture, skipped when playing.
      // Only stored when set, so existing projects stay unchanged.
      ...(l.launcherPreview ? { launcherPreview: true } : {}),
      ...(l.previewOnly ? { previewOnly: true } : {}),
    })),
    // sounds: metadata only, the audio data itself lives in IndexedDB (assets.js)
    assets: (p.assets ?? []).map((a) => ({ id: a.id, name: a.name, type: a.type ?? '', size: a.size ?? 0, created: a.created ?? Date.now(),
      ...(a.source ? { source: a.source, sourceUrl: a.sourceUrl, author: a.author, license: a.license } : {}) })),
    settings: { lang: 'en-US', device: 'ember', boundary: false, ...(p.settings ?? {}) },
    // level id -> file name inside the project folder (only set for folder projects)
    folderSlugs: p.folderSlugs ?? {},
    created: p.created ?? Date.now(),
    updated: p.updated ?? Date.now(),
  };
  // The program starts with the top level. Older projects could pick another start level:
  // that level moves to the top once, so they keep starting where they did.
  const start = project.levels.findIndex((l) => l.name === p.startLevel);
  if (start > 0) project.levels.unshift(...project.levels.splice(start, 1));
  return project;
}

export function loadAll() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY_PROJECTS) || '[]');
    return Array.isArray(list) ? list.map(normalize) : [];
  } catch {
    return [];
  }
}

export function saveAll(list) {
  try {
    localStorage.setItem(KEY_PROJECTS, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function getCurrentId() {
  try {
    return localStorage.getItem(KEY_CURRENT);
  } catch {
    return null;
  }
}

export function setCurrentId(id) {
  try {
    localStorage.setItem(KEY_CURRENT, id);
  } catch {}
}

/** Writes the project as JSON; uploaded sounds are embedded as base64. */
export async function exportProject(project) {
  const data = { ...project, assets: await exportAssets(project) };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (project.name || 'project').replace(/[^\w\-äöüÄÖÜß ]+/g, '').trim().replace(/\s+/g, '-') + '.dualpanto.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export async function importProjectFile(file) {
  const data = JSON.parse(await file.text());
  if (!data || typeof data !== 'object' || typeof data.script !== 'string') throw new Error('Not a valid DualPanto project file.');
  const id = uid('p');
  const assets = await importAssets(id, data.assets ?? []);
  return normalize({ ...data, id, assets });
}

/** Starter content for a new level script. */
export function levelScriptTemplate(name) {
  return `// Script for level "${name}". Runs every time the level is loaded.
// "level" is this level, e.g. level.zone("Goal").
// Everything created here is cleaned up by the runtime when the level changes.

`;
}

export function uniqueLevelName(project, base = 'Level') {
  let i = project.levels.length + 1;
  let name = `${base} ${i}`;
  while (project.levels.some((l) => l.name === name)) name = `${base} ${++i}`;
  return name;
}
