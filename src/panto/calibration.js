// Automatic calibration of a connected DualPanto (Device → Calibration …).
//
// The steps run in this order, each one can also be run on its own:
// 1. Homing (HOME 0xAE + HOMING_ENDED 0x96): the position has to be known before anything moves. Each handle pushes
//    into the gap at the front of the device and the firmware corrects its encoders. Firmware that can't home answers
//    "not supported" (or nothing), the step is then skipped.
// 2. Move test (MOTOR 0x90 + TRANSITION_ENDED 0x93): every handle moves to a few random targets. A quick check that
//    motors and encoders work at all, before the long tuning moves the handles on their own.
// 3. PID tuning (CALIBRATE_PID 0xAB + PID_CALIBRATION_ENDED 0x94): tunes the gains for moves, saved on the device.
// 4. Damping (CALIBRATE_CONTACT 0xAD + CONTACT_CALIBRATION_ENDED 0x95): stiffness and damping of walls and the
//    freeze, saved on the device. It is calibrated where the handle is, so it moves to the center first.
// 5. Boundary drive: every handle drives along the edge of its workspace. Not implemented in the firmware yet, the
//    step is only listed.
//
// Homing and the move test stop a full run when they fail: without them the later steps would move a handle that
// isn't where the device thinks or doesn't follow its motors. PID and damping are independent of each other.
//
// No DOM here; the page (editor/calibration-page.js) listens to the events:
//   'step'   { id, status, summary, results }   status: idle | running | passed | warning | failed | skipped | unavailable
//   'log'    { level, text }                    level: info | ok | warn | error
//   'target' { index, pos }                     the target of a move, pos null when there is none
//   'state'  { running, stepId }

import { Emitter } from './emitter.js';
import { PANTO_BOTH } from './protocol.js';

export const HANDLE_NAMES = ['Me', 'It'];

export const CALIBRATION_STEPS = [
  {
    id: 'home',
    title: 'Homing',
    critical: true,
    text: 'Each handle pushes back into the gap at the front of the device, its zero position, and the device corrects its encoders. About 5 s from in front of the gap, up to 40 s from far away.',
  },
  {
    id: 'moves',
    title: 'Move test',
    critical: true,
    text: 'Each handle moves to random targets in its workspace, one handle after the other. Checks that motors and encoders work before the long tuning.',
  },
  {
    id: 'pid',
    title: 'PID tuning',
    text: 'The device moves the handles on its own and tunes the gains of the linkage motors, up to about 4 minutes. The result is saved on the device.',
  },
  {
    id: 'contact',
    title: 'Damping',
    text: 'Each handle moves to the middle, then the device searches the stiffness and damping of walls and the freeze that it holds without shaking, about 20 s per handle. The result is saved on the device.',
  },
  {
    id: 'boundary',
    title: 'Boundary drive',
    available: false,
    text: 'Each handle drives along the edge of its workspace. Not implemented in the firmware yet.',
  },
];

// Homing: up to about 40 s from far away (protocol.md 0xAE), with margin.
const HOMING_TIMEOUT_MS = 90_000;
// The firmware's debug log after a homing, with the correction (serial.cpp sendHomingResults).
const HOMED_LOG_WAIT_MS = 1_000;
const HOMED_LOG = /Handle (\d) homed: zero position seen at \(([-\d.]+), ([-\d.]+)\), arm angles corrected by ([-\d.]+) and ([-\d.]+) rad/;
// PID tuning: up to 20 rounds of about 10 s, plus the approach. Generous, it is canceled after this.
const PID_TIMEOUT_MS = 6 * 60_000;
// Contact calibration: up to about 20 s per handle.
const CONTACT_TIMEOUT_MS = 60_000;
// A move ends at the latest 3 s after its duration (protocol.md 0x93); a bit more for the serial link.
const MOVE_GRACE_MS = 3_000 + 2_000;
// The contact calibration needs the handle close to where it was sent.
const CENTER_TOLERANCE_MM = 5;
// Random targets: away from the edge of the workspace, and not close to the motors, where the folded linkage follows
// badly (see firmware panto.hpp, c_pidCalibrationCenterDistance). Device y is the distance from the motors.
const TARGET_EDGE_MARGIN_MM = 15;
const TARGET_MIN_REACH_MM = 60;
const TARGET_MIN_STEP_MM = 30;
const TARGET_MAX_STEP_MM = 110;

export const MOVE_RESULT_TEXT = {
  landed: 'landed',
  timedOut: 'timed out',
  offPath: 'left the path',
  noAnswer: 'no answer',
  unknown: 'unknown result',
};

