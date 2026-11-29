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
          return { drawImage() {} };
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
      if (selector === '#ss-3d-freeze-backdrop') return elementsById.get('ss-3d-freeze-backdrop') || null;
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

  // 1. Verify CSS: canvas pointer-events allowed during active run, blur(4px), 220px shield
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.match(css, /html\.ss-run-active\s+canvas:not\(#ss-3d-freeze-backdrop\)\s*\{[^}]*pointer-events:\s*auto\s*!important;/s);
  assert.match(css, /#ss-casino-curtain\s*\{[^}]*backdrop-filter:\s*blur\(4px\)\s*!important;/s);
  assert.match(css, /#ss-3d-freeze-backdrop\s*\{[^}]*filter:\s*blur\(3px\)\s+brightness\(0\.82\);/s);
  assert.match(css, /#ss-right-stats-shield\s*\{[^}]*width:\s*220px;[^}]*height:\s*175px;/s);
  console.log('✓ slot-styles.css canvas single-click, #ss-3d-freeze-backdrop, blur(4px) & 220px shield verified');

  // 2. Boot page-hook.js + content-slot.js
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), env.sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  const trackLayer = env.dom.document.getElementById('ss-track-items-layer');

  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };

  // Two-phase menu/score recovery sends SaveMe dismiss (0.33, 0.27), PLAY clicks (0.57, 0.825/0.88), and brief 25ms Space unlock
  env.windowObj.PokiSDK.gameLoadingFinished();
  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(500);
  const clicks = env.dom.canvas.dispatched.filter((e) => e.type === 'click');
  assert.ok(clicks.some((c) => c.clientX === 1000 * 0.57 && c.clientY === 600 * 0.825));
  assert.ok(clicks.some((c) => c.clientX === 1000 * 0.57 && c.clientY === 600 * 0.88));
  assert.equal(env.windowObj.__ssBlockUnitySpace, true, '__ssBlockUnitySpace must re-lock to true after 25ms');

  // Start run -> motionActive = true -> items visible and growing
  env.dom.document.getElementById('ss-bet-start-btn').click();
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(controller.isMotionPaused(), false);
  assert.equal(trackLayer.style.display, 'block');

  env.timers.advanceBy(1000);
  const multBeforePause = controller.getCurrentMultiplier();
  assert.ok(multBeforePause > 1.0);

  // Simulate UNITY_PAUSED_OR_MODAL (e.g. frozen canvas / popup) -> track layer hides & multiplier freezes!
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

  assert.equal(controller.isMotionPaused(), true, 'Multiplier & items must pause when canvas freezes');
  assert.equal(trackLayer.style.display, 'none', 'Items must be hidden immediately when Unity pauses');

  env.timers.advanceBy(2000);
  assert.equal(controller.getCurrentMultiplier(), multBeforePause, 'Multiplier must NOT grow while Unity is paused');

  // Resume motion (different road strip) -> items & multiplier resume!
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
  assert.equal(trackLayer.style.display, 'block');
  console.log('✓ Motion-locked pause/resume (0 multiplier drift & instant hide on pause) verified');

  // 3. Verify 64x64 Radar Auto-Bot (arrows only, zero Space, 1.2s crash restart via PLAY click)
  const autoPlayBtn = env.dom.document.getElementById('ss-auto-play-btn');
  autoPlayBtn.click();
  assert.equal(controller.getPlayerLane(), 1);

  // Obstructed center lane (y = 32..42, x = 29..34) + gold coins on right lane (x = 38..42, y = 25..29)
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

  // Crash -> 0ms freeze backdrop masks SaveMe -> 1.2s auto-restart enters WAITING_FOR_UNITY_START pipeline
  const freezeBackdrop = env.dom.document.getElementById('ss-3d-freeze-backdrop');
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(freezeBackdrop.style.display, 'block', 'Freeze backdrop must activate immediately on crash');

  // Simulate Score sheet still visible when auto-restart fires at 1.2s
  const whiteSheetBuf = new Uint8Array(movingBuf);
  for (let y = 14; y <= 50; y++) {
    for (let x = 20; x <= 44; x++) {
      const idx = (y * 64 + x) * 4;
      whiteSheetBuf[idx] = 248;
      whiteSheetBuf[idx + 1] = 248;
      whiteSheetBuf[idx + 2] = 248;
    }
  }
  env.windowObj.__subwaySlotCheckMotionAndModals(whiteSheetBuf);

  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(1200);
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.ok(env.dom.canvas.dispatched.some((e) => e.type === 'click' && e.clientX === 1000 * 0.57 && e.clientY === 600 * 0.825));

  // Even if PokiSDK.gameplayStart fires early, freeze backdrop stays up while Score sheet is still in center
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(freezeBackdrop.style.display, 'block');
  assert.equal(controller.getState(), 'STARTING_RUN');

  // Once center radar sees open 3D rails without white Score sheet -> UNITY_CENTER_CLEAR reveals run!
  const clearRunBuf = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < clearRunBuf.length; i += 4) {
    clearRunBuf[i] = 155;
    clearRunBuf[i + 1] = 120;
    clearRunBuf[i + 2] = 85;
    clearRunBuf[i + 3] = 255;
  }
  env.windowObj.__subwaySlotCheckMotionAndModals(clearRunBuf);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(freezeBackdrop.style.display, 'none');

  autoPlayBtn.click();
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ 64x64 Radar Auto-Bot, freeze-backdrop Score shield & two-phase 450ms restart verified');
  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
