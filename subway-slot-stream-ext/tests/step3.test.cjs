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
  const canvasDrawOps = [];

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
          const ops = canvasDrawOps;
          return {
            clearRect() {},
            save() {},
            restore() {},
            beginPath() {},
            arc(x, y, r) {
              ops.push({ op: 'arc', x, y, r, fillStyle: this.fillStyle });
            },
            ellipse() {},
            fill() {},
            stroke() {},
            strokeText(text, x, y) {
              ops.push({ op: 'strokeText', text, x, y, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
            },
            fillText(text, x, y) {
              ops.push({ op: 'fillText', text, x, y, fillStyle: this.fillStyle });
            },
            translate() {},
            rotate() {},
            setLineDash() {},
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

  return { document, documentElement, body, canvas, classList, canvasDrawOps };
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

  // 1b. Zero -webkit-text-stroke, zero background-clip, zero old HTML pills; verify #ss-ingame-2d-overlay & clean yellow/green popups
  const cssContent = fs.readFileSync(path.join(EXT_DIR, 'slot-styles.css'), 'utf8');
  assert.equal(/ss-3d-freeze-backdrop|-webkit-text-stroke|background-clip:\s*text|ss-track-items-layer/.test(cssContent), false, 'Must remove text-stroke/background-clip/HTML track layer');
  assert.match(cssContent, /family=Lilita\+One&family=Titan\+One/);
  assert.match(cssContent, /#ss-ingame-2d-overlay\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*pointer-events:\s*none;[^}]*z-index:\s*99985;/s);
  assert.match(cssContent, /\.ss-money-popup\s*\{[^}]*color:\s*#fde047\s*!important;[^}]*text-shadow:[^}]*-2px\s+-2px\s+0\s+#091e3a/s);
  assert.match(cssContent, /\.ss-money-popup\.is-high\s*\{[^}]*color:\s*#4ade80\s*!important;/s);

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
  console.log('✓ Balance persistence, Alt+R, Alt+B & crisp text-shadow popups verified');

  // 3. Arrow keys switch playerLane (0, 1, 2)
  env.windowObj.dispatchEvent({ type: 'keydown', key: ' ', code: 'Space', isTrusted: true, preventDefault() {} });
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  assert.equal(ctrl.getPlayerLane(), 1);

  env.windowObj.dispatchEvent({ type: 'keydown', key: 'ArrowRight', code: 'ArrowRight', isTrusted: true, preventDefault() {} });
  assert.equal(ctrl.getPlayerLane(), 2);

  // 4. Real-time Unity 96x54 gold coin cluster tracking on #ss-ingame-2d-overlay (1.8-2.5s cooldown, zero HTML divs!)
  assert.equal(env.dom.document.getElementById('ss-track-items-layer'), null);
  assert.ok(env.dom.document.getElementById('ss-ingame-2d-overlay'));

  let frameParity = 0;
  function makeCoinFrame96x54(clusters = []) {
    frameParity = 1 - frameParity;
    const b = new Uint8Array(96 * 54 * 4);
    for (let y = 0; y < 54; y++) {
      for (let x = 0; x < 96; x++) {
        const idx = (y * 96 + x) * 4;
        const tieWave = y >= 28 && y <= 46 && (y + frameParity * 2) % 4 < 2;
        b[idx] = tieWave ? 185 : 150;
        b[idx + 1] = tieWave ? 135 : 115;
        b[idx + 2] = 85;
        b[idx + 3] = 255;
      }
    }
    for (const [x0, y0, x1, y1] of clusters) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const idx = (y * 96 + x) * 4;
          b[idx] = 245;
          b[idx + 1] = 200;
          b[idx + 2] = 20;
        }
      }
    }
    return b;
  }

  // Advance >350ms after run start so coin-lock window opens cleanly; lock coin in lane 0 far (y=18..20 -> yNorm ~ 0.35)
  env.timers.advanceBy(400);
  env.dom.canvasDrawOps.length = 0;
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[35, 18, 37, 20]]), env.timers.getNow(), 96, 54);
  const tokensAfterFirst = ctrl.getActiveCoinTokens();
  assert.equal(tokensAfterFirst.length, 1, 'Must lock onto 1 real Unity coin cluster');
  assert.equal(tokensAfterFirst[0].lane, 0);
  const lockedClusterX = tokensAfterFirst[0].xNorm;
  const lockedDiameterFar = tokensAfterFirst[0].diameterPx;
  assert.ok(lockedDiameterFar >= 22 && lockedDiameterFar <= 52);

  // Canvas 2D overlay draws strokeText BEFORE fillText so letters are bright & crisp inside
  const strokeOpIdx = env.dom.canvasDrawOps.findIndex((o) => o.op === 'strokeText');
  const fillOpIdx = env.dom.canvasDrawOps.findIndex((o) => o.op === 'fillText');
  assert.ok(strokeOpIdx !== -1 && fillOpIdx > strokeOpIdx, 'Canvas 2D must draw strokeText before fillText');

  // Move same coin smoothly closer along lane 0 (y=26..29 -> y=36..40) while Jake stays on lane 2 -> scales bigger & misses without free payout!
  env.timers.advanceBy(80);
  const balBeforeMiss = ctrl.getSlotState().balance;
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[33, 26, 36, 29]]), env.timers.getNow(), 96, 54);
  assert.ok(tokensAfterFirst[0].diameterPx > lockedDiameterFar, 'Locked token scales dynamically as coin approaches');

  env.timers.advanceBy(80);
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[31, 36, 34, 40]]), env.timers.getNow(), 96, 54);
  assert.ok(tokensAfterFirst[0].diameterPx > 35, 'Locked token continues scaling up close to camera');

  // Coin exits past bottom (y=46..48 -> yNorm > 0.85) on wrong lane -> missed, 0 payout!
  env.timers.advanceBy(150);
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[30, 46, 33, 48]]), env.timers.getNow(), 96, 54);
  assert.equal(ctrl.getActiveCoinTokens().length, 0, 'Missed coin exits screen cleanly');
  assert.equal(ctrl.getSlotState().balance, balBeforeMiss, 'Missing a coin must NEVER credit balance');

  // Cooldown 1.8 - 2.5s prevents coin spamming when no 2500ms elapsed
  env.timers.advanceBy(300);
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[60, 20, 62, 22]]), env.timers.getNow(), 96, 54);
  assert.equal(ctrl.getActiveCoinTokens().length, 0, '1.8-2.5s lock interval must prevent coin spamming');

  // 5. Realistic slot math (+0.20x & +0.31 € on 1.56 € bet for 1.2X) & WebAudio coin contact + popup format "1.2X! +..."
  env.timers.advanceBy(2600);
  const coinToken = ctrl.lockCoinToken({ xNorm: 0.65, yNorm: 0.45, lane: 2, diameterPx: 30 }, { kind: 'multiplier', value: 1.2 }, env.timers.getNow());
  assert.ok(coinToken);
  const balBeforeCollect = ctrl.getSlotState().balance;
  const multBeforeCollect = ctrl.getCurrentMultiplier();

  // Move locked cluster into Jake's active lane (lane 2, y=35..38 -> yNorm ~ 0.68) -> real coin pickup!
  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  popupLayer.children.length = 0;
  env.windowObj.__subwaySlotCheckMotionAndModals(makeCoinFrame96x54([[61, 35, 64, 38]]), env.timers.getNow(), 96, 54);

  // With bet=50 and X=1.2, bonusDelta = +0.20x, reward = 50 * 0.20 = +10.00 €
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeCollect + 10).toFixed(2)));
  assert.ok(Math.abs((ctrl.getCurrentMultiplier() - multBeforeCollect) - 0.20) <= 0.03);
  assert.equal(env.dom.document.getElementById('ss-wallet-card').className, 'ss-balance-flash');
  assert.ok(
    popupLayer.children.some((p) => p.textContent && p.textContent.includes('1.2X! +10.00 €')),
    'Pickup popup must show bright 1.2X! +10.00 €'
  );

  // 6. Crash MUST burn unsettled round winnings honestly; Cashout/CASH booster settles permanently!
  // Currently balance has unsettled +10.00 € (runBaseBalance = 1150, live = 1160)
  assert.equal(ctrl.getRunBaseBalance(), 1150);
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(ctrl.getState(), 'CRASHED_MASKED');
  assert.equal(ctrl.getSlotState().balance, 1150, 'Train crash MUST burn unsettled run winnings back to runBaseBalance (1150)');
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 150.00 €');

  // Test bet = 1.56 € exact math (+0.20x & +0.31 € on 1.2X pickup), then cashout booster settles permanently!
  const balBeforeSmallBet = ctrl.getSlotState().balance; // 1150
  env.dom.document.getElementById('ss-bet-input').value = '1.56';
  env.dom.document.getElementById('ss-bet-input').dispatchEvent({ type: 'change' });
  assert.equal(ctrl.startBetRun(), true);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');

  const smallToken = ctrl.lockCoinToken({ xNorm: 0.50, yNorm: 0.45, lane: 1, diameterPx: 32 }, { kind: 'multiplier', value: 1.2 }, env.timers.getNow());
  smallToken.yNorm = 0.62;
  new env.MockAudioBufferSourceNode(0.24).start(); // WebAudio coin sound triggers collection!
  assert.equal(smallToken.collected, true);
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeSmallBet - 1.56 + 0.31).toFixed(2)), '1.56 * 0.20 = +0.31 € exact live increment');

  // Lock in-game CASH booster on Jake's lane & collect it -> permanently settles WIN!
  const cashToken = ctrl.lockCoinToken({ xNorm: 0.50, yNorm: 0.68, lane: 1, diameterPx: 44 }, { kind: 'cashout' }, env.timers.getNow());
  ctrl.collectCoinToken(cashToken, env.timers.getNow());
  assert.equal(ctrl.getState(), 'CASHED_OUT_MASKED');
  assert.equal(ctrl.getStatus(), 'WIN');
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeSmallBet - 1.56 + 1.87).toFixed(2)));

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ 96x54 real-coin locking, Canvas 2D sprites, realistic slot math (1.2X -> +0.20x/+0.31 €) & crash burn verified');
  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
