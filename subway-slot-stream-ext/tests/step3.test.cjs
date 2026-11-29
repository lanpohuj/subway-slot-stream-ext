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
      runAt: now + (Number(delay) || 0)
    });
    return id;
  }

  function fakeClearTimeout(id) {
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
      earliest.fn(...earliest.args);
    }
    now = targetTime;
  }

  return {
    fakeSetTimeout,
    fakeClearTimeout,
    fakeSetInterval(fn, delay = 0, ...args) {
      return fakeSetTimeout(fn, delay, ...args);
    },
    fakeClearInterval(id) {
      fakeClearTimeout(id);
    },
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
    Uint8Array,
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

  // 1. Verify ZERO occurrences of prohibited words across all extension HTML/JS/CSS/JSON files
  const bannedSubstrings = [
    ['D', 'E', 'M', 'O'].join(''),
    ['Д', 'Е', 'М', 'О'].join(''),
    ['F', 'R', 'E', 'E', ' ', 'P', 'L', 'A', 'Y'].join('')
  ];
  const bannedRegex = new RegExp(bannedSubstrings.join('|') + '|\\bFUN\\b', 'i');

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
      `Prohibited term found in ${path.basename(filePath)}: ${match ? match[0] : ''}`
    );
  }
  console.log('✓ Zero prohibited test/free-play terms across all extension files');

  // 2. Verify default 1 200.00 € balance, chrome.storage.local persistence across reload, and silent Alt+R reset
  const sharedStorage = {};
  let env = bootEnvironment(sharedStorage);
  let ctrl = env.sandbox.__subwaySlotController;

  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');
  assert.equal(env.dom.document.getElementById('ss-history-ribbon').children.length, 8);

  // Start a 50 € bet -> balance becomes 1 150.00 € and persists in chrome.storage.local
  assert.equal(ctrl.startBetRun(), true);
  assert.equal(ctrl.getSlotState().balance, 1150);
  assert.equal(sharedStorage.subwaySlotState.balance, 1150);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 150.00 €');

  // Simulate full page reload with same chrome.storage.local
  env = bootEnvironment(sharedStorage);
  ctrl = env.sandbox.__subwaySlotController;
  assert.equal(ctrl.getSlotState().balance, 1150, 'Balance must persist across reload');
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 150.00 €');

  // Silent Alt + R reset back to 1 200.00 € with zero modals/toasts
  env.windowObj.dispatchEvent({
    type: 'keydown',
    key: 'r',
    code: 'KeyR',
    altKey: true,
    isTrusted: true,
    preventDefault() {}
  });
  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(sharedStorage.subwaySlotState.balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');
  console.log('✓ Default 1 200.00 € balance, persistence across reload, and silent Alt+R reset verified');

  // 3. Verify hidden Alt + B streamer modal (toggle, currency switch, balance edit, Esc close)
  const modal = env.dom.document.getElementById('ss-streamer-modal');
  assert.equal(modal.getAttribute('data-open'), 'false', 'Streamer modal must be hidden by default');

  // Ensure no visible edit/settings buttons exist in top or bottom HUD
  const hudText =
    JSON.stringify(env.dom.document.getElementById('ss-top-mask-bar').children.map((c) => c.textContent)) +
    JSON.stringify(env.dom.document.getElementById('ss-bottom-bet-deck').children.map((c) => c.textContent));
  assert.equal(/изменить баланс|шестеренк|настрой/i.test(hudText), false);

  env.windowObj.dispatchEvent({
    type: 'keydown',
    key: 'b',
    code: 'KeyB',
    altKey: true,
    isTrusted: true,
    preventDefault() {}
  });
  assert.equal(modal.getAttribute('data-open'), 'true', 'Alt+B must open streamer modal');

  env.dom.document.getElementById('ss-modal-balance-input').value = '2500';
  env.dom.document.getElementById('ss-modal-speed-input').value = '1.5';
  env.dom.document.getElementById('ss-modal-save-btn').click();
  assert.equal(modal.getAttribute('data-open'), 'false');
  assert.equal(ctrl.getSlotState().balance, 2500);
  assert.equal(ctrl.getSlotState().speedScale, 1.5);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 2 500.00 €');

  // Re-open with Alt+B and close with Escape
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'b', code: 'KeyB', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'true');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'Escape', code: 'Escape', isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'false');
  console.log('✓ Hidden Alt+B streamer modal and Escape close verified');

  // 4. Verify live multiplier math, WASD/Arrow maneuver bonuses (+0.08/+0.15/+0.28), 3D popups & coin chime
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'r', code: 'KeyR', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getSlotState().balance, 1200);

  // Start run with bet 50 € via Space key
  env.windowObj.dispatchEvent({ type: 'keydown', key: ' ', code: 'Space', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getState(), 'STARTING_RUN');
  assert.equal(ctrl.getSlotState().balance, 1150);

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');

  // Advance clock by 2000ms -> time growth in x1 (speed 1.5): (0.14*2 + 0.045*4)*1*1.5 = 0.46*1.5 = 0.69 -> 1.69x
  env.timers.advanceClockOnly(2000);
  ctrl.tickMultiplier();
  const multAfter2s = ctrl.getCurrentMultiplier();
  assert.ok(multAfter2s > 1.5, `Expected multiplier > 1.5 after 2s, got ${multAfter2s}`);

  // Press ArrowLeft in x1 mode -> +0.08x + 3D money popup + coin chime
  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  const oscBefore = env.getOscCount();
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', isTrusted: true, preventDefault() {} });
  assert.equal(Number((ctrl.getCurrentMultiplier() - multAfter2s).toFixed(2)), 0.08);
  assert.equal(popupLayer.children.length, 1);
  assert.equal(popupLayer.children[0].textContent, '+4.00 €');
  assert.equal(env.getOscCount(), oscBefore + 1, 'Coin chime oscillator must play on maneuver');

  // Switch risk to x5 (Hardcore) and press KeyD -> +0.28x (+14.00 € popup)
  const beforeHardcore = ctrl.getCurrentMultiplier();
  const riskBtns = env.dom.document
    .getElementById('ss-bottom-bet-deck')
    .children[1].children[1].children;
  riskBtns[2].click(); // x5 ХАРДКОР
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'd', code: 'KeyD', isTrusted: true, preventDefault() {} });
  assert.ok(ctrl.getCurrentMultiplier() > beforeHardcore + 0.25, 'High risk maneuver must boost multiplier substantially');
  assert.equal(popupLayer.children[popupLayer.children.length - 1].textContent, '+14.00 €');
  console.log('✓ Time-based growth, WASD/Arrow maneuver boosts, 3D money popups, and Web Audio chime verified');

  // 5. Verify auto-cashout triggers automatically and credits balance
  const autoToggle = env.dom.document.getElementById('ss-auto-cashout-toggle');
  const autoInput = env.dom.document.getElementById('ss-auto-cashout-input');
  autoToggle.checked = true;
  autoToggle.dispatchEvent({ type: 'change' });
  autoInput.value = '2.50';
  autoInput.dispatchEvent({ type: 'change' });

  // Advance clock until multiplier >= 2.50x
  env.timers.advanceClockOnly(3000);
  ctrl.tickMultiplier();

  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED', 'Auto-cashout must trigger automatically at target multiplier');
  const expectedMult = ctrl.getCurrentMultiplier();
  const expectedPayout = Number((50 * expectedMult).toFixed(2));
  assert.equal(ctrl.getSlotState().balance, Number((1150 + expectedPayout).toFixed(2)));
  assert.equal(env.dom.document.getElementById('ss-casino-curtain').getAttribute('data-curtain-mode'), 'win');
  assert.equal(ctrl.getSlotState().history[0], expectedMult, 'Winning multiplier must prepend to history ribbon');
  console.log('✓ Auto-cashout trigger, payout credit, WIN curtain, and history update verified');

  // 6. Verify crash behavior (RUN_CRASHED loses active stake, updates history, and synthetic Space does not auto-bet)
  autoToggle.checked = false;
  autoToggle.dispatchEvent({ type: 'change' });

  const balanceBeforeCrashRound = ctrl.getSlotState().balance;
  assert.equal(ctrl.startBetRun(), true);
  assert.equal(ctrl.getSlotState().balance, Number((balanceBeforeCrashRound - 50).toFixed(2)));
  env.windowObj.PokiSDK.gameplayStart();

  env.timers.advanceClockOnly(1500);
  ctrl.tickMultiplier();
  env.windowObj.PokiSDK.gameplayStop();

  assert.equal(ctrl.getState(), 'CRASHED_MASKED');
  assert.equal(
    ctrl.getSlotState().balance,
    Number((balanceBeforeCrashRound - 50).toFixed(2)),
    'Crash must not refund or credit stake'
  );
  assert.equal(env.dom.document.getElementById('ss-casino-curtain').getAttribute('data-curtain-mode'), 'crash');

  // Advance 2000ms so 900ms & 1800ms synthetic Space run -> must remain CRASHED_MASKED
  env.timers.advanceBy(2000);
  assert.equal(ctrl.getState(), 'CRASHED_MASKED', 'Synthetic Space under curtain must not trigger startBetRun()');
  console.log('✓ Crash stake loss, CRASH curtain, and synthetic Space isolation verified');

  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