class StepCanceled extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'StepCanceled';
    this.reason = reason; // 'skip' | 'stop' | 'disconnected'
  }
}

export class Calibration extends Emitter {
  /** device: a connected SerialDevice */
  constructor(device) {
    super();
    this.device = device;
    this.handles = [0, 1];
    this.moveCount = 5;
    this.moveDuration = 1.5; // s per move
    this.running = false;
    this.stepId = null;
    this.status = Object.fromEntries(CALIBRATION_STEPS.map((s) => [s.id, s.available === false ? 'unavailable' : 'idle']));
    this._cancel = null; // rejects the waits of the running step
  }

  /** Runs all steps in order. Stops at a failed critical step or when stopped. */
  async runAll() {
    if (this.running) return;
    this._begin();
    this._log('info', `Calibration started for ${this._handleText()}. Let go of the handles and keep the workspace clear.`);
    try {
      for (const step of CALIBRATION_STEPS) {
        if (step.available === false) {
          this._log('info', `${step.title}: not implemented in the firmware yet, left out.`);
          continue;
        }
        const status = await this._run(step);
        if (status === 'stopped') return;
        if (status === 'failed' && step.critical) {
          this._log('error', `Calibration stopped: ${step.title} failed. The later steps would move the handles without it. Fix it, then run the remaining steps one by one or start again.`);
          return;
        }
      }
      this._log('ok', 'Calibration finished.');
    } finally {
      this._end();
    }
  }

  /** Runs a single step. */
  async runStep(id) {
    const step = CALIBRATION_STEPS.find((s) => s.id === id);
    if (this.running || !step || step.available === false) return;
    this._begin();
    try {
      await this._run(step);
    } finally {
      this._end();
    }
  }

  /** Cancels the running step; a full run goes on with the next one. */
  skip() {
    this._cancel?.(new StepCanceled('skip'));
  }

  /** Cancels the running step and the rest of the run. */
  stop() {
    this._stopRequested = true;
    this._cancel?.(new StepCanceled('stop'));
  }

  dispose() {
    this.stop();
    this._unsubscribe?.();
    this.clearListeners();
  }

  // ---- run machinery ---------------------------------------------------

  _begin() {
    this.running = true;
    this._stopRequested = false;
    // a disconnect cancels whatever waits
    const off = this.device.on('status', () => {
      if (!this.device.connected) this._cancel?.(new StepCanceled('disconnected'));
    });
    this._unsubscribe = off;
    this.emit('state', { running: true, stepId: null });
  }

  _end() {
    this._unsubscribe?.();
    this._unsubscribe = null;
    this.running = false;
    this.stepId = null;
    this._cancel = null;
    for (const index of [0, 1]) this.emit('target', { index, pos: null });
    this.emit('state', { running: false, stepId: null });
  }

  /** Returns the step's status, or 'stopped'. */
  async _run(step) {
    if (this._stopRequested) return 'stopped';
    if (!this.device.connected) {
      this._log('error', 'The DualPanto is not connected.');
      this._stopRequested = true;
      return 'stopped';
    }
    // the cancel hook first: listeners of the events below may already skip, stop or see a disconnect
    let canceled = null;
    const cancelPromise = new Promise((_, reject) => (this._cancel = reject));
    cancelPromise.catch(() => {}); // only the race below handles it
    this._canceled = cancelPromise;
    this.stepId = step.id;
    this.emit('state', { running: true, stepId: step.id });
    this._setStep(step.id, 'running', '');
    this._log('info', `${step.title} …`);
    if (!this.device.connected) this._cancel(new StepCanceled('disconnected'));
    let outcome;
    try {
      outcome = await Promise.race([cancelPromise, this[`_step_${step.id}`]()]);
    } catch (e) {
      if (!(e instanceof StepCanceled)) {
        console.error(e);
        outcome = { status: 'failed', summary: `Error: ${e.message}` };
      } else {
        canceled = e.reason;
      }
    } finally {
      this._cancel = null;
      this._canceled = null;
    }
    if (canceled) {
      // any free message cancels moves, the PID and the contact calibration on the device
      if (this.device.connected) this.device.free(PANTO_BOTH);
      for (const index of [0, 1]) this.emit('target', { index, pos: null });
      if (canceled === 'disconnected') {
        this._stopRequested = true;
        this._setStep(step.id, 'failed', 'The connection to the device was lost.');
        this._log('error', `${step.title}: the connection to the device was lost.`);
        return 'stopped';
      }
      if (canceled === 'stop') {
        this._setStep(step.id, 'idle', 'Stopped.');
        this._log('warn', 'Calibration stopped.');
        return 'stopped';
      }
      this._setStep(step.id, 'skipped', 'Skipped.');
      this._log('warn', `${step.title} skipped.`);
      return 'skipped';
    }
    this._setStep(step.id, outcome.status, outcome.summary, outcome.results);
    const level = { passed: 'ok', warning: 'warn', failed: 'error' }[outcome.status] ?? 'info';
    this._log(level, `${step.title}: ${outcome.summary}`);
    return outcome.status;
  }

