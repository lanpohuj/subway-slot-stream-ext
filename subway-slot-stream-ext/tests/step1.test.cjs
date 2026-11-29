'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(EXT_DIR, 'manifest.json');
const PAGE_HOOK_PATH = path.join(EXT_DIR, 'page-hook.js');
const CONTENT_SLOT_PATH = path.join(EXT_DIR, 'content-slot.js');

function createEventTargetMock(name) {
  const listeners = new Map();
  const dispatched = [];

  return {
    name,
    dispatched,
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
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
      const ordered = [
        ...list.filter((l) => l.capture),
        ...list.filter((l) => !l.capture)
      ];
      let stopped = false;
      const origStopImmediate = event.stopImmediatePropagation;
      event.stopImmediatePropagation = () => {
        stopped = true;
        if (typeof origStopImmediate === 'function') {
          origStopImmediate.call(event);
        }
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
    },
    toArray() {
      return [...set];
    }
  };
}

function createBrowserSandbox() {
  const postedMessages = [];
  const classList = createClassListMock();
  const consoleLogs = [];
  let recordedWebGLAttrs = null;
  const currentPixel = [0, 0, 0, 255];

  class MockHTMLCanvasElement {}
  MockHTMLCanvasElement.prototype.getContext = function (type, attrs) {
    recordedWebGLAttrs = { type, attrs };
    return new MockWebGLRenderingContext();
  };

  class MockWebGLRenderingContext {
    constructor() {
      this.drawingBufferWidth = 1000;
      this.drawingBufferHeight = 600;
      this.RGBA = 0x1908;
      this.UNSIGNED_BYTE = 0x1401;
    }
    clear() {}
    drawElements() {}
    readPixels(_x, _y, _w, _h, _fmt, _type, buf) {
      buf[0] = currentPixel[0];
      buf[1] = currentPixel[1];
      buf[2] = currentPixel[2];
      buf[3] = currentPixel[3];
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
  Object.setPrototypeOf(canvas, MockHTMLCanvasElement.prototype);

  const documentTarget = createEventTargetMock('document');
  const document = Object.assign(documentTarget, {
    documentElement: { classList },
    querySelector(selector) {
      if (selector.includes('canvas')) {
        return canvas;
      }
      return null;
    }
  });

  const windowTarget = createEventTargetMock('window');
  const windowObj = Object.assign(windowTarget, {
    document,
    HTMLCanvasElement: MockHTMLCanvasElement,
    WebGLRenderingContext: MockWebGLRenderingContext,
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

  class MockPointerEvent extends MockMouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType || 'mouse';
      this.isPrimary = Boolean(init.isPrimary);
    }
  }

  const mockConsole = {
    log(...args) {
      consoleLogs.push(args.join(' '));
    },
    error: console.error.bind(console)
  };

  let clockMs = 10000;
  const FakeDate = class extends Date {
    static now() {
      return clockMs;
    }
  };

  const sandbox = {
    window: windowObj,
    document,
    HTMLCanvasElement: MockHTMLCanvasElement,
    WebGLRenderingContext: MockWebGLRenderingContext,
    KeyboardEvent: MockKeyboardEvent,
    MouseEvent: MockMouseEvent,
    PointerEvent: MockPointerEvent,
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: mockConsole
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;

  return {
    sandbox,
    windowObj,
    document,
    canvas,
    classList,
    postedMessages,
    MockWebGLRenderingContext,
    getRecordedWebGLAttrs: () => recordedWebGLAttrs,
    setPixel: (r, g, b, a = 255) => {
      currentPixel[0] = r;
      currentPixel[1] = g;
      currentPixel[2] = b;
      currentPixel[3] = a;
    },
    advanceClock: (ms) => {
      clockMs += ms;
    }
  };
}

async function runTests() {
  console.log('Running Step 1 tests...');

  // 1. Validate manifest.json
  assert.ok(fs.existsSync(MANIFEST_PATH), 'manifest.json must exist');
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.equal(manifest.name, 'Subway Surfers Casino Slot Stream Engine');
  assert.ok(manifest.permissions.includes('storage'), 'permissions must include storage');
  assert.deepEqual(
    manifest.host_permissions,
    ['*://testingherokuapp.github.io/*', '*://*.github.io/*'],
    'host_permissions must match required origins'
  );
  assert.equal(manifest.content_scripts.length, 2, 'manifest must define 2 content_scripts');

  const expectedMatches = [
    '*://testingherokuapp.github.io/subwaysurfer*',
    '*://*.github.io/*subwaysurfer*'
  ];

  const mainScript = manifest.content_scripts.find((cs) => cs.world === 'MAIN');
  const isolatedScript = manifest.content_scripts.find((cs) => cs.world === 'ISOLATED');

  assert.ok(mainScript, 'MAIN world content script must be registered');
  assert.deepEqual(mainScript.matches, expectedMatches);
  assert.deepEqual(mainScript.js, ['page-hook.js']);
  assert.equal(mainScript.run_at, 'document_start');
  assert.equal(mainScript.all_frames, true);

  assert.ok(isolatedScript, 'ISOLATED world content script must be registered');
  assert.deepEqual(isolatedScript.matches, expectedMatches);
  assert.deepEqual(isolatedScript.js, ['content-slot.js']);
  assert.deepEqual(isolatedScript.css, ['slot-styles.css']);
  assert.equal(isolatedScript.run_at, 'document_start');
  assert.equal(isolatedScript.all_frames, true);

  for (const relFile of ['page-hook.js', 'content-slot.js', 'slot-styles.css']) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, relFile)), `${relFile} must exist`);
  }
  console.log('✓ manifest.json and referenced files validated');

  // 2. Validate JS syntax
  const pageHookCode = fs.readFileSync(PAGE_HOOK_PATH, 'utf8');
  const contentSlotCode = fs.readFileSync(CONTENT_SLOT_PATH, 'utf8');
  new vm.Script(pageHookCode, { filename: 'page-hook.js' });
  new vm.Script(contentSlotCode, { filename: 'content-slot.js' });
  console.log('✓ page-hook.js and content-slot.js syntax valid');

  // 3. Emulate document_start injection before window.PokiSDK exists
  const env = createBrowserSandbox();
  vm.createContext(env.sandbox);
  vm.runInContext(pageHookCode, env.sandbox);

  assert.equal(env.windowObj.__SUBWAY_SLOT_HOOK_INSTALLED__, true, 'Hook should install cleanly');
  assert.equal(env.windowObj.PokiSDK, undefined, 'PokiSDK should remain undefined until SDK script loads');

  // Verify WebGL preserveDrawingBuffer: true injection
  const gl = env.canvas.getContext('webgl', { alpha: false });
  assert.equal(env.getRecordedWebGLAttrs().attrs.preserveDrawingBuffer, true, 'preserveDrawingBuffer must be forced true');

  // 4. Emulate poki-sdk.js + poki-sdk-core.js initializing PokiSDK
  const callLog = [];
  let classStateInsideOriginalStop = null;

  env.windowObj.PokiSDK = {
    init() {
      callLog.push('init');
      return Promise.resolve();
    },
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
    }
  };

  env.windowObj.PokiSDK.gameplayStop = function () {
    classStateInsideOriginalStop = {
      hasMaskMenus: env.classList.contains('ss-mask-menus'),
      hasRunActive: env.classList.contains('ss-run-active')
    };
    callLog.push('original_gameplayStop');
  };

  const cbResult = await env.windowObj.PokiSDK.commercialBreak();
  assert.equal(cbResult, undefined, 'commercialBreak should resolve immediately');
  assert.ok(!callLog.includes('original_commercialBreak'), 'original commercialBreak must be skipped');

  const rbResult = await env.windowObj.PokiSDK.rewardedBreak();
  assert.equal(rbResult, false, 'rewardedBreak should resolve false immediately');
  assert.ok(!callLog.includes('original_rewardedBreak'), 'original rewardedBreak must be skipped');

  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.ok(callLog.includes('original_gameLoadingFinished'));
  const loadedMsg = env.postedMessages.find(
    (m) => m.data.source === 'SUBWAY_SLOT_MAIN' && m.data.type === 'GAME_LOADED'
  );
  assert.ok(loadedMsg, 'GAME_LOADED postMessage must be emitted');

  // Test gameplayStart + Space capture blocker while isRunning === true
  let unityReceivedSpaceWhileRunning = false;
  env.windowObj.addEventListener('keydown', (e) => {
    if (e.code === 'Space') unityReceivedSpaceWhileRunning = true;
  });

  env.classList.add('ss-mask-menus');
  env.windowObj.PokiSDK.gameplayStart();
  assert.ok(callLog.includes('original_gameplayStart'));
  assert.equal(env.windowObj.__subwaySlotIsRunning(), true);
  assert.equal(env.classList.contains('ss-run-active'), true, 'ss-run-active must be added on gameplayStart');
  assert.equal(env.classList.contains('ss-mask-menus'), false, 'ss-mask-menus must be removed on gameplayStart');

  const runningSpaceEvt = new env.sandbox.KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32 });
  env.windowObj.dispatchEvent(runningSpaceEvt);
  assert.equal(runningSpaceEvt.defaultPrevented, true, 'Space during active run must be preventDefault-ed');
  assert.equal(unityReceivedSpaceWhileRunning, false, 'Unity listener must NOT receive Space while running');

  // Test WebGL #d8dad9 Score notebook pixel detector while running -> triggers RUN_CRASHED
  env.postedMessages.length = 0;
  env.setPixel(216, 218, 217, 255); // #d8dad9
  env.advanceClock(200);
  gl.clear(0);
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false, 'WebGL #d8dad9 detector must mark run ended');
  assert.ok(
    env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED' && m.data.reason === 'webgl_score_notebook'),
    'WebGL Score notebook detector must emit RUN_CRASHED'
  );

  // Test console.log detector while running
  env.setPixel(10, 20, 30, 255);
  env.windowObj.PokiSDK.gameplayStart();
  env.postedMessages.length = 0;
  env.sandbox.console.log('NeedHoverboards popup opened');
  assert.equal(env.windowObj.__subwaySlotIsRunning(), false);
  assert.ok(
    env.postedMessages.some((m) => m.data.type === 'RUN_CRASHED' && m.data.reason === 'console_log'),
    'console.log detector must emit RUN_CRASHED'
  );

  // Test gameplayStop synchronous 0ms masking & RUN_CRASHED
  env.windowObj.PokiSDK.gameplayStart();
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(env.classList.contains('ss-run-active'), false);
  assert.equal(env.classList.contains('ss-mask-menus'), true);
  assert.deepEqual(classStateInsideOriginalStop, { hasMaskMenus: true, hasRunActive: false });
  const crashedMsg = env.postedMessages.find(
    (m) => m.data.source === 'SUBWAY_SLOT_MAIN' && m.data.type === 'RUN_CRASHED'
  );
  assert.ok(crashedMsg && typeof crashedMsg.data.ts === 'number', 'RUN_CRASHED with ts must be emitted');
  console.log('✓ PokiSDK hooks, Space blocker, WebGL #d8dad9 & console detectors verified');

  // 5. Test sendSpaceToUnity & Hoverboard X close when isRunning === false
  env.windowObj.dispatched.length = 0;
  env.document.dispatched.length = 0;
  env.canvas.dispatched.length = 0;

  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'TRIGGER_UNITY_SPACE' }, '*');

  for (const [label, target] of [
    ['window', env.windowObj],
    ['document', env.document],
    ['canvas', env.canvas]
  ]) {
    const keydown = target.dispatched.find((e) => e.type === 'keydown');
    assert.ok(keydown, `keydown must be dispatched on ${label}`);
    assert.equal(keydown.key, ' ');
    assert.equal(keydown.code, 'Space');
    assert.equal(keydown.keyCode, 32);
    assert.equal(keydown.which, 32);
    assert.equal(keydown.bubbles, true);
  }

  // Verify exact PLAY click coordinates (0.58 * width, 0.89 * height)
  const playClick = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.ok(playClick, 'synthetic PLAY click must be dispatched on canvas');
  assert.equal(playClick.clientX, 1000 * 0.58, 'PLAY click X must equal rect.width * 0.58');
  assert.equal(playClick.clientY, 600 * 0.89, 'PLAY click Y must equal rect.height * 0.89');

  // Verify Hoverboard red X close coordinates (0.358 * width, 0.252 * height)
  env.canvas.dispatched.length = 0;
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'CLICK_HOVERBOARD_CLOSE' }, '*');
  const closeClick = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.ok(closeClick, 'synthetic Hoverboard X click must be dispatched on canvas');
  assert.equal(closeClick.clientX, 1000 * 0.358);
  assert.equal(closeClick.clientY, 600 * 0.252);

  await new Promise((resolve) => setTimeout(resolve, 90));
  for (const [label, target] of [
    ['window', env.windowObj],
    ['document', env.document],
    ['canvas', env.canvas]
  ]) {
    const keyup = target.dispatched.find((e) => e.type === 'keyup');
    assert.ok(keyup, `keyup must be dispatched on ${label} after 60ms`);
    assert.equal(keyup.keyCode, 32);
  }

  // Stop background auto-clicker timer before exiting Node process
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ Space keydown/keyup (keyCode 32), PLAY (0.58, 0.89) & Hoverboard X (0.358, 0.252) verified');

  console.log('ALL STEP 1 TESTS PASSED (100%)');
}

runTests().catch((err) => {
  console.error('STEP 1 TEST FAILED:', err);
  process.exit(1);
});
