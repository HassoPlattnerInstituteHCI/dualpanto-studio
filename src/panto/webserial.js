// Real DualPanto over the Web Serial API (Chrome / Edge, desktop).
// Implements the same device interface as the emulator (see emulator.js).

import { Emitter } from './emitter.js';
import {
  BAUD_RATE, REVISION, SUPPORTED_REVISIONS, GRAPH_REVISION, MSG, CONTROL, PANTO_BOTH, TRACKED,
  PacketParser, build, obstaclePackets, graphPackets, withPacketId, decodePosition, decodeGraphState, decodePidCalibration, decodeText,
  decodeContactCalibration, decodeHomePosition, MOVE_RESULTS,
} from './protocol.js';
import { EMBER_AREAS } from './areas.js';

/**
 * Working area of the device ("Ember" version, taken from DualPantoSync.cs).
 * Device coordinates: millimetres, x centred, y = 0 near the motors, negative towards the user.
 * World coordinates (what the API uses): origin top-left, x right, y down.
 */
export const DEVICE_PROFILES = {
  // areas: where each handle can actually go (see areas.js). Without areas the whole rectangle is used.
  // home: where the play field expects the gap the handles rest in (device mm), the default homePosition of
  // dualpantoframework (utils/scripts/generateHardwareConfig.js). The field is shifted by the difference to the home
  // the firmware reports (HOME_POSITION).
  ember: { name: 'DualPanto Ember', width: 360, height: 210, offsetX: -180, topY: 5, areas: EMBER_AREAS, home: { x: 0, y: -14.3 } },
  versionD: { name: 'DualPanto Version D', width: 320, height: 160, offsetX: -160, topY: -30 },
};

// The firmware acknowledges a state-changing packet before it processes it, and processing
// (hashtable updates in a critical section) takes time. The Unity toolkit therefore spaces
// obstacle creation out by 10 ms per collider (ColliderRegistry.RegisterObstacles); we do the
// same between tracked packets instead of sending the next one immediately after the ACK.
const TRACKED_GAP_MS = 10;
const TRACKED_RESEND_MS = 250;
const TRACKED_MAX_RETRIES = 12;
const SYNC_GRACE_MS = 1500;
const SYNC_STALE_MS = 1000;

const HANDLE_INDEX = { me: 0, it: 1, both: PANTO_BOTH };

export class SerialDevice extends Emitter {
  static isSupported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  constructor({ profile = DEVICE_PROFILES.ember, resetOnConnect = true } = {}) {
    super();
    this.kind = 'serial';
    this.profile = profile;
    this.resetOnConnect = resetOnConnect;
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.connected = false; // handshake done
    this.bootSeen = false;
    this.openedAt = 0;
    this.lastHeartbeat = 0;
    this.lastPosition = null;
    // device mm the play field is shifted by, so that it lines up with the home the firmware reports (HOME_POSITION,
    // after every connect). Firmware that doesn't report it: no shift.
    this.fieldOffset = { x: 0, y: 0 };
    this.homePosition = null; // [{ x, y }] device mm, as reported by the firmware
    this.nextPacketId = 1;
    this.trackedQueue = [];
    this.inflight = null;
    this.paused = false; // BUFFER_CRITICAL
    this._writeChain = Promise.resolve();
    this._noiseLine = '';
    this.parser = new PacketParser(
      (p) => this._onPacket(p),
      (bytes) => this._onNoise(bytes)
    );
  }

  // ---- coordinate transforms --------------------------------------------
  // the field offset moves the whole play field on the device: walls, objects, targets and the handle positions
  toDevice(p) {
    const o = this.fieldOffset;
    return { x: p.x + this.profile.offsetX + o.x, y: this.profile.topY - p.y + o.y };
  }
  fromDevice(x, y) {
    const o = this.fieldOffset;
    return { x: x - o.x - this.profile.offsetX, y: this.profile.topY - (y - o.y) };
  }