  _setStep(id, status, summary, results = null) {
    this.status[id] = status;
    this.emit('step', { id, status, summary, results });
  }

  _log(level, text) {
    this.emit('log', { level, text });
  }

  _handleText(handles = this.handles) {
    return handles.map((i) => HANDLE_NAMES[i]).join(' and ');
  }

  /** The panto index for a message to all selected handles. */
  get _index() {
    return this.handles.length === 2 ? PANTO_BOTH : this.handles[0];
  }

  /**
   * Waits for one device event per selected handle, or until timeoutMs. Resolves with { [index]: value } of the
   * handles that answered (missing ones timed out). pick(...args) returns { index, value } or null to ignore it.
   */
  _waitPerHandle(event, pick, handles, timeoutMs) {
    return new Promise((resolve, reject) => {
      const got = {};
      const done = () => {
        off();
        clearTimeout(timer);
      };
      const off = this.device.on(event, (...args) => {
        const r = pick(...args);
        if (!r || !handles.includes(r.index) || r.index in got) return;
        got[r.index] = r.value;
        if (handles.every((i) => i in got)) {
          done();
          resolve(got);
        }
      });
      const timer = setTimeout(() => {
        done();
        resolve(got);
      }, timeoutMs);
      this._canceled?.catch((e) => {
        done();
        reject(e);
      });
    });
  }

