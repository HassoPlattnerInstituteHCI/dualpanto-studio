// The DualPanto runtime: turns a project (script + levels) into a running app on a
// device (emulator or real hardware) and provides the API that scripts use.

import { Emitter } from './emitter.js';
import { VoiceInput, bestMatch, parseNumber, normalize as normalizeText } from './voice.js';
import {
  toPoint,
  dist,
  rectPoints,
  circlePoints,
  shapeContains,
  shapeCenter,
  pointInPolygon,
  closestOnSegment,
  edges,
  clampToPolygon,
  distToPolygonEdge,
  polygonCentroid,
} from './geometry.js';
import { StopSignal, Scope } from './scope.js';
import { Handle } from './handle.js';
import { WorldObject, Obstacle, Graph, Zone, Entity, entityArgs } from './objects.js';
import { GRAPH_DEFAULTS, normalizeGraph } from './graph.js';
import { loadVoices, makeUtterance, ttsSettings, ttsSupported, hasVoice, findVoice } from './tts.js';
import { piper, piperVoice, piperSupported, storedPiperVoices, splitSentences, DEFAULT_PIPER_VOICE } from './piper.js';
import { Level } from './level.js';
import { createMenu } from './menu.js';

export { StopSignal, Scope, Handle, WorldObject, Obstacle, Graph, Zone, Entity, Level };

// A StopSignal only means "the program was stopped". Async game code that nobody awaits (e.g. a turn
// that was still moving a handle when Stop was pressed) can let it escape – that is not an error.
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (e) => {
    if (e.reason instanceof StopSignal || e.reason?.name === 'StopSignal') e.preventDefault();
  });
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// ---------------------------------------------------------------------------

export class Runtime extends Emitter {
  /**
   * @param {object} opts
   * @param {object} opts.device  Emulator or SerialDevice
   * @param {object} opts.project project data (script, levels, settings)
   * @param {boolean} [opts.silent] for the launcher's live previews: no speech, sound, microphone,
   *   keyboard or browser dialogs, and storage only in memory – nothing leaves the preview
   */
  constructor({ device, project, silent = false }) {
    super();
    this.device = device;
    this.project = project;
    this.silent = silent;
    this.running = false;
    this._deferObstacleActivation = false;
    this._levelLoadToken = 0;
    this.objects = new Map(); // id -> WorldObject (walls, rails, zones) for rendering
    this.me = new Handle(this, 0, 'me');
    this.it = new Handle(this, 1, 'it');
    this.handles = [this.me, this.it];
    this.level = null;
    this.state = {};
    this._nextId = 1;
    this._globalScope = new Scope('global');
    this._levelScope = null;
    this._levelHandlers = [];
    this._keyHandlers = new Set();
    this._debugButtons = new Set(); // { label, fn } from debug.button()
    this._stopHandlers = [];
    this._frameHandlers = new Set();
    this._codeLevels = new Map(); // levels defined in code via panto.defineLevel
    this._time = 0;
    this._lineOffset = computeLineOffset();
    this._sources = new Map(); // sourceURL -> { id, label }
    this._unsub = [];
    this._audio = null;
    this.caption = '';
    this.heard = '';
    this.voice = new VoiceInput(this);
  }

  // ---- lifecycle --------------------------------------------------------
  async start() {
    this.running = true;
    // Obstacles uploaded during setup stay disabled until any level start
    // positions have been physically confirmed.
    this._deferObstacleActivation = true;
    const d = this.device;
    this._unsub.push(
      d.on('position', (hs) => this._onPosition(hs)),
      d.on('transitionEnded', (i) => this.handles[i]?._transition?.resolve(true)),
      d.on('graphState', (e) => this._onGraphState(e)),
      d.on('deviceReset', () => this._reupload())
    );
    this._startTicker();
    this.log('info', `▶ Start (${d.kind === 'serial' ? 'DualPanto' : 'Emulator'})`);
    if (!this.silent) {
      this._onKeyDown = (e) => this._handleKey(e);
      window.addEventListener('keydown', this._onKeyDown);
      this._checkVoices();
      this._startPiper();
    }
    try {
      await this._setupBoundary();
    } catch (e) {
      this._reportError(e);
    }

    const main = this._compile(this.project.script, { id: 'main', label: 'Script' });
    if (!main) {
      this.stop();
      return;
    }
    try {
      await main();
    } catch (e) {
      this._reportError(e);
    }
    if (this.running && !this.level) {
      // the top playable level; startLevel (▶ Test) may also open a "Preview only" level
      const first = this.project.startLevel ?? this.project.levels?.find((l) => !l.previewOnly)?.name;
      if (first) await this.loadLevel(first);
      else this._activateDeferredObstacles();
    }
  }

  stop() {
    if (!this.running) return;
    for (const fn of this._stopHandlers) {
      try {
        fn();
      } catch (e) {
        this._reportError(e);
      }
    }
    this.running = false;
    this._stopTicker?.();
    this._levelScope?.dispose();
    this._globalScope.dispose();
    for (const id of [...this.objects.keys()]) this.objects.delete(id);
    for (const h of this.handles) {
      h._target = null;
      h._transition?.resolve(false);
      h.inTransition = false;
      try {
        this.device.free(h.index);
      } catch {}
    }
    this._unsub.forEach((u) => u());
    this._unsub = [];
    window.removeEventListener('keydown', this._onKeyDown);
    this.stopSounds();
    if (!this.silent) this._stopSpeech(); // a preview never spoke: don't cut off anything else
    this.voice.dispose();
    this._audio?.close?.();
    this.caption = '';
    this.heard = '';
    this.level = null;
    this.log('info', '■ Stopped');
    this.emit('stopped');
    this._changed();
  }

  // ---- frame loop -------------------------------------------------------
  /**
   * Drives everything that moves on its own: entities, follow/patrol, onFrame
   * callbacks and the touch test. Runs on requestAnimationFrame when available.
   */
  _startTicker() {
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (fn) => setTimeout(() => fn(now()), 16);
    const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    this._t0 = now();
    let last = this._t0;
    let handle = null;
    const step = () => {
      if (!this.running) return;
      const t = now();
      const dt = Math.min(0.1, Math.max(0, (t - last) / 1000));
      last = t;
      this._time = (t - this._t0) / 1000;
      try {
        this._tick(dt, t);
      } catch (e) {
        this._reportError(e);
      }
      handle = raf(step);
    };
    handle = raf(step);
    this._stopTicker = () => {
      try {
        cancel(handle);
      } catch {}
      this._stopTicker = null;
    };
  }

  _tick(dt, now) {
    let moved = false;
    for (const o of [...this.objects.values()]) {
      if (o.type === 'entity' && o._step(dt)) moved = true;
    }
    for (const o of [...this.objects.values()]) {
      if (o.type === 'entity' && o._stepBall(dt)) moved = true;
    }
    // handles attached to an object keep getting the new target position
    for (const h of this.handles) h._tickFollow(now);
    this._checkTouch();
    for (const fn of [...this._frameHandlers]) fn(dt, this._time);
    if (moved) this.emit('frame');
  }

