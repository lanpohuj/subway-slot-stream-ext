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

function createEventTargetMock() {
  const listeners = new Map();
  const dispatched = [];
  return {
    dispatched,
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      listeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.findIndex((item) => item.fn === fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      dispatched.push(event);
      const list = listeners.get(event.type) || [];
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
  };
}

function createDomMock() {
  const elementsById = new Map();

  function createElement(tagName) {
    const target = createEventTargetMock();
    const children = [];
    const attrs = new Map();
    const style = {};
    let _id = '';

    const el = Object.assign(target, {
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

  const documentTarget = createEventTargetMock();
  const document = Object.assign(documentTarget, {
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

  const audioTracking = { contexts: [], gainNodes: [] };

  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.suspendCalls = 0;
      this.resumeCalls = 0;
      audioTracking.contexts.push(this);
    }
    suspend() {
      this.state = 'suspended';
      this.suspendCalls += 1;
      return Promise.resolve();
    }
    resume() {
      this.state = 'running';
      this.resumeCalls += 1;
      return Promise.resolve();
    }
    createGain() {
      const node = { gain: { value: 0.85 } };
      audioTracking.gainNodes.push(node);
      return node;
    }
  }

  const windowTarget = createEventTargetMock();
  const windowObj = Object.assign(windowTarget, {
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
    KeyboardEvent: MockKeyboardEvent,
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

  return { sandbox, windowObj, dom, timers, postedMessages, audioTracking };
}

function runTests() {
  console.log('Running Step 2 tests...');

  // 1. Verify slot-styles.css rules (canvas pointer-events: none, 220px shield, run-only track layer)
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.match(css, /canvas\s*\{\s*pointer-events:\s*none\s*!important;\s*\}/, 'canvas pointer-events must be disabled');
  assert.match(
    css,
    /#ss-right-stats-shield\s*\{[^}]*top:\s*108px;[^}]*right:\s*12px;[^}]*width:\s*220px;[^}]*height:\s*175px;[^}]*z-index:\s*99998;/s,
    '#ss-right-stats-shield must be 220x175 at top: 108px; right: 12px'
  );
  assert.match(
    css,
    /html:not\(\.ss-run-active\)\s+#ss-track-items-layer,\s*html\.ss-mask-menus\s+#ss-track-items-layer\s*\{\s*display:\s*none\s*!important;\s*\}/s,
    '#ss-track-items-layer must be strictly hidden outside active runs'
  );
  assert.match(
    css,
    /html\.ss-mask-menus\s+#ss-casino-curtain\s*\{[^}]*opacity:\s*1\s*!important;[^}]*visibility:\s*visible\s*!important;[^}]*pointer-events:\s*auto\s*!important;[^}]*transition:\s*none\s*!important;/s
  );
  console.log('✓ slot-styles.css canvas pointer ban, 220px shield & run-only track layer verified');

  // 2. Boot page-hook.js + content-slot.js in sandbox
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);

  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), env.sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  assert.ok(controller);
  assert.equal(controller.getState(), 'IDLE_MASKED');

  const trackLayer = env.dom.document.getElementById('ss-track-items-layer');
  assert.equal(trackLayer.style.display, 'none', 'Track layer starts hidden');

  const shieldEl = env.dom.document.getElementById('ss-right-stats-shield');
  assert.ok(shieldEl && shieldEl.children[0].textContent === 'ТОП ИКСЫ СЕССИИ');

  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };
  const unityAudioCtx = new env.windowObj.AudioContext();
  const unityMasterGain = unityAudioCtx.createGain();
  assert.equal(unityMasterGain.gain.value, 0.85);

  // 700ms Space-only menu retry (ZERO mouse clicks on canvas)
  env.windowObj.PokiSDK.gameLoadingFinished();
  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(700);
  assert.equal(env.dom.canvas.dispatched.filter((e) => e.type === 'click').length, 0, 'Must NOT dispatch mouse clicks to canvas');
  assert.ok(env.dom.canvas.dispatched.some((e) => e.type === 'keydown' && e.keyCode === 32), '700ms retry sends Space');

  // Background scene starts while IDLE_MASKED -> curtain remains visible & track layer stays hidden
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);
  assert.equal(trackLayer.style.display, 'none');

  // Seamless start enters RUNNING_UNMASKED & shows track layer
  env.dom.document.getElementById('ss-bet-start-btn').click();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(trackLayer.style.display, 'block');

  // Crash immediately clears track layer & hides it in 0ms
  controller.spawnTrackItem({ kind: 'multiplier', lane: 1, value: 1.5 });
  assert.equal(controller.getActiveTrackItems().length, 1);
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(controller.getActiveTrackItems().length, 0);
  assert.equal(trackLayer.style.display, 'none', 'Track layer must clear & hide immediately on gameplayStop');
  console.log('✓ Space-only menu advancement & 0ms track clearing verified');

  // 3. Verify 48x48 Radar-driven Auto-Bot obstacle avoidance & gold-coin lane steering
  const autoPlayBtn = env.dom.document.getElementById('ss-auto-play-btn');
  autoPlayBtn.click();
  env.timers.advanceBy(1200);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(controller.getPlayerLane(), 1);

  // Build 48x48 radar frame: center lane (1) blocked by train, left lane (0) open gravel, right lane (2) open + gold coins!
  const radarBuf = new Uint8Array(48 * 48 * 4);
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 48; x++) {
      const idx = (y * 48 + x) * 4;
      radarBuf[idx] = 160;
      radarBuf[idx + 1] = 125;
      radarBuf[idx + 2] = 85;
      radarBuf[idx + 3] = 255;
      if (y >= 22 && y <= 31 && x >= 23 && x <= 25) {
        // Center train obstacle
        radarBuf[idx] = 20;
        radarBuf[idx + 1] = 70;
        radarBuf[idx + 2] = 220;
      }
      if (y >= 24 && y <= 28 && x >= 28 && x <= 31) {
        // Right lane gold coins
        radarBuf[idx] = 245;
        radarBuf[idx + 1] = 205;
        radarBuf[idx + 2] = 20;
      }
    }
  }

  env.timers.advanceClockOnly(200);
  env.postedMessages.length = 0;
  env.windowObj.__subwaySlotAnalyzeRadarBuffer(radarBuf);

  assert.equal(controller.getPlayerLane(), 2, 'Radar bot must escape obstructed center lane onto open gold-coin lane 2');
  assert.ok(
    env.postedMessages.some(
      (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_KEY' && m.data.code === 'ArrowRight'
    ),
    'Radar bot must dispatch ArrowRight to Unity'
  );

  autoPlayBtn.click();
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ 48x48 Radar Auto-Bot lane evasion & gold-coin lane preference verified');
  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
