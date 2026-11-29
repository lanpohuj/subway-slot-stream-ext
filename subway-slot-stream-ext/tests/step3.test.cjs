'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const PAGE_HOOK_PATH = path.join(EXT_DIR, 'page-hook.js');
const CONTENT_SLOT_PATH = path.join(EXT_DIR, 'content-slot.js');

function createTimerScheduler() {
  let now = 1000000;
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
      remove() {
        if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
          this.parentNode.removeChild(this);
        }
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

function bootEnvironment(sharedStorage = {}) {
  const timers = createTimerScheduler();
  const dom = createDomMock();
  const postedMessages = [];
  let oscCount = 0;

  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key || '';
      this.code = init.code || '';
      this.keyCode = init.keyCode ?? 0;
      this.which = init.which ?? 0;
      this.altKey = Boolean(init.altKey);
      this.repeat = Boolean(init.repeat);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      if ('isTrusted' in init) {
        this.isTrusted = init.isTrusted;
      }
    }
    preventDefault() {}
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

  class MockPointerEvent extends MockMouseEvent {}

  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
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
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          exponentialRampToValueAtTime() {}
        },
        connect() {}
      };
    }
    createOscillator() {
      oscCount += 1;
      return {
        type: 'sine',
        frequency: { setValueAtTime() {} },
        connect() {},
        start() {},
        stop() {}
      };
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
            if (k in sharedStorage) out[k] = JSON.parse(JSON.stringify(sharedStorage[k]));
          }
          cb(out);
        },
        set(obj, cb) {
          for (const [k, v] of Object.entries(obj)) {
            sharedStorage[k] = JSON.parse(JSON.stringify(v));
          }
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
    MouseEvent: MockMouseEvent,
    PointerEvent: MockPointerEvent,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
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

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), sandbox);

  windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };

  return {
    sandbox,
    windowObj,
    dom,
    timers,
    postedMessages,
    sharedStorage,
    getOscCount: () => oscCount
  };
}

