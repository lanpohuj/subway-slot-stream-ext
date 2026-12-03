'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const CSS_PATH = path.join(EXT_DIR, 'slot-styles.css');
const PAGE_HOOK_PATH = path.join(EXT_DIR, 'page-hook.js');
const CONTENT_SLOT_PATH = path.join(EXT_DIR, 'content-slot.js');

function createTimerScheduler() {
  let now = 10000;
  let nextId = 1;
  const tasks = new Map();

  function fakeSetTimeout(fn, delay = 0, ...args) {
    const id = nextId++;
    tasks.set(id, { id, fn, args, interval: null, runAt: now + (Number(delay) || 0) });
    return id;
  }

  function fakeClearTimeout(id) {
    tasks.delete(id);
  }

  function fakeSetInterval(fn, delay = 0, ...args) {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1);
    tasks.set(id, { id, fn, args, interval: step, runAt: now + step });
    return id;
  }

  function fakeClearInterval(id) {
    tasks.delete(id);
  }

  function advanceBy(ms) {
    const targetTime = now + ms;
    while (true) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (task.runAt <= targetTime) {
          if (!earliest || task.runAt < earliest.runAt || (task.runAt === earliest.runAt && task.id < earliest.id)) {
            earliest = task;
          }
        }
      }
      if (!earliest) break;
      tasks.delete(earliest.id);
      now = earliest.runAt;
      if (earliest.interval !== null) {
        tasks.set(earliest.id, { ...earliest, runAt: now + earliest.interval });
      }
      earliest.fn(...earliest.args);
    }
    now = targetTime;
  }

  return {
    fakeSetTimeout,
    fakeClearTimeout,
    fakeSetInterval,
    fakeClearInterval,
    advanceBy,
    advanceClockOnly(ms) {
      now += ms;
    },
    getNow: () => now
  };
}

class MockEventTarget {
  constructor() {
    this._listeners = new Map();
    this.dispatched = [];
  }
  addEventListener(type, fn, opts) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    this._listeners.get(type).push({ fn, capture });
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.fn === fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(event) {
    this.dispatched.push(event);
    const list = this._listeners.get(event.type) || [];
    const ordered = [...list.filter((l) => l.capture), ...list.filter((l) => !l.capture)];
    let stopped = false;
    event.stopPropagation = () => {};
    event.stopImmediatePropagation = () => {
      stopped = true;
    };
    for (const item of ordered) {
      if (stopped) break;
      item.fn.call(this, event);
    }
    return true;
  }
}

function createDomMock() {
  const elementsById = new Map();

  function createElement(tagName) {
    const children = [];
    const attrs = new Map();
    const style = {};
    let _id = '';

    const el = Object.assign(new MockEventTarget(), {
      tagName: tagName.toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      value: '',
      checked: false,
      disabled: false,
      parentNode: null,
      children,
      style,
      setAttribute(name, val) {
        attrs.set(name, String(val));
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== el && Array.isArray(child.parentNode.children)) {
          const prevIdx = child.parentNode.children.indexOf(child);
          if (prevIdx !== -1) child.parentNode.children.splice(prevIdx, 1);
        }
        child.parentNode = el;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx !== -1) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      getContext(type) {
        if (type === '2d') {
          return {
            clearRect() {},
            save() {},
            restore() {},
            beginPath() {},
            arc() {},
            ellipse() {},
            fillRect() {},
            strokeRect() {},
            fill() {},
            stroke() {},
            fillText() {},
            strokeText() {},
            translate() {},
            rotate() {},
            scale() {},
            setTransform() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            setLineDash() {},
            createRadialGradient() {
              return { addColorStop() {} };
            },
            createLinearGradient() {
              return { addColorStop() {} };
            },
            drawImage() {}
          };
        }
        return null;
      },
      click() {
        this.dispatchEvent({ type: 'click', target: this });
      }
    });
    Object.defineProperty(el, 'id', {
      enumerable: true,
      configurable: true,
      get() {
        return _id;
      },
      set(val) {
        _id = String(val);
        elementsById.set(_id, el);
      }
    });
    return el;
  }

  const classSet = new Set();
  const classList = {
    add(...tokens) {
      for (const t of tokens) classSet.add(t);
    },
    remove(...tokens) {
      for (const t of tokens) classSet.delete(t);
    },
    contains(token) {
      return classSet.has(token);
    }
  };

  const documentElement = Object.assign(createElement('html'), { classList });
  const body = createElement('body');
  documentElement.appendChild(body);

  const canvas = Object.assign(createElement('canvas'), {
    width: 1000,
    height: 600,
    focus() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1000, height: 600 };
    }
  });
  body.appendChild(canvas);

  const document = Object.assign(new MockEventTarget(), {
    documentElement,
    body,
    createElement,
    createElementNS(_ns, tagName) {
      return createElement(tagName);
    },
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelector(selector) {
      if (selector.includes('canvas')) return canvas;
      return null;
    }
  });

  return { document, documentElement, body, canvas, classList };
}

