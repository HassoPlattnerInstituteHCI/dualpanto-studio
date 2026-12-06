// Calibration overlay (Device → Calibration): takes the whole window like the run view. On the left the live
// panto view (working areas, handles where they are, their trails and the move targets), on the right the steps of
// panto/calibration.js as a timeline – done, running now, next – and the log.
//
// The overlay blocks the editor below it (inert) and swallows the editor's keyboard shortcuts, so that for example
// Ctrl/⌘ + Enter doesn't start a program, which would cancel the calibration on the device.

import { h } from './dom.js';
import { Calibration, CALIBRATION_STEPS, HANDLE_NAMES } from '../panto/calibration.js';

const STATUS_TEXT = {
  idle: 'Not run',
  running: 'Running',
  passed: 'Passed',
  warning: 'Check',
  failed: 'Failed',
  skipped: 'Skipped',
  unavailable: 'Not available yet',
};
const PHASE_TEXT = { done: 'Done', current: 'Now', next: 'Next' };
const TRAIL_MS = 2000;

let open = null; // the overlay that is open, there is only one

/**
 * device: the current device (the overlay only works with a connected SerialDevice).
 * log(level, text): the studio console, the results are logged there too.
 */
export function openCalibrationPage({ device, log }) {
  if (open) return;
  open = new CalibrationPage(device, log);
}

class CalibrationPage {
  constructor(device, log) {
    this.device = device?.kind === 'serial' ? device : null;
    this.studioLog = log;
    this.offs = [];
    this.targets = [null, null];
    this.trails = [[], []];
    this.stepEls = {};
    this.stepStarted = 0;
    this.calibration = this.device ? new Calibration(this.device) : null;
    this.build();
    if (this.calibration) this.wire();
    this.updateControls();
    this.renderPhases();

    // the editor below is blocked while the overlay is open
    this.blocked = [document.querySelector('#workspace'), document.querySelector('.topbar')].filter(Boolean);
    this.wasInert = this.blocked.map((el) => el.inert);
    for (const el of this.blocked) el.inert = true;
    this.onKey = (e) => this.handleKey(e);
    window.addEventListener('keydown', this.onKey, true);

    document.body.append(this.root);
    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(this.viewWrap);
    this.btnRun.focus();
  }

  // ---- layout -------------------------------------------------------------