  _sleep(ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      this._canceled?.catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  _position(index) {
    return this.device.lastPosition?.[index] ?? null;
  }

  /** Moves one handle and waits for TRANSITION_ENDED. Returns { result, seconds, error } (error: mm from the target). */
  async _move(index, target) {
    this.emit('target', { index, pos: target });
    const started = performance.now();
    const wait = this._waitPerHandle('transitionEnded', (i, result) => ({ index: i, value: result }), [index],
      this.moveDuration * 1000 + MOVE_GRACE_MS);
    this.device.moveHandle(index, target, null);
    const got = await wait;
    const p = this._position(index);
    return {
      result: got[index] ?? 'noAnswer',
      seconds: (performance.now() - started) / 1000,
      error: p ? Math.hypot(p.x - target.x, p.y - target.y) : NaN,
    };
  }

  // ---- steps --------------------------------------------------------------

  async _step_home() {
    const handles = this.handles;
    const wait = this._waitPerHandle('homingEnded', (r) => ({ index: r.index, value: r.result }), handles, HOMING_TIMEOUT_MS);
    // the correction only comes as a debug log
    const corrections = {};
    const offLog = this.device.on('log', (e) => {
      const m = e.level === 'device' && HOMED_LOG.exec(e.text);
      if (m) corrections[+m[1]] = { seen: { x: +m[2], y: +m[3] }, left: +m[4], right: +m[5] };
    });
    this.device.home(this._index);
    let got;
    try {
      got = await wait;
      // the firmware queues the log and sends it after HOMING_ENDED (ioMain.cpp): wait a moment for it
      const missing = () => handles.some((i) => got[i] === 'homed' && !corrections[i]);
      for (let t = 0; t < HOMED_LOG_WAIT_MS && missing(); t += 50) await this._sleep(50);
    } finally {
      offLog();
    }
    const answered = handles.filter((i) => i in got);
    if (!answered.length) {
      return { status: 'skipped', summary: 'No answer from the device: this firmware doesn\'t know the homing command (0xAE).' };
    }
    if (answered.every((i) => got[i] === 'unsupported') && answered.length === handles.length) {
      return { status: 'skipped', summary: 'This firmware can\'t home.' };
    }
    const results = Object.fromEntries(handles.map((i) => [i, got[i] ?? 'noAnswer']));
    for (const i of handles) {
      const c = corrections[i];
      if (results[i] === 'homed' && c) {
        this._log('ok', `${HANDLE_NAMES[i]} homed: zero position seen at (${c.seen.x.toFixed(2)}, ${c.seen.y.toFixed(2)}) mm, arm angles corrected by ${c.left.toFixed(4)} and ${c.right.toFixed(4)} rad.`);
      } else if (results[i] === 'homed') {
        this._log('ok', `${HANDLE_NAMES[i]} homed.`);
      } else {
        this._log(results[i] === 'unsupported' ? 'warn' : 'error', `${HANDLE_NAMES[i]}: homing ${HOMING_TEXT[results[i]] ?? results[i]}.`);
      }
    }
    const text = handles.map((i) => {
      const c = corrections[i];
      const name = `${HANDLE_NAMES[i]} ${HOMING_TEXT[results[i]] ?? results[i]}`;
      return results[i] === 'homed' && c ? `${name} (corrected ${c.left.toFixed(3)} / ${c.right.toFixed(3)} rad)` : name;
    }).join(', ');
    const ok = handles.every((i) => results[i] === 'homed');
    const hint = handles.some((i) => results[i] === 'failed')
      ? ' The encoders are as before. Is the handle near the gap at the front, and the gap free?' : '';
    return { status: ok ? 'passed' : 'failed', summary: text + '.' + hint, results };
  }

  async _step_moves() {
    const results = {};
    const speed = 1 / this.moveDuration;
    for (const index of this.handles) {
      const name = HANDLE_NAMES[index];
      const area = this._area(index);
      const start = this._position(index) ?? polygonCenter(area);
      const targets = randomTargets(area, this.moveCount, start, (p) => this.device.toDevice(p));
      if (targets.length < this.moveCount) {
        this._log('warn', `${name}: only ${targets.length} targets found in the workspace.`);
      }
      this.device.setSpeed(index, speed);
      const moves = [];
      for (const [k, target] of targets.entries()) {
        const m = await this._move(index, target);
        moves.push({ target, ...m });
        const err = Number.isFinite(m.error) ? `, ${m.error.toFixed(1)} mm off` : '';
        this._log(m.result === 'landed' ? 'info' : 'warn',
          `${name} ${k + 1}/${targets.length} → (${target.x.toFixed(0)}, ${target.y.toFixed(0)}): ${MOVE_RESULT_TEXT[m.result] ?? m.result} after ${m.seconds.toFixed(1)} s${err}`);
        // let it settle a moment, a move that didn't land may still coast
        await this._sleep(m.result === 'landed' ? 150 : 600);
      }
      this.device.free(index);
      this.emit('target', { index, pos: null });
      results[index] = moves;
    }
    const counts = this.handles.map((i) => ({ i, landed: results[i].filter((m) => m.result === 'landed').length, total: results[i].length }));
    const text = counts.map((c) => `${HANDLE_NAMES[c.i]} ${c.landed}/${c.total}`).join(', ');
    const allLanded = counts.every((c) => c.landed === c.total && c.total > 0);
    const someNone = counts.some((c) => c.landed === 0);
    return {
      status: allLanded ? 'passed' : someNone ? 'failed' : 'warning',
      summary: allLanded ? `All moves landed (${text}).` : `Landed ${text}.${someNone ? ' A handle reached none of its targets.' : ''}`,
      results,
    };
  }

  async _step_pid() {
    if (!this.device.canTuneMotors) {
      return { status: 'skipped', summary: `The firmware can't tune its motors (needs protocol revision 7, this one: ${this.device.revision}).` };
    }
    const handles = this.handles;
    const wait = this._waitPerHandle('pidCalibrated', (r) => ({ index: r.index, value: r }), handles, PID_TIMEOUT_MS);
    this.device.tuneMotors(this._index);
    const got = await wait;
    if (handles.some((i) => !(i in got))) this.device.free(this._index); // cancels what still runs
    return summarizeTuning(handles, got, (r) => `P ${r.p.toFixed(3)}, I ${r.i.toFixed(3)}, D ${r.d.toFixed(1)}`, 'tuned');
  }

  async _step_contact() {
    if (!this.device.canTuneMotors) {
      return { status: 'skipped', summary: `The firmware can't calibrate the contact (needs protocol revision 7, this one: ${this.device.revision}).` };
    }
    // the same center as the PID tuning and utils/scripts/oscillationTest.py: 100 mm in front of the motors
    const center = this.device.fromDevice(0, -100);
    const got = {};
    // one handle after the other, the other one is free (as in oscillationTest.py)
    for (const index of this.handles) {
      const name = HANDLE_NAMES[index];
      // per handle: the firmware's SPEED handler doesn't accept 0xFF (it indexes the pantos with it)
      this.device.setSpeed(index, 1 / this.moveDuration);
      const m = await this._move(index, center);
      this.emit('target', { index, pos: null });
      if (!(m.error <= CENTER_TOLERANCE_MM)) {
        const off = Number.isFinite(m.error) ? `${m.error.toFixed(1)} mm` : 'unknown distance';
        this._log('warn', `${name} didn't get to the middle (${MOVE_RESULT_TEXT[m.result] ?? m.result}, ${off} away), not calibrated.`);
        got[index] = { result: 'notCentered' };
        this.device.free(index);
        continue;
      }
      await this._sleep(300);
      const wait = this._waitPerHandle('contactCalibrated', (r) => ({ index: r.index, value: r }), [index], CONTACT_TIMEOUT_MS);
      this.device.calibrateContact(index);
      const r = await wait;
      if (!(index in r)) this.device.free(index);
      else got[index] = r[index];
    }
    return summarizeTuning(this.handles, got, (r) => `stiffness ${r.stiffness.toFixed(3)}, damping ${r.damping.toFixed(5)}`, 'calibrated');
  }

  async _step_boundary() {
    return { status: 'unavailable', summary: 'Not implemented in the firmware yet.' };
  }

  /** Where a handle can go: its area (Ember) or the whole device range, as a polygon in world mm. */
  _area(index) {
    const areas = this.device.profile?.areas;
    const points = areas?.[index === 0 ? 'me' : 'it'];
    if (points?.length) return points;
    const { width, height } = this.device.bounds;
    return [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }];
  }
}