  /** Shifts the play field by offset (device mm). { x: 0, y: 0 } puts it back. */
  setFieldOffset(offset) {
    this.fieldOffset = { x: offset.x, y: offset.y };
    this.emit('fieldOffset', this.fieldOffset);
  }

  /** HOME_POSITION (after the handshake, or asked with requestHomePosition): lines the play field up with it. */
  _onHomePosition(home) {
    this.homePosition = home;
    const offset = this.fieldOffsetFromHome(home);
    const where = home.map((p, i) => `${['Me', 'It'][i] ?? i} (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`).join(', ');
    this.emit('homePosition', home);
    if (!offset) {
      this._log('info', `Home position: ${where} mm.`);
      return;
    }
    const changed = offset.x !== this.fieldOffset.x || offset.y !== this.fieldOffset.y;
    this.setFieldOffset(offset);
    if (changed) {
      this._log('info', `Home position: ${where} mm. Play field lined up with it (shifted by ${offset.x.toFixed(2)}, ${offset.y.toFixed(2)} mm).`);
    }
  }

  /**
   * Asks the firmware for its home position (GET_HOME_POSITION 0x82) and resolves with [{ x, y }] (device mm) once
   * HOME_POSITION arrives, which also lines the play field up. Null if there is no answer: older firmware.
   */
  requestHomePosition(timeoutMs = 1_000) {
    return new Promise((resolve) => {
      const off = this.on('homePosition', (home) => {
        off();
        clearTimeout(timer);
        resolve(home);
      });
      const timer = setTimeout(() => {
        off();
        resolve(null);
      }, timeoutMs);
      this._send(build.getHomePosition());
    });
  }