function createCombinedSandbox() {
  const timers = createTimerScheduler();
  const dom = createDomMock();
  const postedMessages = [];
  const storageStore = {};

  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key || '';
      this.code = init.code || '';
      this.keyCode = init.keyCode ?? 0;
      this.which = init.which ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class MockMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  }

  class MockAudioContext {
    constructor() {
      this.state = 'running';
    }
    suspend() {
      this.state = 'suspended';
      return Promise.resolve();
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
    createGain() {
      return { gain: { value: 0.85 } };
    }
  }

  const windowObj = Object.assign(new MockEventTarget(), {
    document: dom.document,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    postMessage(data, targetOrigin) {
      postedMessages.push({ data, targetOrigin, at: timers.getNow() });
      windowObj.dispatchEvent({
        type: 'message',
        data,
        origin: '*',
        source: windowObj
      });
    }
  });

  const chromeMock = {
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          for (const k of keys) {
            if (k in storageStore) out[k] = storageStore[k];
          }
          cb(out);
        },
        set(obj, cb) {
          Object.assign(storageStore, obj);
          if (cb) cb();
        }
      }
    }
  };

  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [timers.getNow()]));
    }
    static now() {
      return timers.getNow();
    }
  };

  const sandbox = {
    window: windowObj,
    document: dom.document,
    chrome: chromeMock,
    EventTarget: MockEventTarget,
    KeyboardEvent: MockKeyboardEvent,
    PointerEvent: MockMouseEvent,
    MouseEvent: MockMouseEvent,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    Uint8Array,
    Math,
    Object,
    Proxy,
    Reflect,
    Promise,
    Date: FakeDate,
    Symbol,
    Set,
    Map,
    WeakMap,
    Number,
    String,
    Boolean,
    Array,
    setTimeout: timers.fakeSetTimeout,
    clearTimeout: timers.fakeClearTimeout,
    setInterval: timers.fakeSetInterval,
    clearInterval: timers.fakeClearInterval,
    console
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;

  return { sandbox, windowObj, dom, timers, postedMessages };
}

