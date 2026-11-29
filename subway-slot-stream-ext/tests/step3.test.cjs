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
    tasks.set(id, {
      id,
      fn,
      args,
      interval: null,
      runAt: now + (Number(delay) || 0)
    });
    return id;
  }

  function fakeClearTimeout(id) {
    tasks.delete(id);
  }

  function fakeSetInterval(fn, delay = 0, ...args) {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1);
    tasks.set(id, {
      id,
      fn,
      args,
      interval: step,
      runAt: now + step
    });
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
      if (!earliest) {
        break;
      }
      tasks.delete(earliest.id);
      now = earliest.runAt;
      if (earliest.interval !== null) {
        tasks.set(earliest.id, {
          ...earliest,
          runAt: now + earliest.interval
        });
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
    addEventListener(type, fn, capture = false) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture: Boolean(capture) });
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
      for (const item of [...list]) {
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
    Uint8Array,
    Object,
    Proxy,
    Reflect,
    Promise,
    Date: FakeDate,
    Math,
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

  // 1. Verify ZERO prohibited words and ZERO pixel hearts/bombs across all extension files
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

  // 2. Verify default 1 200.00 € balance, persistence across reload, and silent Alt+R reset
  const sharedStorage = {};
  let env = bootEnvironment(sharedStorage);
  let ctrl = env.sandbox.__subwaySlotController;

  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');
  assert.equal(env.dom.document.getElementById('ss-history-ribbon').children.length, 8);

  assert.equal(ctrl.startBetRun(), true);
  assert.equal(ctrl.getSlotState().balance, 1150);
  assert.equal(sharedStorage.subwaySlotState.balance, 1150);

  env = bootEnvironment(sharedStorage);
  ctrl = env.sandbox.__subwaySlotController;
  assert.equal(ctrl.getSlotState().balance, 1150, 'Balance must persist across reload');

  env.windowObj.dispatchEvent({
    type: 'keydown',
    key: 'r',
    code: 'KeyR',
    altKey: true,
    isTrusted: true,
    preventDefault() {}
  });
  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');
  console.log('✓ Default 1 200.00 € balance, persistence across reload, and silent Alt+R reset verified');

  // 3. Verify hidden Alt + B streamer modal
  const modal = env.dom.document.getElementById('ss-streamer-modal');
  assert.equal(modal.getAttribute('data-open'), 'false');

  env.windowObj.dispatchEvent({
    type: 'keydown',
    key: 'b',
    code: 'KeyB',
    altKey: true,
    isTrusted: true,
    preventDefault() {}
  });
  assert.equal(modal.getAttribute('data-open'), 'true');
  env.dom.document.getElementById('ss-modal-balance-input').value = '2500';
  env.dom.document.getElementById('ss-modal-speed-input').value = '1.0';
  env.dom.document.getElementById('ss-modal-save-btn').click();
  assert.equal(modal.getAttribute('data-open'), 'false');
  assert.equal(ctrl.getSlotState().balance, 2500);

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'r', code: 'KeyR', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getSlotState().balance, 1200);
  console.log('✓ Hidden Alt+B streamer modal verified');

  // 4. Verify arrow keys ONLY switch playerLane (0, 1, 2) and NEVER award money by themselves
  env.windowObj.dispatchEvent({ type: 'keydown', key: ' ', code: 'Space', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getState(), 'STARTING_RUN');
  assert.equal(ctrl.getSlotState().balance, 1150);

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  assert.equal(ctrl.getPlayerLane(), 1, 'Run must start in middle lane (1)');

  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  const oscBeforeArrows = env.getOscCount();
  const multBeforeArrows = ctrl.getCurrentMultiplier();

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 0, 'ArrowLeft must switch playerLane to 0 (left)');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 0, 'playerLane must clamp at 0');

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 1);
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 2, 'ArrowRight must switch playerLane to 2 (right)');

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowUp', code: 'ArrowUp', isTrusted: true, preventDefault() {} });
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowDown', code: 'ArrowDown', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 2, 'ArrowUp/ArrowDown must keep current lane');

  assert.equal(ctrl.getCurrentMultiplier(), multBeforeArrows, 'Arrows must NOT award multiplier');
  assert.equal(popupLayer.children.length, 0, 'Arrows must NOT spawn money popups');
  assert.equal(env.getOscCount(), oscBeforeArrows, 'Arrows must NOT play pickup chime');
  console.log('✓ Arrow keys only switch playerLane (0, 1, 2) with zero money awarded');

  // 5. Verify 3D rail track spawner (1.4-2.2s cadence, x1.15..x10.00, lane match vs miss)
  const trackLayer = env.dom.document.getElementById('ss-track-items-layer');
  assert.ok(trackLayer, '#ss-track-items-layer must be mounted');

  // Advance up to 2300ms in small steps so natural 1.4-2.2s spawner creates at least 1 rail item
  let naturalSpawnSeen = false;
  for (let i = 0; i < 46; i++) {
    env.timers.advanceBy(50);
    if (ctrl.getActiveTrackItems().length > 0) {
      naturalSpawnSeen = true;
      break;
    }
  }
  assert.equal(naturalSpawnSeen, true, 'Track spawner must emit items at 1.4-2.2s interval');

  // Verify spawned value is within valid multiplier set or cashout
  const firstNatural = ctrl.getActiveTrackItems()[0];
  if (firstNatural.kind === 'multiplier') {
    assert.ok(
      [1.15, 1.25, 1.4, 1.5, 2, 2.5, 3, 5, 10].includes(firstNatural.value),
      `Unexpected multiplier tier value: ${firstNatural.value}`
    );
  }

  // Test missed item on a different lane (lane 0 while playerLane is 2)
  const missedItem = ctrl.spawnTrackItem({ kind: 'multiplier', lane: 0, value: 2.5 });
  assert.equal(missedItem.el.style.top, '34%');
  const multBeforeMiss = ctrl.getCurrentMultiplier();
  env.timers.advanceBy(1450); // past 78% pickup zone
  assert.equal(missedItem.missed, true, 'Item on different lane must pass by as missed');
  assert.ok(ctrl.getCurrentMultiplier() < multBeforeMiss + 2.0, 'Missed item must NOT add its multiplier');

  // Test collected item on matching lane (lane 2 while playerLane is 2)
  const multBeforePickup = ctrl.getCurrentMultiplier();
  const oscBeforePickup = env.getOscCount();
  const matchedItem = ctrl.spawnTrackItem({ kind: 'multiplier', lane: 2, value: 1.5 });
  // Advance 1350ms -> reaches top: 78% (inside 74%..80% pickup zone)
  for (let i = 0; i < 27; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(matchedItem.collected, true, 'Item on matching playerLane must be collected at 74%..80%');
  assert.ok(
    ctrl.getCurrentMultiplier() >= multBeforePickup + 1.5,
    'Collected rail multiplier must increase slot multiplier'
  );
  assert.equal(env.getOscCount(), oscBeforePickup + 1, 'Pickup must play coin chime');
  const sparkOrPopupTexts = popupLayer.children.map((c) => `${c.className}:${c.textContent}`);
  assert.ok(
    sparkOrPopupTexts.some((t) => t.includes('ss-spark-burst')),
    'Pickup must spawn golden spark burst'
  );
  assert.ok(
    sparkOrPopupTexts.some((t) => t.includes('+1.50x (+75.00 €)')),
    'Pickup must spawn +1.50x (+75.00 €) popup'
  );
  console.log('✓ 3D rail spawner (1.4-2.2s), lane match pickup, spark burst, and lane miss verified');

  // 6. Verify 💰 ЗАБРАТЬ pickup on player lane triggers cashOutRun() + credits balance
  const cashoutPickup = ctrl.spawnTrackItem({ kind: 'cashout', lane: 2 });
  assert.equal(cashoutPickup.kind, 'cashout');
  for (let i = 0; i < 27 && ctrl.getState() === 'RUNNING_UNMASKED'; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(cashoutPickup.collected, true, '💰 ЗАБРАТЬ pickup on matching lane must collect');
  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED', 'Collecting 💰 ЗАБРАТЬ must trigger cashOutRun()');

  const expectedPayout = Number((50 * ctrl.getCurrentMultiplier()).toFixed(2));
  assert.equal(ctrl.getSlotState().balance, Number((1150 + expectedPayout).toFixed(2)));
  assert.ok(
    popupLayer.children.some((c) => c.className === 'ss-cashout-banner' && c.textContent.includes('ВЫХОД УСПЕШЕН!')),
    'In-game cashout pickup must show ВЫХОД УСПЕШЕН! banner'
  );

  // Verify 6-9s periodic spawning of 💰 ЗАБРАТЬ during active run
  assert.equal(ctrl.startBetRun(), true);
  env.windowObj.PokiSDK.gameplayStart();
  let cashoutSpawnedInRun = false;
  for (let i = 0; i < 200; i++) {
    env.timers.advanceBy(50);
    if (ctrl.getActiveTrackItems().some((it) => it.kind === 'cashout')) {
      cashoutSpawnedInRun = true;
      break;
    }
  }
  assert.equal(cashoutSpawnedInRun, true, '💰 ЗАБРАТЬ pickup must spawn within 6-9s during active run');

  // Finish with crash test
  const balBeforeCrash = ctrl.getSlotState().balance;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(ctrl.getState(), 'CRASHED_MASKED');
  assert.equal(ctrl.getSlotState().balance, balBeforeCrash, 'Crash must not credit stake');
  console.log('✓ In-game 💰 ЗАБРАТЬ pickup (6-9s spawn, lane cashout, ВЫХОД УСПЕШЕН! banner) and crash verified');

  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
