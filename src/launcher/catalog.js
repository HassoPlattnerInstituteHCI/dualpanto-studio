// The launcher's games and apps – separate from the editor's templates (src/editor/templates/).
// catalog.json lists them in order: { "file": "games/pong.dualpanto.json", "kind": "game" | "app" }.
// Each file is an ordinary exported project: build or improve it in the App Designer, Export, drop it here.

const base = new URL('./', import.meta.url);

async function readEntry({ file, kind }) {
  try {
    const response = await fetch(new URL(file, base));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const project = await response.json();
    return {
      key: file.replace(/^.*\//, '').replace(/\.dualpanto\.json$/, ''),
      kind,
      title: project.name ?? file,
      description: project.description ?? '',
      /** A fresh copy to run; the catalog file itself is never changed. */
      project: () => structuredClone(project),
    };
  } catch (e) {
    console.warn(`Launcher: could not load ${file} (${e.message}).`);
    return null; // one broken entry must not take the launcher down
  }
}

/** Loads catalog.json and every project it lists. */
export async function loadCatalog() {
  const response = await fetch(new URL('catalog.json', base));
  if (!response.ok) throw new Error(`Could not load the launcher catalog (${response.status}).`);
  const entries = await response.json();
  return (await Promise.all(entries.map(readEntry))).filter(Boolean);
}

/** The level a tile shows: the one marked "Launcher preview", else the first playable one. */
export function previewLevel(project) {
  const levels = project.levels ?? [];
  return levels.find((l) => l.launcherPreview) ?? levels.find((l) => !l.previewOnly) ?? levels[0] ?? null;
}