  build() {
    const num = (value, min, max, step, label) =>
      h('input', { type: 'number', value, min, max, step, class: 'cal-num', 'aria-label': label });
    this.inputs = {
      me: h('input', { type: 'checkbox', checked: true }),
      it: h('input', { type: 'checkbox', checked: true }),
      count: num(5, 1, 20, 1, 'Targets per handle'),
      duration: num(1.5, 0.5, 5, 0.1, 'Time per move in seconds'),
      deviceLog: h('input', { type: 'checkbox', checked: true }),
    };
    this.btnRun = h('button', { class: 'btn btn-primary', onclick: () => this.runAll() }, '▶ Run calibration');
    this.btnSkip = h('button', { class: 'btn btn-secondary', onclick: () => this.calibration?.skip(), title: 'Cancel this step and go on with the next one' }, 'Skip step');
    this.btnStop = h('button', { class: 'btn btn-stop', onclick: () => this.calibration?.stop(), title: 'Stop the calibration and release the motors' }, '■ Stop');
    this.btnClose = h('button', { class: 'btn btn-secondary', onclick: () => this.requestClose(), title: 'Back to the editor' }, 'Close ', h('kbd', {}, 'Esc'));
    this.status = h('span', { class: 'pill' });
    this.hint = h('p', { class: 'cal-hint' });

    this.stepList = h('ol', { class: 'cal-steps' }, ...CALIBRATION_STEPS.map((s, i) => this.buildStep(s, i)));

    this.canvas = h('canvas', { class: 'cal-view', 'aria-label': 'Handle positions and move targets' });
    this.readout = h('div', { class: 'cal-readout' });
    // the play field shift from Set home, with a way back
    this.fieldInfo = h('div', { class: 'cal-field-info' });
    this.viewWrap = h('div', { class: 'cal-view-wrap' }, this.canvas,
      h('div', { class: 'cal-legend' },
        h('span', { class: 'cal-dot cal-me' }), 'Me', h('span', { class: 'cal-dot cal-it' }), 'It',
        h('span', { class: 'cal-cross' }, '✕'), 'target', h('span', { class: 'cal-ring' }), 'middle'),
      this.readout, this.fieldInfo);
    this.renderFieldInfo();
    this.logList = h('ol', { class: 'cal-log', 'aria-live': 'polite' });

    this.root = h('div', { class: 'cal-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Calibration' },
      h('header', { class: 'run-bar cal-bar' },
        h('span', { class: 'logo', 'aria-hidden': 'true' }),
        h('strong', { class: 'run-title' }, 'Calibration'),
        h('div', { class: 'cal-settings' },
          h('span', { class: 'cal-setting', role: 'group', 'aria-label': 'Handles' },
            h('label', {}, this.inputs.me, ' Me'),
            h('label', {}, this.inputs.it, ' It')),
          h('label', { class: 'cal-setting' }, 'Targets', this.inputs.count),
          h('label', { class: 'cal-setting' }, 'Time per move (s)', this.inputs.duration)),
        h('div', { class: 'spacer' }),
        this.status, this.btnRun, this.btnSkip, this.btnStop, this.btnClose),
      h('div', { class: 'cal-main' },
        this.viewWrap,
        h('aside', { class: 'cal-side' },
          this.hint,
          this.stepList,
          h('details', { class: 'cal-log-box', open: true },
            h('summary', {}, 'Log',
              h('span', { class: 'spacer' }),
              h('label', { class: 'small muted', onclick: (e) => e.stopPropagation() }, this.inputs.deviceLog, ' Device messages'),
              h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => { e.preventDefault(); this.copyLog(); } }, 'Copy'),
              h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => { e.preventDefault(); this.logList.replaceChildren(); } }, 'Clear')),
            this.logList))));

    for (const input of [this.inputs.me, this.inputs.it]) input.addEventListener('change', () => this.updateControls());
  }

  buildStep(step, i) {
    const badge = h('span', { class: 'cal-badge' });
    const summary = h('p', { class: 'cal-summary' });
    const timer = h('span', { class: 'cal-timer' });
    const run = step.available === false ? null
      : h('button', { class: 'btn btn-secondary btn-sm', onclick: () => this.runStep(step.id), title: 'Run only this step' }, 'Run');
    const heading = h('div', { class: 'cal-phase' });
    const li = h('li', { class: 'cal-step' },
      heading,
      h('div', { class: 'cal-card' },
        h('div', { class: 'cal-step-head' },
          h('span', { class: 'cal-step-num' }, String(i + 1)),
          h('strong', {}, step.title),
          badge, timer, h('span', { class: 'spacer' }), run),
        h('p', { class: 'cal-step-text' }, step.text),
        summary,
        step.id === 'contact' ? this.buildContactManual() : null));
    this.stepEls[step.id] = { li, badge, summary, timer, run, heading };
    this.setStep(step.id, step.available === false ? 'unavailable' : 'idle', '');
    return li;
  }

  /** Contact parameters by hand (CONTACT_PARAMETERS 0xAC), for trying values while debugging. */
  buildContactManual() {
    const field = (label, title, { placeholder = 'config', max } = {}) => {
      const input = h('input', { type: 'number', step: 'any', min: 0, max, placeholder, class: 'cal-num', title });
      return { input, el: h('label', { class: 'cal-field' }, h('span', { class: 'field-label' }, label), input) };
    };
    const rows = [0, 1].map((index) => {
      const stiffness = field('Stiffness', 'Force per mm in the wall or away from the frozen position');
      const damping = field('Damping', 'Force per mm/s of handle velocity');
      const maxAdded = field('Max added', 'Max added damping: force per mm/s the passivity controller may add at most, 0 switches it off');
      const impact = field('Impact', 'Impact gain: force per mm/s of impact speed of a short push out of the wall when the handle hits it, 0 switches it off (default). Empty: unchanged', { placeholder: 'keep' });
      const slip = field('Slip', 'Spring release: share of the spring force kept when the handle bounces back out of a wall or the freeze, 1 switches it off. Empty: unchanged', { placeholder: 'keep', max: 1 });
      const values = () => ({
        stiffness: parseValue(stiffness.input.value),
        damping: parseValue(damping.input.value),
        maxAddedDamping: parseValue(maxAdded.input.value),
        impactGain: parseOptional(impact.input.value),
        springRelease: parseOptional(slip.input.value),
      });
      const apply = h('button', { class: 'btn btn-secondary btn-sm', onclick: () => this.applyContact(index, values()) }, 'Apply');
      const reset = h('button', {
        class: 'btn btn-ghost btn-sm',
        title: 'Back to the hardware config and the defaults (no impact push, slip 0.4), not to the calibrated values',
        onclick: () => {
          for (const f of [stiffness, damping, maxAdded, impact, slip]) f.input.value = '';
          // impact: 0 is the default (a negative value would set 0.002); slip: negative is the default 0.4
          this.applyContact(index, { stiffness: -1, damping: -1, maxAddedDamping: -1, impactGain: 0, springRelease: -1 });
        },
      }, 'Config');
      return { buttons: [apply, reset], el: h('div', { class: 'cal-manual-row' },
        h('span', { class: 'cal-manual-name' }, HANDLE_NAMES[index]), stiffness.el, damping.el, maxAdded.el, impact.el, slip.el, apply, reset) };
    });
    this.manualRows = rows;
    return h('details', { class: 'cal-manual' },
      h('summary', {}, 'Set contact by hand'),
      h('p', { class: 'small muted' }, 'Used until the device restarts, not saved. Overrides the calibrated values. An empty stiffness, damping or max added goes back to the hardware config, not to the calibrated value; an empty impact or slip stays as it is.'),
      ...rows.map((r) => r.el));
  }

  // ---- wiring -------------------------------------------------------------

  wire() {
    const c = this.calibration;
    const d = this.device;
    this.offs.push(
      c.on('step', (e) => this.onStep(e)),
      c.on('log', (e) => this.addLog(e.level, e.text)),
      c.on('target', ({ index, pos }) => {
        this.targets[index] = pos;
        this.drawSoon();
      }),
      c.on('state', () => {
        this.updateControls();
        this.renderPhases();
      }),
      d.on('position', (hs) => this.onPosition(hs)),
      d.on('status', () => this.updateControls()),
      c.on('prompt', (p) => this.onPrompt(p)),
      d.on('fieldOffset', () => {
        this.trails = [[], []]; // the positions jump with the field
        this.renderFieldInfo();
        this.drawSoon();
      }),
      d.on('log', (e) => {
        if (e.level === 'device' && this.inputs.deviceLog.checked) this.addLog('device', e.text);
      }),
    );
    this.timerId = setInterval(() => this.tick(), 500);
  }

  onPosition(hs) {
    const now = performance.now();
    hs.forEach((p, i) => {
      const trail = this.trails[i];
      if (!trail || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      trail.push({ x: p.x, y: p.y, t: now });
      while (trail.length && now - trail[0].t > TRAIL_MS) trail.shift();
    });
    this.drawSoon();
  }

  /** Shows the pop-up of the running step (Set home waits for the user to move the handles), or hides it (p null). */
  onPrompt(p) {
    this.modal?.remove();
    this.modal = null;
    if (!p) return;
    const titleId = 'cal-modal-title';
    const buttons = p.actions.map((a) => h('button', {
      class: `btn ${a.primary ? 'btn-primary' : 'btn-ghost'}`,
      onclick: () => this.calibration.respond(a.id),
    }, a.label));
    this.modal = h('div', { class: 'cal-modal-backdrop' },
      h('div', { class: 'cal-modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
        h('h2', { id: titleId }, p.title),
        p.text ? h('p', { class: 'cal-modal-text' }, p.text) : null,
        p.steps?.length ? h('ol', { class: 'cal-modal-steps' }, ...p.steps.map((t) => h('li', {}, t))) : null,
        h('div', { class: 'cal-modal-actions' }, ...buttons.slice(1), buttons[0])));
    this.root.append(this.modal);
    buttons[0]?.focus();
  }

  onStep({ id, status, summary }) {
    // setting the home changes the encoder zeros: the position jumps, the old trails would draw a line across
    if (id === 'sethome' && status === 'passed') this.trails = [[], []];
    this.setStep(id, status, summary);
    if (status === 'running') this.stepStarted = performance.now();
    this.renderPhases();
    const step = CALIBRATION_STEPS.find((s) => s.id === id);
    if (status !== 'running' && status !== 'idle' && summary) {
      const level = status === 'failed' ? 'error' : status === 'warning' ? 'warn' : 'info';
      this.studioLog?.(level, `Calibration – ${step.title}: ${summary}`);
    }
  }

  setStep(id, status, summary) {
    const el = this.stepEls[id];
    el.li.dataset.status = status;
    el.badge.textContent = STATUS_TEXT[status] ?? status;
    el.summary.textContent = summary ?? '';
    el.summary.hidden = !summary;
    if (status !== 'running') el.timer.textContent = '';
  }

  /**
   * Done, now and next: while a step runs, the steps before it are done and the ones after it are next. Without a
   * run, the steps that have a result are done. A heading marks the first step of each group.
   */
  renderPhases() {
    const current = this.calibration?.stepId ?? null;
    const at = CALIBRATION_STEPS.findIndex((s) => s.id === current);
    let previous = null;
    CALIBRATION_STEPS.forEach((s, i) => {
      const el = this.stepEls[s.id];
      const status = el.li.dataset.status;
      let phase;
      if (at >= 0) phase = i < at ? 'done' : i === at ? 'current' : 'next';
      else phase = status === 'idle' || status === 'unavailable' ? 'next' : 'done';
      el.li.dataset.phase = phase;
      el.heading.textContent = phase !== previous ? PHASE_TEXT[phase] : '';
      el.heading.hidden = phase === previous;
      previous = phase;
    });
    if (at >= 0) this.stepEls[current].li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  tick() {
    const id = this.calibration?.stepId;
    if (!id) return;
    const s = Math.round((performance.now() - this.stepStarted) / 1000);
    this.stepEls[id].timer.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  get connected() {
    return !!this.device?.connected;
  }

  get selectedHandles() {
    return [this.inputs.me.checked && 0, this.inputs.it.checked && 1].filter((v) => v !== false);
  }

  updateControls() {
    const running = !!this.calibration?.running;
    const connected = this.connected;
    const ready = connected && !running && this.selectedHandles.length > 0;
    this.status.dataset.state = connected ? 'connected' : 'waiting';
    this.status.textContent = connected ? 'DualPanto connected' : 'Not connected';
    this.hint.textContent = !connected
      ? 'Connect a DualPanto first (Connect device). The calibration doesn\'t run in the emulator.'
      : running
        ? (this.calibration.stepId === 'sethome'
          ? 'Set home: move both handles into the gap at the front, then press Continue in the pop-up.'
          : 'Running … don\'t hold the handles and keep the workspace clear. Stop releases the motors.')
        : 'The run starts with setting the home, you hold the handles in the gap for it. After that let go and keep the workspace clear. Set home and the move test stop the run when they fail. Each step can also run on its own.';
    this.btnRun.hidden = running;
    this.btnRun.disabled = !ready;
    this.btnSkip.hidden = !running;
    this.btnStop.hidden = !running;
    for (const input of Object.values(this.inputs)) {
      if (input !== this.inputs.deviceLog) input.disabled = running;
    }
    for (const { run } of Object.values(this.stepEls)) if (run) run.disabled = !ready;
    for (const row of this.manualRows ?? []) {
      for (const b of row.buttons) b.disabled = !connected || running || !this.device.canTuneMotors;
    }
  }

  // ---- actions ------------------------------------------------------------

  /** Copies the settings into the calibration; false if no handle is selected. */
  configure() {
    const c = this.calibration;
    const handles = this.selectedHandles;
    if (!c || !handles.length) return false;
    c.handles = handles;
    c.moveCount = clamp(Math.round(Number(this.inputs.count.value) || 5), 1, 20);
    c.moveDuration = clamp(Number(this.inputs.duration.value) || 1.5, 0.5, 5);
    this.inputs.count.value = c.moveCount;
    this.inputs.duration.value = c.moveDuration;
    return true;
  }

  runAll() {
    if (!this.connected || !this.configure()) return;
    // a full run starts from scratch
    for (const s of CALIBRATION_STEPS) if (s.available !== false) this.setStep(s.id, 'idle', '');
    this.renderPhases();
    this.calibration.runAll();
  }

  runStep(id) {
    if (!this.connected || !this.configure()) return;
    this.calibration.runStep(id);
  }

  applyContact(index, values) {
    if (!this.connected || this.calibration?.running) return;
    this.device.setContactParameters(index, values);
    const text = (v) => (v < 0 ? 'config' : String(v));
    const optional = (label, v, def) => (v === undefined ? '' : `, ${label} ${v < 0 ? def : v}`);
    this.addLog('info', `${HANDLE_NAMES[index]}: contact set to stiffness ${text(values.stiffness)}, damping ${text(values.damping)}, max added damping ${text(values.maxAddedDamping)}${optional('impact gain', values.impactGain, 'default')}${optional('slip', values.springRelease, 'default (0.4)')} (until restart).`);
  }

  /** Esc closes; every other key stays in the overlay, the editor's shortcuts don't see it. */
  handleKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.requestClose();
      return;
    }
    e.stopImmediatePropagation();
  }

  requestClose() {
    if (this.calibration?.running) {
      if (!window.confirm('Stop the calibration and close?')) return;
      this.calibration.stop();
    }
    this.close();
  }

  close() {
    for (const off of this.offs) off();
    this.offs = [];
    clearInterval(this.timerId);
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    window.removeEventListener('keydown', this.onKey, true);
    this.blocked.forEach((el, i) => (el.inert = this.wasInert[i]));
    this.calibration?.dispose();
    this.root.remove();
    open = null;
  }

  // ---- log ----------------------------------------------------------------

  addLog(level, text) {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const atBottom = this.logList.scrollHeight - this.logList.scrollTop - this.logList.clientHeight < 30;
    this.logList.append(h('li', { class: `cal-log-${level}` }, h('span', { class: 'cal-log-time' }, time), text));
    while (this.logList.children.length > 500) this.logList.firstChild.remove();
    if (atBottom) this.logList.scrollTop = this.logList.scrollHeight;
  }

  async copyLog() {
    const text = [...this.logList.children].map((li) => `${li.firstChild.textContent} ${li.lastChild.textContent}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      this.addLog('info', 'Log copied.');
    } catch {
      this.addLog('warn', 'Couldn\'t copy the log.');
    }
  }

  // ---- live view --------------------------------------------------------------

  drawSoon() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  draw() {
    const canvas = this.canvas;
    const wrap = this.viewWrap;
    const { width, height } = this.device?.bounds ?? { width: 360, height: 210 };
    const pad = 24;
    const availW = Math.max(50, wrap.clientWidth - 2 * pad);
    const availH = Math.max(50, wrap.clientHeight - 2 * pad - 30); // room for the legend
    const scale = Math.min(availW / width, availH / height); // css px per mm
    const cssW = Math.round(width * scale);
    const cssH = Math.round(height * scale);
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
    const ctx = canvas.getContext('2d');
    const s = scale * dpr;
    const px = 1 / scale; // one css pixel in mm
    const css = getComputedStyle(this.root);
    const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    const colors = [color('--c-me', '#e8710a'), color('--c-it', '#7b4fd0')];
    const muted = color('--fg-muted', '#6c6a66');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = color('--stage-area', '#fff');
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(s, 0, 0, s, 0, 0);

    // grid every 10 mm
    ctx.strokeStyle = color('--stage-grid', 'rgba(0,0,0,.055)');
    ctx.lineWidth = px;
    ctx.beginPath();
    for (let x = 10; x < width; x += 10) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
    for (let y = 10; y < height; y += 10) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
    ctx.stroke();

    // working areas
    const areas = this.device?.profile?.areas;
    for (const [index, key] of [[0, 'me'], [1, 'it']]) {
      const pts = areas?.[key];
      if (!pts) continue;
      ctx.beginPath();
      pts.forEach((p, k) => (k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      ctx.globalAlpha = 0.07;
      ctx.fillStyle = colors[index];
      ctx.fill();
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = colors[index];
      ctx.lineWidth = 1.5 * px;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // the middle used by the contact step and the PID tuning (100 mm in front of the motors)
    if (this.device) {
      const c = this.device.fromDevice(0, -100);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([3 * px, 3 * px]);
      ctx.beginPath();
      ctx.arc(c.x, c.y, 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const pos = this.device?.lastPosition;
    for (const index of [0, 1]) {
      // trail of the last 2 s, fading out
      const trail = this.trails[index];
      const now = performance.now();
      ctx.strokeStyle = colors[index];
      ctx.lineWidth = 2 * px;
      for (let k = 1; k < trail.length; k++) {
        ctx.globalAlpha = Math.max(0, 1 - (now - trail[k].t) / TRAIL_MS) * 0.6;
        ctx.beginPath();
        ctx.moveTo(trail[k - 1].x, trail[k - 1].y);
        ctx.lineTo(trail[k].x, trail[k].y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // target, with a line from the handle to it
      const t = this.targets[index];
      const p = pos?.[index];
      const valid = p && Number.isFinite(p.x) && Number.isFinite(p.y);
      if (t) {
        if (valid) {
          ctx.setLineDash([4 * px, 4 * px]);
          ctx.globalAlpha = 0.5;
          ctx.lineWidth = 1.5 * px;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
        const r = 4;
        ctx.lineWidth = 2.5 * px;
        ctx.beginPath();
        ctx.moveTo(t.x - r, t.y - r);
        ctx.lineTo(t.x + r, t.y + r);
        ctx.moveTo(t.x + r, t.y - r);
        ctx.lineTo(t.x - r, t.y + r);
        ctx.stroke();
      }

      // handle
      if (valid) {
        ctx.fillStyle = colors[index];
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = `600 ${12 * px}px system-ui, sans-serif`;
        ctx.fillText(HANDLE_NAMES[index], p.x + 6, p.y - 6);
      }
    }

    // device coordinates, as in the firmware logs
    this.readout.replaceChildren(...[0, 1].map((index) => {
      const p = pos?.[index];
      const d = p && Number.isFinite(p.x) ? this.device.toDevice(p) : null;
      return h('span', { class: `cal-readout-${index ? 'it' : 'me'}` },
        `${HANDLE_NAMES[index]} ${d ? `x ${d.x.toFixed(1)}  y ${d.y.toFixed(1)}` : '–'}`);
    }), h('span', { class: 'muted' }, 'mm, device coordinates'));
  }

  renderFieldInfo() {
    const o = this.device.fieldOffset ?? { x: 0, y: 0 };
    this.fieldInfo.hidden = !this.device.profile?.home;
    this.fieldInfo.replaceChildren(h('span', {}, this.device.homePosition
      ? `Play field lined up with the home the device reported (${o.x.toFixed(1)}, ${o.y.toFixed(1)} mm)`
      : 'Play field not shifted, the device didn\'t report its home'));
  }
}

/** An optional value: empty or invalid leaves it unchanged (undefined). */
function parseOptional(text) {
  const v = Number(text);
  return text.trim() === '' || !Number.isFinite(v) || v < 0 ? undefined : v;
}

function parseValue(text) {
  const v = Number(text);
  return text.trim() === '' || !Number.isFinite(v) || v < 0 ? -1 : v;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}
