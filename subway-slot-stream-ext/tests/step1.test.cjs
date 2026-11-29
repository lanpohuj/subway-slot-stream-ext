'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(EXT_DIR, 'manifest.json');
const PAGE_HOOK_PATH = path.join(EXT_DIR, 'page-hook.js');
const CONTENT_SLOT_PATH = path.join(EXT_DIR, 'content-slot.js');

/**
 * Lightweight EventTarget mock for window, document, and canvas inside vm.
 */
function createEventTargetMock(name) {
  const listeners = new Map();
  const dispatched = [];

  return {
    name,
    dispatched,
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      dispatched.push(event);
      const list = listeners.get(event.type) || [];
      for (const fn of [...list]) {
        fn.call(this, event);
      }
      return true;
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
      if (selector.includes('canvas')) {
        return canvas;
      }
      return null;
    }
  });

  const windowTarget = createEventTargetMock('window');
  const windowObj = Object.assign(windowTarget, {
    document,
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

  const sandbox = {
    window: windowObj,
    document,
    KeyboardEvent: MockKeyboardEvent,
    MouseEvent: MockMouseEvent,
    PointerEvent: MockPointerEvent,
    Object,
    Proxy,
    Reflect,
    Promise,
    Date,
    Symbol,
    Set,
    Map,
    Number,
    setTimeout,
    clearTimeout,
    console
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;

  return {
    sandbox,
    windowObj,
    document,
    canvas,
    classList,
    postedMessages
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
      return new Promise(() => {}); // would hang if not intercepted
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

  // Also test dynamic late assignment of gameplayStop (as poki-sdk-core.js attaches methods)
  env.windowObj.PokiSDK.gameplayStop = function () {
    classStateInsideOriginalStop = {
      hasMaskMenus: env.classList.contains('ss-mask-menus'),
      hasRunActive: env.classList.contains('ss-run-active')
    };
    callLog.push('original_gameplayStop');
  };

  // Test commercialBreak & rewardedBreak immediate resolution
  const cbResult = await env.windowObj.PokiSDK.commercialBreak();
  assert.equal(cbResult, undefined, 'commercialBreak should resolve immediately');
  assert.ok(!callLog.includes('original_commercialBreak'), 'original commercialBreak must be skipped');

  const rbResult = await env.windowObj.PokiSDK.rewardedBreak();
  assert.equal(rbResult, false, 'rewardedBreak should resolve false immediately');
  assert.ok(!callLog.includes('original_rewardedBreak'), 'original rewardedBreak must be skipped');

  // Test gameLoadingFinished
  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.ok(callLog.includes('original_gameLoadingFinished'));
  const loadedMsg = env.postedMessages.find(
    (m) => m.data.source === 'SUBWAY_SLOT_MAIN' && m.data.type === 'GAME_LOADED'
  );
  assert.ok(loadedMsg, 'GAME_LOADED postMessage must be emitted');

  // Test gameplayStart
  env.classList.add('ss-mask-menus');
  env.windowObj.PokiSDK.gameplayStart();
  assert.ok(callLog.includes('original_gameplayStart'));
  assert.equal(env.classList.contains('ss-run-active'), true, 'ss-run-active must be added on gameplayStart');
  assert.equal(env.classList.contains('ss-mask-menus'), false, 'ss-mask-menus must be removed on gameplayStart');
  const startedMsg = env.postedMessages.find(
    (m) => m.data.source === 'SUBWAY_SLOT_MAIN' && m.data.type === 'RUN_STARTED'
  );
  assert.ok(startedMsg && typeof startedMsg.data.ts === 'number', 'RUN_STARTED with ts must be emitted');

  // Test gameplayStop synchronous 0ms masking & RUN_CRASHED
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(
    env.classList.contains('ss-run-active'),
    false,
    'ss-run-active must be removed synchronously on gameplayStop'
  );
  assert.equal(
    env.classList.contains('ss-mask-menus'),
    true,
    'ss-mask-menus must be added synchronously (0ms) on gameplayStop'
  );
  assert.deepEqual(
    classStateInsideOriginalStop,
    { hasMaskMenus: true, hasRunActive: false },
    'Masking must already be active before original gameplayStop completes'
  );
  const crashedMsg = env.postedMessages.find(
    (m) => m.data.source === 'SUBWAY_SLOT_MAIN' && m.data.type === 'RUN_CRASHED'
  );
  assert.ok(crashedMsg && typeof crashedMsg.data.ts === 'number', 'RUN_CRASHED with ts must be emitted');
  console.log('✓ PokiSDK hooks (commercialBreak, rewardedBreak, gameLoadingFinished, gameplayStart, 0ms gameplayStop) verified');

  // 5. Test sendSpaceToUnity via TRIGGER_UNITY_SPACE postMessage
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

  // Verify synthetic PLAY click coordinates (canvas.width * 0.57, canvas.height * 0.90)
  const clickEvt = env.canvas.dispatched.find((e) => e.type === 'click');
  assert.ok(clickEvt, 'synthetic click must be dispatched on canvas');
  assert.equal(clickEvt.clientX, 1000 * 0.57, 'PLAY click X must equal canvas.width * 0.57');
  assert.equal(clickEvt.clientY, 600 * 0.90, 'PLAY click Y must equal canvas.height * 0.90');

  // Wait > 60ms for keyup events
  await new Promise((resolve) => setTimeout(resolve, 90));
  for (const [label, target] of [
    ['window', env.windowObj],
    ['document', env.document],
    ['canvas', env.canvas]
  ]) {
    const keyup = target.dispatched.find((e) => e.type === 'keyup');
    assert.ok(keyup, `keyup must be dispatched on ${label} after 60ms`);
    assert.equal(keyup.key, ' ');
    assert.equal(keyup.code, 'Space');
    assert.equal(keyup.keyCode, 32);
    assert.equal(keyup.which, 32);
  }
  console.log('✓ Space keydown/keyup (keyCode 32) and PLAY button click synthesis verified');

  console.log('ALL STEP 1 TESTS PASSED (100%)');
}

runTests().catch((err) => {
  console.error('STEP 1 TEST FAILED:', err);
  process.exit(1);
});