  _resolveBallCollisions(ball) {
    const matches = (target) => {
      const value = target?.bounceBall;
      return value === '*' || value === ball.name || (Array.isArray(value) && value.includes(ball.name));
    };
    const radius = Math.max(0, +ball.r || 0);

    for (const target of this.objects.values()) {
      if (target === ball || target.removed || target.enabled === false || !matches(target)) continue;
      if (target.type === 'wall' || target.type === 'rail') {
        for (const [a, b] of edges(target.points ?? [], target.closed)) {
          const nearest = closestOnSegment(ball, a, b).point;
          const dx = ball.x - nearest.x, dy = ball.y - nearest.y;
          const d = Math.hypot(dx, dy);
          if (d > radius || radius <= 0) continue;
          const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const normal = d > 1e-8 ? { x: dx / d, y: dy / d } : { x: (b.y - a.y) / length, y: -(b.x - a.x) / length };
          if (!ball._reflectBall(normal)) continue;
          ball.x = nearest.x + normal.x * (radius + 0.05);
          ball.y = nearest.y + normal.y * (radius + 0.05);
          return target;
        }
      } else if (target.type === 'zone' && target.shape === 'circle') {
        const dx = ball.x - target.x, dy = ball.y - target.y;
        const d = Math.hypot(dx, dy), min = radius + Math.max(0, +target.r || 0);
        if (d > min || d <= 1e-8 || !ball._reflectBall({ x: dx / d, y: dy / d })) continue;
        ball.x = target.x + (dx / d) * (min + 0.05);
        ball.y = target.y + (dy / d) * (min + 0.05);
        return target;
      } else if (target.type === 'zone') {
        const points = target.shape === 'rect'
          ? rectPoints(target.x, target.y, target.w, target.h)
          : target.points ?? [];
        for (const [a, b] of edges(points, true)) {
          const nearest = closestOnSegment(ball, a, b).point;
          const dx = ball.x - nearest.x, dy = ball.y - nearest.y;
          const d = Math.hypot(dx, dy);
          if (d > radius || radius <= 0) continue;
          const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const normal = d > 1e-8 ? { x: dx / d, y: dy / d } : { x: (b.y - a.y) / length, y: -(b.x - a.x) / length };
          if (!ball._reflectBall(normal)) continue;
          ball.x = nearest.x + normal.x * (radius + 0.05);
          ball.y = nearest.y + normal.y * (radius + 0.05);
          return target;
        }
      } else if (target.type === 'entity') {
        const width = +target.bounceWidth;
        if (width > 0) {
          const depth = Math.max(0, +(target.bounceDepth ?? target.r) || 0);
          if (Math.abs(ball.x - target.x) <= width + radius && Math.abs(ball.y - target.y) <= depth + radius) {
            if ((ball.y < target.y && ball._ballVelocity.y > 0) || (ball.y > target.y && ball._ballVelocity.y < 0))
              return ball._bounceOffPaddle(target.x, target.y, width, depth) ? target : null;
          }
        } else {
          const dx = ball.x - target.x, dy = ball.y - target.y;
          const d = Math.hypot(dx, dy), min = radius + Math.max(0, +target.r || 0);
          if (d > min || d <= 1e-8 || !ball._reflectBall({ x: dx / d, y: dy / d })) continue;
          ball.x = target.x + (dx / d) * (min + 0.05);
          ball.y = target.y + (dy / d) * (min + 0.05);
          return target;
        }
      }
    }

    const handles = Array.isArray(ball.bounceHandles) ? ball.bounceHandles : [];
    const width = Math.max(0, +ball.handleBounceWidth || 0);
    const depth = Math.max(0, +ball.handleBounceDepth || 0);
    for (let i = 0; i < this.handles.length; i++) {
      const handle = this.handles[i];
      if (!handles.includes(handle.name) || !handle._hasPosition) continue;
      const p = handle._god;
      if (Math.abs(ball.x - p.x) > width + radius || Math.abs(ball.y - p.y) > depth + radius) continue;
      if ((ball.y < p.y && ball._ballVelocity.y > 0) || (ball.y > p.y && ball._ballVelocity.y < 0))
        return ball._bounceOffPaddle(p.x, p.y, width, depth) ? handle : null;
    }
    return null;
  }

  /** Entities react when a handle comes inside their radius. */
  _checkTouch() {
    for (const o of this.objects.values()) {
      if (o.type !== 'entity' || !o.isVisible) continue;
      const which = o.handle === 'both' ? [0, 1] : o.handle === 'it' ? [1] : [0];
      for (const i of which) {
        const h = this.handles[i];
        if (!h) continue;
        const near = dist(h._god, o) <= (o.r ?? 8);
        const was = !!o._inside.get(i);
        if (near === was) continue;
        o._inside.set(i, near);
        if (h.isMoving) continue; // the program is driving the handle: no trigger
        if (near) o._fire(h);
        else for (const fn of o._leave) fn(h);
      }
    }
  }

  // ---- scripts ----------------------------------------------------------
  /**
   * Compiles a script (main script or level script) into a callable function.
   * `source` = { id, label, extra } – id identifies the file in error messages.
   */
  _compile(code, source, extra = {}) {
    if (!code || !code.trim()) return null;
    const api = { ...this._buildApi(), ...extra };
    const names = Object.keys(api);
    const url = `dp-${source.id}.js`;
    this._sources.set(url, source);
    try {
      const fn = new AsyncFunction(...names, `${code}\n//# sourceURL=${url}`);
      return () => fn(...names.map((n) => api[n]));
    } catch (e) {
      this.log('error', `Syntax error in ${source.label}: ${e.message}`, undefined, source);
      return null;
    }
  }

  // ---- logging / errors -------------------------------------------------
  log(level, text, line, source) {
    this.emit('log', { level, text, line, source });
  }

  _reportError(e) {
    if (e instanceof StopSignal || e?.name === 'StopSignal') return;
    const at = findLine(e, this._sources);
    this.log('error', `${e?.name ?? 'Error'}: ${e?.message ?? e}`, at?.line, at?.source);
  }

  /** Wraps a user callback so errors are reported instead of breaking the runtime. */
  _guard(fn) {
    if (typeof fn !== 'function') throw new TypeError('Function expected');
    return (...args) => {
      if (!this.running) return;
      try {
        const r = fn(...args);
        if (r && typeof r.catch === 'function') r.catch((e) => this._reportError(e));
        return r;
      } catch (e) {
        this._reportError(e);
      }
    };
  }

  _assertRunning() {
    if (!this.running) throw new StopSignal();
  }

  _scope(persistent = false) {
    return persistent || !this._levelScope ? this._globalScope : this._levelScope;
  }

  _changed() {
    this.emit('changed');
  }

  /** Working area polygon of a handle (0 = me, 1 = it) from the device profile. */
  _area(index) {
    return this.device.profile?.areas?.[index === 1 ? 'it' : 'me'] ?? null;
  }

  _reachable(p, index) {
    const area = this._area(index);
    if (area) return pointInPolygon(p, area);
    const b = this.device.bounds;
    return p.x >= 0 && p.y >= 0 && p.x <= b.width && p.y <= b.height;
  }

  /** Keeps a target inside the handle's working area (3 mm away from the edge). */
  _clamp(p, index = 0) {
    const area = this._area(index);
    if (area) return clampToPolygon(p, area, 3);
    const b = this.device.bounds;
    return { x: Math.max(0, Math.min(b.width, p.x)), y: Math.max(0, Math.min(b.height, p.y)) };
  }

