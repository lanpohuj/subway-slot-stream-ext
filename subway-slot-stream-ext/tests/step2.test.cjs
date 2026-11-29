'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '..');
const CSS_PATH = path.join(EXT_DIR, 'slot-styles.css');
const PAGE_HOOK_PATH = path.join(EXT_DIR, 'page-hook.js');
const CONTENT_SLOT_PATH = path.join(EXT_DIR, 'content-slot.js');

function createTimerScheduler() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  function fakeSetTimeout(fn, delay = 0, ...args) {
    const id = nextId++;
    tasks.set(id, {
      id,
      fn,
      args,
      delay: Number(delay) || 0,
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

  function getPendingDelays() {
    return [...tasks.values()].map((t) => ({ delay: t.delay, runAt: t.runAt }));
  }

  return { fakeSetTimeout, fakeClearTimeout, advanceBy, getPendingDelays, getNow: () => now };
}

function createEventTargetMock() {
  const listeners = new Map();
  const dispatched = [];
  return {
    dispatched,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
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

function createDomMock() {
  const elementsById = new Map();

  function createElement(tagName) {
    const target = createEventTargetMock();
    const children = [];
    let _id = '';

    const el = Object.assign(target, {
      tagName: tagName.toUpperCase(),
      className: '',
      textContent: '',
      type: '',
      disabled: false,
      parentNode: null,
      children,
      appendChild(child) {
        if (child.parentNode && child.parentNode !== el && Array.isArray(child.parentNode.children)) {
          const prevIdx = child.parentNode.children.indexOf(child);
          if (prevIdx !== -1) child.parentNode.children.splice(prevIdx, 1);
        }
        child.parentNode = el;
        children.push(child);
        return child;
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

function createCombinedSandbox() {
  const timers = createTimerScheduler();
  const dom = createDomMock();
  const postedMessages = [];
  const storageStore = {};

  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.key = init.key || '';
      this.code = init.code || '';
      this.keyCode = init.keyCode ?? 0;
      this.which = init.which ?? 0;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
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

  const audioTracking = {
    contexts: [],
    gainNodes: []
  };

  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.suspendCalls = 0;
      this.resumeCalls = 0;
      audioTracking.contexts.push(this);
    }
    suspend() {
      this.state = 'suspended';
      this.suspendCalls += 1;
      return Promise.resolve();
    }
    resume() {
      this.state = 'running';
      this.resumeCalls += 1;
      return Promise.resolve();
    }
    createGain() {
      const node = { gain: { value: 0.85 } };
      audioTracking.gainNodes.push(node);
      return node;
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
            if (k in storageStore) out[k] = storageStore[k];
          }
          cb(out);
        },
        set(obj, cb) {
          Object.assign(storageStore, obj);
          if (cb) cb();
        }
      }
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
    Date,
    Symbol,
    Set,
    Map,
    WeakMap,
    Number,
    Array,
    setTimeout: timers.fakeSetTimeout,
    clearTimeout: timers.fakeClearTimeout,
    console
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;

  return {
    sandbox,
    windowObj,
    dom,
    timers,
    postedMessages,
    audioTracking
  };
}

function runTests() {
  console.log('Running Step 2 tests...');

  // 1. Verify slot-styles.css rules
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.match(
    css,
    /html\.ss-mask-menus\s+#ss-casino-curtain\s*\{[^}]*opacity:\s*1\s*!important;[^}]*visibility:\s*visible\s*!important;[^}]*pointer-events:\s*auto\s*!important;[^}]*transition:\s*none\s*!important;/s,
    'html.ss-mask-menus #ss-casino-curtain must enable curtain with transition: none !important'
  );
  assert.match(
    css,
    /#ss-top-mask-bar\s*\{[^}]*position:\s*fixed;[^}]*top:\s*0;[^}]*left:\s*0;[^}]*right:\s*0;[^}]*height:\s*112px;[^}]*z-index:\s*99998;[^}]*background:\s*linear-gradient\(180deg,\s*#090d16\s+0%,\s*#0f172a\s+88%,\s*rgba\(15,\s*23,\s*42,\s*0\.98\)\s*100%\);[^}]*border-bottom:\s*2px\s+solid\s+rgba\(245,\s*158,\s*11,\s*0\.4\);/s,
    '#ss-top-mask-bar must match required fixed top dome geometry, z-index, and casino gradient'
  );
  console.log('✓ slot-styles.css curtain (0ms) and #ss-top-mask-bar rules verified');

  // 2. Boot page-hook.js + content-slot.js in sandbox
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);

  const pageHookCode = fs.readFileSync(PAGE_HOOK_PATH, 'utf8');
  const contentSlotCode = fs.readFileSync(CONTENT_SLOT_PATH, 'utf8');

  vm.runInContext(pageHookCode, env.sandbox);
  vm.runInContext(contentSlotCode, env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  assert.ok(controller, 'Controller must be initialized');

  // Verify initial IDLE_MASKED state and mounted DOM elements
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Initial load must start masked (IDLE_MASKED)');
  assert.ok(env.dom.document.getElementById('ss-casino-curtain'), '#ss-casino-curtain must be mounted');
  assert.ok(env.dom.document.getElementById('ss-top-mask-bar'), '#ss-top-mask-bar must be mounted');
  console.log('✓ Initial IDLE_MASKED state and overlay DOM mounting verified');

  // Initialize mock PokiSDK and Unity Web Audio graph
  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };
  const unityAudioCtx = new env.windowObj.AudioContext();
  const unityMasterGain = unityAudioCtx.createGain();
  assert.equal(unityMasterGain.gain.value, 0.85);

  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Curtain stays masked after GAME_LOADED until bet start');

  // 3. Test startBetRun -> STARTING_RUN -> RUNNING_UNMASKED (confirmed by PokiSDK.gameplayStart)
  const betBtn = env.dom.document.getElementById('ss-bet-start-btn');
  betBtn.click();
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Curtain stays masked while waiting for RUN_STARTED');

  const spaceBeforeStart = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(spaceBeforeStart.length, 1, 'Clicking bet start must send TRIGGER_UNITY_SPACE');

  // Unity confirms start via PokiSDK.gameplayStart()
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false, 'Curtain must lift after RUN_STARTED');
  assert.equal(env.dom.classList.contains('ss-run-active'), true);
  console.log('✓ IDLE_MASKED -> STARTING_RUN -> RUNNING_UNMASKED via RUN_STARTED verified');

  // 4. Test crash -> CRASHED_MASKED + 900ms & 1800ms auto Space skip pipeline
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();

  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, '0ms curtain on RUN_CRASHED');
  assert.equal(env.dom.classList.contains('ss-run-active'), false);

  // Before 900ms, no auto-skip Space yet
  env.timers.advanceBy(899);
  let autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 0, 'No auto-skip Space before 900ms');

  // At 900ms, first auto-skip Space fires
  env.timers.advanceBy(1);
  autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 1, 'First auto-skip Space must fire at 900ms');

  // At 1800ms, second auto-skip Space fires
  env.timers.advanceBy(900);
  autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 2, 'Second auto-skip Space must fire at 1800ms');
  console.log('✓ CRASHED_MASKED 0ms curtain and 900ms / 1800ms Space auto-skip timings verified');

  // 5. Test 250ms fallback unmasking if gameplayStart is not triggered in time
  controller.startBetRun();
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);
  env.timers.advanceBy(249);
  assert.equal(controller.getState(), 'STARTING_RUN');
  env.timers.advanceBy(1);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED', 'Must unmask via 250ms fallback');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false);
  console.log('✓ STARTING_RUN -> RUNNING_UNMASKED 250ms fallback verified');

  // 6. Test CASHED_OUT_MASKED: 0ms curtain + audio mute + background crash auto-prep + next bet unmute
  env.postedMessages.length = 0;
  controller.cashOutRun(420);

  assert.equal(controller.getState(), 'CASHED_OUT_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, '0ms curtain on cash-out');
  assert.equal(env.dom.classList.contains('ss-run-active'), false);

  const curtainTitle = env.dom.document.getElementById('ss-casino-curtain').children.find(
    (c) => c.className === 'ss-curtain-title'
  );
  assert.equal(curtainTitle.textContent, 'ВЫИГРЫШ ЗАБРАН! +420 €');

  // Audio must be muted immediately
  assert.equal(unityAudioCtx.state, 'suspended', 'AudioContext must suspend on cash-out');
  assert.equal(unityAudioCtx.suspendCalls, 1);
  assert.equal(unityMasterGain.gain.value, 0, 'Tracked GainNode must mute to 0 on cash-out');
  assert.equal(env.windowObj.__subwaySlotAudioControl.isMuted(), true);

  // Character crashes behind curtain later -> must stay CASHED_OUT_MASKED and run 900/1800ms prep
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CASHED_OUT_MASKED');
  assert.equal(curtainTitle.textContent, 'ВЫИГРЫШ ЗАБРАН! +420 €');
  assert.equal(env.windowObj.__subwaySlotAudioControl.isMuted(), true, 'Audio stays muted while hidden');

  env.timers.advanceBy(1800);
  const hiddenPrepSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(hiddenPrepSpaces.length, 2, 'Background crash after cash-out must auto-advance menus at 900ms & 1800ms');

  // Next bet unmutes audio and resumes AudioContext + GainNode
  const resumeCallsBefore = unityAudioCtx.resumeCalls;
  controller.startBetRun();
  assert.equal(unityAudioCtx.state, 'running', 'AudioContext must resume on new bet start');
  assert.equal(unityAudioCtx.resumeCalls, resumeCallsBefore + 1);
  assert.equal(unityMasterGain.gain.value, 0.85, 'Tracked GainNode must restore original gain on new bet');
  assert.equal(env.windowObj.__subwaySlotAudioControl.isMuted(), false);
  console.log('✓ CASHED_OUT_MASKED, Unity audio mute/unmute, and silent post-cashout prep verified');

  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