function runTests() {
  console.log('Running Step 3 tests...');

  // 1. Zero prohibited words & zero pixel hearts/bombs
  const bannedSubstrings = [
    ['D', 'E', 'M', 'O'].join(''),
    ['Д', 'Е', 'М', 'О'].join(''),
    ['F', 'R', 'E', 'E', ' ', 'P', 'L', 'A', 'Y'].join('')
  ];
  const bannedRegex = new RegExp(bannedSubstrings.join('|') + '|\\bFUN\\b|[❤♥💔💣]', 'iu');

  const filesToScan = fs
    .readdirSync(EXT_DIR)
    .filter((f) => /\.(html|js|css|json)$/i.test(f))
    .map((f) => path.join(EXT_DIR, f));

  for (const filePath of filesToScan) {
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(bannedRegex);
    assert.equal(
      match,
      null,
      `Prohibited term or symbol found in ${path.basename(filePath)}: ${match ? match[0] : ''}`
    );
  }
  console.log('✓ Zero prohibited terms and zero pixel hearts/bombs verified');

  // 2. Default 1 200.00 € balance, persistence across reload, and silent Alt+R reset
  const sharedStorage = {};
  let env = bootEnvironment(sharedStorage);
  let ctrl = env.sandbox.__subwaySlotController;

  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');

  assert.equal(ctrl.startBetRun(), true);
  assert.equal(ctrl.getSlotState().balance, 1150);
  assert.equal(sharedStorage.subwaySlotState.balance, 1150);

  env = bootEnvironment(sharedStorage);
  ctrl = env.sandbox.__subwaySlotController;
  assert.equal(ctrl.getSlotState().balance, 1150);

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'r', code: 'KeyR', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getSlotState().balance, 1200);
  console.log('✓ Default 1 200.00 € balance, persistence across reload, and silent Alt+R reset verified');

  // 3. Hidden Alt + B streamer modal
  const modal = env.dom.document.getElementById('ss-streamer-modal');
  assert.equal(modal.getAttribute('data-open'), 'false');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'b', code: 'KeyB', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'true');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'Escape', code: 'Escape', isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'false');
  console.log('✓ Hidden Alt+B streamer modal verified');

  // 4. Arrow keys only switch playerLane (0, 1, 2) without awarding money
  env.windowObj.dispatchEvent({ type: 'keydown', key: ' ', code: 'Space', isTrusted: true, preventDefault() {} });
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  assert.equal(ctrl.getPlayerLane(), 1);

  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  const oscBeforeArrows = env.getOscCount();

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 0);
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 2);
  assert.equal(popupLayer.children.length, 0);
  assert.equal(env.getOscCount(), oscBeforeArrows);
  console.log('✓ Arrow keys only switch playerLane (0, 1, 2) with zero money awarded');

  // 5. Verify 1.25s 3-rail perspective movement (38% -> 77%, 44.5/50/55.5 -> 31/50/69, scale 0.28 -> 1.12)
  // AND instant live state.balance increment onMultiplierPickedUp WITHOUT interrupting run
  assert.deepEqual(JSON.parse(JSON.stringify(ctrl.LANE_GEOMETRY)), [
    { startLeft: 44.5, endLeft: 31.0 },
    { startLeft: 50.0, endLeft: 50.0 },
    { startLeft: 55.5, endLeft: 69.0 }
  ]);
  assert.equal(ctrl.TRACK_TRAVEL_MS, 1250);

  // Check natural spawner (1.6-2.2s)
  let naturalSpawnSeen = false;
  for (let i = 0; i < 46; i++) {
    env.timers.advanceBy(50);
    if (ctrl.getActiveTrackItems().length > 0) {
      naturalSpawnSeen = true;
      break;
    }
  }
  assert.equal(naturalSpawnSeen, true, 'Spawner must emit rail items within 1.6-2.2s');

  // Spawn lane-0 item and verify mid-flight & arrival coordinates
  const lane0Item = ctrl.spawnTrackItem({ kind: 'multiplier', lane: 0, value: 1.5 });
  assert.equal(lane0Item.el.style.top, '38%');
  assert.equal(lane0Item.el.style.left, '44.5%');
  assert.equal(lane0Item.el.style.transform, 'translate(-50%, -50%) scale(0.28)');

  // Halfway (625ms -> progress 0.5 -> top 57.50%, left 37.75%, scale 0.700)
  env.timers.advanceBy(625);
  ctrl.tickMultiplier();
  assert.equal(lane0Item.el.style.top, '57.50%');
  assert.equal(lane0Item.el.style.left, '37.75%');
  assert.equal(lane0Item.el.style.transform, 'translate(-50%, -50%) scale(0.700)');

  // Let lane0Item pass player (playerLane is 2 -> missed!)
  env.timers.advanceBy(850);
  assert.equal(lane0Item.missed, true);

  // Now spawn x2.00 on matching playerLane (2) -> balance MUST increase IMMEDIATELY during run by 50 * 2.00 = +100 €!
  const balBeforePickup = ctrl.getSlotState().balance;
  const matchedItem = ctrl.spawnTrackItem({ kind: 'multiplier', lane: 2, value: 2.0 });
  for (let i = 0; i < 25; i++) {
    env.timers.advanceBy(50); // 1250ms total
  }
  assert.equal(matchedItem.collected, true, 'x2.00 on matching lane must be collected');
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED', 'Run MUST continue without interruption on pickup!');
  assert.equal(
    ctrl.getSlotState().balance,
    Number((balBeforePickup + 100).toFixed(2)),
    'state.balance must increment live by bet * item.value right on pickup'
  );
  assert.equal(
    env.dom.document.getElementById('ss-wallet-card').className,
    'ss-balance-flash',
    'Wallet card must flash green on live pickup'
  );
  assert.ok(
    popupLayer.children.some((c) => c.textContent === '+100.00 € (x2.00)'),
    'Popup must display +100.00 € (x2.00)'
  );

  // Verify no double-counting on subsequent cashout (only remaining uncredited distance gain is added)
  const balBeforeCashout = ctrl.getSlotState().balance;
  const totalRunWin = ctrl.getTotalRunWin();
  ctrl.cashOutRun();
  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED');
  assert.equal(
    ctrl.getSlotState().balance,
    Number((balBeforeCashout + (totalRunWin - 100)).toFixed(2)),
    'Final cashout must not double-count live-credited pickup rewards'
  );
  console.log('✓ 1.25s 3-rail movement (38%->77%) & instant live balance increment without interruption verified');

  // 6. Verify 8-10s periodic 💰 ЗАБРАТЬ! / 🚪 ВЫЙТИ! pickup triggers in-game cashout
  assert.equal(ctrl.startBetRun(), true);
  env.windowObj.PokiSDK.gameplayStart();
  let exitPickup = null;
  for (let i = 0; i < 260; i++) {
    env.timers.advanceBy(50);
    const found = ctrl.getActiveTrackItems().find((it) => it.kind === 'cashout' || it.kind === 'exit');
    if (found) {
      exitPickup = found;
      break;
    }
  }
  assert.ok(exitPickup, '💰 ЗАБРАТЬ! / 🚪 ВЫЙТИ! pickup must spawn within 8-10s');

  // Align lane to exitPickup so Jake picks it up at progress >= 0.85
  while (ctrl.getPlayerLane() < exitPickup.lane) {
    env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  }
  while (ctrl.getPlayerLane() > exitPickup.lane) {
    env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });
  }
  for (let i = 0; i < 30 && ctrl.getState() === 'RUNNING_UNMASKED'; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(exitPickup.collected, true);
  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED');
  assert.ok(popupLayer.children.some((c) => c.className === 'ss-cashout-banner' && c.textContent.includes('ВЫХОД УСПЕШЕН!')));

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ 8-10s 💰 ЗАБРАТЬ! / 🚪 ВЫЙТИ! pickup verified');
  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