  /**
   * Target point of an object: entity/handle (position), zone (center), point, or a
   * function that returns a point. null if no point can be derived.
   */
  _targetPoint(t) {
    try {
      const v = typeof t === 'function' ? t() : t;
      if (v == null) return null;
      return toPoint(v.position ?? (v.type === 'zone' ? v.center : null) ?? v);
    } catch {
      return null;
    }
  }

  /** Keeps a point on the working area (entities may stand anywhere on it). */
  _clampWorld(p) {
    const b = this.device.bounds;
    return { x: Math.max(0, Math.min(b.width, p.x)), y: Math.max(0, Math.min(b.height, p.y)) };
  }

  _warnOnce(key, text) {
    this._warned ??= new Set();
    if (this._warned.has(key)) return;
    this._warned.add(key);
    this.log('warn', text);
  }

  /**
   * Optional: the edge of Me's working area becomes a wall, so the person feels where the
   * play area ends. Off by default – it costs one packet per point before anything else is
   * sent, and on hardware we want the level's own obstacles to go out first.
   * Turn it on with the "Boundary" switch (project setting `boundary`).
   */
  async _setupBoundary() {
    const area = this._area(0);
    if (!area || !this.project.settings?.boundary) return;
    await new Promise((r) => setTimeout(r, 60)); // wait for the first position update
    if (!this.running) return;
    if (!pointInPolygon(this.me._god, area)) {
      // a wall would trap the god object outside: bring the handle in first
      await this.me.moveTo(clampToPolygon(this.me._god, area, 12));
    }
    if (!this.running) return;
    // every second point is enough for the outline and halves the number of packets
    const coarse = area.filter((_, i) => i % 2 === 0);
    this.createWall(coarse, { closed: true, handles: 'me', persistent: true, boundary: true });
  }

  _allocDeviceId() {
    return this.device.allocId?.() ?? this._nextId++;
  }

  /** After a device reboot all obstacles are gone: send them again (same ids, same state). */
  _reupload() {
    if (!this.running) return;
    let n = 0;
    for (const o of this.objects.values()) {
      if (!o._upload || o.removed) continue;
      o._upload();
      if (o.enabled && !this._deferObstacleActivation) o._sendEnable();
      n++;
    }
    this.log('info', `${n} obstacles sent again.`);
  }

  /** Warns about level content the handles cannot reach. */
  _checkLevelReach(data) {
    const me = this._area(0);
    const it = this._area(1);
    if (!me) return;
    const outside = [];
    const label = (o, i) =>
      o.name ||
      { wall: 'Wall', rail: 'Rail', graph: 'Graph', zone: 'Zone', entity: 'Object' }[o.type] + ` #${i + 1}`;
    (data.objects ?? []).forEach((o, i) => {
      const handle =
        o.type === 'zone' || o.type === 'entity' ? o.handle ?? 'me' : o.handles ?? 'both';
      const area = handle === 'it' ? it : me;
      const pts = o.type === 'entity' ? [{ x: o.x, y: o.y }] : o.points ?? [shapeCenter(o)];
      // walls may stick out over the edge (that closes gaps); everything else must be reachable
      const bad =
        o.type === 'wall'
          ? pts.every((q) => !pointInPolygon(q, area))
          : pts.some((q) => !pointInPolygon(q, area));
      if (bad) outside.push(label(o, i));
    });
    if (data.spawn?.me && !pointInPolygon(data.spawn.me, me)) outside.push('Start Me');
    if (data.spawn?.it && it && !pointInPolygon(data.spawn.it, it)) outside.push('Start It');
    if (outside.length) {
      this.log('warn', `Level "${data.name}": outside the reachable area: ${outside.join(', ')}`);
    }
  }

  // ---- position updates / zones -----------------------------------------
  _onPosition(hs) {
    if (!this.running) return;
    hs.forEach((h, i) => {
      const handle = this.handles[i];
      if (!handle) return;
      const moved = dist(handle._god, h.god) > 0.01;
      handle._pos = { x: h.x, y: h.y };
      handle._god = { ...h.god };
      handle._rot = h.rot;
      handle._hasPosition = true;
      if (moved) for (const fn of handle._moveListeners) fn(handle.position);
    });
    this._checkZones();
    this.emit('frame');
  }

  _checkZones() {
    for (const o of this.objects.values()) {
      if (o.type !== 'zone' || !o.enabled) continue;
      const which = o.handle === 'both' ? [0, 1] : o.handle === 'it' ? [1] : [0];
      for (const i of which) {
        const h = this.handles[i];
        const inside = shapeContains(o, h._god);
        const was = !!o._inside.get(i);
        if (inside === was) continue;
        o._inside.set(i, inside);
        if (h.isMoving) continue; // moved there by the program: update silently
        if (inside) {
          if (o.speak) this.speak(o.speak, { interrupt: true });
          for (const fn of o._enter) fn(h);
        } else {
          for (const fn of o._exit) fn(h);
        }
      }
    }
  }

  _dummyZone() {
    return new Zone(this, {
      type: 'zone',
      shape: 'rect',
      x: -1e6,
      y: -1e6,
      w: 0,
      h: 0,
      enabled: false,
    });
  }

  // ---- world objects ----------------------------------------------------
  _register(obj, persistent) {
    this.objects.set(obj.id, obj);
    // objects a level script creates belong to that level, so level.entity("…"),
    // level.zones() and level.items() find them just like the drawn ones
    const level = !persistent && !obj.body ? this.level : null;
    if (level && !level.objects.includes(obj)) level.objects.push(obj);
    const dispose = () => {
      obj.removed = true;
      if (obj.deviceIds) obj._sendRemove();
      this.objects.delete(obj.id);
      if (level) {
        const i = level.objects.indexOf(obj);
        if (i >= 0) level.objects.splice(i, 1);
      }
      this._changed();
    };
    obj._dispose = this._scope(persistent).add(dispose);
    this._changed();
    return obj;
  }

  createWall(
    points,
    {
      closed = false,
      passable = false,
      handles = 'both',
      name = '',
      enabled = true,
      persistent = false,
      boundary = false,
      body = false,
      bounceBall = '',
    } = {}
  ) {
    this._assertRunning();
    const pts = points.map(toPoint);
    if (pts.length < 2) throw new Error('A wall needs at least 2 points.');
    const devId = this._allocDeviceId();
    const upload = () => this.device.createObstacle(devId, pts, { closed, passable, handles });
    upload();
    const obj = new Obstacle(this, {
      id: devId,
      type: 'wall',
      name,
      points: pts,
      closed,
      passable,
      handles,
      bounceBall,
      enabled: false,
      deviceIds: [devId],
      boundary,
      body,
      _upload: upload,
    });
    this._register(obj, persistent);
    if (enabled) obj.enable();
    return obj;
  }

