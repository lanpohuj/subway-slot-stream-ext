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

function createEventTargetMock(name) {
  const listeners = new Map();
  const dispatched = [];

  return {
    name,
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
  };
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

function fillRectRgba(buf, x0, y0, x1, y1, r, g, b, a = 255) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * 48 + x) * 4;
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
    constructor(duration = 0.25) {
      this.buffer = { duration };
      this.startedCount = 0;
    }
    start() {
      this.startedCount += 1;
    }
  }

  const canvasTarget = createEventTargetMock('canvas');
  const canvas = Object.assign(canvasTarget, {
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

  const documentTarget = createEventTargetMock('document');
  const document = Object.assign(documentTarget, {
    documentElement: { classList },
    querySelector(selector) {
      if (selector.includes('canvas')) return canvas;
      return null;
    }
  });

  const windowTarget = createEventTargetMock('window');
  const windowObj = Object.assign(windowTarget, {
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
      this._propagationStopped = false;
      this._immediateStopped = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  }

  class MockPointerOrMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.target = init.target || null;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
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
    AudioBufferSourceNode: MockAudioBufferSourceNode,
    KeyboardEvent: MockKeyboardEvent,
    MouseEvent: MockPointerOrMouseEvent,
    PointerEvent: MockPointerOrMouseEvent,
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
    MockAudioBufferSourceNode,
    MockPointerOrMouseEvent
  };
}

async function runTests() {
  console.log('Running Step 1 tests...');

  // 1. Validate manifest & zero gl.readPixels / zero synthetic canvas mouse clicks
  assert.ok(fs.existsSync(MANIFEST_PATH));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Subway Surfers Casino Slot Stream Engine');
  assert.equal(manifest.content_scripts.length, 2);

  const pageHookCode = fs.readFileSync(PAGE_HOOK_PATH, 'utf8');
  const contentSlotCode = fs.readFileSync(CONTENT_SLOT_PATH, 'utf8');
  new vm.Script(pageHookCode, { filename: 'page-hook.js' });
  new vm.Script(contentSlotCode, { filename: 'content-slot.js' });
  assert.equal(/readPixels/i.test(pageHookCode), false, 'Must NOT call gl.readPixels');
  assert.equal(/new\s+(MouseEvent|PointerEvent)/i.test(pageHookCode), false, 'Must NOT dispatch synthetic MouseEvent/PointerEvent on canvas');
  console.log('✓ manifest.json, syntax, zero gl.readPixels & zero synthetic canvas clicks verified');

  // 2. Boot page-hook.js & verify localStorage seeding
  const env = createBrowserSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(pageHookCode, env.sandbox);

  assert.equal(env.windowObj.__SUBWAY_SLOT_HOOK_INSTALLED__, true);
  assert.equal(env.lsMap.get('hoverboards'), '99999');
  assert.equal(env.lsMap.get('coins'), '999999');

  // 3. Verify capture-phase mouse/pointer/touch blocker on <canvas>
  let canvasListenerFired = false;
  env.windowObj.addEventListener('click', () => {
    canvasListenerFired = true;
  });
  for (const evtType of ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'touchstart']) {
    const evt = new env.MockPointerOrMouseEvent(evtType, { target: env.canvas, bubbles: true, cancelable: true });
    env.windowObj.dispatchEvent(evt);
    assert.equal(evt.defaultPrevented, true, `${evtType} on CANVAS must be preventDefault-ed`);
    assert.equal(evt._immediateStopped, true, `${evtType} on CANVAS must be stopImmediatePropagation-ed`);
  }
  assert.equal(canvasListenerFired, false, 'Canvas click must never bubble to Unity listeners');
  console.log('✓ Capture-phase blocker for all canvas pointer/mouse/touch events verified');

  // 4. Emulate PokiSDK & verify Space-only menu advancement + Space block during run
  env.windowObj.PokiSDK = {
    commercialBreak: () => new Promise(() => {}),
    rewardedBreak: () => new Promise(() => {}),
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };

  assert.equal(await env.windowObj.PokiSDK.commercialBreak(), undefined);
  assert.equal(await env.windowObj.PokiSDK.rewardedBreak(), false);

  env.windowObj.PokiSDK.gameLoadingFinished();
  env.canvas.dispatched.length = 0;
  env.timers.advanceBy(700);
  assert.ok(env.canvas.dispatched.some((e) => e.type === 'keydown' && e.keyCode === 32), '700ms retry sends Space');
  assert.equal(env.canvas.dispatched.some((e) => e.type === 'click'), false, '700ms retry NEVER clicks canvas with mouse');

  let unityReceivedSpaceWhileRunning = false;
  env.windowObj.addEventListener('keydown', (e) => {
    if (e.code === 'Space') unityReceivedSpaceWhileRunning = true;
  });

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(env.windowObj.__subwaySlotIsRunning(), true);
  assert.equal(env.classList.contains('ss-run-active'), true);
  assert.equal(env.classList.contains('ss-mask-menus'), false);

  const runningSpaceEvt = new env.sandbox.KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32 });
  env.windowObj.dispatchEvent(runningSpaceEvt);
  assert.equal(runningSpaceEvt.defaultPrevented, true);
  assert.equal(runningSpaceEvt._immediateStopped, true);
  assert.equal(unityReceivedSpaceWhileRunning, false);
  console.log('✓ Space-only menu advancement and active-run Space blocker verified');

  // 5. Verify WebAudio AudioBufferSourceNode.prototype.start coin pickup hook (0.04 < duration < 0.65, 450ms throttle)
  env.postedMessages.length = 0;
  const longMusic = new env.MockAudioBufferSourceNode(5.0);
  longMusic.start();
  assert.equal(
    env.postedMessages.some((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP'),
    false,
    'Long music buffers must not trigger coin pickup'
  );

  const coin1 = new env.MockAudioBufferSourceNode(0.22);
  coin1.start();
  assert.equal(
    env.postedMessages.filter((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP').length,
    1,
    'Short coin SFX must emit REAL_INGAME_COIN_PICKUP'
  );

  // Throttled within 450ms
  env.timers.advanceClockOnly(200);
  new env.MockAudioBufferSourceNode(0.18).start();
  assert.equal(
    env.postedMessages.filter((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP').length,
    1,
    'Coin pickups within 450ms must be throttled'
  );

  // Emits again after 450ms
  env.timers.advanceClockOnly(300);
  new env.MockAudioBufferSourceNode(0.18).start();
  assert.equal(
    env.postedMessages.filter((m) => m.data.type === 'REAL_INGAME_COIN_PICKUP').length,
    2
  );
  console.log('✓ AudioBufferSourceNode.prototype.start coin hook & 450ms throttle verified');

  // 6. Verify 48x48 offscreen 2D radar analyzer (gravel vs train obstacle, gold coins, menu rectangle)
  const buf = new Uint8Array(48 * 48 * 4);
  // Fill all 3 lanes with open gravel (R: 160, G: 125, B: 85)
  fillRectRgba(buf, 0, 0, 47, 47, 160, 125, 85);
  // Put an oncoming blue/red train on center lane (x = 23..25, y = 22..31)
  fillRectRgba(buf, 23, 22, 25, 31, 30, 80, 210);
  // Put gold coins (R: 245, G: 205, B: 20) on right lane (x = 28..31, y = 24..28)
  fillRectRgba(buf, 28, 24, 31, 28, 245, 205, 20);

  env.postedMessages.length = 0;
  const scan = env.windowObj.__subwaySlotAnalyzeRadarBuffer(buf);
  assert.deepEqual(JSON.parse(JSON.stringify(scan.obstacles)), [false, true, false], 'Center train must be detected');
  assert.deepEqual(JSON.parse(JSON.stringify(scan.lanesOpen)), [true, false, true], 'Left and right lanes must be open');
  assert.equal(scan.coinLane, 2, 'Gold coins on right lane must be detected');
  assert.ok(scan.coinXPercent > 58 && scan.coinXPercent < 70);
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RADAR_SCAN'));

  // Put giant white menu box in center (x = 16..31, y = 14..32) -> 0ms crash/mask recovery
  fillRectRgba(buf, 16, 14, 31, 32, 245, 245, 245);
  env.postedMessages.length = 0;
  const menuScan = env.windowObj.__subwaySlotAnalyzeRadarBuffer(buf);
  assert.equal(menuScan.menuDetected, true);
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false);
  assert.equal(env.classList.contains('ss-mask-menus'), true);
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED' && m.data.reason === 'radar_menu_popup'));
  console.log('✓ 48x48 radar (open gravel vs train, gold coins, 0ms menu detection) verified');

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('ALL STEP 1 TESTS PASSED (100%)');
}

runTests().catch((err) => {
  console.error('STEP 1 TEST FAILED:', err);
  process.exit(1);
});
