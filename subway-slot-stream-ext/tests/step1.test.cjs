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

  class MockMouseEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
      this.screenX = init.screenX ?? 0;
      this.screenY = init.screenY ?? 0;
      this.button = init.button ?? 0;
      this.buttons = init.buttons ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  }

  class MockPointerEvent extends MockMouseEvent {}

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
    KeyboardEvent: MockKeyboardEvent,
    MouseEvent: MockMouseEvent,
    PointerEvent: MockPointerEvent,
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
    lsMap
  };
}

async function runTests() {
  console.log('Running Step 1 tests...');

  // 1. Validate manifest.json
  assert.ok(fs.existsSync(MANIFEST_PATH), 'manifest.json must exist');
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Subway Surfers Casino Slot Stream Engine');
  assert.ok(manifest.permissions.includes('storage'));
  assert.deepEqual(manifest.host_permissions, ['*://testingherokuapp.github.io/*', '*://*.github.io/*']);
  assert.equal(manifest.content_scripts.length, 2);

  const expectedMatches = ['*://testingherokuapp.github.io/subwaysurfer*', '*://*.github.io/*subwaysurfer*'];
  const mainScript = manifest.content_scripts.find((cs) => cs.world === 'MAIN');
  const isolatedScript = manifest.content_scripts.find((cs) => cs.world === 'ISOLATED');
  assert.ok(mainScript && isolatedScript);
  assert.deepEqual(mainScript.matches, expectedMatches);
  assert.deepEqual(isolatedScript.matches, expectedMatches);

  // 2. Validate JS syntax and ZERO gl.readPixels calls (prevents GPU FPS stalls)
  const pageHookCode = fs.readFileSync(PAGE_HOOK_PATH, 'utf8');
  const contentSlotCode = fs.readFileSync(CONTENT_SLOT_PATH, 'utf8');
  new vm.Script(pageHookCode, { filename: 'page-hook.js' });
  new vm.Script(contentSlotCode, { filename: 'content-slot.js' });
  assert.equal(/readPixels/i.test(pageHookCode), false, 'page-hook.js must NOT call gl.readPixels');
  console.log('✓ manifest.json, syntax, and zero gl.readPixels verified');

  // 3. Boot page-hook.js at document_start & verify localStorage seeding
  const env = createBrowserSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(pageHookCode, env.sandbox);

  assert.equal(env.windowObj.__SUBWAY_SLOT_HOOK_INSTALLED__, true);
  assert.equal(env.lsMap.get('hoverboards'), '99999', 'Hoverboards must be pre-seeded in localStorage');
  assert.equal(env.lsMap.get('coins'), '999999', 'Coins must be pre-seeded in localStorage');

  // 4. Emulate PokiSDK loading
  const callLog = [];
  let classStateInsideOriginalStop = null;

  env.windowObj.PokiSDK = {
    commercialBreak() {
      callLog.push('original_commercialBreak');
      return new Promise(() => {});
    },
    rewardedBreak() {
      callLog.push('original_rewardedBreak');
      return new Promise(() => {});
    },
    gameLoadingFinished() {
      callLog.push('original_gameLoadingFinished');
    },
    gameplayStart() {
      callLog.push('original_gameplayStart');
    },
    gameplayStop() {
      classStateInsideOriginalStop = {
        hasMaskMenus: env.classList.contains('ss-mask-menus'),
        hasRunActive: env.classList.contains('ss-run-active')
      };
      callLog.push('original_gameplayStop');
    }
  };

  assert.equal(await env.windowObj.PokiSDK.commercialBreak(), undefined);
  assert.equal(await env.windowObj.PokiSDK.rewardedBreak(), false);
  assert.ok(!callLog.includes('original_commercialBreak'));
  assert.ok(!callLog.includes('original_rewardedBreak'));

  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.ok(env.postedMessages.some((m) => m.data.type === 'GAME_LOADED'));

  // Verify 700ms menu auto-clicker rate (no spam before 700ms)
  env.canvas.dispatched.length = 0;
  env.timers.advanceBy(699);
  assert.equal(env.canvas.dispatched.length, 0, 'Auto-clicker must not fire before 700ms');
  env.timers.advanceBy(1);
  assert.ok(
    env.canvas.dispatched.some((e) => e.type === 'click'),
    'Auto-clicker must fire at 700ms when isRunning === false'
  );

  // Verify Space blocking (preventDefault + stopPropagation + stopImmediatePropagation) when isRunning === true
  let unityReceivedSpaceWhileRunning = false;
  env.windowObj.addEventListener('keydown', (e) => {
    if (e.code === 'Space') unityReceivedSpaceWhileRunning = true;
  });

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(env.windowObj.__subwaySlotIsRunning(), true);
  assert.equal(env.classList.contains('ss-run-active'), true);
  assert.equal(env.classList.contains('ss-mask-menus'), false);

  // Ensure auto-clicker halted instantaneously on gameplayStart()
  env.canvas.dispatched.length = 0;
  env.timers.advanceBy(2000);
  assert.equal(env.canvas.dispatched.length, 0, 'Auto-clicker must stop immediately on gameplayStart()');

  const runningSpaceEvt = new env.sandbox.KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32 });
  env.windowObj.dispatchEvent(runningSpaceEvt);
  assert.equal(runningSpaceEvt.defaultPrevented, true, 'Space during active run must be preventDefault-ed');
  assert.equal(runningSpaceEvt._propagationStopped, true, 'Space during active run must stopPropagation');
  assert.equal(runningSpaceEvt._immediateStopped, true, 'Space during active run must stopImmediatePropagation');
  assert.equal(unityReceivedSpaceWhileRunning, false, 'Unity listener must NEVER receive Space while running');

  // Test console.log detector
  env.postedMessages.length = 0;
  env.sandbox.console.log('NeedHoverboards popup opened');
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false);
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED'));

  // Test gameplayStop 0ms masking
  env.windowObj.PokiSDK.gameplayStart();
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(env.classList.contains('ss-run-active'), false);
  assert.equal(env.classList.contains('ss-mask-menus'), true);
  assert.deepEqual(classStateInsideOriginalStop, { hasMaskMenus: true, hasRunActive: false });
  assert.ok(env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED'));
  console.log('✓ Space blocker (stopImmediatePropagation), localStorage seed & 700ms retry verified');

  // 5. Test sendSpaceToUnity & Hoverboard X close when isRunning === false
  env.windowObj.dispatched.length = 0;
  env.document.dispatched.length = 0;
  env.canvas.dispatched.length = 0;

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'TRIGGER_UNITY_SPACE' }, '*');

  for (const target of [env.windowObj, env.document, env.canvas]) {
    const keydown = target.dispatched.find((e) => e.type === 'keydown');
    assert.ok(keydown && keydown.keyCode === 32);
  }

  const playClick = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.equal(playClick.clientX, 1000 * 0.58);
  assert.equal(playClick.clientY, 600 * 0.89);

  env.canvas.dispatched.length = 0;
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'CLICK_HOVERBOARD_CLOSE' }, '*');
  const closeClick = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.equal(closeClick.clientX, 1000 * 0.358);
  assert.equal(closeClick.clientY, 600 * 0.252);

  env.timers.advanceBy(80);
  for (const target of [env.windowObj, env.document, env.canvas]) {
    assert.ok(target.dispatched.find((e) => e.type === 'keyup' && e.keyCode === 32));
  }

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ Space keydown/keyup (keyCode 32), PLAY (0.58, 0.89) & Hoverboard X (0.358, 0.252) verified');
  console.log('ALL STEP 1 TESTS PASSED (100%)');
}

runTests().catch((err) => {
  console.error('STEP 1 TEST FAILED:', err);
  process.exit(1);
});