function runTests() {
  console.log('Running Step 2 tests...');

  // 1. Verify CSS: zero #ss-3d-freeze-backdrop, clean running canvas, #ss-ingame-2d-overlay, backdrop-filter strictly when ended/idle
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.equal(/ss-3d-freeze-backdrop|ss-freeze-active|ss-track-items-layer/.test(css), false, 'CSS must not contain freeze backdrop or HTML track divs');
  assert.match(css, /#ss-ingame-2d-overlay\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*pointer-events:\s*none;[^}]*z-index:\s*99985;/s);
  assert.match(css, /html\.ss-run-active\s+canvas\s*\{[^}]*pointer-events:\s*auto\s*!important;/s);
  assert.match(css, /#ss-casino-curtain\s*\{[^}]*background:\s*radial-gradient\(circle,\s*rgba\(15,\s*23,\s*42,\s*0\.96\)[^}]*rgba\(9,\s*13,\s*22,\s*0\.98\)[^}]*\)\s*!important;[^}]*backdrop-filter:\s*blur\(22px\)\s*!important;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /html\.ss-run-active:not\(\.ss-mask-menus\)\s+#ss-casino-curtain[^\{]*\{[^}]*display:\s*none\s*!important;[^}]*opacity:\s*0\s*!important;[^}]*backdrop-filter:\s*none\s*!important;/s);
  assert.match(css, /#ss-right-stats-shield\s*\{[^}]*width:\s*220px;[^}]*height:\s*175px;/s);
  console.log('✓ slot-styles.css live canvas, #ss-ingame-2d-overlay, 0ms RUNNING disable & dense blur(22px) curtain verified');

  // 2. Boot page-hook.js + content-slot.js
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), env.sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  const overlayCanvas = env.dom.document.getElementById('ss-ingame-2d-overlay');
  const curtainEl = env.dom.document.getElementById('ss-casino-curtain');
  assert.ok(overlayCanvas, '#ss-ingame-2d-overlay canvas must exist');
  assert.equal(env.dom.document.getElementById('ss-track-items-layer'), null, 'Old HTML track layer must be removed');
  assert.equal(env.dom.document.getElementById('ss-3d-freeze-backdrop'), null);

  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };

  // On initial load, Unity does NOT run prematurely behind the curtain before bet
  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(controller.getStatus(), 'IDLE');
  assert.equal(curtainEl.style.display, 'flex');

  // Clicking bet enters STARTING_RUN (1.00x, 0 tokens) and waits strictly for Unity start!
  env.dom.canvas.dispatched.length = 0;
  env.dom.document.getElementById('ss-bet-start-btn').click();
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.equal(controller.getStatus(), 'STARTING');
  assert.equal(controller.getCurrentMultiplier(), 1.0);
  assert.equal(controller.getActiveTrackItems().length, 0);

  // Advancing 450ms while Unity has NOT moved must NOT fake RUNNING_UNMASKED or grow multiplier!
  env.timers.advanceBy(450);
  assert.equal(controller.getState(), 'STARTING_RUN', 'Must NEVER enter RUNNING_UNMASKED before Unity moves or fires gameplayStart');
  assert.equal(controller.getCurrentMultiplier(), 1.0, 'Multiplier must stay 1.00x while STARTING');
  assert.ok(
    env.dom.canvas.dispatched.filter((e) => e.type === 'click' && e.clientX === 1000 * 0.58 && e.clientY === 600 * 0.84).length >= 2,
    'Must retry PLAY (0.58, 0.84) + Space every 400ms until Unity actually starts'
  );

  // Strict SaveMe / Score curtain lock: even if PokiSDK.gameplayStart() fires while white sheet is visible, curtain stays locked until center clears!
  const whiteModalBuf = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      const inCenter = x >= 22 && x <= 41 && y >= 17 && y <= 44;
      whiteModalBuf[idx] = inCenter ? 225 : 150;
      whiteModalBuf[idx + 1] = inCenter ? 228 : 115;
      whiteModalBuf[idx + 2] = inCenter ? 230 : 85;
      whiteModalBuf[idx + 3] = 255;
    }
  }
  env.windowObj.__subwaySlotCheckCanvasMotion(whiteModalBuf, env.timers.getNow(), 64, 64);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'STARTING_RUN', 'Curtain must stay locked while center white modal blocks reveal');
  assert.equal(curtainEl.style.display, 'flex');

  const clearRoadBuf = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < clearRoadBuf.length; i += 4) {
    clearRoadBuf[i] = 150;
    clearRoadBuf[i + 1] = 115;
    clearRoadBuf[i + 2] = 85;
    clearRoadBuf[i + 3] = 255;
  }
  env.windowObj.__subwaySlotCheckCanvasMotion(clearRoadBuf, env.timers.getNow() + 60, 64, 64);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(controller.getStatus(), 'RUNNING');
  assert.equal(curtainEl.style.display, 'none', 'Curtain must be display:none immediately on clear RUNNING');
  assert.equal(controller.isMotionPaused(), false);
  assert.equal(overlayCanvas.style.display, 'block');
  assert.equal(env.windowObj.__ssBlockUnitySpace, true);

  // Realistic +0.02x/sec time rate -> after 1000ms before first rail arrival, multiplier is strictly 1.02x!
  env.timers.advanceBy(1000);
  const multBeforePause = controller.getCurrentMultiplier();
  assert.equal(multBeforePause, 1.02, `Expected exact +0.02x/s baseline (1.02x after 1s), got ${multBeforePause}`);

  // Simulate >300ms frozen canvas -> overlay hides & multiplier freezes!
  const frozenBuf = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < frozenBuf.length; i += 4) {
    frozenBuf[i] = 155;
    frozenBuf[i + 1] = 120;
    frozenBuf[i + 2] = 85;
    frozenBuf[i + 3] = 255;
  }
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);

  assert.equal(controller.isMotionPaused(), true, 'Multiplier & coin overlay must pause when canvas freezes >300ms');
  assert.equal(overlayCanvas.style.display, 'none', '2D overlay must hide immediately when Unity pauses');

  env.timers.advanceBy(2500);
  assert.equal(controller.getCurrentMultiplier(), multBeforePause, 'Multiplier must NOT grow while Unity is paused');

  // Resume motion -> overlay & multiplier resume!
  const movingBuf = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      movingBuf[idx] = y >= 40 && x % 2 === 0 ? 190 : 140;
      movingBuf[idx + 1] = 115;
      movingBuf[idx + 2] = 80;
      movingBuf[idx + 3] = 255;
    }
  }
  env.windowObj.__subwaySlotCheckMotionAndModals(movingBuf);
  assert.equal(controller.isMotionPaused(), false);
  assert.equal(overlayCanvas.style.display, 'block');
  console.log('✓ Motion-locked pause/resume (+0.02x/s rate, >300ms freeze -> 0 growth) verified');

  // 3. Verify Auto-Bot Survival Opening (600ms leave center lane + 400ms ArrowUp jump) + 64x64/96x54 Radar
  const autoPlayBtn = env.dom.document.getElementById('ss-auto-play-btn');
  autoPlayBtn.click();
  assert.equal(controller.getPlayerLane(), 1);

  // Opening timer at +600ms leaves dangerous center lane -> ArrowLeft/Right, then +400ms -> ArrowUp jump!
  env.postedMessages.length = 0;
  env.timers.advanceBy(600);
  assert.notEqual(controller.getPlayerLane(), 1, 'Bot MUST switch off center lane 600ms after run start');
  assert.ok(
    env.postedMessages.some((m) => m.data.action === 'TRIGGER_UNITY_KEY' && (m.data.code === 'ArrowLeft' || m.data.code === 'ArrowRight')),
    '600ms opening timer must dispatch ArrowLeft or ArrowRight'
  );

  env.postedMessages.length = 0;
  env.timers.advanceBy(400);
  assert.ok(
    env.postedMessages.some((m) => m.data.action === 'TRIGGER_UNITY_KEY' && m.data.code === 'ArrowUp'),
    '400ms after lane switch (1000ms total), bot MUST dispatch ArrowUp jump'
  );

  // Bring bot back to center, place train obstacle in center & gold coins on right lane (y=25..29, x=38..42)
  const curLane = controller.getPlayerLane();
  if (curLane === 0) env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  if (curLane === 2) env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });

  for (let y = 32; y <= 42; y++) {
    for (let x = 29; x <= 34; x++) {
      const idx = (y * 64 + x) * 4;
      movingBuf[idx] = 20;
      movingBuf[idx + 1] = 70;
      movingBuf[idx + 2] = 220;
    }
  }
  for (let y = 25; y <= 29; y++) {
    for (let x = 38; x <= 42; x++) {
      const idx = (y * 64 + x) * 4;
      movingBuf[idx] = 245;
      movingBuf[idx + 1] = 200;
      movingBuf[idx + 2] = 20;
    }
  }

  env.timers.advanceClockOnly(150);
  env.postedMessages.length = 0;
  env.windowObj.__subwaySlotCheckMotionAndModals(movingBuf);
  assert.equal(controller.getPlayerLane(), 2);
  assert.ok(
    env.postedMessages.some((m) => m.data.action === 'TRIGGER_UNITY_KEY' && m.data.code === 'ArrowRight')
  );

  // Crash -> CRASHED curtain -> 1.2s auto-restart enters STARTING_RUN -> >3% motion reveal -> 600ms bot opening repeats!
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(controller.getStatus(), 'CRASHED');
  assert.equal(curtainEl.style.display, 'flex');

  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(1200);
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.ok(env.dom.canvas.dispatched.some((e) => e.type === 'click' && e.clientX === 1000 * 0.58 && e.clientY === 600 * 0.84));

  const frameA = new Uint8Array(64 * 64 * 4);
  const frameB = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < frameA.length; i += 4) {
    frameA[i] = 155;
    frameA[i + 1] = 120;
    frameA[i + 2] = 85;
    frameA[i + 3] = 255;
    frameB[i] = 155;
    frameB[i + 1] = 120;
    frameB[i + 2] = 85;
    frameB[i + 3] = 255;
  }
  for (let y = 36; y <= 55; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      frameB[idx] = 205;
    }
  }
  env.windowObj.__subwaySlotCheckCanvasMotion(frameA);
  assert.equal(controller.getState(), 'STARTING_RUN');
  env.windowObj.__subwaySlotCheckCanvasMotion(frameB);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(curtainEl.style.display, 'none');

  // Verify 2nd run ALSO triggers 600ms side-dodge + 400ms jump cleanly after restart!
  env.postedMessages.length = 0;
  env.timers.advanceBy(600);
  assert.notEqual(controller.getPlayerLane(), 1, 'Restarted run must also evade center lane at 600ms');
  env.timers.advanceBy(400);
  assert.ok(env.postedMessages.some((m) => m.data.action === 'TRIGGER_UNITY_KEY' && m.data.code === 'ArrowUp'));

  // Verify Velocity Coasting Grace Period >= 300ms + pause preservation on resume
  assert.ok(controller.GRACE_PERIOD_MS >= 300, 'Grace Period must be >= 300ms (350ms)');
  const pausedToken = controller.lockCoinToken({ lane: 1 }, { kind: 'multiplier', value: 2.0, xNorm: 0.50, yNorm: 0.48 }, env.timers.getNow());
  controller.syncCoinsWithRadar([], env.timers.getNow() + 50); // begins coasting while missing
  assert.equal(pausedToken.coasting, true);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.windowObj.__subwaySlotCheckMotionAndModals(frozenBuf);
  env.timers.advanceBy(600);
  env.windowObj.__subwaySlotCheckMotionAndModals(movingBuf); // resume shifts missingSinceMs by pauseDelta!
  assert.equal(controller.getTrackedCoins().includes(pausedToken), true, 'Pause must preserve Velocity Coasting Grace Period without premature deletion');

  autoPlayBtn.click();
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ Opening survival bot (600ms dodge + 400ms jump across restarts), >3% motion reveal & pause coasting verified');
  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
