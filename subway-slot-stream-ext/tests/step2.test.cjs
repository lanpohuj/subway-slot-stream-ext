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

  const audioTracking = { contexts: [], gainNodes: [] };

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

  return { sandbox, windowObj, dom, timers, postedMessages, audioTracking };
}

function runTests() {
  console.log('Running Step 2 tests...');

  // 1. Verify slot-styles.css rules (#ss-right-stats-shield 175x175, no #ss-side-cashout-bubble, glass curtain)
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  assert.equal(css.includes('#ss-side-cashout-bubble'), false, 'Static side teal button must be removed');
  assert.match(
    css,
    /#ss-right-stats-shield\s*\{[^}]*top:\s*112px;[^}]*right:\s*0;[^}]*width:\s*175px;[^}]*height:\s*175px;[^}]*z-index:\s*99998;/s,
    '#ss-right-stats-shield must be 175x175 at top: 112px; right: 0'
  );
  assert.match(
    css,
    /#ss-casino-curtain\s*\{[^}]*background:\s*rgba\(9,\s*13,\s*22,\s*0\.28\)\s*!important;[^}]*backdrop-filter:\s*blur\(5px\)\s*!important;/s
  );
  assert.match(
    css,
    /html\.ss-mask-menus\s+#ss-casino-curtain\s*\{[^}]*opacity:\s*1\s*!important;[^}]*visibility:\s*visible\s*!important;[^}]*pointer-events:\s*auto\s*!important;[^}]*transition:\s*none\s*!important;/s
  );
  console.log('✓ slot-styles.css 175x175 shield, removed side button & translucent glass curtain verified');

  // 2. Boot page-hook.js + content-slot.js in sandbox
  const env = createCombinedSandbox();
  vm.createContext(env.sandbox);

  vm.runInContext(fs.readFileSync(PAGE_HOOK_PATH, 'utf8'), env.sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_SLOT_PATH, 'utf8'), env.sandbox);

  const controller = env.sandbox.__subwaySlotController;
  assert.ok(controller);
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);
  assert.equal(env.dom.document.getElementById('ss-side-cashout-bubble'), null);

  const shieldEl = env.dom.document.getElementById('ss-right-stats-shield');
  assert.ok(shieldEl, '#ss-right-stats-shield must be mounted');
  assert.equal(shieldEl.children[0].textContent, 'ТОП ИКСЫ СЕССИИ');
  assert.equal(shieldEl.children[1].textContent, 'LIVE RTP 98.5%');

  env.windowObj.PokiSDK = {
    gameLoadingFinished() {},
    gameplayStart() {},
    gameplayStop() {}
  };
  const unityAudioCtx = new env.windowObj.AudioContext();
  const unityMasterGain = unityAudioCtx.createGain();
  assert.equal(unityMasterGain.gain.value, 0.85);

  // 700ms background menu clicker + live 3D background scene separation
  env.windowObj.PokiSDK.gameLoadingFinished();
  env.dom.canvas.dispatched.length = 0;
  env.timers.advanceBy(700);
  assert.equal(
    env.dom.canvas.dispatched.filter((e) => e.type === 'click').length,
    2,
    '700ms auto-clicker must click X and PLAY'
  );

  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'IDLE_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);
  assert.equal(unityAudioCtx.state, 'suspended');

  // Seamless start when background scene is already running (zero "ЗАПУСК ЗАБЕГА..." overlay)
  const betBtn = env.dom.document.getElementById('ss-bet-start-btn');
  betBtn.click();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED', 'Seamless start enters RUNNING_UNMASKED immediately when 3D scene is active');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false);
  const curtainTitle = env.dom.document.getElementById('ss-casino-curtain').children.find(
    (c) => c.className === 'ss-curtain-title'
  );
  assert.equal(curtainTitle.textContent.includes('ЗАПУСК ЗАБЕГА'), false, 'No flashing ЗАПУСК ЗАБЕГА screen');
  console.log('✓ Seamless start, #ss-right-stats-shield & 700ms background clicker verified');

  // 3. Test crash -> CRASHED_MASKED + 900ms & 1800ms menu prep timings
  env.postedMessages.length = 0;
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CRASHED_MASKED');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), true);

  env.timers.advanceBy(900);
  assert.equal(
    env.postedMessages.filter((m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE').length,
    1
  );
  env.timers.advanceBy(900);
  assert.equal(
    env.postedMessages.filter((m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_SPACE').length,
    2
  );

  // Start from menu without background scene -> seamless unmask & 250ms fallback
  controller.startBetRun();
  assert.equal(controller.getState(), 'STARTING_RUN');
  assert.equal(env.dom.classList.contains('ss-mask-menus'), false, 'Curtain lifts seamlessly without flashing modal');
  env.timers.advanceBy(250);
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');

  // Cash out & verify audio mute/unmute
  controller.cashOutRun(420);
  assert.equal(controller.getState(), 'CASHED_OUT_MASKED');
  assert.equal(curtainTitle.textContent, 'ВЫИГРЫШ ЗАБРАН! +420 €');
  assert.equal(unityAudioCtx.state, 'suspended');
  assert.equal(unityMasterGain.gain.value, 0);

  // 4. Test Smart Auto-Play Bot: 800ms opening dodge, 420-580ms combos, 500ms predictive lane targeting, 1.2s crash restart
  const autoPlayBtn = env.dom.document.getElementById('ss-auto-play-btn');
  autoPlayBtn.click();
  assert.equal(autoPlayBtn.textContent, '🤖 АВТО-ИГРА: ВКЛ');

  // Wait 1200ms -> starts run
  env.timers.advanceBy(1200);
  env.windowObj.PokiSDK.gameplayStart();
  assert.equal(controller.getState(), 'RUNNING_UNMASKED');
  assert.equal(controller.getPlayerLane(), 1);

  // Spawn a multiplier on lane 2 (right) and advance -> bot should steer predictively onto lane 2 and collect it!
  env.postedMessages.length = 0;
  const targetToken = controller.spawnTrackItem({ kind: 'multiplier', lane: 2, value: 2.0 });

  // Advance 800ms -> opening barrier dodge fires
  env.timers.advanceBy(800);
  const openingKeys = env.postedMessages.filter(
    (m) => m.data.source === 'SUBWAY_SLOT_UI' && m.data.action === 'TRIGGER_UNITY_KEY'
  );
  assert.ok(openingKeys.length >= 1, 'Bot must perform opening barrier dodge around 800ms');

  // Advance remaining 500ms -> token reaches 1300ms (>= 0.85 progress), bot steered onto lane 2 & collected it!
  env.timers.advanceBy(500);
  assert.equal(targetToken.collected, true, 'Smart bot must steer onto multiplier lane and collect it');

  // Crash during auto-play -> 1.2s (1200ms) CRASH card then auto-restart
  env.windowObj.PokiSDK.gameplayStop();
  assert.equal(controller.getState(), 'CRASHED_MASKED');
  env.timers.advanceBy(1199);
  assert.equal(controller.getState(), 'CRASHED_MASKED', 'Crash card stays visible for 1.2s');
  env.timers.advanceBy(1);
  assert.equal(controller.getState(), 'STARTING_RUN', 'Bot must auto-restart after 1.2s');

  autoPlayBtn.click();
  assert.equal(controller.getSlotState().autoPlayEnabled, false);
  env.windowObj.postMessage({ source: 'SUBWAY_SLOT_UI', action: 'STOP_MENU_AUTOCLICK' }, '*');
  console.log('✓ Smart Auto-Play Bot (800ms dodge, predictive lane targeting, 1.2s restart) verified');
  console.log('ALL STEP 2 TESTS PASSED (100%)');
}

runTests();
