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
            setTransform(a, b, c, d, e, f) {
              ops.push({ op: 'setTransform', a, d });
            },
            beginPath() {},
            moveTo(x, y) {
              ops.push({ op: 'moveTo', x, y });
            },
            lineTo(x, y) {
              ops.push({ op: 'lineTo', x, y });
            },
            closePath() {},
            arc(x, y, r) {
              ops.push({ op: 'arc', x, y, r, fillStyle: this.fillStyle });
            },
            ellipse() {},
            fillRect() {},
            strokeRect() {},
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

  return { document, documentElement, body, canvas, classList, canvasDrawOps };
}

function bootEnvironment(sharedStorage = {}) {
  const timers = createTimerScheduler();
  const dom = createDomMock();
  const postedMessages = [];
  let oscCount = 0;
  let audioCtxCreateCount = 0;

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
    constructor(duration = 0.25, contextState = 'running') {
      this.buffer = { duration };
      this.context = { state: contextState };
    }
    start() {}
  }

  class MockAudioContext {
    constructor() {
      audioCtxCreateCount += 1;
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
    getOscCount: () => oscCount,
    getAudioCtxCreateCount: () => audioCtxCreateCount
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

  // 2. Default 1 200.00 € balance, zero AudioContext at boot, persistence across reload, Alt+R & Alt+B
  const sharedStorage = {};
  let env = bootEnvironment(sharedStorage);
  let ctrl = env.sandbox.__subwaySlotController;
  assert.equal(env.getAudioCtxCreateCount(), 0, 'Must NEVER create AudioContext before user gesture');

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

  // 4. 160x90 Real Coin Replacement, yellow train stripe rejection, HiDPI 8-point HD starbursts & frame-to-frame coordinate lock!
  assert.equal(env.dom.document.getElementById('ss-track-items-layer'), null);
  const overlayCanvas = env.dom.document.getElementById('ss-ingame-2d-overlay');
  assert.ok(overlayCanvas);
  env.windowObj.devicePixelRatio = 2;

  function makeCoinFrame160x90(rects = []) {
    const b = new Uint8Array(160 * 90 * 4);
    for (let y = 0; y < 90; y++) {
      for (let x = 0; x < 160; x++) {
        const idx = (y * 160 + x) * 4;
        b[idx] = 150;
        b[idx + 1] = 115;
        b[idx + 2] = 85;
        b[idx + 3] = 255;
      }
    }
    for (const [x0, y0, x1, y1] of rects) {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const idx = (y * 160 + x) * 4;
          b[idx] = 245;
          b[idx + 1] = 200;
          b[idx + 2] = 20;
        }
      }
    }
    return b;
  }

  // Yellow train roof/stripe (22x5, > 9px) MUST be ignored while real 4x4 gold coin on lane 0 IS extracted!
  const stripeAndCoin = makeCoinFrame160x90([
    [60, 32, 82, 36], // 23x5 yellow train stripe -> REJECTED!
    [55, 36, 58, 39]  // 4x4 real gold coin on left lane (x ~ 0.356, y ~ 0.422) -> ACCEPTED!
  ]);
  const extracted = ctrl.extractCoinBlobs160x90(stripeAndCoin);
  assert.equal(extracted.length, 1, 'Must extract real 4x4 coin & reject 23x5 yellow train stripe');
  assert.equal(extracted[0].lane, 0);
  assert.ok(extracted[0].renderRadius >= 26 && extracted[0].diameterPx >= 52 && extracted[0].diameterPx <= 86);

  env.timers.advanceBy(260);
  env.dom.canvasDrawOps.length = 0;
  ctrl.processCoinFrame160x90(stripeAndCoin, env.timers.getNow());
  const trackedAfterFirst = ctrl.getTrackedCoins();
  assert.equal(trackedAfterFirst.length, 1, 'Must attach 1 tracked sprite onto real Unity coin');
  assert.equal(trackedAfterFirst[0].lane, 0);
  assert.ok(trackedAfterFirst[0].renderRadius >= 26, 'HD starburst radius must be >= 26px (52px+ diameter)');
  assert.equal(overlayCanvas.width, 2560, 'HiDPI overlay canvas must scale width by devicePixelRatio=2');
  assert.ok(env.dom.canvasDrawOps.some((o) => o.op === 'setTransform' && o.a === 2 && o.d === 2));
  assert.ok(env.dom.canvasDrawOps.some((o) => o.op === 'moveTo') && env.dom.canvasDrawOps.some((o) => o.op === 'lineTo'), 'Must trace HD vector polygon');

  // strokeText MUST be drawn BEFORE fillText
  const strokeOpIdx = env.dom.canvasDrawOps.findIndex((o) => o.op === 'strokeText');
  const fillOpIdx = env.dom.canvasDrawOps.findIndex((o) => o.op === 'fillText');
  assert.ok(strokeOpIdx !== -1 && fillOpIdx > strokeOpIdx, 'Canvas 2D must draw strokeText before fillText');

  // REAL_INGAME_COIN_PICKUP must NEVER destroy distant tracked coin (yNorm < 0.62)
  const balWhileDistant = ctrl.getSlotState().balance;
  new env.MockAudioBufferSourceNode(0.24, 'running').start();
  assert.equal(ctrl.getTrackedCoins().length, 1, 'Audio pickup must NEVER collect distant coin');
  assert.equal(ctrl.getSlotState().balance, balWhileDistant);

  // Move real coin down frame-by-frame within ±12 grid tolerance on lane 0 while player is on lane 2 -> miss silently!
  env.timers.advanceBy(40);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([[53, 47, 57, 51]]), env.timers.getNow());
  assert.equal(ctrl.getTrackedCoins().length, 1);
  assert.ok(ctrl.getTrackedCoins()[0].yNorm > 0.50);

  // Coin exits past yNorm > 0.80 -> removed silently with ZERO payout!
  env.timers.advanceBy(40);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([[52, 61, 56, 65]]), env.timers.getNow());
  env.timers.advanceBy(40);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([]), env.timers.getNow()); // lane 0 while playerLane=2 -> 0ms wait? Wait: 90ms clean miss!
  env.timers.advanceBy(100);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([]), env.timers.getNow());
  assert.equal(ctrl.getTrackedCoins().length, 0, 'Missed coin cleanly clears without credit');
  assert.equal(ctrl.getSlotState().balance, balWhileDistant, 'Missing coin must NEVER credit balance');

  // 5. Realistic slot math & PROFIT-ONLY popup ("+0.78 €", ZERO "1.5X!" or "(x1.50)")
  const popupLayer = env.dom.document.getElementById('ss-popup-layer');
  popupLayer.children.length = 0;

  // Test bet = 50 €, 1.2X -> +10.00 € profit-only popup when eaten by Jake in yNorm 0.64..0.80!
  const collectToken = ctrl.lockCoinToken({ lane: 2 }, { kind: 'multiplier', value: 1.2, lane: 2, yNorm: 0.70, coinRadius: 20 }, env.timers.getNow());
  const balBeforeCollect = ctrl.getSlotState().balance;
  const multBeforeCollect = ctrl.getCurrentMultiplier();
  env.timers.advanceBy(16);
  // Real coin eaten by Jake (disappears inside yNorm 0.64..0.80 on active playerLane=2) -> instant collection!
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([]), env.timers.getNow());
  assert.equal(collectToken.collected, true);
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeCollect + 10).toFixed(2)));
  assert.ok(Math.abs((ctrl.getCurrentMultiplier() - multBeforeCollect) - 0.20) <= 0.03);
  assert.equal(env.dom.document.getElementById('ss-wallet-card').className, 'ss-balance-flash');
  const profitPopup1 = popupLayer.children.find((p) => p.className && p.className.includes('ss-money-popup'));
  assert.ok(profitPopup1 && profitPopup1.textContent === '+10.00 €', `Popup must be profit-only "+10.00 €", got "${profitPopup1 && profitPopup1.textContent}"`);
  assert.equal(/x|X|\(|\)/.test(profitPopup1.textContent), false, 'Popup must NOT include "1.5X!" or "(x...)"');

  // 6. Crash MUST burn unsettled round winnings; then test 1.56 € + 1.5X (+0.78 €) + Seamless In-Run Cash Out!
  assert.equal(ctrl.getRunBaseBalance(), 1150);
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(ctrl.getState(), 'CRASHED_MASKED');
  assert.equal(ctrl.getSlotState().balance, 1150, 'Train crash MUST burn unsettled run winnings back to runBaseBalance (1150)');
  assert.equal(env.dom.document.getElementById('ss-balance-value').textContent, 'БАЛАНС: 1 150.00 €');

  const balBeforeSmallBet = ctrl.getSlotState().balance; // 1150
  env.dom.document.getElementById('ss-bet-input').value = '1.56';
  env.dom.document.getElementById('ss-bet-input').dispatchEvent({ type: 'change' });
  assert.equal(ctrl.startBetRun(), true);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');

  popupLayer.children.length = 0;
  const smallToken = ctrl.lockCoinToken({ lane: 1 }, { kind: 'multiplier', value: 1.5, lane: 1, yNorm: 0.50 }, env.timers.getNow());
  new env.MockAudioBufferSourceNode(0.24, 'running').start(); // yNorm=0.50 < 0.62 -> must wait until at Jake's feet!
  assert.equal(smallToken.collected, false, 'Audio pickup must wait until yNorm >= 0.62');
  env.timers.advanceBy(400);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([[78, 51, 82, 54]]), env.timers.getNow()); // yNorm ~ 0.59 on lane 1 (step +8 cells)
  env.timers.advanceBy(60);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([[78, 60, 82, 64]]), env.timers.getNow()); // yNorm ~ 0.69 on lane 1 (step +9.5 cells)
  assert.equal(smallToken.collected, false);
  new env.MockAudioBufferSourceNode(0.24, 'running').start();
  assert.equal(smallToken.collected, true);
  assert.equal(ctrl.getSlotState().balance, Number((balBeforeSmallBet - 1.56 + 0.78).toFixed(2)), '1.56 * 0.50 = +0.78 € exact profit');
  const smallPopup = popupLayer.children.find((p) => p.className && p.className.includes('ss-money-popup'));
  assert.ok(smallPopup && smallPopup.textContent === '+0.78 €', `Popup must be strictly "+0.78 €", got "${smallPopup && smallPopup.textContent}"`);

  // Lock winged-crown 3D "ЗАБРАТЬ" booster (diameter 76..96px) -> collect at Jake's feet -> SEAMLESS IN-RUN CASHOUT!
  popupLayer.children.length = 0;
  const chestToken = ctrl.lockCoinToken({ lane: 1 }, { kind: 'cashout', lane: 1, yNorm: 0.69, coinRadius: 24 }, env.timers.getNow());
  assert.equal(chestToken.label, 'ЗАБРАТЬ');
  assert.ok(chestToken.renderRadius >= 38 && chestToken.diameterPx >= 76 && chestToken.diameterPx <= 96);
  ctrl.processCoinFrame160x90(makeCoinFrame160x90([]), env.timers.getNow()); // eaten at yNorm=0.69 -> seamless cashout!
  assert.equal(chestToken.collected, true);
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED', 'Seamless in-run cashout MUST keep Jake running unmasked!');
  assert.equal(ctrl.getStatus(), 'RUNNING');
  assert.equal(env.dom.document.getElementById('ss-casino-curtain').style.display, 'none', 'Curtain MUST NOT open on in-run cashout!');
  assert.equal(ctrl.hasActiveStake(), false, 'Manual cashout disarms stake safely');
  assert.equal(ctrl.getCurrentMultiplier(), 1.0, 'Multiplier resets cleanly to 1.00x after in-run cashout');
  assert.equal(env.dom.document.getElementById('ss-main-action-btn').className, '', 'Button resets to golden СДЕЛАТЬ СТАВКУ');
  const cashoutBanner = popupLayer.children.find((p) => p.className && p.className.includes('ss-cashout-banner'));
  assert.ok(cashoutBanner && cashoutBanner.textContent.includes('ВЫИГРЫШ ЗАБРАН: +'), 'Top celebratory cashout banner must appear');
  const bankedBalance = ctrl.getSlotState().balance;
  assert.ok(bankedBalance >= Number((balBeforeSmallBet - 1.56 + 2.34).toFixed(2)));

  // Crash AFTER manual cashout while unarmed -> must NOT lose banked balance or show bet burned!
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(ctrl.getSlotState().balance, bankedBalance, 'Unarmed crash after cashout must preserve banked balance');
  assert.equal(ctrl.getState(), 'IDLE_MASKED');

  // Seamless in-run re-bet & Auto-Play seamless re-arm on cashout
  assert.equal(ctrl.startBetRun(), true);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED');
  ctrl.toggleAutoPlay(true);
  assert.equal(ctrl.cashOutRun(), true);
  assert.equal(ctrl.getState(), 'RUNNING_UNMASKED', 'Auto-Play cashout keeps Jake running');
  assert.equal(ctrl.hasActiveStake(), true, 'Auto-Play seamlessly arms next stake immediately without curtain');
  ctrl.toggleAutoPlay(false);

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ 160x90 real coin tracking, stripe filter, HiDPI HD sprites, profit-only "+0.78 €" & seamless in-run cashout verified');
  console.log('ALL STEP 3 TESTS PASSED (100%)');
}

runTests();
