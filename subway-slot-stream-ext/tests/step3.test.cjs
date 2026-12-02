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
      remove() {
        if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
          this.parentNode.removeChild(this);
        }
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

  class MockAudioBufferSourceNode {
    constructor(duration = 0.25) {
      this.buffer = { duration };
    }
    start() {}
  }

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
        gain: { value: 1, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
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

  const windowObj = Object.assign(new MockEventTarget(), {
    document: dom.document,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    AudioBufferSourceNode: MockAudioBufferSourceNode,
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
    EventTarget: MockEventTarget,
    KeyboardEvent: MockKeyboardEvent,
    PointerEvent: MockMouseEvent,
    MouseEvent: MockMouseEvent,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    AudioBufferSourceNode: MockAudioBufferSourceNode,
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
    MockAudioBufferSourceNode,
    getOscCount: () => oscCount
  };
}

function runTests() {
  console.log('Running Step 3 tests...');

  // 1. Zero prohibited terms & zero pixel hearts/bombs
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
    assert.equal(match, null, `Prohibited term or symbol found in ${path.basename(filePath)}`);
  }
  console.log('✓ Zero prohibited terms and zero pixel hearts/bombs verified');

  // 1b. Authentic 3D capsule multiplier badges, PLAY-style pickup, oval tie shadow & zero freeze backdrop
  const cssContent = fs.readFileSync(path.join(EXT_DIR, 'slot-styles.css'), 'utf8');
  assert.equal(/ss-3d-freeze-backdrop/.test(cssContent), false, 'CSS must not contain #ss-3d-freeze-backdrop');
  assert.match(cssContent, /family=Lilita\+One&family=Titan\+One/);
  assert.match(cssContent, /\.ss-multiplier-badge\s*\{[^}]*display:\s*inline-flex;[^}]*min-width:\s*78px;[^}]*height:\s*44px;[^}]*border-radius:\s*999px;/s);
  assert.match(cssContent, /\.ss-track-token-label\s*\{[^}]*line-height:\s*1;[^}]*Titan One[^}]*font-size:\s*20px;/s);
  assert.match(cssContent, /\.ss-pickup-play-btn\s*\{[^}]*border-radius:\s*14px;[^}]*Titan One/s);
  assert.match(cssContent, /\.ss-track-shadow\s*\{[^}]*radial-gradient/s);

  // 2. Default 1 200.00 € balance, persistence across reload, Alt+R & Alt+B
  const sharedStorage = {};
  let env = bootEnvironment(sharedStorage);
  let ctrl = env.sandbox.__subwaySlotController;

  assert.equal(ctrl.getSlotState().balance, 1200);
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 200.00 €');

  assert.equal(ctrl.startBetRun(), true);
  assert.equal(ctrl.getSlotState().balance, 1150);

  env = bootEnvironment(sharedStorage);
  ctrl = env.sandbox.__subwaySlotController;
  assert.equal(ctrl.getSlotState().balance, 1150);

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'r', code: 'KeyR', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getSlotState().balance, 1200);

  const modal = env.dom.document.getElementById('ss-streamer-modal');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'b', code: 'KeyB', altKey: true, isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'true');
  env.windowObj.dispatchEvent({ type: 'keydown', key: 'Escape', code: 'Escape', isTrusted: true, preventDefault() {} });
  assert.equal(modal.getAttribute('data-open'), 'false');
  console.log('✓ Balance persistence, Alt+R, and Alt+B verified');

  // 3. Arrow keys only switch playerLane (0, 1, 2)
  env.windowObj.dispatchEvent({ type: 'keydown', key: ' ', code: 'Space', isTrusted: true, preventDefault() {} });
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  assert.equal(ctrl.getPlayerLane(), 1);

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 2);

  // 4. WebAudio real coin pickup -> instant balance + multiplier increment
  const balBeforeCoin = ctrl.getSlotState().balance;
  new env.MockAudioBufferSourceNode(0.24).start();
  assert.ok(ctrl.getSlotState().balance > balBeforeCoin);
  assert.equal(env.dom.document.getElementById('ss-wallet-card').className, 'ss-balance-flash');

  // 5. 3D pill capsule badge (no broken SVG star), fixed lane (top 38% scale 0.45 -> top 74% scale 1.05) & instant pickup credit
  assert.equal(env.dom.document.getElementById('ss-3d-freeze-backdrop'), null);
  const buf = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const idx = (y * 64 + x) * 4;
      buf[idx] = 155;
      buf[idx + 1] = 120;
      buf[idx + 2] = 85;
      buf[idx + 3] = 255;
      if (y >= 25 && y <= 29 && x >= 38 && x <= 42) {
        buf[idx] = 245;
        buf[idx + 1] = 200;
        buf[idx + 2] = 20;
      }
    }
  }
  env.windowObj.__subwaySlotCheckMotionAndModals(buf);

  const balBeforeToken = ctrl.getSlotState().balance;
  const starItem = ctrl.spawnTrackItem({ kind: 'multiplier', lane: 2, value: 2.0 });
  assert.equal(starItem.lane, 2, 'Item lane must be locked at spawn');
  assert.equal(starItem.scale, 0.45);
  assert.equal(starItem.topPercent, 38);

  // Verify 3D pill capsule badge (.ss-multiplier-badge > .ss-track-token-label), NO SVG star
  const badgeWrap = starItem.el.children[0];
  assert.equal(badgeWrap.className, 'ss-multiplier-badge');
  assert.equal(badgeWrap.children[0].className, 'ss-track-token-label');
  assert.equal(badgeWrap.children[0].textContent, 'x2.00');
  assert.equal(badgeWrap.children.some((c) => c.tagName === 'SVG'), false, 'Broken SVG star must be removed');

  // Monotonic fixed-lane travel without horizontal lane jumping
  const startLeft = starItem.leftPercent;
  env.timers.advanceBy(150);
  ctrl.tickMultiplier();
  assert.ok(starItem.leftPercent >= startLeft && starItem.leftPercent <= 69.0);
  assert.ok(starItem.scale > 0.45 && starItem.scale <= 1.05);
  assert.equal(starItem.lane, 2, 'Item lane must NEVER change mid-flight');

  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  for (let i = 0; i < 25; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(starItem.collected, true);
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeToken + 100).toFixed(2)));
  assert.ok(
    popupLayer.children.some((p) => p.textContent && p.textContent.includes('+100.00 € (x2.00)')),
    'Pickup must show +100.00 € (x2.00) popup over Jake'
  );

  // 6. Cashout 3D button pickup & clean WIN curtain without #ss-3d-freeze-backdrop
  const chestItem = ctrl.spawnTrackItem({ kind: 'cashout', lane: 2 });
  assert.equal(chestItem.labelEl.className, 'ss-pickup-play-btn');
  assert.equal(chestItem.labelEl.textContent, '💰 ЗАБРАТЬ');
  for (let i = 0; i < 26 && ctrl.getState() === 'RUNNING_UNMASKED'; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(chestItem.collected, true);
  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED');
  assert.equal(ctrl.getStatus(), 'WIN');
  assert.equal(env.dom.document.getElementById('ss-3d-freeze-backdrop'), null);

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ 3D capsule multiplier badges, PLAY pickup button, fixed-lane travel & live balance verified');
  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
