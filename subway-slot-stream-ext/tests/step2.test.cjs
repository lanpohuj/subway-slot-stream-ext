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
  let now = 10000;
  let nextId = 1;
  const tasks = new Map();

  function fakeSetTimeout(fn, delay = 0, ...args) {
    const id = nextId++;
    tasks.set(id, {
      id,
      fn,
      args,
      interval: null,
      runAt: now + (Number(delay) || 0)
    });
    return id;
  }

  function fakeClearTimeout(id) {
    tasks.delete(id);
  }

  function fakeSetInterval(fn, delay = 0, ...args) {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1);
    tasks.set(id, {
      id,
      fn,
      args,
      interval: step,
      runAt: now + step
    });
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
      if (!earliest) {
        break;
      }
      tasks.delete(earliest.id);
      now = earliest.runAt;
      if (earliest.interval !== null) {
        tasks.set(earliest.id, {
          ...earliest,
          runAt: now + earliest.interval
        });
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

function createEventTargetMock() {
  const listeners = new Map();
  const dispatched = [];
  return {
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
      const ordered = [
        ...list.filter((l) => l.capture),
        ...list.filter((l) => !l.capture)
      ];
      let stopped = false;
      event.stopImmediatePropagation = () => {
        stopped = true;
      };
      for (const item of ordered) {
        if (stopped) break;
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

  // 1. Verify slot-styles.css rules (translucent glass curtain + #ss-top-mask-bar + #ss-highscore-shield)
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.match(
    css,
    /#ss-casino-curtain\s*\{[^}]*background:\s*rgba\(9,\s*13,\s*22,\s*0\.28\)\s*!important;[^}]*backdrop-filter:\s*blur\(5px\)\s*!important;/s,
    '#ss-casino-curtain must use translucent blurred glass over live 3D game'
  );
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
  assert.match(css, /#ss-highscore-shield\s*\{/, '#ss-highscore-shield rule must exist');
  console.log('✓ slot-styles.css translucent glass curtain, #ss-top-mask-bar, and #ss-highscore-shield verified');

  // 2. Boot page-hook.js + content-slot.js in sandbox
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);

  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), env.sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  assert.ok(controller, 'Controller must be initialized');

  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Initial load must start masked (IDLE_MASKED)');
  assert.ok(env.dom.document.getElementById('ss-casino-curtain'), '#ss-casino-curtain must be mounted');
  assert.ok(env.dom.document.getElementById('ss-top-mask-bar'), '#ss-top-mask-bar must be mounted');

  const shieldEl = env.dom.document.getElementById('ss-highscore-shield');
  assert.ok(shieldEl, '#ss-highscore-shield must be mounted');
  assert.ok(shieldEl.children[0].textContent.includes('LIVE RTP: 98.5%'), 'Shield must display LIVE RTP badge');
  console.log('✓ Initial IDLE_MASKED state, overlay DOM, and #ss-highscore-shield verified');

  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };
  const unityAudioCtx = new env.windowObj.AudioContext();
  const unityMasterGain = unityAudioCtx.createGain();
  assert.equal(unityMasterGain.gain.value, 0.85);

  // When game loads, background auto-clicker fires every 350ms to start background 3D scene
  env.windowObj.PokiSDK.gameLoadingFinished();
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Curtain stays masked after GAME_LOADED');

  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(350);
  const autoBgClicks = env.dom.canvas.dispatched.filter((e) => e.type === 'click');
  assert.equal(autoBgClicks.length, 2, '350ms auto-clicker must click Hoverboard X and PLAY button');

  // If background 3D scene starts via gameplayStart while IDLE_MASKED, glass curtain stays visible!
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'IDLE_MASKED', 'Background RUN_STARTED must NOT unmask IDLE curtain');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Glass curtain remains visible over live 3D game');
  assert.equal(unityAudioCtx.state, 'suspended', 'Audio remains muted during background scene');

  // Background crash behind IDLE curtain must NOT modify balance or push history
  const balBeforeBgCrash = controller.getSlotState().balance;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(controller.getSlotState().balance, balBeforeBgCrash);
  console.log('✓ 350ms background clicker and translucent live-scene curtain separation verified');

  // 3. Test startBetRun -> STARTING_RUN -> RUNNING_UNMASKED
  const betBtn = env.dom.document.getElementById('ss-bet-start-btn');
  betBtn.click();
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, 'Curtain stays masked while waiting for RUN_STARTED');

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false, 'Curtain lifts after bet RUN_STARTED');
  assert.equal(env.dom.classList.contains('ss-run-active'), true);
  console.log('✓ IDLE_MASKED -> STARTING_RUN -> RUNNING_UNMASKED via RUN_STARTED verified');

  // 4. Test crash -> CRASHED_MASKED + 900ms & 1800ms Space auto-skip timings
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();

  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true, '0ms curtain on RUN_CRASHED');
  assert.equal(env.dom.classList.contains('ss-run-active'), false);

  env.timers.advanceBy(899);
  let autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 0);

  env.timers.advanceBy(1);
  autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 1);

  env.timers.advanceBy(900);
  autoSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(autoSpaces.length, 2);
  console.log('✓ CRASHED_MASKED 0ms curtain and 900ms / 1800ms Space auto-skip timings verified');

  // 5. Test 250ms fallback unmasking
  controller.startBetRun();
  assert.equal(controller.getState(), 'STARTING_RUN');
  env.timers.advanceBy(249);
  assert.equal(controller.getState(), 'STARTING_RUN');
  env.timers.advanceBy(1);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false);
  console.log('✓ STARTING_RUN -> RUNNING_UNMASKED 250ms fallback verified');

  // 6. Test CASHED_OUT_MASKED, audio mute/unmute, and silent post-cashout prep
  env.postedMessages.length = 0;
  controller.cashOutRun(420);

  assert.equal(controller.getState(), 'CASHED_OUT_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);
  const curtainTitle = env.dom.document.getElementById('ss-casino-curtain').children.find(
    (c) => c.className === 'ss-curtain-title'
  );
  assert.equal(curtainTitle.textContent, 'ВЫИГРЫШ ЗАБРАН! +420 €');
  assert.equal(unityAudioCtx.state, 'suspended');
  assert.equal(unityMasterGain.gain.value, 0);

  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CASHED_OUT_MASKED');
  assert.equal(curtainTitle.textContent, 'ВЫИГРЫШ ЗАБРАН! +420 €');

  env.timers.advanceBy(1800);
  const hiddenPrepSpaces = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE'
  );
  assert.equal(hiddenPrepSpaces.length, 2);

  const resumeCallsBefore = unityAudioCtx.resumeCalls;
  controller.startBetRun();
  assert.equal(unityAudioCtx.state, 'running');
  assert.equal(unityAudioCtx.resumeCalls, resumeCallsBefore + 1);
  assert.equal(unityMasterGain.gain.value, 0.85);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  console.log('✓ CASHED_OUT_MASKED, Unity audio mute/unmute, and silent post-cashout prep verified');

  // 7. Test Full Auto-Play Bot (🤖 АВТО-ИГРА: ВКЛ / ВЫКЛ)
  controller.cashOutRun(100); // return to masked win state
  const autoPlayBtn = env.dom.document.getElementById('ss-auto-play-btn');
  assert.ok(autoPlayBtn, '#ss-auto-play-btn must exist in bottom bet deck');
  assert.equal(autoPlayBtn.textContent, '🤖 АВТО-ИГРА: ВЫКЛ');

  // Enable auto-play -> starts next round after 1500ms
  autoPlayBtn.click();
  assert.equal(autoPlayBtn.textContent, '🤖 АВТО-ИГРА: ВКЛ');
  assert.equal(controller.getSlotState().autoPlayEnabled, true);

  env.timers.advanceBy(1500);
  assert.equal(controller.getState(), 'STARTING_RUN', 'Auto-play bot must start bet 1.5s after round end');
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');

  // Bot dispatches maneuver keys every 350-650ms and reaches auto-cashout target
  env.postedMessages.length = 0;
  env.timers.advanceBy(700);
  const botKeys = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_KEY'
  );
  assert.ok(botKeys.length >= 1, 'Auto-play bot must send maneuver keys every 350-650ms');
  assert.ok(
    ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(botKeys[0].data.code),
    'Bot must use realistic Arrow maneuver keys'
  );

  // Advance until bot cashes out at its 1.80x-6.50x target
  for (let i = 0; i < 400 && controller.getState() === 'RUNNING_UNMASKED'; i++) {
    env.timers.advanceBy(50);
  }
  assert.equal(controller.getState(), 'CASHED_OUT_MASKED', 'Auto-play bot must automatically cash out at target multiplier');

  // Verify bot schedules next round 1500ms after auto-cashout
  env.timers.advanceBy(1500);
  assert.equal(controller.getState(), 'STARTING_RUN', 'Auto-play bot must continue infinite round loop');

  // Turn off auto-play cleanly
  autoPlayBtn.click();
  assert.equal(autoPlayBtn.textContent, '🤖 АВТО-ИГРА: ВЫКЛ');
  assert.equal(controller.getSlotState().autoPlayEnabled, false);
  console.log('✓ Full Auto-Play Bot (1.5s loop, 350-650ms maneuvers, auto-cashout) verified');

  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