  createRail(
    points,
    { strength = 5, handles = 'both', name = '', enabled = true, persistent = false, bounceBall = '' } = {}
  ) {
    this._assertRunning();
    const pts = points.map(toPoint);
    if (pts.length < 2) throw new Error('A rail needs at least 2 points.');
    const ids = [];
    for (let i = 0; i < pts.length - 1; i++) ids.push(this._allocDeviceId());
    const upload = () =>
      ids.forEach((id, i) =>
        this.device.createRail(id, pts[i], pts[i + 1], strength, { handles })
      );
    upload();
    const obj = new Obstacle(this, {
      id: ids[0],
      type: 'rail',
      name,
      points: pts,
      strength,
      handles,
      bounceBall,
      enabled: false,
      deviceIds: ids,
      _upload: upload,
    });
    this._register(obj, persistent);
    if (enabled) obj.enable();
    return obj;
  }

  /**
   * Haptic graph. nodes: [[x, y]] or [{x, y, entry}], edges: [[i, j]] (node indices).
   * Without edges the nodes are connected in order (a path).
   */
  createGraph(
    nodes,
    edges,
    {
      capture = GRAPH_DEFAULTS.capture,
      junction = GRAPH_DEFAULTS.junction,
      breakaway = GRAPH_DEFAULTS.breakaway,
      sinkRadius = GRAPH_DEFAULTS.sinkRadius,
      sinkDepth = GRAPH_DEFAULTS.sinkDepth,
      p,
      i,
      d,
      handles = 'both',
      name = '',
      enabled = true,
      persistent = false,
    } = {}
  ) {
    this._assertRunning();
    const raw = (nodes ?? []).map((n) => (Array.isArray(n) || n?.position == null ? n : { ...n.position, entry: n.entry }));
    const pathEdges = edges ?? raw.slice(1).map((_, k) => [k, k + 1]);
    const g = normalizeGraph(raw, pathEdges);
    if (g.nodes.length < 2 || !g.edges.length) throw new Error('A graph needs at least 2 nodes and 1 edge.');
    if (!g.nodes.some((n, k) => n.entry && g.edges.some((e) => e.includes(k)))) {
      this.log('warn', `Graph${name ? ` "${name}"` : ''} has no entry node: the handle can never get on it.`);
    }
    if (this.device.supportsGraphs === false) {
      this.log('warn', 'This device firmware has no haptic graphs (protocol revision 7); the graph is only shown.');
    }
    const devId = this._allocDeviceId();
    const obj = new Graph(this, {
      id: devId,
      type: 'graph',
      name,
      nodes: g.nodes,
      edges: g.edges,
      points: g.nodes.map((n) => ({ x: n.x, y: n.y })),
      capture,
      junction,
      breakaway,
      sinkRadius,
      sinkDepth,
      handles,
      enabled: false,
      deviceIds: [devId],
    });
    obj._upload = () =>
      this.device.createGraph?.(devId, {
        nodes: obj.nodes, edges: obj.edges, capture, junction, breakaway, p, i, d,
        sinkRadius: obj.sinkRadius, sinkDepth: obj.sinkDepth,
      }, { handles });
    obj._upload();
    this._register(obj, persistent);
    if (enabled) obj.enable();
    return obj;
  }

  /** GRAPH_STATE from the device: a handle entered or left the graph with that id. */
  _onGraphState({ index, entered, id }) {
    const handle = this.handles[index];
    if (!handle) return;
    for (const o of this.objects.values()) {
      if (o.type !== 'graph') continue;
      if (o.id === id) o._setOn(handle, entered);
      else if (entered) o._setOn(handle, false); // a handle is on one graph at a time
    }
    handle._graph = entered ? [...this.objects.values()].find((o) => o.type === 'graph' && o.id === id) ?? null : null;
  }

  createZone(
    shape,
    { name = '', speak = '', handle = 'me', enabled = true, persistent = false, label, bounceBall = '' } = {}
  ) {
    this._assertRunning();
    let s;
    if (Array.isArray(shape)) s = { shape: 'polygon', points: shape.map(toPoint) };
    else if (shape.shape === 'polygon') s = { shape: 'polygon', points: shape.points.map(toPoint) };
    else if (shape.shape === 'circle') s = { shape: 'circle', x: shape.x, y: shape.y, r: shape.r };
    else if (shape.shape === 'rect')
      s = { shape: 'rect', x: shape.x, y: shape.y, w: shape.w, h: shape.h };
    else if ('r' in shape) s = { shape: 'circle', x: shape.x, y: shape.y, r: shape.r };
    else
      s = {
        shape: 'rect',
        x: shape.x,
        y: shape.y,
        w: shape.w ?? shape.width,
        h: shape.h ?? shape.height,
      };
    const obj = new Zone(this, {
      id: `z${this._nextId++}`,
      type: 'zone',
      name,
      speak,
      handle,
      enabled,
      label,
      bounceBall,
      ...s,
    });
    // a handle that already stands in a new zone does not "enter" it
    for (const h of this.handles) obj._inside.set(h.index, shapeContains(obj, h._god));
    return this._register(obj, persistent);
  }

  /**
   * An entity: shown in the editor and the preview, reacts on touch. By default it has
   * no body on the device – `solid: true` adds a round wall, `attachTo("it")` sends the
   * It handle to it.
   */
  createEntity(opts = {}) {
    this._assertRunning();
    const {
      x = 0,
      y = 0,
      r = 10,
      kind = 'marker',
      name = '',
      speak = '',
      sound = '',
      solid = false,
      vanish,
      handle = 'me',
      handles = 'me',
      enabled = true,
      persistent = false,
      speed = 20,
      angle = 0,
      bounceSpeedup = 1.02,
      bounceAngle = 1,
      bounceHandles = ['me', 'it'],
      handleBounceWidth = 16,
      handleBounceDepth = 5,
      ...rest
    } = opts;
    const p = this._clampWorld({ x: +x, y: +y });
    const obj = new Entity(this, {
      ...rest,
      id: `e${this._nextId++}`,
      type: 'entity',
      shape: 'circle',
      kind,
      name,
      x: p.x,
      y: p.y,
      r: Math.max(1, +r || 1),
      speak,
      sound,
      solid,
      vanish,
      handle,
      handles,
      enabled,
      collected: false,
      speed,
      angle,
      bounceSpeedup,
      bounceAngle,
      bounceHandles,
      handleBounceWidth,
      handleBounceDepth,
    });
    this._register(obj, persistent);
    if (solid) obj._syncBody(true);
    return obj;
  }

  _dummyEntity() {
    const e = new Entity(this, {
      id: 'e0',
      type: 'entity',
      shape: 'circle',
      kind: 'marker',
      name: '',
      x: -1e6,
      y: -1e6,
      r: 1,
      enabled: false,
      handle: 'me',
    });
    e.removed = true;
    return e;
  }

  entities(kind) {
    return this.sceneObjects('entity').filter((o) => !kind || o.kind === kind);
  }

  /** All objects of the scene (without the helper walls of solid entities and the boundary). */
  sceneObjects(type) {
    return [...this.objects.values()].filter(
      (o) => !o.body && !o.boundary && !o.removed && (!type || o.type === type)
    );
  }

  /** Object of the scene by name (level first, then main script). */
  find(name) {
    return this.level?.object(name) ?? this.sceneObjects().find((o) => o.name === name) ?? null;
  }

