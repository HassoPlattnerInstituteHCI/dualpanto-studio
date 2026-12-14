# DualPanto Studio (prototype v0.1)

An online editor for DualPanto apps and games: draw levels, write JavaScript, test in the emulator or directly on the device. No Unity required.

## Getting started

The app consists of static files only and has no build step. Because it uses ES modules it has to be served by a small web server; `file://` does not work:

```bash
cd dualpanto-studio
python3 serve.py          # opens http://localhost:8000 in the browser
```

`serve.py` disables caching so the new version is always loaded after a change. `python3 -m http.server`, `npx serve` or "Live Server" in VS Code work too – if you get stale files there, do a hard reload (Ctrl/⌘ + Shift + R).

On start, the console (bottom right, "Console" tab) prints the software version, for example "Welcome to DualPanto Studio (2026-10-22 · new layout)". If it says something else, the browser is still serving an old copy.

- **Emulator:** works in any current browser. Drag Me with the mouse, It with Shift + drag or the right mouse button.
- **Real device:** only in Chrome or Edge on desktop (Web Serial API). The page must be served from `localhost` or `https`. The device pill at the top right ("Emulator") → "Connect DualPanto" lets you pick the port (CP210x / SLAB_USBtoUART). The ESP32 driver is still required.
- **Code editor:** Monaco (the VS Code editor) is loaded from jsDelivr. Without internet a simple text editor appears automatically. For offline use, put Monaco into `vendor/monaco-editor/` (`npm pack monaco-editor@0.52.2` and unpack); that copy is then preferred.

## Publishing on GitHub Pages

The app consists of static files only and uses relative paths exclusively, so it runs unchanged under `https://<name>.github.io/<repo>/`. Pages serves over HTTPS – that is all Web Serial needs.

```bash
cd dualpanto-studio
git init -b main
git add .
git commit -m "DualPanto Studio"
git remote add origin git@github.com:<name>/<repo>.git
git push -u origin main
```

Then, in the repository under **Settings → Pages**, choose **Deploy from a branch** as the source, branch `main`, folder `/ (root)`. After a minute or two the site is available at `https://<name>.github.io/<repo>/`. Nothing more is needed for the current version, since nothing has to be built.

If you prefer to deploy via GitHub Actions (needed once a build step is added), create `.github/workflows/pages.yml` and switch the source to **GitHub Actions**:

```yaml
name: Deploy to GitHub Pages
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
  pages: write
  id-token: write
concurrency:
  group: pages
  cancel-in-progress: true
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: .          # later "dist", once there is a build
      - id: deployment
        uses: actions/deploy-pages@v4
```

Notes:

- Pages caches the files for about ten minutes. Right after a deployment, a hard reload helps (Ctrl/⌘ + Shift + R).
- `.nojekyll` is in the repository so GitHub serves the files unchanged.
- If a build is added later (TypeScript, React), "Deploy from a branch" becomes the workflow above with `path: dist`.
- Users' projects still live in their browser or in their own folders – nothing is stored on Pages.

## Launcher

The page opens on the **launcher**. On the left are the **Games** and **Apps** to play directly. They stay locked ("First connect a device") until a DualPanto is connected via the device pill or the button in the middle; the emulator doesn't unlock them. A game or app runs in the run view, and Esc goes back to the launcher. On the right, **App Designer** opens the editor described below (URL `#designer`, so a reload stays there); the logo in the top bar goes back to the launcher.

The launcher's games and apps are **separate from the templates** of "New project": they live in `src/launcher/`. `catalog.json` lists them in order, each with its column: `{ "file": "games/pong.dualpanto.json", "kind": "game" }` (or `"app"`). Every file is an ordinary exported project, so to add or update one: build it in the App Designer, **Export**, put the file in `src/launcher/games/` or `src/launcher/apps/` and list it in `catalog.json`.

**Preview picture:** each tile shows one level of the project. In the App Designer, the level panel has a **Launcher** row: **Preview** picks the level the tile shows (one per project; without a choice it's the first playable level), and **Preview only** marks a level that exists just for that picture – it is skipped when the program is played (it doesn't start there, `nextLevel()` and `levels` leave it out; ▶ Test can still open it). Use it for games whose start level looks empty because the script builds everything.

**Live preview:** when the mouse rests on a tile, or it gets keyboard focus, its screen plays the real game after a short pause – in its own emulator and **silently**: no speech, sound, microphone or speech-model download, keys don't reach it, `storage` stays in memory (high scores are safe) and `ui.prompt` returns its default. It also plays while the launcher is locked. Leaving the tile brings the still picture back; with "reduce motion" switched on in the system, the pictures stay still. The preview **plays forever**: when the game ends (it calls `panto.stop()`, or `nextLevel()` runs past the last level) it starts over; a game that ends within 2 seconds is treated as broken and shows its still picture.