const HOMING_TEXT = { homed: 'homed', failed: 'failed', canceled: 'canceled', unsupported: 'not supported', noAnswer: 'no answer' };
const TUNING_TEXT = { calibrated: 'done', failed: 'failed, kept the previous values', canceled: 'canceled', notCentered: 'not in the middle', noAnswer: 'no answer' };

/** Status and summary of the PID or contact step from { [index]: { result, ... } }. */
function summarizeTuning(handles, got, values, verb) {
  const results = Object.fromEntries(handles.map((i) => [i, got[i] ?? { result: 'noAnswer' }]));
  const parts = handles.map((i) => {
    const r = results[i];
    const v = r.result === 'calibrated' || r.result === 'failed' ? ` (${values(r)})` : '';
    return `${HANDLE_NAMES[i]} ${r.result === 'calibrated' ? verb : TUNING_TEXT[r.result] ?? r.result}${v}`;
  });
  const ok = handles.filter((i) => results[i].result === 'calibrated').length;
  return { status: ok === handles.length ? 'passed' : 'failed', summary: parts.join('; ') + '.', results };
}

// ---- geometry -------------------------------------------------------------

function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function distanceToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distanceToEdge(p, poly) {
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, distanceToSegment(p, poly[i], poly[j]));
  return d;
}

export function polygonCenter(poly) {
  const c = poly.reduce((s, p) => ({ x: s.x + p.x, y: s.y + p.y }), { x: 0, y: 0 });
  return { x: c.x / poly.length, y: c.y / poly.length };
}

/**
 * count random targets inside poly (world mm), at least TARGET_EDGE_MARGIN_MM from its edge and TARGET_MIN_REACH_MM in
 * front of the motors (toDevice(p).y is minus the distance from the motors), each 30–110 mm from the one before.
 * Fewer if the area is too small.
 */
export function randomTargets(poly, count, start, toDevice, random = Math.random) {
  const xs = poly.map((p) => p.x);
  const ys = poly.map((p) => p.y);
  const box = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  const valid = (p) => pointInPolygon(p, poly) && distanceToEdge(p, poly) >= TARGET_EDGE_MARGIN_MM && -toDevice(p).y >= TARGET_MIN_REACH_MM;
  const targets = [];
  let prev = start;
  for (let n = 0; n < count; n++) {
    let found = null;
    for (let attempt = 0; attempt < 4000 && !found; attempt++) {
      const p = { x: box.x + random() * box.w, y: box.y + random() * box.h };
      if (!valid(p)) continue;
      const step = Math.hypot(p.x - prev.x, p.y - prev.y);
      // after many misses, any valid point will do
      if (attempt < 3000 && (step < TARGET_MIN_STEP_MM || step > TARGET_MAX_STEP_MM)) continue;
      found = p;
    }
    if (!found) break;
    targets.push(found);
    prev = found;
  }
  return targets;
}