  _instantiate(o) {
    const common = { name: o.name ?? '', enabled: o.enabled !== false };
    switch (o.type) {
      case 'entity':
        return this.createEntity({
          ...o,
          ...common,
          kind: o.kind ?? 'marker',
          x: o.x,
          y: o.y,
          r: o.r ?? 10,
          speak: o.speak ?? '',
          sound: o.sound ?? '',
          solid: !!o.solid,
          handle: o.handle ?? 'me',
        });
      case 'wall':
        return this.createWall(o.points, {
          ...common,
          closed: !!o.closed,
          passable: !!o.passable,
          handles: o.handles ?? 'both',
          bounceBall: o.bounceBall ?? '',
        });
      case 'rail':
        return this.createRail(o.points, {
          ...common,
          strength: o.strength ?? 5,
          handles: o.handles ?? 'both',
          bounceBall: o.bounceBall ?? '',
        });
      case 'graph':
        return this.createGraph(o.points, o.edges ?? [], {
          ...common,
          // entry flags live on the editor's points
          capture: o.capture ?? GRAPH_DEFAULTS.capture,
          junction: o.junction ?? GRAPH_DEFAULTS.junction,
          breakaway: o.breakaway ?? GRAPH_DEFAULTS.breakaway,
          sinkRadius: o.sinkRadius ?? GRAPH_DEFAULTS.sinkRadius,
          sinkDepth: o.sinkDepth ?? GRAPH_DEFAULTS.sinkDepth,
          handles: o.handles ?? 'both',
        });
      case 'zone':
        return this.createZone(o, { ...common, speak: o.speak ?? '', handle: o.handle ?? 'me', bounceBall: o.bounceBall ?? '' });
      default:
        return null;
    }
  }

  // ---- levels -----------------------------------------------------------
  async loadLevel(name) {
    this._assertRunning();
    const loadToken = ++this._levelLoadToken;
    const code = this._codeLevels.get(name);
    const data =
      this.project.levels?.find((l) => l.name === name) ??
      (code
        ? {
            id: code.id,
            name,
            intro: code.intro ?? '',
            spawn: code.spawn ?? {},
            objects: [],
            script: '',
          }
        : null);
    if (!data) {
      this.log(
        'error',
        `There is no level "${name}". Available: ${this.levelNames().join(', ') || '–'}`
      );
      return null;
    }
    this._deferObstacleActivation = true;
    this._levelScope?.dispose();
    this._levelScope = new Scope('level:' + name);
    const level = new Level(this, data);
    this.level = level;
    this._checkLevelReach(data);
    for (const o of data.objects ?? []) this._instantiate(o); // _register adds them to level.objects
    this.log('info', `Level "${name}" loaded`);
    this.emit('level', level);
    this._warmSpeech([data.intro, ...(data.objects ?? []).map((o) => o.speak)]);
    this._changed();

    // Establish the spawn positions before running any level logic. A level
    // script can immediately start patrols, following, or other handle moves;
    // those commands would supersede the spawn move if the script ran first.
    const spawnMoves = [];
    if (data.spawn?.me) spawnMoves.push({ handle: this.me, point: toPoint(data.spawn.me) });
    if (data.spawn?.it) spawnMoves.push({ handle: this.it, point: toPoint(data.spawn.it) });
    await Promise.all(spawnMoves.map(({ handle, point }) => handle.switchTo(point)));
    if (loadToken !== this._levelLoadToken || !this.running) return level;

    // A transition callback can arrive before the matching position packet, and
    // some firmware versions omit it. Confirm measured positions before the
    // level's obstacles are enabled; a failed spawn leaves them safely disabled.
    for (const { handle, point } of spawnMoves) {
      const reached = await this._waitForSpawnPosition(handle, point, loadToken);
      if (loadToken !== this._levelLoadToken || !this.running) return level;
      if (!reached) {
        this.log('error', `Level "${name}": ${handle.name} did not reach its start position; obstacles remain disabled.`);
        return level;
      }
    }
    // SwitchTo keeps a position target active. Once both starts are physically
    // confirmed, release those handles before introducing the level obstacles.
    for (const { handle } of spawnMoves) handle.free();

    // a level built in code (panto.defineLevel): run its builder in the level scope
    if (code) {
      try {
        const r = code.build(level);
        if (r && typeof r.catch === 'function') r.catch((e) => this._reportError(e));
      } catch (e) {
        this._reportError(e);
      }
    }

    // the level's own script: everything it creates belongs to this level
    const levelFn = this._compile(
      data.script,
      { id: `level-${data.id}`, label: `Level "${name}"`, levelId: data.id },
      { level }
    );
    if (levelFn) {
      try {
        const r = levelFn();
        if (r && typeof r.catch === 'function') r.catch((e) => this._reportError(e));
      } catch (e) {
        this._reportError(e);
      }
    }

    if (data.intro) this.speak(data.intro, { interrupt: true });
    for (const h of this._levelHandlers) {
      if (h.name == null || h.name === name) h.fn(level);
    }
    if (loadToken === this._levelLoadToken) this._activateDeferredObstacles();
    return level;
  }

  _activateDeferredObstacles() {
    this._deferObstacleActivation = false;
    for (const o of this.objects.values()) {
      if (o.enabled && !o.removed && o.deviceIds) o._sendEnable();
    }
  }