  /** The offset that lines the play field up with the home the device reports (device mm, per handle), or null. */
  fieldOffsetFromHome(home) {
    const expected = this.profile.home;
    const valid = home.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!expected || !valid.length) return null;
    const mean = (k) => valid.reduce((sum, p) => sum + p[k], 0) / valid.length;
    return { x: mean('x') - expected.x, y: mean('y') - expected.y };
  }
  get bounds() {
    return { width: this.profile.width, height: this.profile.height };
  }

  // ---- connection -------------------------------------------------------
  async connect() {
    if (!SerialDevice.isSupported()) throw new Error('Web Serial is not supported by this browser (use Chrome or Edge).');
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: BAUD_RATE, bufferSize: 8192 });
    this.openedAt = performance.now();
    // possibly another device: its own HOME_POSITION lines the field up again, older firmware leaves it unshifted
    this.homePosition = null;
    if (this.fieldOffset.x || this.fieldOffset.y) this.setFieldOffset({ x: 0, y: 0 });
    this.emit('status', 'opened');
    this._log('info', 'Port opened, waiting for SYNC from the device …');

    if (this.resetOnConnect) {
      try {
        // Same sequence as SerialPortReset.cs: DTR low (normal boot), RTS pulse on EN.
        await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
        await sleep(100);
        await this.port.setSignals({ requestToSend: false });
        this.bootSeen = false;
        this.openedAt = performance.now();
        this._log('info', 'Device restarted via DTR/RTS.');
      } catch (e) {
        this._log('warn', 'Reset via DTR/RTS not possible: ' + e.message);
      }
    }

    this.writer = this.port.writable.getWriter();
    this._readLoop();

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        off();
        reject(new Error('No SYNC from the device within 8 s. Switch the device off and on again and reconnect.'));
      }, 8000);
      const off = this.on('connected', () => {
        clearTimeout(timeout);
        off();
        resolve();
      });
    });
  }

  async disconnect() {
    this.connected = false;
    this._stopReading = true;
    try { await this.reader?.cancel(); } catch {}
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port?.close(); } catch {}
    this.port = null;
    this.trackedQueue = [];
    if (this.inflight) clearTimeout(this.inflight.timer);
    this.inflight = null;
    clearTimeout(this._gapTimer);
    this._gapTimer = null;
    this.emit('status', 'disconnected');
  }

  async _readLoop() {
    this._stopReading = false;
    while (this.port?.readable && !this._stopReading) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.parser.push(value);
        }
      } catch (e) {
        if (!this._stopReading) this._log('error', 'Read error: ' + e.message);
      } finally {
        this.reader.releaseLock();
      }
    }
    if (!this._stopReading) {
      this.connected = false;
      this.emit('status', 'disconnected');
      this._log('error', 'Lost connection to the device.');
    }
  }

  // ---- incoming ---------------------------------------------------------
  _onPacket({ type, payload, view }) {
    switch (type) {
      case MSG.SYNC: {
        const rev = view.byteLength >= 4 ? view.getUint32(0, false) : -1;
        if (!SUPPORTED_REVISIONS.includes(rev)) {
          this._log('error', `Protocol revision mismatch: expected ${REVISION}, device reports ${rev}. Update the firmware.`);
          return;
        }
        this.revision = rev;
        // A SYNC that was still buffered from before the reset would be acknowledged
        // and then the device reboots. Unity waits for the "START" log for the same reason.
        if (this.resetOnConnect && !this.bootSeen && performance.now() - this.openedAt < SYNC_GRACE_MS) return;
        if (this.connected) {
          // The firmware sends SYNC every 10 ms until our SYNC_ACK arrives, so a few more are
          // usually still in flight. Every SYNC_ACK makes the firmware call GodObject::reset(),
          // which DELETES ALL OBSTACLES – so these must not be acknowledged again.
          if (performance.now() - this.connectedAt < SYNC_STALE_MS) return;
          // A SYNC long after connecting means the device rebooted (e.g. heartbeat timeout):
          // it has lost all obstacles and expects packet id 1 again.
          this._log('warn', 'Device restarted – obstacles are being sent again.');
          this._writeRaw(build.syncAck());
          this.connectedAt = performance.now();
          this.nextPacketId = 1;
          if (this.inflight) clearTimeout(this.inflight.timer);
          this.inflight = null;
          this.trackedQueue = [];
          this._stats = null;
          this.emit('deviceReset');
          return;
        }
        this._writeRaw(build.syncAck());
        {
          this.connected = true;
          this.connectedAt = performance.now();
          this.nextPacketId = 1;
          this._log('info', 'Connected to DualPanto (protocol revision ' + rev + ').');
          if (rev < GRAPH_REVISION) this._log('warn', `This firmware has no haptic graphs (needs protocol revision ${GRAPH_REVISION}).`);
          this.emit('status', 'connected');
          this.emit('connected');
          this._pump();
        }
        break;
      }
      case MSG.HEARTBEAT:
        this._writeRaw(build.heartbeatAck());
        this.lastHeartbeat = performance.now();
        this.emit('heartbeat');
        break;
      case MSG.POSITION: {
        const raw = decodePosition(view);
        const handles = raw.map((h) => ({
          ...this.fromDevice(h.x, h.y),
          rot: (-h.rot * 180) / Math.PI,
          god: this.fromDevice(h.godX, h.godY),
        }));
        this.lastPosition = handles;
        this.emit('position', handles);
        break;
      }
      case MSG.DEBUG_LOG: {
        const text = decodeText(payload);
        if (text.includes('START')) this.bootSeen = true;
        if (text.includes('hearbeat') || text.includes('heartbeat')) return;
        this.emit('log', { level: 'device', text });
        break;
      }
      case MSG.HOME_POSITION: {
        if (view.byteLength < 9) break;
        this._onHomePosition(decodeHomePosition(view));
        break;
      }
      case MSG.GRAPH_STATE: {
        if (view.byteLength < 4) break;
        this.emit('graphState', decodeGraphState(view));
        break;
      }
      case MSG.PID_CALIBRATION_ENDED: {
        if (view.byteLength < 14) break;
        this.emit('pidCalibrated', decodePidCalibration(view));
        break;
      }
      case MSG.CONTACT_CALIBRATION_ENDED: {
        if (view.byteLength < 10) break;
        this.emit('contactCalibrated', decodeContactCalibration(view));
        break;
      }
      case MSG.TRANSITION_ENDED:
        // second argument: 'landed', 'timedOut' or 'offPath' (older firmware sends no result: 'landed')
        this.emit('transitionEnded', view.byteLength ? view.getUint8(0) : 0,
          view.byteLength > 1 ? MOVE_RESULTS[view.getUint8(1)] ?? 'unknown' : 'landed');
        break;
      case MSG.PACKET_ACK: {
        const id = view.getUint8(0);
        if (this.inflight && this.inflight.id === id) {
          clearTimeout(this.inflight.timer);
          this._countAck(this.inflight.packet[2]);
          if (this.verbose) this._log('device', `ACK ${id} (${typeName(this.inflight.packet[2])})`);
          this.inflight = null;
          if (this.trackedQueue.length) this._pumpLater();
          else this._reportStats();
        }
        break;
      }
      case MSG.INVALID_PACKET_ID: {
        const expected = view.getUint8(0);
        const received = view.getUint8(1);
        if (!this.inflight || this.inflight.id !== received) break;
        clearTimeout(this.inflight.timer);
        this.nextPacketId = expected;
        const duplicate = expected === (received >= 255 ? 1 : received + 1);
        if (duplicate) {
          // The device already has this packet (our resend was too early): don't send it again,
          // otherwise points would be added twice.
          this._countAck(this.inflight.packet[2]);
          this.inflight = null;
        } else {
          this._log('warn', `Packet ID corrected (${received} → ${expected}), resending packet.`);
          const packet = this.inflight.packet;
          this.inflight = null;
          this.trackedQueue.unshift(packet);
        }
        if (this.trackedQueue.length) this._pumpLater();
        else this._reportStats();
        break;
      }
      case MSG.BUFFER_CRITICAL:
        this.paused = true;
        break;
      case MSG.BUFFER_READY:
        this.paused = false;
        this._pump();
        break;
      case MSG.INVALID_DATA: {
        // The firmware sends this when it has to skip bytes while searching for the next
        // packet header, e.g. when a handler left part of a payload unread. Summarise
        // instead of printing one line per packet.
        this._invalidData = (this._invalidData ?? 0) + 1;
        if (!this._invalidTimer) {
          this._invalidTimer = setTimeout(() => {
            this._log('warn', `Device reports invalid data (${this._invalidData}×). Please report which script/level triggers this.`);
            this._invalidData = 0;
            this._invalidTimer = null;
          }, 1000);
        }
        break;
      }
      default:
        break;
    }
  }

  _onNoise(bytes) {
    // ESP32 boot output etc. Collect into lines for the log.
    const text = new TextDecoder().decode(bytes);
    this._noiseLine += text;
    const lines = this._noiseLine.split(/\r?\n/);
    this._noiseLine = lines.pop();
    for (const l of lines) {
      const t = l.replace(/[^\x20-\x7e]/g, '').trim();
      if (t) this.emit('log', { level: 'device', text: t });
      if (t.includes('START')) this.bootSeen = true;
    }
  }

  // ---- outgoing ---------------------------------------------------------
  _writeRaw(bytes) {
    if (!this.writer) return;
    this._writeChain = this._writeChain
      .then(() => this.writer.write(bytes))
      .catch((e) => this._log('error', 'Write error: ' + e.message));
  }

  /** Untracked packets (motor etc.) are only sent while connected. */
  _send(bytes) {
    if (this.connected) this._writeRaw(bytes);
  }

  /** Tracked packets: one in flight, resent until acknowledged. */
  _sendTracked(bytes) {
    this.trackedQueue.push(bytes);
    if (this.inflight || this._gapTimer) return;
    this._pump();
  }

  /** Keeps a small gap between state-changing packets (see TRACKED_GAP_MS). */
  _pumpLater() {
    if (this._gapTimer) return;
    this._gapTimer = setTimeout(() => {
      this._gapTimer = null;
      this._pump();
    }, TRACKED_GAP_MS);
  }

  _pump() {
    if (!this.connected || this.paused || this.inflight || !this.trackedQueue.length) return;
    const packet = this.trackedQueue.shift();
    const id = this.nextPacketId;
    this.nextPacketId = this.nextPacketId >= 255 ? 1 : this.nextPacketId + 1;
    const bytes = withPacketId(packet, id);
    this.inflight = { id, packet, bytes, retries: 0, timer: null };
    const send = () => {
      if (!this.inflight || this.inflight.bytes !== bytes) return;
      if (this.inflight.retries++ > TRACKED_MAX_RETRIES) {
        this._log('error', 'Device does not acknowledge the packet, dropping it.');
        this.inflight = null;
        this._pump();
        return;
      }
      if (this.verbose) {
        this._log('device', `→ ${typeName(packet[2])} id ${id}${this.inflight.retries > 1 ? ' (retry)' : ''}`);
      }
      this._writeRaw(bytes);
      this.inflight.timer = setTimeout(send, TRACKED_RESEND_MS);
    };
    send();
  }

  /** Counts acknowledged state changes, so the console can confirm what the device has. */
  _countAck(type) {
    const s = (this._stats ??= { created: 0, enabled: 0, disabled: 0, removed: 0 });
    if (type === MSG.CREATE_OBSTACLE || type === MSG.CREATE_PASSABLE_OBSTACLE || type === MSG.CREATE_RAIL) s.created++;
    else if (type === MSG.ENABLE_OBSTACLE) s.enabled++;
    else if (type === MSG.DISABLE_OBSTACLE) s.disabled++;
    else if (type === MSG.REMOVE_OBSTACLE) s.removed++;
    else if (type === MSG.CREATE_GRAPH) s.graphs = (s.graphs ?? 0) + 1;
  }

  _reportStats() {
    const s = this._stats;
    this._stats = null;
    if (!s) return;
    const parts = [];
    if (s.created) parts.push(`${s.created} created`);
    if (s.enabled) parts.push(`${s.enabled} enabled`);
    if (s.disabled) parts.push(`${s.disabled} disabled`);
    if (s.removed) parts.push(`${s.removed} removed`);
    if (s.graphs) parts.push(`${s.graphs} graph${s.graphs > 1 ? 's' : ''} created`);
    if (parts.length) this._log('info', `Obstacles acknowledged: ${parts.join(', ')}.`);
  }

  _log(level, text) {
    this.emit('log', { level, text: '[Device] ' + text });
  }

  // ---- device interface -------------------------------------------------
  /**
   * Obstacle ids are unique per connection, never reused across program runs: the firmware
   * removes obstacles asynchronously (GO_REMOVE_OBSTACLE in the physics action queue, one
   * action per frame). A new run that reused an id could have its fresh obstacle deleted by
   * a removal from the previous run that is still queued ("↻ Neu starten").
   */
  allocId() {
    this._idCounter = ((this._idCounter ?? 0) % 65000) + 1;
    return this._idCounter;
  }
  createObstacle(id, points, { closed = true, passable = false, handles = 'both' } = {}) {
    const index = HANDLE_INDEX[handles] ?? PANTO_BOTH;
    for (const p of obstaclePackets(index, id, points.map((p) => this.toDevice(p)), { closed, passable })) this._sendTracked(p);
  }
  createRail(id, a, b, displacement, { handles = 'both' } = {}) {
    const index = HANDLE_INDEX[handles] ?? PANTO_BOTH;
    this._sendTracked(build.createRail(index, id, this.toDevice(a), this.toDevice(b), displacement));
  }
  enableObstacle(id, handles = 'both') {
    this._sendTracked(build.enableObstacle(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  disableObstacle(id, handles = 'both') {
    this._sendTracked(build.disableObstacle(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  removeObstacle(id, handles = 'both') {
    this._sendTracked(build.removeObstacle(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  /** pos: world point or null (keep), rotDeg: degrees or null (keep). */
  moveHandle(index, pos, rotDeg = null) {
    // DualPantoSync.UpdateHandlePosition sends NaN for an out-of-bounds
    // position so the firmware retains its current position on that axis.
    const inBounds = pos && pos.x >= 0 && pos.x <= this.profile.width && pos.y >= 0 && pos.y <= this.profile.height;
    const d = inBounds ? this.toDevice(pos) : { x: NaN, y: NaN };
    const rot = rotDeg == null ? NaN : (-rotDeg * Math.PI) / 180;
    this._send(build.motor(CONTROL.POSITION, index, d.x, d.y, rot));
  }
  /** Force rendering. dir: world vector, strength 0..1 */
  applyForce(index, dir, strength = 1) {
    const l = Math.hypot(dir.x, dir.y) || 1;
    // Unity clamps only the upper bound; negative strength reverses direction.
    const s = Math.min(1, strength);
    this._send(build.motor(CONTROL.FORCE, index, (dir.x / l) * s, (-dir.y / l) * s, 0));
  }
  setSpeed(index, speed) {
    this._send(build.speed(index, speed));
  }
  free(index) {
    this._send(build.free(index));
  }
  freeze(index) {
    this._send(build.freeze(index));
  }
  // ---- calibration ----------------------------------------------------------

  /**
   * Sets the home position (CALIBRATE_PANTO 0xA5): both handles have to be held in the gap at the front of the device,
   * handle rotations at zero. The firmware frees the handles, sets the encoder zeros so it sees them at its
   * homePosition and saves them (also used after a restart). Always both handles, no answer.
   */
  setHome() {
    this._send(build.calibratePanto());
  }

  /**
   * setHome() and waits for the firmware's debug log about it. Resolves with 'set' (saved), 'outOfReach' (homePosition
   * can't be reached, nothing saved) or 'noAnswer': older firmware only resets the handle direction with 0xA5 and logs
   * nothing about the home (the protocol revision is the same, so this is the only way to tell).
   */
  setHomeConfirmed(timeoutMs = 2_000) {
    return new Promise((resolve) => {
      const finish = (result) => {
        off();
        clearTimeout(timer);
        resolve(result);
      };
      const off = this.on('log', (e) => {
        if (e.level !== 'device') return;
        if (e.text.includes('Home set and saved')) finish('set');
        else if (/Set home: .*out of reach/.test(e.text)) finish('outOfReach');
      });
      const timer = setTimeout(() => finish('noAnswer'), timeoutMs);
      this.setHome();
    });
  }

  /**
   * Drives the handles back into the gap of their home (GO_HOME 0xAF): a move to 40 mm in front of it at the speed
   * set with setSpeed(), then it is pulled into the gap. Each handle reports with "transitionEnded" (landed: within 3 mm of home).
   * Any motor, freeze or free message cancels it without a result.
   */
  goHome(index = PANTO_BOTH) {
    this._send(build.goHome(index));
  }

  /** Whether the firmware can tune its motor gains (CALIBRATE_PID, revision 7). */
  get canTuneMotors() {
    return (this.revision ?? 0) >= GRAPH_REVISION;
  }

  /**
   * Lets the device tune the linkage motors' PID gains; the handles move on their own for up
   * to about 11 minutes. Each handle reports with a "pidCalibrated" event. Any motor, freeze or
   * free message cancels it.
   */
  tuneMotors(index = PANTO_BOTH) {
    this._send(build.calibratePid(index));
  }

  /**
   * Lets the device find the stiffness and damping of walls and the freeze where the handle is now (CALIBRATE_CONTACT,
   * about 20 s). Each handle reports with a "contactCalibrated" event. Any motor, freeze, free or contact parameters
   * message cancels it.
   */
  calibrateContact(index = PANTO_BOTH) {
    this._send(build.calibrateContact(index));
  }

  /**
   * How walls and the freeze feel, until the next restart. Negative stiffness/damping/maxAddedDamping: hardware config.
   * Optional: impactGain (push at a wall hit, 0 off, negative 0.002) and springRelease (slip, share of the spring kept
   * when the handle bounces back, 1 off, negative 0.4); left out or NaN: unchanged.
   */
  setContactParameters(index, { stiffness = -1, damping = -1, maxAddedDamping = -1, impactGain, springRelease } = {}) {
    this._sendTracked(build.contactParameters(index, stiffness, damping, maxAddedDamping, impactGain, springRelease));
  }


  // ---- haptic graphs (protocol revision 7) ---------------------------------
  get supportsGraphs() {
    return (this.revision ?? REVISION) >= GRAPH_REVISION;
  }
  /** graph: { nodes: [{x, y, entry}] (world), edges: [[i, j]], capture, junction, breakaway, sinkRadius, sinkDepth, p, i, d } */
  createGraph(id, graph, { handles = 'both' } = {}) {
    if (!this.supportsGraphs) {
      if (!this._warnedGraphs) this._log('warn', `Haptic graphs need firmware with protocol revision ${GRAPH_REVISION}; the device reports ${this.revision}.`);
      this._warnedGraphs = true;
      return;
    }
    const index = HANDLE_INDEX[handles] ?? PANTO_BOTH;
    const nodes = graph.nodes.map((n) => ({ ...this.toDevice(n), entry: n.entry }));
    for (const p of graphPackets(index, id, { ...graph, nodes })) this._sendTracked(p);
  }
  enableGraph(id, handles = 'both') {
    if (this.supportsGraphs) this._sendTracked(build.enableGraph(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  disableGraph(id, handles = 'both') {
    if (this.supportsGraphs) this._sendTracked(build.disableGraph(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  removeGraph(id, handles = 'both') {
    if (this.supportsGraphs) this._sendTracked(build.removeGraph(HANDLE_INDEX[handles] ?? PANTO_BOTH, id));
  }
  setGraphSinks(id, radius, depth, handles = 'both') {
    if (this.supportsGraphs) this._sendTracked(build.setGraphSinks(HANDLE_INDEX[handles] ?? PANTO_BOTH, id, radius, depth));
  }
  setSpeedControl({ tethered = false, factor = 0.01, inner = 1, outer = 5, strategy = 0, pock = false } = {}) {
    this._send(build.speedControl(tethered, factor, inner, outer, strategy, pock));
  }
  // emulator-only API, no-ops here
  setPointer() {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPE_NAMES = {
  [MSG.CREATE_OBSTACLE]: 'CREATE_OBSTACLE',
  [MSG.CREATE_PASSABLE_OBSTACLE]: 'CREATE_PASSABLE',
  [MSG.CREATE_RAIL]: 'CREATE_RAIL',
  [MSG.ADD_TO_OBSTACLE]: 'ADD_POINT',
  [MSG.ENABLE_OBSTACLE]: 'ENABLE',
  [MSG.DISABLE_OBSTACLE]: 'DISABLE',
  [MSG.REMOVE_OBSTACLE]: 'REMOVE',
  [MSG.CREATE_GRAPH]: 'CREATE_GRAPH',
  [MSG.ADD_GRAPH_NODES]: 'ADD_GRAPH_NODES',
  [MSG.ADD_GRAPH_EDGES]: 'ADD_GRAPH_EDGES',
  [MSG.REMOVE_GRAPH]: 'REMOVE_GRAPH',
  [MSG.ENABLE_GRAPH]: 'ENABLE_GRAPH',
  [MSG.DISABLE_GRAPH]: 'DISABLE_GRAPH',
  [MSG.SET_GRAPH_SINKS]: 'SET_GRAPH_SINKS',
  [MSG.CONTACT_PARAMETERS]: 'CONTACT_PARAMETERS',
  [MSG.GET_HOME_POSITION]: 'GET_HOME_POSITION',
};
const typeName = (t) => TYPE_NAMES[t] ?? '0x' + t.toString(16);