**Demo:** nobody moves Me in a preview, so each game plays itself in its own way: the script variable `preview` is `true` there, and the game puts a few lines in `if (preview) { … }` – e.g. Pong's paddle follows the ball, Billiards shoots every few seconds. When the game is over or won, it calls `panto.stop()` so the preview starts over. A game without a demo still plays, just without Me moving.

The launcher has two looks. In dark mode it is an arcade hall (neon, scanlines); the **Arcade look** switch in the top bar turns that off. In light mode it looks like the rest of the Studio.

## Layout

- **Top bar:** project switcher (the name with ▾: the 8 most recently changed projects saved in the browser to switch to, rename, new project, all projects), save state ("✓ Saved"; the tooltip says where). On the right: **Connect device** (Disconnect while connected), the device pill ("Emulator" / "DualPanto connected"), which opens the Device menu (connect/disconnect, self-test, calibration, update firmware, "Reset on connect", "Boundary wall on start"), and ▶ Run.
- **Left:** the levels as a slide overview (thumbnails, numbered; drag a card or press Alt+↑/↓ to change the order – the program starts with the top level) and, below them, the properties of the selected level or object.
- **Center:** the level canvas with the tools, grid and undo/redo in one row; zoom (only in "Full area") in the canvas corner. The level's work area ("Square", "Rhombus", "Full area", see below) and "Remove all" objects are in the level panel on the left.
- **Right:** the code editor on top ("Main" or the selected level's script), below it the tabs Sounds, Speech and Console; "?" opens the API reference.
- The three columns and the two vertical splits are **resizable**: drag the dividers. The sizes are remembered in the browser.
- **▶ Run** opens the running app **fullscreen**: the live view with the handles, a slim bar (Go home, Restart, Stop, device and microphone state) and a collapsible console that opens by itself on errors. **Esc** or Stop goes back to the editor (or to the launcher, if the app was started there). Esc is reserved for that – scripts don't receive it while the app runs. With a DualPanto connected, **⌂ Go home** stops the program and drives both handles back into the gap at the front of the device (0xAF, see Calibration).
- **Blind mode and debug column:** the run view starts in blind mode – the stage is hidden behind a large "Blind mode" label, to try the program as a blind person would. **B** shows the level. Then a **Debug** column on the right has a button for every voice command, intent and `listen()` option of the running program (it acts as if you had said it, also without a microphone; commands with placeholders like `{n:number}` get a field for the value) and for buttons the script adds with `debug.button("Skip level", fn)`.

### Work area: Square, Rhombus, Full area

Everything in a level has to be reachable with both handles. "Full area" shows the two curved reachable areas of Me and It, as before. Most levels only need a simple shape, so "Square" and "Rhombus" use the **largest square** and the **largest rhombus** that lie inside the region both handles reach (both axis-aligned, stored in `EDITOR_VIEWS` in `src/panto/areas.js`): for the Ember 83 × 83 mm and 152 × 143 mm (diagonals). The shape is then **fixed in place**: it fills the canvas, zoom and panning are off, and nothing outside it is drawn – neither the curved areas nor objects that stick out (switching shows a warning when objects get cut off). New points, objects and start positions land inside the shape; moves and resizes that would push an object out are not applied, and boxes or zones dragged past the edge shrink to fit. The run view shows the shape the same way. On the device the handles are not held inside it. New levels start as "Square"; the choice is saved per level (`view` in the level, only written to folder projects when it is not "full").

### Speech output (TTS)

`speak()` and the "Say on …" texts use the browser's built-in voices (Web Speech API). In the **Speech** tab the project picks a voice, rate and pitch, with a preview; the choice is saved in the project (`settings.tts`). `speak("…", { voice: "Name", rate: 1.4 })` changes them for one sentence (rate and pitch relative to the project setting). The voices come from the computer, so they differ between Windows, macOS and Linux; a project voice that does not exist on a computer falls back to the first voice of the project language, and the console says so. Chromium on Linux only has voices through speech-dispatcher (`sudo apt install speech-dispatcher espeak-ng`, start Chromium with `--enable-speech-dispatcher`); without any voice, `speak()` shows only the caption and the console warns once.

**Downloaded voices (same on every computer).** Switch the engine to "Downloaded voices" to speak with a [Piper](https://github.com/rhasspy/piper) voice: a neural voice computed in the browser, so the project sounds the same on Linux, Windows and macOS, and works offline once downloaded. Offered are Kristin (US, female), Norman (US, male), Mike (US, male) and Cori (British, female) – all public domain or CC0. Each computer downloads a voice once (about 63 MB, from the official `rhasspy/piper-voices` on Hugging Face) into the browser's Cache Storage; "Remove" deletes it again. It is optional: on a computer without the download the built-in voice speaks, and the console says so.

- `speak()` works the same: any text, computed at runtime. Text is split into sentences; while one plays, the next is computed (about 0.2–0.4 s for a short sentence on a current laptop). Sentences already spoken play immediately, and the "Say on …" texts of a level are computed in advance when it loads.
- On ▶ Run the voice is loaded (about 2–3 s); speech waits for it rather than switching voices.
- Rate works for both engines, pitch only for built-in voices. `speak("…", { voice: "Cori" })` uses another downloaded voice for one sentence.
- The computation runs in a Web Worker (`src/panto/piper-worker.js`) so the handles keep moving. It uses onnxruntime-web 1.18.0 and the Piper phonemizer build of vits-web 1.0.3 from public CDNs; unlike vits-web, model and phonemizer stay loaded (vits-web rebuilds both for every sentence, ~1.5 s each).

### Sounds tab

The tab lists the project's sounds; drop files onto it, or use "+ Add sound": "Upload file", "Record", or "Find online", which searches Freesound and imports previews into the project (see "Freesound search token" below). The ✎ button opens the **sound editor**: a waveform where you drag to select, then "Keep selection" (trim), "Delete selection", undo, volume (±24 dB), "Normalize", "Trim silence" and fade in/out, with playback of the selection (Space). "Save" replaces the sound with the result as a WAV file – an MP3 becomes `name.wav`, and the scripts and "Play on touch" fields are updated; "Save as copy" adds `name-edit.wav` and keeps the original. There is no hidden original: what is saved is what the project contains. The speech settings are in the Speech tab (see above). **"Record"** records with the microphone: ● starts (after an optional 3-second countdown), a level meter shows whether the microphone picks you up, ■ stops (at most 30 s). The recording opens in the sound editor as mono – "Trim silence" removes the quiet start and end in one click – and "Add to sounds" saves it under the name from the Record view, then the list of sounds shows again (`recording-1.wav`, …). The microphone can be chosen once access was allowed.

## What's included

- **Templates:** Empty project, Hello Panto, Collect (enemies and items), Line drawing (prototype: Me draws lines by voice, It traces them on rails), Maze (2 levels, walls and rail), Pac-Man (built up in levels: corridor, turns, pellets, junctions), Pixel painting (say draw and stop to paint with Me, It reads colours, colours by voice, "recognize" turns outlines into rails; levels: canvas, It traces a colour, finer grid, freehand shapes), Pong (It is attached to the opponent, which follows the ball), Tag (It moves), Voice notes (voice input). Two games made to be **played without sight**, all inside the Square work area, with only the two handles, a footswitch (any key; held keys don't repeat) and audio in/out:
  - **Billiards** (3 tables): Me aims – the cue ball rolls towards Me; It moves to the ball you aim at and rides along with the cue ball. A tone rises as the hit ball's path nears a pocket, a chime and the pocket's name mean it is on line. Footswitch once starts the power meter (rising and falling tone, clicks at 25/50/75 %), again shoots. Voice: "balls" (It visits each ball, with clock direction and distance), "score", "again", "next", "help". Cushions are walls, pockets are round zones named "Pocket …", balls are Ball objects ("Cue ball", "Ball 1" …) – edit or add tables in the level editor.
  - **Mini golf** (4 holes): It rests on the hole; Me aims, the aim tone rises and pans towards the hole and chimes on line; same power meter. Walls (for Me only), sand and water zones, and a gate that opens and closes. Voice: "where", "hint" (power for a straight putt), "score" (scorecard), "again", "next", "help". A hole is a level with walls, a Ball named "Ball", a round zone "Hole" and optional "Sand …"/"Water …" zones; the level script sets `state.par`.

  Both use their own physics and sounds (Web Audio, panned left/right) in the script rather than the built-in Ball.
- **Level editor:** walls (as a polyline or closed shape), boxes, rails (hallways), haptic graphs, rectangular and round zones, **enemies and items**, start positions for Me and It, grid, undo/redo, Clear (removes all objects, undo brings them back), work area Square/Rhombus/Full area and a properties panel with a "use in script" code snippet.
- **Haptic graphs:** networks of grooves without width (nodes connected by edges), e.g. the paths of a maze. Draw them with the **Graph** tool (`G`): every click places a node connected to the previous one; clicking a node continues from it (branches, loops), clicking an edge inserts a junction, Shift+click toggles whether a node is an entry, Enter or double-click ends the path, Backspace removes the current node. The handle gets on at an entry node (capture radius), then only slides along the edges and turns at the nodes (junction radius); pulling further than the breakaway distance leaves the graph. Sinks make the nodes feel like dips. In code: `panto.graph(nodes, edges, opts)`, with `onEnter`/`onLeave`, `isOn`, `setSinks` and `me.onGraph`. On the device this needs the firmware with **protocol revision 7** (dualpantoframework `feature/haptic-graph-sinks`, messages 0xB0–0xB6 and 0x11); the studio still connects to revision 6 firmware, where graphs are only shown. The emulator simulates graphs like the firmware, except sinks.
- **Enemies, items and custom objects (entities):** visible objects in the scene that react when a handle comes within their radius. They are **not** attached to the device: they are drawn in the editor and the run view, and only felt if you explicitly want that (`solid: true` creates a round wall, `attachTo("it")` keeps sending the It handle there). Without a single line of code an item disappears and beeps when touched and an enemy buzzes; a text under "Say on touch" is spoken, a selected sound is played.
- **Work area and zoom in the level editor:** keys `1` Square, `2` Rhombus, `0` Full area. Square and Rhombus are fixed in place (see "Work area" above). In Full area, the mouse wheel or pinch zooms towards the pointer and dragging empty space (or with the middle mouse button or Space held) pans; keys `+`, `−`, `F` for the selection.
- **Attaching a handle to an object:** `it.switchTo(enemy)` moves the It handle to the object and keeps it attached – when the object moves, the handle moves along, matching Unity `PantoHandle.SwitchTo`, and making the enemy tangible. The target can be an enemy/item, a zone, the other handle, a point or a function; `me.switchTo(...)` guides the person's hand. `it.stopFollow()` and `it.free()` end it.
- **Objects at runtime:** walls, boxes, circles, rails, zones, enemies and items can be created, enabled, disabled and removed in the script at any time – on start, in a timer, in `onFrame`, in response to a zone, a key or a voice command. Find them again by name with `level.object/zone/entity` or `panto.find` (also in the main script). What a level script creates disappears when the level changes; what the main script creates stays. On the device every obstacle costs packets (CREATE + one packet per point + ENABLE, 10 ms apart each), so for frequent changes it is better to create once and only use enable/disable; zones and entities cost nothing.
- **Multiple levels:** the sidebar shows all levels as a slide overview. `panto.loadLevel()` and `panto.nextLevel()` switch levels. Objects, zones, timers and key handlers a level creates are cleaned up automatically on the switch. `state` is kept.
- **Scripts:** one **main script** (intro, score, level control, global keys) and one **level script** per level (select the level, then "Level" in the code editor's header). In the level script, `level` is defined; everything it creates is cleaned up when the level changes. Errors in the console link to the right file and line.
- **Script API:** see "?" (API reference) in the app. The editor offers autocompletion for it.
- **Levels in code:** `panto.defineLevel("Arena", (level) => { … })` registers a level that does not exist in the editor at all – good for randomly generated or data-driven levels. `panto.onFrame((dt) => …)` runs every frame (about 60 Hz) for your own game logic, `panto.time` is the running time in seconds. Objects created by a level script are found by `level.entity("…")`, `level.items()`, `level.zones()` just like drawn ones.
- **Voice input:** open-ended speech mapped to actions with example phrases (`voice.intent(...)`), pattern commands (`voice.command("set score {n:number}", …)`), questions with spoken answers (`voice.ask`, `voice.confirm`), push-to-talk, English and German number words, tolerance against recognition errors. See below.
- **Sounds:** upload MP3/WAV in the Sounds tab ("+ Add sound" → "Upload file") or drag them onto it, or search, preview and import Freesound previews ("+ Add sound" → "Find online"). Search includes all licenses; check each sound's license and attribution before use. Imported audio is available in the script with `sound.play("name.wav")` (also `loop`, `volume`, `rate`, `stop()`, `await …ended`).

### Freesound search token

To use one Freesound API token across this static site, set `FREESOUND_API_TOKEN` in `src/editor/freesound-config.js` before deploying. **This publishes the token in the site's JavaScript.** Visitors can inspect and reuse it, so use this only if you accept that exposure and can replace the token if it is abused. A backend proxy is the safer option for a public site.
- **Storage:** see below.

## Language

The interface, templates and API reference are in English. New projects use `en-US` for speech output and voice recognition (project setting `lang`). Projects created earlier keep their stored language (`de-DE`), so existing German projects continue to speak and listen in German. Voice patterns understand both English and German number words, and `{n:zahl}` / `expect: "zahl"` keep working as aliases for `number`.

## Voice input

The Web Speech API is available in Chrome and Edge on desktop – the same browsers as Web Serial, so nothing extra is lost. Two things you need to know:

- **In Chrome, recognition runs on a server.** The audio goes over the network and it does not work offline. Newer Chrome versions can also recognise **on the device**: `voice.localAvailable()` checks this, `voice.installLocal()` downloads the language pack (needs internet once), and after that `voice.start({ local: true })` keeps everything on the computer. On start, the Studio writes to the console what applies in this browser – for a user study without Wi-Fi this is the crucial point.
- **The program speaks itself.** The microphone hears `speak()` and would recognise the program's own output as input. Results that arrive during or up to `voice.echoWindow` ms (default 1500) after the program's own output **and** resemble it are dropped; the device log then says "dropped own output". A real answer right after the question gets through. If you want to be completely sure, use `voice.pushToTalk("v")`: hold the key and speak.

On start, the Studio does **not** check by itself whether on-device recognition is possible: `SpeechRecognition.available()` is experimental and crashed the renderer in a Chromium without a speech recognition service (headless, noticed during testing) – white page, and no `try/catch` catches that. The check only runs when a script calls `voice.localAvailable()`.

Interpretation can use **patterns** for exact commands and slots, or a small on-device semantic model for paraphrases. No intent API key or server call is needed; the first intent downloads about 24 MB, then the model and its inference run in a worker on the computer and are cached by the browser:

```js
voice.command("(start|begin|go) game", () => panto.loadLevel("Arena"));
voice.command("go to {target}", ({ target }) => speak("Looking for " + target));
voice.command("set score {n:number}", ({ n }) => (state.score = n));  // "twenty-three" → 23
voice.command("*", ({ text }) => log("not understood: " + text));     // catch-all

voice.intent("move_left", {
  examples: ["left", "move left", "go left"],
  onMatch: ({ confidence, final }) => player.move(-1),
}); // matches interim transcripts by default; one trigger per utterance

const text = await voice.ask("What is the task called?");
const n    = await voice.ask("How many points?", { expect: "number" });
const yes  = await voice.confirm("Really delete?");
```

`voice.intent(name, { examples, quick, onMatch, threshold, interim })` compares transcript and example sentence embeddings locally, so the model can match paraphrases such as `"new task"`, `"create a task"` and `"insert an item"` without listing each phrase. The first use downloads about 24 MB of model weights; later runs use the browser cache. Loading and inference happen in a Web Worker. Call `await voice.prepareIntents()` during an intro if play should wait until the model is ready. `onMatch` receives `{ name, text, example, confidence, recognitionConfidence, final }`. `confidence` is cosine similarity (0–1), not a calibrated probability; `recognitionConfidence` is provided by the browser when available. Raise `threshold` to reject weaker matches. Interim matching is on by default for speed, so an action may run before the transcript is final. At most one intent fires per utterance: once one matched, even on an interim result, the rest of the sentence triggers no other intent. Set `interim: false` to wait for a final transcript; Chrome only marks a transcript final after a pause, which often adds one to two seconds. For a fast bare word that still accepts sentences, give the intent `quick` words: they may fire on interim results with a strict threshold (0.9), while its `examples` wait for the final transcript, e.g. `voice.intent("red", { quick: ["red", "read"], examples: ["paint red", "make it red"], onMatch })` (see the Pixel painting template). Without `quick`, intents behave as described above. Interim results that resemble the program's own speech are ignored like final ones. With "Device log" on, the console shows a `[Voice timing]` line per sentence: when speech was detected, the first words, the command, the final transcript and when the spoken answer started. This compact model is English-oriented; projects using German speech should verify their own commands carefully. It classifies recognized text locally; Chrome's speech recognizer may still send microphone audio to its server unless on-device recognition is enabled.

The last placeholder takes the rest of the sentence. Filler words before it, word endings ("starting" instead of "start") and umlaut spellings ("gruen"/"grün") are tolerated; `parseNumber`, `matchText` and `normalizeText` are also available on their own. The microphone pill in the run view's bar shows the state and toggles on click; recognised sentences appear in the console and the run view.

## Project as a folder (for working in pairs)

Instead of browser storage, a project can live as a **folder on disk**. Then it works with git: different levels are different files, and a conflict in a script is an ordinary text conflict.

```
my-game/
├── project.json        name, settings, order of the levels
├── main.js             main script
├── levels/hallway.json objects, start positions, intro
├── levels/hallway.js   level script
├── sounds/hit.wav
└── README.md           created once, explains the layout
```

Folders created by older versions have a `projekt.json` instead; it is still read and renamed to `project.json` on the next save.

- **Connect:** "Projects → Open folder" (existing project) or "Save project to folder" (put the current project into an empty folder). The top bar shows the folder name and whether everything has been written.
- **Saving** happens automatically shortly after every change, and also with Ctrl/⌘ + S. Only files that actually changed are written, so git sees no unnecessary changes.
- **Changes from outside** (git pull, the other computer) are detected every few seconds and reloaded. If there are unsaved local changes at the same time, a warning appears instead, and "Reload from folder" fetches the state deliberately.
- **Renaming a level** renames its files too; deleted levels disappear from the folder.
- This needs the File System Access API, i.e. Chrome or Edge on desktop – the same restriction as Web Serial. In other browsers, browser storage with export and import remains.

**Typical workflow in pairs:** the folder is a git repo, both open it in the Studio, each works on their own levels, commit and pull as usual. Sounds are binary files – they should not be replaced by both people at the same time.

## Where the data lives

- **Projects** (name, main script, levels with objects and level scripts, settings) are stored as JSON in the browser's **localStorage** under the key `dualpanto-web:projects`. That is only a few KB per project; localStorage holds about 5 MB in total. The data belongs to the browser and computer: another browser or computer does not see it, and "clear site data" removes it.
- **Sounds** are stored as blobs in the **IndexedDB** `dualpanto-studio` (store `assets`), because audio files are too large for localStorage. Depending on browser and free disk space there are hundreds of MB available. The project itself only stores name, type and size. Each file may be up to 25 MB; the bottom of the sidebar shows how much space is used.
- **Folder projects** live entirely on disk (see above). The browser only remembers which folder was last open and asks once for permission the next time.
- **Backup and sharing:** "Projects → Export current project" writes a `.dualpanto.json` with everything, sounds embedded as Base64. Import puts the sounds back into IndexedDB. This is also the way to pass a project on to someone else or put it into git.
- Sharing via a server would later need real storage (file export into a folder or a small backend). For the prototype, browser storage is enough.

## Structure

```
index.html, styles.css
src/main.js                 app: project, sidebar, properties, console, run/stop, run view
src/panto/protocol.js       DualPanto serial protocol rev. 6 (build and parse packets)
src/panto/webserial.js      real device via Web Serial (handshake, heartbeat, ACK/resend)
src/panto/emulator.js       software panto: god object collision, rails, tweening
src/panto/runtime.js        runs projects, entities/frame loop, script API
src/panto/voice.js          voice input: patterns, semantic intents, number words, echo protection
src/panto/intent-model.js   client for the on-device semantic intent model
src/panto/intent-model-worker.js sentence embeddings and intent matching in a Web Worker
src/panto/tts.js            speech output with the built-in voices: voice lookup, settings
src/panto/piper.js          downloadable Piper voices: catalog, cache, worker client
src/panto/piper-worker.js   Piper speech computed in a Web Worker
src/panto/geometry.js       2D helpers
src/editor/assets.js        sound storage (IndexedDB), export/import as Base64
src/editor/folder.js        read/write a project as a folder (File System Access API)
src/editor/launcher.js      launcher start page: game/app tiles, still and live previews, device lock, look switch
src/launcher/               the launcher's games and apps: catalog.json + exported projects
src/editor/*                code editor, level editor, renderer, templates, API docs
```

Emulator and device share the same interface (`createObstacle`, `createRail`, `moveHandle`, `free` …), so the runtime does not notice which one it is talking to.

## A handle follows an object

`switchTo` issues a position command and waits for the device transition callback, like Unity's `PantoHandle.SwitchTo`. It then keeps updating the target position so the handle follows a moving object. If no transition callback arrives, tracking begins after 3 seconds, matching Unity's timeout. The target may be an entity, zone, the other handle, a point, or a function returning a point. The device ignores positions outside its rectangular working bounds.

```js
const enemy = level.entity("Guard");
enemy.patrol([[150, 80], [210, 140]], { speed: 60 });
await it.switchTo(enemy);          // resolves on transition end or timeout
it.stopFollow();                   // stop tracking; keep the current motor state
it.free();                         // release the handle
await me.moveTo({ x: 180, y: 100 }); // release after the move
await me.moveTo(enemy, { shouldFreeHandle: false }); // freeze after the move
```

`speed` controls movement (default 1, capped at 100). `moveTo` is the `MoveToPosition` counterpart: after the transition it stops tracking and frees the handle by default, or freezes it when `shouldFreeHandle` is false.

## Coordinates

The API works in millimetres. The origin is at the top left, x points right, y points down. The working area is 360 × 210 mm ("Ember" profile from `DualPantoSync.cs`). `webserial.js` converts to device coordinates: `x_dev = x − 180`, `y_dev = 5 − y`. Rotation is negated as in Unity.

### Reachable area (Me ≠ It)

The handles only reach part of the 360 × 210 mm, and Me and It reach differently far. The two pantographs are built as mirror images (`hardware/ember.json`): Me reaches further right, It further left, and the areas only overlap in the middle.

The outlines are in `src/panto/areas.js`. They come from `ember_area.svg` in the Unity toolkit (`EmberWorkingArea` in the Panto prefab: plane, scale 3.8, rotated 180°). Which outline belongs to which handle was checked against the kinematics in `ember.json`: about 98 % of each outline is reachable by its assigned handle, but only 63 % by the other handle.

- The **emulator** does not let the handles leave their area.
- Level editor positions are constrained to the selected work area; script handle commands outside the device bounds are ignored by the hardware.
- The edge of the Me area can be created as a wall on start (Device menu → "Boundary wall on start", project setting `boundary`). **Off** by default: the outline costs one packet per point, and on the device the level's obstacles should arrive first. If Me is outside when it is switched on, the handle moves inside first.
- When a level loads, the console warns about zones, rails and start positions outside. Walls may stick out over the edge.
- Script API: `me.canReach(p)`, `panto.canReach(p, "both")`, `panto.area("it")`, `randomPoint(margin, handle)`.

## Protocol notes

Source is `dualpantoframework` (as of July 2026): `documentation/protocol`, `utils/serial`, `firmware/src/utils/serial.cpp`.

- Everything is big-endian, floats are 32 bit. The header is `44 50 | type | packet ID | length (u16)`.
- State-changing packets (obstacles, rails, enable/disable/remove) need a packet ID ≠ 0 and are sent one at a time until an ACK arrives. After a reconnect without reset, the app adopts the ID the device expects (`INVALID_PACKET_ID`).
- The firmware ignores the points in `CREATE_OBSTACLE` and only reads the first point of each `ADD_TO_OBSTACLE`. A NaN point separates polylines.
- **Send `ADD_TO_OBSTACLE` with exactly one point (11 byte payload).** The Unity plugin sends two points (19 bytes). But `receiveAddToObstacle` only reads the first; the remaining 8 bytes stay in the receive buffer. `receiveMagicNumber` then skips them and answers with `INVALID_DATA`, once per corner point. The web app therefore sends only one point.
- **Every `SYNC_ACK` calls `GodObject::reset()` in the firmware and deletes all obstacles.** The firmware sends a SYNC every 10 ms until the ACK arrives, so after connecting a few are usually still in flight. The app therefore only acknowledges the first one. If another SYNC arrives later, the device has restarted, and the running app sends all obstacles again.
- **Never reuse obstacle IDs.** `REMOVE_OBSTACLE` deletes later in the firmware (action queue, one action per physics frame). If a new program run ("Restart") started at ID 1 again, a still-pending delete could remove the new obstacle. IDs therefore keep counting per connection.
- After sending, the console reports what the device acknowledged, e.g. "Obstacles acknowledged: 2 created, 2 enabled".
- Motor speed (`0x92`) in the firmware is 1 / transition duration in seconds. The JS handle API passes its `speed` option through as the device speed, matching the Unity toolkit.
- **Possible bug in the Unity plugin:** `CppLib::createPassableObstacle` (`utils/serial/src/cppLib/lib.cpp`) does not write the panto index. The packet therefore has 18 instead of 19 bytes and is dropped with "INVALID PACKET". Passable obstacles probably never reach the device. The web app sends the index.

## If the page loads but nothing works

A red box with the error message, file and line appears at the top (done by a small inline script in `index.html`, so a startup error does not end up as a white page). The usual causes:

1. **Syntax error in a module.** If a file fails to parse, `src/main.js` no longer loads and the whole interface stays dead. The message names the file and line. Watch out in `api-docs.js`: the API reference is in template literals there – a single backtick in the text (`` `level` ``) ends the string and breaks the file. Use "quotation marks" instead of backticks in prose. `node --check file.js` does **not** find this (it doesn't parse as an ES module); `node -e "import('./file.js')"` does.
2. **Old files from the browser cache.** `python3 -m http.server` sends no cache headers, and Chrome likes to keep modules then. That is why `serve.py` is included: `python3 serve.py` serves with `Cache-Control: no-store`. After a change, do one hard reload with Shift + Reload.
3. **Opened by double-click** (`file://…/index.html`). The browser then blocks ES modules – a server is needed.

## If nothing can be felt on the device

1. Turn on "Device log" in the console. Every obstacle packet and every acknowledgement is then logged individually (`→ CREATE_OBSTACLE id 3`, `ACK 3`).
2. After sending, the line "Obstacles acknowledged: … created, … enabled" must appear. If it is missing or says "Device does not acknowledge the packet", the packets are not arriving – that is a connection problem, not a level problem.
3. **Device → Self-test** (top right) creates exactly one wall across the middle. If you cannot feel that, the level is not the problem.
4. Leave "Boundary wall on start" off while something isn't working: the outline sends about 30 extra packets before anything else.
5. The device acknowledges every state-changing packet before processing it. The app therefore pauses 10 ms between two such packets, as the Unity toolkit does with `ColliderRegistry` (10 ms per collider there).

**Calibration** (Device menu, with a DualPanto connected). Everything about calibrating is on one page:

- **Calibration** opens the calibration overlay, which takes the whole window like the run view: the live panto view on the left (working areas, the handles where they are with a short trail, the move targets, positions in device coordinates), the steps on the right, grouped into done, now and next, with the log below. "Run calibration" runs these steps in order; each one can also run on its own, and a running step can be skipped or the whole run stopped (that releases the motors). Pick the handles (Me, It), the number of random targets per handle and the time per move.
  1. **Set home** (0xA5): a pop-up asks you to move both handles into the gap at the front of the device by hand (where the tips can't move further back), handle rotations at zero, and to press Continue; the run waits until then. The device frees the handles, sets the encoder zeros so it sees them at the homePosition of its hardware config, and saves them; they are also used after a restart. The step waits for the firmware's confirmation in its log and then shows the positions, which should match homePosition. Older firmware only resets the handle direction with 0xA5 and confirms nothing; the step then ends with a warning. "Skip, keep the saved home" skips it. The **play field is lined up with the home**: the studio expects the gap at (0, −14.3) mm on the device (the default homePosition) and shifts the whole field – walls, objects, targets and handle positions in the editor, run view and games – by the difference to the home position the firmware reports (message 0x12). The firmware sends it once after every connect, so this works for every device without Set home; Set home asks for it again (0x82). The current shift is shown at the top right of the calibration view. Firmware that doesn't report its home leaves the field unshifted.
  2. **Move test** (0x90/0x93): each handle, one after the other, moves to random targets inside its working area. Targets stay at least 15 mm from the edge and 60 mm in front of the motors. The result of each move is logged (landed, timed out, left the path) with the time and how far off it ended.
  3. **PID tuning** (0xAB/0x94): the device moves both handles on its own, usually for a few minutes (up to about 11 at worst), and tunes the P and D gains of the linkage motors (firmware with protocol revision 7), saved on the device.
  4. **Contact** (0xAD/0x95): both handles move to the middle (100 mm in front of the motors), then the device finds the stiffness, damping and slip (how much of the spring is kept when a handle bounces back out of a wall) of walls and the freeze for both handles at the same time, 1–2 minutes, saved on the device. Under "Set contact by hand", stiffness, damping, max added damping, impact gain and slip can be tried per handle (0xAC, until restart).
  5. **Boundary drive**: listed only, not implemented in the firmware yet.
  6. **Go home** (0xAF, reply 0x93): both handles drive back into the gap and rest there – a move to 40 mm in front of it, then it is pulled into the gap. A handle only lands within 3 mm of the home position, so this also checks it.

  A failed Set home or move test stops the run, since the later steps would move handles that aren't where the device thinks or don't follow their motors. The order follows what each step needs: everything after Set home relies on the position; the contact calibration comes after the PID tuning, because its move to the middle has to land within a few mm; the boundary drive needs both; Go home parks the handles at the end. The log includes the device messages (Copy puts it on the clipboard). Esc or Close goes back to the editor; during a run it asks first and then stops the calibration.

- **Update firmware** opens the [DualPanto web uploader](https://hassoplattnerinstitutehci.github.io/dualpanto-web-uploader/), which flashes a prebuilt firmware of any dualpantoframework branch from the browser. The studio needs protocol revision 6 or 7; haptic graphs and motor tuning need 7 (e.g. `feature/haptic-graph-sinks`).

## Tested and not tested

- Tested in Chromium (headless): all templates in the emulator, collision, rails, level changes, `ui.menu`, keyboard, errors with line numbers, level editor with undo and zoom, folder projects, sound upload, enemies/items (placing, moving, radius, collecting, `patrol`, `follow`, `attachTo`, `onFrame`, `defineLevel`).
- Tested: **objects at runtime** in the emulator and against the simulated firmware – creation from the main script, timers and key presses, collision with a newly created wall, `disable`/`enable`/`remove`, triggering zones/enemies/items, cleanup on level change, `persistent`, and clean packets on the device (no garbage bytes, everything removed on stop).
- Tested against a **simulated speech recogniser**: patterns with placeholders, number words, alternatives, catch-all patterns, fuzzy matches, `ask`/`confirm`, push-to-talk, auto-restart, echo protection and the error message when the microphone is denied.
- **Not yet tested with a real microphone** (headless has none): to check are recognition quality in English and German, the latency of server recognition and whether the echo protection lasts long enough with real speakers.
- Tested against a **simulated firmware**: handshake, heartbeat ACKs, packet IDs/ACKs, obstacle and rail upload, level changes, cleanup on stop, device restart (re-sending) and the self-test.
- **Not yet tested on real hardware.** Check first: direction of x/y and rotation, reset via DTR/RTS, duration of transitions and how rails feel.

## Next steps (ideas)

- Hardware test, then fine-tune coordinates and speed; profile selection (Ember / Version D) in the UI; outlines for further devices
- Move the heartbeat/runtime tick into a web worker so background tabs are not throttled
- Export as a standalone web page (share an app without the editor)
- Force fields, polygon zones in the editor, sprites/icons for entities
- More templates (card reader, exploring diagrams)