  async _waitForSpawnPosition(handle, point, loadToken, timeoutMs = 5000) {
    const deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + timeoutMs;
    while (this.running && loadToken === this._levelLoadToken) {
      if (handle._hasPosition && dist(handle._pos, point) <= 3) return true;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  /** Playable levels: "Preview only" levels (just a picture for the launcher) are left out, so
   *  nextLevel() and the `levels` list skip them. loadLevel(name) can still open one directly. */
  levelNames() {
    const names = (this.project.levels ?? []).filter((l) => !l.previewOnly).map((l) => l.name);
    for (const n of this._codeLevels.keys()) if (!names.includes(n)) names.push(n);
    return names;
  }

  // ---- speech & sound ---------------------------------------------------
  /** Loads the speech voices once and says in the console when something is off. */
  _checkVoices() {
    this._voices = ttsSupported() ? speechSynthesis.getVoices() : [];
    loadVoices().then(async (voices) => {
      this._voices = voices;
      // a working downloaded voice does not need the built-in ones
      if (this._piperLoad && (await this._piperLoad)) return;
      if (!this.running) return;
      const settings = ttsSettings(this.project);
      const lang = this.project.settings?.lang ?? 'en-US';
      if (!voices.length) {
        this._warnOnce('no-voices', 'This browser has no speech voices: speak() only shows the caption. Sounds → TTS explains how to get voices.');
      } else if (!hasVoice(voices, settings.voice)) {
        this._warnOnce('voice-missing', `The voice "${settings.voice}" is not available on this computer – using "${findVoice(voices, '', lang)?.name ?? 'the default voice'}".`);
      }
    });
  }

  /** Downloaded-voice engine: load the voice right at the start; speech waits for it. */
  _startPiper() {
    this._piperLoad = null;
    const settings = ttsSettings(this.project);
    if (settings.engine !== 'piper') return;
    const v = piperVoice(settings.piperVoice) ?? piperVoice(DEFAULT_PIPER_VOICE);
    this._piperVoice = v.id;
    this._piperStored = new Set();
    this._piperLoad = (async () => {
      this._piperStored = piperSupported() ? await storedPiperVoices().catch(() => new Set()) : new Set();
      if (!this._piperStored.has(v.id)) {
        this._warnOnce('piper-missing', `The voice "${v.label}" is not downloaded on this computer – using the built-in voice. Download it under Sounds → TTS.`);
        return false;
      }
      try {
        await piper.load(v.id);
        return true;
      } catch (e) {
        this._warnOnce('piper-failed', `The voice "${v.label}" could not be loaded (${e.message}) – using the built-in voice.`);
        return false;
      }
    })();
  }

  /** Computes the fixed texts of a level ("Say on …") in advance with a downloaded voice. */
  _warmSpeech(texts) {
    const list = texts.filter((t) => typeof t === 'string' && t.trim());
    if (!this._piperLoad || !list.length) return;
    const rate = ttsSettings(this.project).rate ?? 1;
    this._piperLoad.then((ok) => ok && this.running && piper.warm(list, { voice: this._piperVoice, rate }));
  }

  /** Stops whatever is being said and drops what is still waiting. */
  _stopSpeech() {
    this._speechToken = (this._speechToken ?? 0) + 1;
    this._speechChain = null;
    try {
      this._speechSource?.stop();
    } catch {}
    this._speechSource = null;
    try {
      speechSynthesis.cancel();
    } catch {}
  }

  speak(text, { interrupt = false, lang, rate = 1, pitch = 1, voice } = {}) {
    if (this.silent) return Promise.resolve();
    text = String(text ?? '');
    this.caption = text;
    this.emit('speech', text);
    this.log('speech', text);
    // Echo protection for voice input: what is being said right now, and since when? The
    // last few sentences are kept, because the microphone may hear an earlier one late.
    this._lastSpoken = text;
    this._spokeAt = Date.now();
    const said = { text, start: Date.now(), end: 0 }; // end 0 = still speaking
    this._recentSpeech = [...(this._recentSpeech ?? []).slice(-7), said];
    const seq = (this._speakSeq = (this._speakSeq ?? 0) + 1);
    const spoken = () => {
      said.end ||= Date.now();
      if (seq !== this._speakSeq) return;
      this._speaking = false;
      this._spokeAt = Date.now();
    };
    if (!this.running) {
      spoken();
      return Promise.resolve();
    }
    const opts = { interrupt, lang, rate, pitch, voice };
    if (this._piperLoad) return this._speakPiper(text, opts, spoken);
    return this._speakSystem(text, opts, spoken);
  }

  /** Built-in voices (Web Speech API). */
  _speakSystem(text, { interrupt, lang, rate, pitch, voice }, spoken) {
    if (typeof speechSynthesis === 'undefined') {
      spoken();
      return Promise.resolve();
    }
    this._speaking = true;
    if (interrupt) this._stopSpeech();
    return new Promise((resolve) => {
      const voices = this._voices?.length ? this._voices : speechSynthesis.getVoices();
      if (voice && voices.length && !hasVoice(voices, voice)) this._warnOnce(`voice:${voice}`, `speak(): there is no voice "${voice}" on this computer – using the project voice.`);
      const u = makeUtterance(text, {
        voices, settings: ttsSettings(this.project), lang: lang ?? this.project.settings?.lang ?? 'en-US', rate, pitch,
        // an explicit language without a voice picks a voice of that language, not the project voice
        voice: voice ?? (lang ? '' : undefined),
      });
      const done = () => {
        clearTimeout(timer);
        spoken();
        resolve();
      };
      u.onstart = () => this.emit('speechstart', text);
      u.onend = done;
      u.onerror = done;
      // browsers without voices never fire "end": resolve after an estimate
      const timer = setTimeout(done, 1500 + (text.length * 90) / u.rate);
      speechSynthesis.speak(u);
    });
  }

  /**
   * Downloaded Piper voice: sentences are computed in the worker and played one after the
   * other; while one plays, the next is computed. Calls queue up like speechSynthesis does,
   * "interrupt" drops the queue. If the voice cannot be used, the built-in voice speaks.
   */
  _speakPiper(text, opts, spoken) {
    this._speaking = true;
    if (opts.interrupt) this._stopSpeech();
    const token = this._speechToken ?? 0;
    const job = (this._speechChain ?? Promise.resolve()).then(async () => {
      if (token !== (this._speechToken ?? 0) || !this.running) return;
      if (!(await this._piperLoad)) return this._speakSystem(text, { ...opts, interrupt: false }, () => {});
      let v = this._piperVoice;
      if (opts.voice) {
        const wanted = piperVoice(opts.voice);
        if (wanted && this._piperStored.has(wanted.id)) v = wanted.id;
        else this._warnOnce(`piper-voice:${opts.voice}`, `speak(): "${opts.voice}" is not a downloaded voice – using the project voice.`);
      }
      const rate = (opts.rate ?? 1) * (ttsSettings(this.project).rate ?? 1);
      const sentences = splitSentences(text);
      let next = piper.synth(sentences[0], { voice: v, rate });
      for (let i = 0; i < sentences.length; i++) {
        const audio = await next.catch((e) => {
          this._warnOnce('piper-synth', `Speech failed: ${e.message}`);
          return null;
        });
        if (i + 1 < sentences.length) next = piper.synth(sentences[i + 1], { voice: v, rate });
        if (token !== (this._speechToken ?? 0) || !this.running) return;
        if (audio) await this._playSpeech(audio);
      }
    });
    this._speechChain = job.catch(() => {});
    return job.then(spoken, spoken);
  }

  _playSpeech({ samples, sampleRate }) {
    const ctx = this._ctx();
    ctx.resume?.();
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    return new Promise((resolve) => {
      src.onended = () => {
        if (this._speechSource === src) this._speechSource = null;
        resolve();
      };
      this._speechSource = src;
      src.start();
      this.emit('speechstart');
    });
  }

  _ctx() {
    if (!this._audio) this._audio = new (window.AudioContext || window.webkitAudioContext)();
    return this._audio;
  }

  beep(freq = 440, ms = 150, { volume = 0.2, type = 'sine' } = {}) {
    if (!this.running || this.silent) return Promise.resolve();
    const ctx = this._ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    const t = ctx.currentTime;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(volume, t + 0.01);
    gain.gain.linearRampToValueAtTime(0, t + ms / 1000);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + ms / 1000 + 0.02);
    return new Promise((r) => setTimeout(r, ms));
  }

  // ---- uploaded sounds --------------------------------------------------
  /** Resolves a sound name ("click.wav", "click") or a URL to a playable URL. */
  _soundUrl(name) {
    const map = this.project.assetUrls ?? {};
    return map[name] ?? (/^(https?:|blob:|data:|\.|\/)/.test(name) ? name : null);
  }

  async _audioBuffer(name) {
    const url = this._soundUrl(name);
    if (!url) {
      const have = (this.project.assets ?? []).map((a) => a.name).join(', ');
      throw new Error(`There is no sound "${name}". Uploaded: ${have || '– no sounds yet'}`);
    }
    this._buffers ??= new Map();
    if (!this._buffers.has(url)) {
      this._buffers.set(
        url,
        fetch(url)
          .then((r) => r.arrayBuffer())
          .then((ab) => this._ctx().decodeAudioData(ab))
          .catch((e) => {
            this._buffers.delete(url);
            throw new Error(`Sound "${name}" could not be loaded: ${e.message}`);
          })
      );
    }
    return this._buffers.get(url);
  }

  /**
   * Plays an uploaded sound. Returns a handle: { stop(), ended } – `ended` is a promise
   * that resolves when the sound is over, so `await sound.play("x").ended` works.
   */
  playSound(name, { volume = 1, loop = false, rate = 1 } = {}) {
    const handle = { stopped: false, stop: () => {}, ended: Promise.resolve() };
    if (!this.running || this.silent) return handle;
    let resolveEnded;
    handle.ended = new Promise((r) => (resolveEnded = r));
    this._playing ??= new Set();
    this._playing.add(handle);
    const dispose = this._scope().add(() => handle.stop());
    handle.stop = () => {
      handle.stopped = true;
      this._playing?.delete(handle);
      try {
        handle.source?.stop();
      } catch {}
      resolveEnded();
    };
    this._audioBuffer(name)
      .then((buffer) => {
        if (handle.stopped || !this.running) return;
        const ctx = this._ctx();
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        src.buffer = buffer;
        src.loop = loop;
        src.playbackRate.value = rate;
        gain.gain.value = volume;
        src.connect(gain).connect(ctx.destination);
        src.onended = () => {
          this._playing?.delete(handle);
          dispose?.();
          resolveEnded();
        };
        handle.source = src;
        src.start();
      })
      .catch((e) => {
        this.log('warn', e.message);
        handle.stop();
      });
    return handle;
  }

  stopSounds() {
    for (const h of [...(this._playing ?? [])]) h.stop();
  }

  // ---- keyboard ---------------------------------------------------------
  _handleKey(e) {
    if (!this.running) return;
    const t = e.target;
    if (
      t &&
      t.closest &&
      t.closest(
        'input, textarea, select, [contenteditable="true"], .monaco-editor, .code-editor, [data-no-runtime-keys]'
      )
    )
      return;
    const key = e.key === ' ' ? 'Space' : e.key;
    let handled = false;
    for (const h of this._keyHandlers) {
      if (h.key === '*' || h.key.toLowerCase() === key.toLowerCase() || h.key === e.code) {
        handled = true;
        h.fn(key, e);
      }
    }
    if (handled) e.preventDefault();
  }

  // ---- API for scripts --------------------------------------------------
  _buildApi() {
    const rt = this;
    const timers = (persistent) => rt._scope(persistent);

    const panto = {
      get me() {
        return rt.me;
      },
      get it() {
        return rt.it;
      },
      get level() {
        return rt.level;
      },
      get levels() {
        return rt.levelNames();
      },
      get width() {
        return rt.device.bounds.width;
      },
      get height() {
        return rt.device.bounds.height;
      },
      get device() {
        return rt.device.kind;
      },
      /** Configure the device speed-control mode (Unity Settings counterpart). */
      setSpeedControl: (options = {}) => {
        const strategy = options.speedControlOption ?? options.strategy ?? 0;
        const strategyId = typeof strategy === 'string'
          ? ({ MAX_SPEED: 0, EXPLORATION: 1, LEASH: 2 }[strategy.toUpperCase()] ?? 0)
          : Number(strategy) || 0;
        rt.device.setSpeedControl({
          tethered: options.tetheringEnabled ?? options.tethered ?? false,
          factor: options.tetherFactor ?? options.factor ?? 0,
          inner: options.innerRadius ?? options.inner ?? 0,
          outer: options.outerRadius ?? options.outer ?? 0,
          strategy: strategyId,
          pock: options.pockEnabled ?? options.pock ?? false,
        });
      },
      /** Working area of a handle: { points, contains(p) } */
      area: (handle = 'me') => {
        const i = handle === 'it' ? 1 : 0;
        return {
          points: rt._area(i)?.map((q) => ({ ...q })) ?? null,
          contains: (p) => rt._reachable(toPoint(p?.position ?? p), i),
        };
      },
      canReach: (p, handle = 'me') => {
        const q = toPoint(p?.position ?? p);
        return handle === 'both'
          ? rt._reachable(q, 0) && rt._reachable(q, 1)
          : rt._reachable(q, handle === 'it' ? 1 : 0);
      },
      wall: (points, opts) => rt.createWall(points, opts),
      box: (x, y, w, h, opts = {}) => rt.createWall(rectPoints(x, y, w, h), { closed: true, ...opts }),
      circle: (x, y, r, opts = {}) =>
        rt.createWall(circlePoints(x, y, r, opts.corners ?? 16), { closed: true, ...opts }),
      rail: (points, opts) => rt.createRail(points, opts),
      /** Haptic graph: panto.graph(nodes, edges?, opts) – edges are node index pairs; without them a path. */
      graph: (nodes, edges, opts) => {
        if (edges && !Array.isArray(edges)) [edges, opts] = [undefined, edges];
        return rt.createGraph(nodes, edges, opts);
      },
      zone: (shape, opts) => rt.createZone(shape, opts),
      /** Visible object (enemy, item, marker). panto.entity(x, y, {…}) */
      entity: (a, b, c) => rt.createEntity(entityArgs(a, b, c)),
      enemy: (a, b, c) => rt.createEntity({ kind: 'enemy', r: 12, ...entityArgs(a, b, c) }),
      item: (a, b, c) => rt.createEntity({ kind: 'item', r: 10, ...entityArgs(a, b, c) }),
      /** A physics driven ball. Configure it in the level editor or call ball.launch(). */
      ball: (a, b, c) => rt.createEntity({ kind: 'ball', r: 4, ...entityArgs(a, b, c) }),
      /** All entities of the scene, optionally filtered by kind. */
      entities: (kind) => rt.entities(kind),
      /** Object of the scene by name – also works in the main script, without `level`. */
      find: (name) => rt.find(name),
      /** All objects of the scene, optionally by type ("wall", "rail", "graph", "zone", "entity"). */
      objects: (type) => rt.sceneObjects(type),
      loadLevel: (name) => rt.loadLevel(name),
      nextLevel: () => {
        const names = rt.levelNames();
        const i = names.indexOf(rt.level?.name);
        if (i >= 0 && i < names.length - 1) return rt.loadLevel(names[i + 1]);
        if (i === names.length - 1) rt.emit('finished'); // past the last level: the launcher preview starts over
        return Promise.resolve(null);
      },
      /** onLevel(name, fn) or onLevel(fn): runs fn(level) every time the level is loaded. */
      onLevel: (name, fn) => {
        if (typeof name === 'function') [name, fn] = [null, name];
        rt._levelHandlers.push({ name, fn: rt._guard(fn) });
      },
      /** A level entirely in code: panto.defineLevel("Arena", (level) => { … }) */
      defineLevel: (name, build, { spawn, intro } = {}) => {
        if (typeof name !== 'string' || !name.trim()) throw new Error('defineLevel requires a name.');
        if (typeof build !== 'function')
          throw new Error('defineLevel requires a function that builds the level.');
        rt._codeLevels.set(name, {
          id: `code-${name.replace(/\W+/g, '-').toLowerCase()}`,
          name,
          build: rt._guard(build),
          spawn,
          intro,
        });
        return name;
      },
      /** fn(dt, time) runs every frame – for your own game logic. dt in seconds. */
      onFrame: (fn, { persistent = false } = {}) => {
        const g = rt._guard(fn);
        rt._frameHandlers.add(g);
        return rt._scope(persistent).add(() => rt._frameHandlers.delete(g));
      },
      /** Seconds since start. */
      get time() {
        return rt._time;
      },
      onStop: (fn) => {
        rt._stopHandlers.push(fn);
      },
      stop: () => rt.stop(),
    };

    const speak = (text, opts) => rt.speak(text, opts);

    const sound = {
      beep: (freq, ms, opts) => rt.beep(freq, ms, opts),
      tick: () => rt.beep(1400, 25, { volume: 0.15, type: 'square' }),
      success: async () => {
        await rt.beep(660, 90);
        await rt.beep(880, 140);
      },
      error: () => rt.beep(180, 250, { type: 'sawtooth', volume: 0.12 }),
      /** Plays an uploaded sound by its file name (or any URL). */
      play: (name, opts) => rt.playSound(name, opts),
      /** Decodes sounds in advance so the first playback is not delayed. */
      preload: (...names) => Promise.all(names.flat().map((n) => rt._audioBuffer(n).catch(() => null))),
      stopAll: () => rt.stopSounds(),
      /** Names of the sounds uploaded for this project. */
      get names() {
        return (rt.project.assets ?? []).map((a) => a.name);
      },
    };

    const after = (ms, fn, { persistent = false } = {}) => {
      rt._assertRunning();
      const id = setTimeout(rt._guard(fn), ms);
      return timers(persistent).add(() => clearTimeout(id));
    };
    const every = (ms, fn, { persistent = false } = {}) => {
      rt._assertRunning();
      const id = setInterval(rt._guard(fn), ms);
      return timers(persistent).add(() => clearInterval(id));
    };
    const wait = (ms) =>
      new Promise((resolve, reject) => {
        if (!rt.running) return reject(new StopSignal());
        const id = setTimeout(() => (rt.running ? resolve() : reject(new StopSignal())), ms);
        rt._globalScope.add(() => {
          clearTimeout(id);
          reject(new StopSignal());
        });
      });

    const onKey = (key, fn, { persistent = false } = {}) => {
      const h = { key: key === ' ' ? 'Space' : key, fn: rt._guard(fn) };
      rt._keyHandlers.add(h);
      return timers(persistent).add(() => rt._keyHandlers.delete(h));
    };

    const prefix = `dualpanto:${rt.project.id ?? 'default'}:`;
    // a preview must not overwrite saved data (e.g. high scores): it keeps it in memory
    const memory = new Map();
    const localStorage = rt.silent
      ? { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) }
      : globalThis.localStorage;
    const storage = {
      get(key, fallback = null) {
        try {
          const v = localStorage.getItem(prefix + key);
          return v == null ? fallback : JSON.parse(v);
        } catch {
          return fallback;
        }
      },
      set(key, value) {
        try {
          localStorage.setItem(prefix + key, JSON.stringify(value));
        } catch (e) {
          rt.log('warn', 'Cannot save: ' + e.message);
        }
      },
      remove(key) {
        try {
          localStorage.removeItem(prefix + key);
        } catch {}
      },
    };

    /** Simple variant: listen(["start", "stop"], fn) or listen(null, fn) for everything. */
    const listen = (commands, fn) => {
      const off = rt.voice.onText((text, raw, alts) => {
        if (!commands?.length) return fn(text, raw);
        for (const alt of [raw, ...(alts ?? [])]) {
          const hit = bestMatch(alt, commands);
          if (hit) return fn(hit.option, raw);
        }
      });
      if (!commands?.length) return off;
      // the options become debug buttons in the run view
      const options = [...commands];
      rt.voice._listenOptions.add(options);
      rt.voice._debugChanged();
      const offOptions = timers(false).add(() => {
        rt.voice._listenOptions.delete(options);
        rt.voice._debugChanged();
      });
      return () => {
        off();
        offOptions();
      };
    };

    /** Buttons in the run view (blind mode off) for testing, e.g. debug.button("Skip level", …). */
    const debug = {
      button(label, fn, { persistent = false } = {}) {
        const entry = { label: String(label), fn: rt._guard(fn) };
        rt._debugButtons.add(entry);
        rt.emit('debug');
        return timers(persistent).add(() => {
          rt._debugButtons.delete(entry);
          rt.emit('debug');
        });
      },
    };

    const ui = {
      menu: (items, opts) => createMenu(rt, { speak, sound, onKey }, items, opts),
      /** Text input via keyboard. For blind users, voice.ask() is better. */
      prompt: async (question, def = '') => {
        if (rt.silent) return def;
        await rt.speak(question, { interrupt: true });
        return window.prompt(question, def);
      },
      /** Asks by voice, falls back to keyboard without a microphone. */
      askVoice: async (question, opts) => {
        if (VoiceInput.supported) {
          const a = await rt.voice.ask(question, opts);
          if (a != null) return a;
        }
        return ui.prompt(question);
      },
    };

    const log = (...args) => rt.log('log', args.map(fmt).join(' '));
    const random = (min = 0, max = 1) => min + Math.random() * (max - min);
    /** Random point that the given handle(s) can reach, at least `margin` mm from the edge. */
    const randomPoint = (margin = 15, handle = 'both') => {
      const areas = (handle === 'both' ? [0, 1] : [handle === 'it' ? 1 : 0])
        .map((i) => rt._area(i))
        .filter(Boolean);
      const b = rt.device.bounds;
      if (!areas.length)
        return { x: random(margin, b.width - margin), y: random(margin, b.height - margin) };
      for (let i = 0; i < 2000; i++) {
        const q = { x: random(0, b.width), y: random(0, b.height) };
        if (areas.every((a) => pointInPolygon(q, a) && distToPolygonEdge(q, a) >= margin)) return q;
      }
      return polygonCentroid(areas[0]);
    };
    const distance = (a, b) => {
      const p = rt._targetPoint(a);
      const q = rt._targetPoint(b);
      return p && q ? dist(p, q) : NaN;
    };

    return {
      panto,
      me: rt.me,
      it: rt.it,
      speak,
      sound,
      after,
      every,
      wait,
      onKey,
      listen,
      debug,
      ui,
      storage,
      state: rt.state,
      log,
      random,
      randomPoint,
      distance,
      voice: rt.voice,
      /** true while the game plays as the launcher's silent live preview: games put their demo in `if (preview) { … }` */
      preview: rt.silent,
      parseNumber,
      matchText: bestMatch,
      normalizeText,
    };
  }
}

// ---------------------------------------------------------------------------

function fmt(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Line numbers of Function/AsyncFunction bodies are shifted by the generated header. */
function computeLineOffset() {
  try {
    const e = new Function('a', 'b', 'return new Error("probe")\n//# sourceURL=probe.js')();
    const m = /probe\.js:(\d+)/.exec(e.stack || '');
    return m ? +m[1] - 1 : 2;
  } catch {
    return 2;
  }
}

function findLine(e, sources) {
  const m = /dp-([\w-]+)\.js:(\d+)(?::(\d+))?/.exec(e?.stack || '');
  if (!m) return null;
  const off = computeLineOffset();
  return { source: sources?.get(`dp-${m[1]}.js`), line: Math.max(1, +m[2] - off) };
}
