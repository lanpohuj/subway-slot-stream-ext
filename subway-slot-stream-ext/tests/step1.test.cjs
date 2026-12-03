'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(EXT_DIR, 'manifest.json');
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
    const origStop = event.stopPropagation;
    const origStopImm = event.stopImmediatePropagation;
    event.stopPropagation = () => {
      event._propagationStopped = true;
      if (typeof origStop === 'function') origStop.call(event);
    };
    event.stopImmediatePropagation = () => {
      stopped = true;
      event._immediateStopped = true;
      if (typeof origStopImm === 'function') origStopImm.call(event);
    };
    for (const item of ordered) {
      if (stopped) break;
      item.fn.call(this, event);
    }
    return !event.defaultPrevented;
  }
}

function createClassListMock() {
  const set = new Set();
  return {
    add(...tokens) {
      for (const t of tokens) set.add(t);
    },
    remove(...tokens) {
      for (const t of tokens) set.delete(t);
    },
    contains(token) {
      return set.has(token);
    }
  };
}

function fillRect64(buf, x0, y0, x1, y1, r, g, b, a = 255) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * 64 + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
}

function fillRectGrid(buf, w, x0, y0, x1, y1, r, g, b, a = 255) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * w + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
}

function createBrowserSandbox() {
  const timers = createTimerScheduler();
  const postedMessages = [];
  const classList = createClassListMock();
  const consoleLogs = [];
  const lsMap = new Map();

  const localStorageMock = {
    get length() {
      return lsMap.size;
    },
    key(idx) {
      return [...lsMap.keys()][idx] || null;
    },
    getItem(k) {
      return lsMap.has(k) ? lsMap.get(k) : null;
    },
    setItem(k, v) {
      lsMap.set(k, String(v));
    }
  };

  class MockAudioBufferSourceNode {
    constructor(duration = 0.25, contextState = 'running') {
      this.buffer = { duration };
      this.context = { state: contextState };
    }
    start() {}
  }

  let capturedWebglAttrs = null;
  class MockHTMLCanvasElement {}
  MockHTMLCanvasElement.prototype.getContext = function (type, attrs) {
    capturedWebglAttrs = { type, attrs };
    return {};
  };

  const canvas = Object.assign(new MockEventTarget(), {
    tagName: 'CANVAS',
    width: 1000,
    height: 600,
    focused: false,
    focus() {
      this.focused = true;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1000, height: 600 };
    }
  });

  const elementsById = new Map();
  let drawImageCalls = 0;

  function makeElement(tagName) {
    const tag = String(tagName || 'div').toUpperCase();
    const el = Object.assign(new MockEventTarget(), {
      tagName: tag,
      id: '',
      className: '',
      width: 0,
      height: 0,
      style: {},
      children: [],
      parentNode: null,
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      getContext(type) {
        if (type === '2d') {
          return {
            drawImage() {
              drawImageCalls += 1;
            }
          };
        }
        return null;
      }
    });
    return el;
  }

  const body = makeElement('body');
  const document = Object.assign(new MockEventTarget(), {
    documentElement: { classList },
    body,
    getElementById(id) {
      if (elementsById.has(id)) return elementsById.get(id);
      return body.children.find((c) => c.id === id) || null;
    },
    createElement(tag) {
      return makeElement(tag);
    },
    querySelector(selector) {
      if (selector === '#ss-3d-freeze-backdrop') return this.getElementById('ss-3d-freeze-backdrop');
      if (selector.includes('canvas')) return canvas;
      return null;
    }
  });

  const windowObj = Object.assign(new MockEventTarget(), {
    document,
    localStorage: localStorageMock,
    AudioBufferSourceNode: MockAudioBufferSourceNode,
    postMessage(data, targetOrigin) {
      postedMessages.push({ data, targetOrigin });
      windowObj.dispatchEvent({
        type: 'message',
        data,
        origin: '*',
        source: windowObj
      });
    }
  });

  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key || '';
      this.code = init.code || '';
      this.keyCode = init.keyCode ?? 0;
      this.which = init.which ?? 0;
      this.charCode = init.charCode ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this._immediateStopped = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class MockMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.target = init.target || null;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
      this.button = init.button ?? 0;
      this.buttons = init.buttons ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this._propagationStopped = false;
      this._immediateStopped = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  const mockConsole = {
    log(...args) {
      consoleLogs.push(args.join(' '));
    },
    error: console.error.bind(console)
  };

  const FakeDate = class extends Date {
    static now() {
      return timers.getNow();
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    HTMLCanvasElement: MockHTMLCanvasElement,
    EventTarget: MockEventTarget,
    AudioBufferSourceNode: MockAudioBufferSourceNode,
    KeyboardEvent: MockKeyboardEvent,
    PointerEvent: MockMouseEvent,
    MouseEvent: MockMouseEvent,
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
    setTimeout: timers.fakeSetTimeout,
    clearTimeout: timers.fakeClearTimeout,
    setInterval: timers.fakeSetInterval,
    clearInterval: timers.fakeClearInterval,
    console: mockConsole
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;

  return {
    sandbox,
    timers,
    windowObj,
    document,
    canvas,
    classList,
    postedMessages,
    lsMap,
    getDrawImageCalls: () => drawImageCalls,
    getCapturedWebglAttrs: () => capturedWebglAttrs,
    MockAudioBufferSourceNode,
    MockMouseEvent
  };
}

async function runTests() {
  console.log('Running Step 1 tests...');

  // 1. Validate manifest & zero gl.readPixels & zero freeze backdrop
  assert.ok(fs.existsSync(MANIFEST_PATH));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Subway Surfers Casino Slot Stream Engine');
  assert.equal(manifest.content_scripts.length, 2);

  const pageHookCode = fs.readFileSync(PAGE_HOOK_PATH, 'utf8');
  const contentSlotCode = fs.readFileSync(CONTENT_SLOT_PATH, 'utf8');
  const cssCode = fs.readFileSync(path.join(EXT_DIR, 'slot-styles.css'), 'utf8');
  new vm.Script(pageHookCode, { filename: 'page-hook.js' });
  new vm.Script(contentSlotCode, { filename: 'content-slot.js' });
  assert.equal(/readPixels/i.test(pageHookCode), false, 'Must NOT call gl.readPixels');
  assert.equal(/ss-3d-freeze-backdrop|freezeCanvas|freezeCtx/i.test(pageHookCode + contentSlotCode + cssCode), false, 'Freeze backdrop must be completely removed');
  console.log('✓ manifest.json, syntax, zero gl.readPixels, and zero #ss-3d-freeze-backdrop verified');

  // 2. Boot page-hook.js & verify Emscripten EventTarget.prototype.addEventListener Space blocker
  const env = createBrowserSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(pageHookCode, env.sandbox);

  assert.equal(env.windowObj.__SUBWAY_SLOT_HOOK_INSTALLED__, true);
  assert.equal(env.windowObj.__ssBlockUnitySpace, true, 'Unity Space must be blocked by default');
  assert.equal(env.document.getElementById('ss-3d-freeze-backdrop'), null, 'Must never create #ss-3d-freeze-backdrop canvas');
  assert.equal(env.lsMap.get('hoverboards'), '99999');

  // Simulate Emscripten registering Unity's keydown/keyup listeners
  let emscriptenReceivedSpaceCount = 0;
  let emscriptenReceivedSpaceKeyupCount = 0;
  let emscriptenReceivedArrowCount = 0;
  env.windowObj.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.keyCode === 32) emscriptenReceivedSpaceCount += 1;
    if (e.code === 'ArrowLeft') emscriptenReceivedArrowCount += 1;
  });
  env.windowObj.addEventListener('keyup', (e) => {
    if (e.code === 'Space' || e.keyCode === 32) emscriptenReceivedSpaceKeyupCount += 1;
  });

  const blockedSpaceEvt = new env.sandbox.KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32 });
  env.windowObj.dispatchEvent(blockedSpaceEvt);
  assert.equal(emscriptenReceivedSpaceCount, 0, 'Emscripten listener must NEVER receive Space while __ssBlockUnitySpace=true');
  assert.equal(blockedSpaceEvt.defaultPrevented, true);

  // Arrow keys still pass straight to Emscripten!
  env.windowObj.dispatchEvent(new env.sandbox.KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 }));
  assert.equal(emscriptenReceivedArrowCount, 1, 'Arrows must pass to Emscripten normally');

  // Start Run trigger: focus canvas + unlock Space + keydown + PLAY (0.58, 0.84) + 20ms keyup + re-lock
  env.canvas.dispatched.length = 0;
  env.canvas.focused = false;
  env.windowObj.__subwaySlotTriggerUnityStartRun();
  assert.equal(env.canvas.focused, true, 'StartRun trigger must call unityCanvas.focus()');
  assert.equal(emscriptenReceivedSpaceCount, 1, 'Space keydown must reach Unity during StartRun trigger');
  assert.ok(
    env.canvas.dispatched.some((e) => e.type === 'click' && e.clientX === 1000 * 0.58 && e.clientY === 600 * 0.84),
    'StartRun trigger must also click green PLAY button at (0.58, 0.84)'
  );
  env.timers.advanceBy(25);
  assert.equal(emscriptenReceivedSpaceKeyupCount, 1, 'Space keyup must reach Unity 20ms after keydown');
  assert.equal(env.windowObj.__ssBlockUnitySpace, true, '__ssBlockUnitySpace must re-lock after keyup');
  console.log('✓ Emscripten Space blocker, unityCanvas.focus(), 20ms keyup & PLAY (0.58, 0.84) verified');

  // 3. Verify single click allowed, dblclick & <400ms rapid repeat click blocked during active run
  env.windowObj.PokiSDK = {
    commercialBreak: () => new Promise(() => {}),
    rewardedBreak: () => new Promise(() => {}),
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };

  assert.equal(await env.windowObj.PokiSDK.commercialBreak(), undefined);
  assert.equal(await env.windowObj.PokiSDK.rewardedBreak(), false);

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(env.windowObj.__subwaySlotIsRunning(), true);
  assert.equal(env.windowObj.__ssIsActuallyRunning, true);

  // dblclick on canvas must be blocked
  const dblEvt = new env.MockMouseEvent('dblclick', { target: env.canvas, bubbles: true, cancelable: true });
  env.windowObj.dispatchEvent(dblEvt);
  assert.equal(dblEvt.defaultPrevented, true, 'dblclick on canvas must be blocked');

  // First single mousedown allowed; second within < 400ms blocked
  const down1 = new env.MockMouseEvent('mousedown', { target: env.canvas, bubbles: true, cancelable: true });
  env.windowObj.dispatchEvent(down1);
  assert.equal(down1.defaultPrevented, false, 'First single mousedown is allowed');

  env.timers.advanceClockOnly(150);
  const down2 = new env.MockMouseEvent('mousedown', { target: env.canvas, bubbles: true, cancelable: true });
  env.windowObj.dispatchEvent(down2);
  assert.equal(down2.defaultPrevented, true, 'Rapid repeat mousedown (<400ms) must be blocked');

  // 4. Verify PLAY (0.58, 0.84) and Hoverboard X (0.358, 0.252) single clicks + 550ms wait loop until canvas motion
  env.canvas.dispatched.length = 0;
  env.windowObj.__subwaySlotTriggerUnityStartRun();
  env.timers.advanceBy(55);
  const playClicks = env.canvas.dispatched.filter((e) => e.type === 'click');
  assert.ok(playClicks.some((c) => c.clientX === 1000 * 0.58 && c.clientY === 600 * 0.84));

  env.canvas.dispatched.length = 0;
  env.windowObj.__subwaySlotClickHoverboardClose();
  const closeClick = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.ok(closeClick);
  assert.equal(closeClick.clientX, 1000 * 0.358);
  assert.equal(closeClick.clientY, 600 * 0.252);
  console.log('✓ Canvas dblclick/400ms guard, PLAY (0.58, 0.84) & X (0.358, 0.252) verified');

  // 4b. Verify synchronized 550ms start wait -> canvas pixel motion (>3% diff, no white Score sheet) confirms run
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false);
  env.document.documentElement.setAttribute = () => {};
  env.canvas.dispatched.length = 0;
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'WAITING_FOR_UNITY_START' }, '*');
  assert.equal(env.windowObj.__subwaySlotIsWaitingStart(), true);

  const staticWhiteBuf = new Uint8Array(64 * 64 * 4);
  fillRect64(staticWhiteBuf, 0, 0, 63, 63, 155, 120, 85);
  fillRect64(staticWhiteBuf, 20, 14, 44, 50, 245, 245, 245); // white Score sheet
  const whiteScan = env.windowObj.__subwaySlotCheckCanvasMotion(staticWhiteBuf);
  assert.equal(whiteScan.centerHasWhiteModal, true);
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false, 'Must NOT start run while white Score sheet is visible');

  // Advance 600ms while waiting -> repeats Space + PLAY (0.58, 0.84) at 550ms
  env.timers.advanceBy(600);
  assert.ok(
    env.canvas.dispatched.filter((e) => e.type === 'click' && e.clientX === 1000 * 0.58).length >= 2,
    'Start pipeline must retry every 550ms while Unity is not moving'
  );

  // Two clear moving frames (>3% pixel diff, zero white modal) trigger RUN_STARTED automatically!
  const clearFrame1 = new Uint8Array(64 * 64 * 4);
  fillRect64(clearFrame1, 0, 0, 63, 63, 155, 120, 85);
  env.windowObj.__subwaySlotCheckCanvasMotion(clearFrame1);
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false, 'Single static snapshot does not trigger motion start yet');

  const clearFrame2 = new Uint8Array(64 * 64 * 4);
  fillRect64(clearFrame2, 0, 0, 63, 63, 155, 120, 85);
  fillRect64(clearFrame2, 0, 40, 63, 55, 200, 145, 100); // > 20% road pixel change
  env.postedMessages.length = 0;
  env.windowObj.__subwaySlotCheckCanvasMotion(clearFrame2);
  assert.equal(env.windowObj.__subwaySlotIsRunning(), true, '>3% pixel diff & clear center confirms Unity start');
  assert.equal(env.windowObj.__ssBlockUnitySpace, true);
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_STARTED'));
  console.log('✓ 550ms retry & >3% live canvas motion start confirmation verified');

  // 5. Verify 64x64 Motion (>300ms freeze), Modal & 3-Lane Radar Detector
  // Frame 1: moving road + center obstacle + upper gold coins on lane 2 (x = 37..43, y = 24..31)
  const buf1 = new Uint8Array(64 * 64 * 4);
  fillRect64(buf1, 0, 0, 63, 63, 155, 120, 85); // gravel
  fillRect64(buf1, 29, 32, 34, 42, 30, 80, 210); // center train obstacle
  fillRect64(buf1, 38, 25, 42, 29, 245, 200, 20); // gold coins on right lane

  const scan1 = env.windowObj.__subwaySlotCheckMotionAndModals(buf1);
  assert.equal(scan1.motionActive, true);
  assert.deepEqual(JSON.parse(JSON.stringify(scan1.obstacles)), [false, true, false]);
  assert.equal(scan1.upperCoinLane, 2);

  // Simulate frozen frames (<= 1.5% diff for > 300ms) -> UNITY_PAUSED_OR_MODAL
  env.postedMessages.length = 0;
  env.windowObj.__subwaySlotCheckMotionAndModals(buf1); // 100ms
  env.windowObj.__subwaySlotCheckMotionAndModals(buf1); // 200ms
  env.windowObj.__subwaySlotCheckMotionAndModals(buf1); // 300ms
  const scanFrozen = env.windowObj.__subwaySlotCheckMotionAndModals(buf1); // 400ms (>300ms)
  assert.equal(scanFrozen.frozen, true);
  assert.equal(env.windowObj.__ssIsActuallyRunning, false);
  assert.ok(env.postedMessages.some((m) => m.data.type === 'UNITY_PAUSED_OR_MODAL' && m.data.frozen === true));

  // Simulate blue "Need Hoverboards?" dialog + red X -> clicks (0.358, 0.252) immediately!
  const blueBuf = new Uint8Array(64 * 64 * 4);
  fillRect64(blueBuf, 0, 0, 63, 63, 155, 120, 85);
  fillRect64(blueBuf, 22, 16, 42, 48, 30, 165, 235); // blue dialog
  fillRect64(blueBuf, 22, 15, 24, 17, 235, 30, 30); // red X
  env.canvas.dispatched.length = 0;
  const blueScan = env.windowObj.__subwaySlotCheckMotionAndModals(blueBuf);
  assert.equal(blueScan.hoverboardModal, true);
  assert.ok(
    env.canvas.dispatched.some((e) => e.type === 'click' && e.clientX === 1000 * 0.358),
    'Blue Hoverboard modal must immediately trigger red X click'
  );

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ 64x64 motion freeze (>300ms), blue Hoverboard modal killer & 3-lane radar verified');

  // 6. Verify 96x54 Real-Time Gold Coin Cluster Extractor (R>235, G>=170 && G<=225, B<55, 22..52px scaling)
  const buf96 = new Uint8Array(96 * 54 * 4);
  fillRectGrid(buf96, 96, 0, 0, 95, 53, 155, 120, 85); // gravel world
  fillRectGrid(buf96, 96, 36, 15, 38, 17, 245, 200, 20); // far left coin cluster
  fillRectGrid(buf96, 96, 62, 34, 65, 38, 245, 195, 25); // close right coin cluster
  const coinScan = env.windowObj.__subwaySlotCheckMotionAndModals(buf96, Date.now(), 96, 54);
  assert.equal(coinScan.sampleWidth, 96);
  assert.equal(coinScan.sampleHeight, 54);
  assert.equal(coinScan.coinClusters.length, 2, 'Must detect both gold coin clusters');
  assert.equal(coinScan.coinClusters[0].lane, 0);
  assert.equal(coinScan.coinClusters[1].lane, 2);
  assert.ok(coinScan.coinClusters[0].diameterPx >= 22 && coinScan.coinClusters[0].diameterPx < coinScan.coinClusters[1].diameterPx);
  assert.ok(coinScan.coinClusters[1].diameterPx <= 52);
  console.log('✓ 96x54 real-time coin cluster extraction & depth scaling (22..52px) verified');

  // 7. Verify HTMLCanvasElement.prototype.getContext preserveDrawingBuffer:true & AudioBufferSourceNode suspended guard
  const testCanvasInstance = new env.sandbox.HTMLCanvasElement();
  testCanvasInstance.getContext('webgl2', { alpha: false });
  assert.equal(env.getCapturedWebglAttrs().type, 'webgl2');
  assert.equal(env.getCapturedWebglAttrs().attrs.preserveDrawingBuffer, true, 'WebGL must patch preserveDrawingBuffer: true');

  env.windowObj.PokiSDK.gameplayStart();
  env.postedMessages.length = 0;
  new env.MockAudioBufferSourceNode(0.24, 'suspended').start();
  assert.equal(
    env.postedMessages.some((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP'),
    false,
    'Suspended AudioContext must NEVER emit coin pickup or trigger autoplay error'
  );
  new env.MockAudioBufferSourceNode(0.24, 'running').start();
  assert.equal(
    env.postedMessages.some((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP'),
    true,
    'Running AudioContext must emit coin pickup cleanly'
  );

  // 8. Verify strict 0ms SaveMe/Score white box crash + curtain lock EVEN if gameplayStart fires until center clear!
  env.postedMessages.length = 0;
  const saveMeWhiteBuf = new Uint8Array(64 * 64 * 4);
  fillRect64(saveMeWhiteBuf, 0, 0, 63, 63, 155, 120, 85);
  fillRect64(saveMeWhiteBuf, 23, 17, 40, 44, 215, 222, 226); // light-gray Save me! / Score sheet inside 38..62% x 28..68%
  const saveMeScan = env.windowObj.__subwaySlotCheckCanvasMotion(saveMeWhiteBuf, env.timers.getNow(), 64, 64);
  assert.equal(saveMeScan.centerHasWhiteModal, true, 'Must detect light-gray SaveMe/Score sheet (R>195, G>200, B>200, |R-B|<25)');
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false, 'Center SaveMe sheet during run MUST crash immediately at 0ms');
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED' && m.data.reason === 'center_white_modal'));

  // Even if PokiSDK.gameplayStart() fires while white modal is still visible, MUST refuse reveal until center clears!
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false, 'Must NEVER reveal canvas while SaveMe/Score sheet lingers');
  assert.ok(env.postedMessages.some((m) => m.data.type === 'UNITY_CENTER_WHITE_MODAL'));

  // Once white modal clears cleanly -> UNITY_CENTER_CLEAR + pending reveal fires RUN_STARTED!
  env.postedMessages.length = 0;
  const cleanRoadBuf = new Uint8Array(64 * 64 * 4);
  fillRect64(cleanRoadBuf, 0, 0, 63, 63, 155, 120, 85);
  fillRect64(cleanRoadBuf, 28, 22, 31, 25, 245, 200, 20); // real gold coin on center rail must NOT trigger crash
  const clearScan = env.windowObj.__subwaySlotCheckCanvasMotion(cleanRoadBuf, env.timers.getNow() + 60, 64, 64);
  assert.equal(clearScan.centerHasWhiteModal, false);
  assert.equal(env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED'), false, 'Center coins must NEVER trigger RUN_CRASHED');
  assert.ok(env.postedMessages.some((m) => m.data.type === 'UNITY_CENTER_CLEAR'));
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_STARTED'));

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_UNITY_START_WAIT' }, '*');
  console.log('✓ WebGL preserveDrawingBuffer:true, AudioContext guard & strict SaveMe/Score curtain lock verified');
  console.log('ALL STEP 1 TESTS PASSED (100%)');
}

runTests().catch((err) => {
  console.error('STEP 1 TEST FAILED:', err);
  process.exit(1);
});
