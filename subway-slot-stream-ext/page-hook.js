(() => {
  'use strict';

  if (window.__SUBWAY_SLOT_HOOK_INSTALLED__) {
    return;
  }
  window.__SUBWAY_SLOT_HOOK_INSTALLED__ = true;

  const MAIN_SOURCE = 'SUBWAY_SLOT_MAIN';
  const UI_SOURCE = 'SUBWAY_SLOT_UI';
  const HOOKED_SYMBOL = Symbol('SUBWAY_SLOT_POKI_PROXY');
  const AUDIO_PATCHED_SYMBOL = Symbol('SUBWAY_SLOT_AUDIO_PATCHED');
  const WEBGL_ATTR_SYMBOL = Symbol('SUBWAY_SLOT_WEBGL_ATTR');

  const trackedAudioContexts = new Set();
  const trackedGainNodes = new Set();
  const savedGainValues = new WeakMap();
  let audioMuted = false;

  let isRunning = false;
  let autoClickTimer = null;
  let radarTimer = null;
  let radarCanvas = null;
  let radarCtx = null;
  let lastOverlayEmitMs = 0;
  let lastCoinEmitMs = 0;

  const RADAR_LANE_X = [
    { lane: 0, xMin: 17, xMax: 20 },
    { lane: 1, xMin: 23, xMax: 25 },
    { lane: 2, xMin: 28, xMax: 31 }
  ];

  function emitMainMessage(type, extra = {}) {
    window.postMessage(
      {
        source: MAIN_SOURCE,
        type,
        ...extra
      },
      '*'
    );
  }

  function setRootClasses({ runActive, maskMenus }) {
    const root = document.documentElement;
    if (!root || !root.classList) {
      return;
    }

    if (typeof runActive === 'boolean') {
      if (runActive) {
        root.classList.add('ss-run-active');
      } else {
        root.classList.remove('ss-run-active');
      }
    }

    if (typeof maskMenus === 'boolean') {
      if (maskMenus) {
        root.classList.add('ss-mask-menus');
      } else {
        root.classList.remove('ss-mask-menus');
      }
    }
  }

  function applyInitialIdleMask() {
    if (document.documentElement && document.documentElement.classList) {
      setRootClasses({ runActive: false, maskMenus: true });
      return;
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          setRootClasses({ runActive: false, maskMenus: true });
        },
        { once: true }
      );
    }
  }

  function seedInfiniteInventory() {
    try {
      const ls = window.localStorage;
      if (!ls || typeof ls.setItem !== 'function') {
        return;
      }

      const presetEntries = {
        hoverboards: '99999',
        coins: '999999',
        subwaySurfers_hoverboards: '99999',
        subwaySurfers_coins: '999999',
        'subwaysurfers.hoverboards': '99999',
        'subwaysurfers.coins': '999999'
      };

      for (const [k, v] of Object.entries(presetEntries)) {
        ls.setItem(k, v);
      }

      if (typeof ls.length === 'number' && typeof ls.key === 'function') {
        for (let i = 0; i < ls.length; i++) {
          const key = ls.key(i);
          if (!key) continue;
          const lower = key.toLowerCase();
          if (lower.includes('hoverboard') || lower.includes('skate')) {
            ls.setItem(key, '99999');
          } else if (lower.includes('coin') && !lower.includes('subwayslot')) {
            ls.setItem(key, '999999');
          }
        }
      }
    } catch (_) {
      // Ignore storage restrictions
    }
  }

  /**
   * Block ALL pointer/mouse/touch clicks targeting <canvas> in capture phase
   * so Unity NEVER opens "Single Use (Boosts)" or triggers double-tap hoverboard.
   */
  function installCanvasPointerBlocker() {
    const pointerHandler = (e) => {
      const target = e && e.target;
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      if (tag !== 'CANVAS') {
        return;
      }
      if (typeof e.preventDefault === 'function') {
        e.preventDefault();
      }
      if (typeof e.stopPropagation === 'function') {
        e.stopPropagation();
      }
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }
      return false;
    };

    const blockedEvents = ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'touchstart'];
    for (const target of [window, document]) {
      if (target && typeof target.addEventListener === 'function') {
        for (const evtType of blockedEvents) {
          target.addEventListener(evtType, pointerHandler, true);
        }
      }
    }
  }

  /**
   * Block Space in capture phase during active runs so Unity NEVER opens "Need Hoverboards?".
   */
  function isSpaceKeyEvent(e) {
    return Boolean(e && (e.code === 'Space' || e.key === ' ' || e.keyCode === 32 || e.which === 32));
  }

  function installSpaceBlocker() {
    const handler = (e) => {
      if (!isRunning || !isSpaceKeyEvent(e)) {
        return;
      }
      if (typeof e.preventDefault === 'function') {
        e.preventDefault();
      }
      if (typeof e.stopPropagation === 'function') {
        e.stopPropagation();
      }
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }
      return false;
    };

    for (const target of [window, document]) {
      if (target && typeof target.addEventListener === 'function') {
        for (const evtType of ['keydown', 'keypress', 'keyup']) {
          target.addEventListener(evtType, handler, true);
        }
      }
    }
  }

  function registerGainNode(gainNode) {
    if (!gainNode || !gainNode.gain) {
      return gainNode;
    }
    trackedGainNodes.add(gainNode);
    if (audioMuted) {
      if (!savedGainValues.has(gainNode)) {
        savedGainValues.set(gainNode, gainNode.gain.value);
      }
      gainNode.gain.value = 0;
    }
    return gainNode;
  }

  function muteUnityAudio() {
    audioMuted = true;
    for (const gainNode of trackedGainNodes) {
      if (gainNode && gainNode.gain) {
        if (!savedGainValues.has(gainNode)) {
          savedGainValues.set(gainNode, gainNode.gain.value);
        }
        gainNode.gain.value = 0;
      }
    }
    for (const ctx of trackedAudioContexts) {
      if (ctx && typeof ctx.suspend === 'function') {
        try {
          Promise.resolve(ctx.suspend()).catch(() => {});
        } catch (_) {
          // Ignore
        }
      }
    }
    emitMainMessage('AUDIO_MUTED', { muted: true });
  }

  function unmuteUnityAudio() {
    audioMuted = false;
    for (const gainNode of trackedGainNodes) {
      if (gainNode && gainNode.gain && savedGainValues.has(gainNode)) {
        gainNode.gain.value = savedGainValues.get(gainNode);
        savedGainValues.delete(gainNode);
      }
    }
    for (const ctx of trackedAudioContexts) {
      if (ctx && typeof ctx.resume === 'function') {
        try {
          Promise.resolve(ctx.resume()).catch(() => {});
        } catch (_) {
          // Ignore
        }
      }
    }
    emitMainMessage('AUDIO_MUTED', { muted: false });
  }

  function installWebAudioHook() {
    for (const ctorName of ['AudioContext', 'webkitAudioContext']) {
      const OriginalCtor = window[ctorName];
      if (typeof OriginalCtor !== 'function' || OriginalCtor[AUDIO_PATCHED_SYMBOL]) {
        continue;
      }

      if (OriginalCtor.prototype && typeof OriginalCtor.prototype.createGain === 'function') {
        const origCreateGain = OriginalCtor.prototype.createGain;
        if (!origCreateGain[AUDIO_PATCHED_SYMBOL]) {
          const wrappedCreateGain = function (...args) {
            return registerGainNode(origCreateGain.apply(this, args));
          };
          wrappedCreateGain[AUDIO_PATCHED_SYMBOL] = true;
          try {
            OriginalCtor.prototype.createGain = wrappedCreateGain;
          } catch (_) {
            // Fallback below
          }
        }
      }

      const proxiedCtor = new Proxy(OriginalCtor, {
        get(target, prop, receiver) {
          if (prop === AUDIO_PATCHED_SYMBOL) {
            return true;
          }
          return Reflect.get(target, prop, receiver);
        },
        construct(target, args, newTarget) {
          const ctx = Reflect.construct(target, args, newTarget);
          trackedAudioContexts.add(ctx);

          if (ctx && typeof ctx.createGain === 'function' && !ctx.createGain[AUDIO_PATCHED_SYMBOL]) {
            const origInstanceCreateGain = ctx.createGain.bind(ctx);
            const wrappedInstanceCreateGain = function (...gainArgs) {
              return registerGainNode(origInstanceCreateGain(...gainArgs));
            };
            wrappedInstanceCreateGain[AUDIO_PATCHED_SYMBOL] = true;
            try {
              ctx.createGain = wrappedInstanceCreateGain;
            } catch (_) {
              // Ignore
            }
          }

          if (audioMuted && ctx && typeof ctx.suspend === 'function') {
            try {
              Promise.resolve(ctx.suspend()).catch(() => {});
            } catch (_) {
              // Ignore
            }
          }
          return ctx;
        }
      });

      try {
        window[ctorName] = proxiedCtor;
      } catch (_) {
        // Ignore
      }
    }
  }

  /**
   * Hook AudioBufferSourceNode.prototype.start to detect real Unity coin pickup SFX
   * (0.04s < duration < 0.65s) with 450ms anti-spam throttling.
   */
  function installWebAudioCoinHook() {
    const SourceCtor = window.AudioBufferSourceNode;
    const proto = SourceCtor && SourceCtor.prototype;
    if (!proto || typeof proto.start !== 'function' || proto.start[AUDIO_PATCHED_SYMBOL]) {
      return;
    }

    const origStart = proto.start;
    const wrappedStart = function (...args) {
      try {
        const dur = this && this.buffer ? Number(this.buffer.duration) : 0;
        if (isRunning && dur > 0.04 && dur < 0.65) {
          const now = Date.now();
          if (now - lastCoinEmitMs >= 450) {
            lastCoinEmitMs = now;
            emitMainMessage('REAL_INGAME_COIN_PICKUP', { ts: now, duration: dur });
          }
        }
      } catch (_) {
        // Ignore audio hook inspection errors
      }
      return origStart.apply(this, args);
    };
    wrappedStart[AUDIO_PATCHED_SYMBOL] = true;
    try {
      proto.start = wrappedStart;
    } catch (_) {
      // Ignore if non-writable
    }
  }

  /**
   * Ensure WebGL buffer stays readable by 2D drawImage(canvas, 0, 0, 48, 48) with zero GPU stalls.
   */
  function installWebGLPreservePatch() {
    const CanvasProto = window.HTMLCanvasElement && window.HTMLCanvasElement.prototype;
    if (!CanvasProto || typeof CanvasProto.getContext !== 'function' || CanvasProto.getContext[WEBGL_ATTR_SYMBOL]) {
      return;
    }
    const origGetContext = CanvasProto.getContext;
    const wrappedGetContext = function (contextType, contextAttributes, ...rest) {
      if (
        typeof contextType === 'string' &&
        (contextType === 'webgl' || contextType === 'webgl2' || contextType === 'experimental-webgl')
      ) {
        const mergedAttrs = Object.assign({}, contextAttributes || {}, {
          preserveDrawingBuffer: true
        });
        return origGetContext.call(this, contextType, mergedAttrs, ...rest);
      }
      return origGetContext.call(this, contextType, contextAttributes, ...rest);
    };
    wrappedGetContext[WEBGL_ATTR_SYMBOL] = true;
    try {
      CanvasProto.getContext = wrappedGetContext;
    } catch (_) {
      // Ignore
    }
  }

  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
  }

  function ensureRadarContext() {
    if (radarCtx) {
      return radarCtx;
    }
    if (typeof document.createElement !== 'function') {
      return null;
    }
    radarCanvas = document.createElement('canvas');
    radarCanvas.width = 48;
    radarCanvas.height = 48;
    if (typeof radarCanvas.getContext === 'function') {
      radarCtx = radarCanvas.getContext('2d', { willReadFrequently: true });
    }
    return radarCtx;
  }

  /**
   * 48x48 Offscreen 2D Radar (~0.05ms):
   * - Detects real gold coins (R > 220, G > 175, B < 60) at y = 23..30 (48%..62%)
   * - Classifies left/center/right lanes (y = 22..31) as open gravel vs train/barrier
   * - Detects sudden white/blue menu boxes in center and triggers 0ms recovery
   */
  function analyzeRadarBuffer(rgbaData) {
    if (!rgbaData || rgbaData.length < 48 * 48 * 4) {
      return null;
    }

    const laneStats = RADAR_LANE_X.map((cfg) => ({
      lane: cfg.lane,
      xMin: cfg.xMin,
      xMax: cfg.xMax,
      total: 0,
      gravel: 0,
      obstacle: 0,
      lowObstacle: 0,
      highObstacle: 0,
      goldCount: 0,
      goldXSum: 0
    }));

    for (let y = 22; y <= 31; y++) {
      for (const ls of laneStats) {
        for (let x = ls.xMin; x <= ls.xMax; x++) {
          const idx = (y * 48 + x) * 4;
          const r = rgbaData[idx];
          const g = rgbaData[idx + 1];
          const b = rgbaData[idx + 2];

          ls.total += 1;

          const isGold = r > 220 && g > 175 && b < 60;
          if (isGold && y >= 23 && y <= 30) {
            ls.goldCount += 1;
            ls.goldXSum += x;
            continue;
          }

          const isGravel = r >= 130 && r <= 195 && g >= 95 && g <= 155 && b >= 60 && b <= 120;
          if (isGravel) {
            ls.gravel += 1;
            continue;
          }

          const isDark = r < 85 && g < 85 && b < 85;
          const isSaturated = Math.max(r, g, b) - Math.min(r, g, b) > 55;
          if (isDark || isSaturated) {
            ls.obstacle += 1;
            if (y >= 27) {
              ls.lowObstacle += 1;
            } else {
              ls.highObstacle += 1;
            }
          }
        }
      }
    }

    const obstacles = [false, false, false];
    const lanesOpen = [true, true, true];
    let coinLane = -1;
    let coinXPercent = 50;
    let bestGold = 0;

    for (const ls of laneStats) {
      if (ls.goldCount >= 2 && ls.goldCount > bestGold) {
        bestGold = ls.goldCount;
        coinLane = ls.lane;
        coinXPercent = Number((((ls.goldXSum / ls.goldCount) + 0.5) / 48 * 100).toFixed(2));
      }
      if (ls.total > 0 && ls.obstacle / ls.total >= 0.35) {
        obstacles[ls.lane] = true;
        lanesOpen[ls.lane] = false;
      }
    }

    let centerObstacleType = 'none';
    if (obstacles[1]) {
      const cStat = laneStats[1];
      centerObstacleType = cStat.lowObstacle > cStat.highObstacle * 1.4 ? 'low' : 'high';
    }

    // Center menu rectangle guard (x = 16..31, y = 14..32)
    let menuTotal = 0;
    let menuLightOrBlue = 0;
    for (let y = 14; y <= 32; y++) {
      for (let x = 16; x <= 31; x++) {
        const idx = (y * 48 + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        menuTotal += 1;
        const isWhite = r > 215 && g > 215 && b > 215;
        const isDialogBlue = b > 170 && g > 120 && r < 140;
        if (isWhite || isDialogBlue) {
          menuLightOrBlue += 1;
        }
      }
    }
    const menuDetected = menuTotal > 0 && menuLightOrBlue / menuTotal >= 0.72;

    if (menuDetected) {
      onMenuOverlayDetected('radar_menu_popup');
    }

    const result = {
      lanesOpen,
      obstacles,
      centerObstacleType,
      coinLane,
      coinXPercent,
      menuDetected
    };

    if (isRunning && !menuDetected) {
      emitMainMessage('RADAR_SCAN', result);
    }

    return result;
  }

  function runRadarScan() {
    const unityCanvas = getGameCanvas();
    const ctx = ensureRadarContext();
    if (!unityCanvas || !ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') {
      return null;
    }
    try {
      ctx.drawImage(unityCanvas, 0, 0, 48, 48);
      const img = ctx.getImageData(0, 0, 48, 48);
      return analyzeRadarBuffer(img && img.data);
    } catch (_) {
      return null;
    }
  }

  function stopRadarScanner() {
    if (radarTimer !== null) {
      clearInterval(radarTimer);
      radarTimer = null;
    }
  }

  function startRadarScanner() {
    if (radarTimer !== null) {
      return;
    }
    radarTimer = setInterval(() => {
      if (!isRunning) {
        stopRadarScanner();
        return;
      }
      runRadarScan();
    }, 90);
  }

  function createUnityKeyboardEvent(type, { key = ' ', code = 'Space', keyCode = 32 } = {}) {
    const evt = new KeyboardEvent(type, {
      key,
      code,
      keyCode,
      which: keyCode,
      charCode: type === 'keypress' ? keyCode : 0,
      bubbles: true,
      cancelable: true
    });

    try {
      if (evt.keyCode !== keyCode) {
        Object.defineProperty(evt, 'keyCode', { get: () => keyCode });
      }
      if (evt.which !== keyCode) {
        Object.defineProperty(evt, 'which', { get: () => keyCode });
      }
      if (typeof evt.isTrusted === 'undefined') {
        Object.defineProperty(evt, 'isTrusted', { value: false });
      }
    } catch (_) {
      // Ignore
    }

    return evt;
  }

  function dispatchKeyEventToTargets(type, keyInit, canvas) {
    const targets = [window, document];
    if (canvas) {
      targets.push(canvas);
    }
    for (const target of targets) {
      if (target && typeof target.dispatchEvent === 'function') {
        target.dispatchEvent(createUnityKeyboardEvent(type, keyInit));
      }
    }
  }

  /**
   * Advance menus EXCLUSIVELY with Space (keyCode: 32) when isRunning === false.
   * ZERO synthetic mouse/pointer clicks on canvas!
   */
  function sendSpaceToUnity() {
    if (isRunning) {
      return;
    }

    const canvas = getGameCanvas();
    dispatchKeyEventToTargets('keydown', { key: ' ', code: 'Space', keyCode: 32 }, canvas);
    setTimeout(() => {
      if (!isRunning) {
        dispatchKeyEventToTargets('keyup', { key: ' ', code: 'Space', keyCode: 32 }, getGameCanvas() || canvas);
      }
    }, 60);
  }

  function dispatchUnityKey({ key, code, keyCode }) {
    const canvas = getGameCanvas();
    dispatchKeyEventToTargets('keydown', { key, code, keyCode }, canvas);
    setTimeout(() => {
      dispatchKeyEventToTargets('keyup', { key, code, keyCode }, getGameCanvas() || canvas);
    }, 60);
  }

  function stopMenuAutoClicker() {
    if (autoClickTimer !== null) {
      clearInterval(autoClickTimer);
      autoClickTimer = null;
    }
  }

  function startMenuAutoClicker() {
    if (isRunning || autoClickTimer !== null) {
      return;
    }
    autoClickTimer = setInterval(() => {
      if (isRunning) {
        stopMenuAutoClicker();
        return;
      }
      sendSpaceToUnity();
    }, 700);
  }

  function onMenuOverlayDetected(reason) {
    const now = Date.now();
    if (isRunning) {
      isRunning = false;
      stopRadarScanner();
      setRootClasses({ runActive: false, maskMenus: true });
      lastOverlayEmitMs = now;
      emitMainMessage('RUN_CRASHED', { ts: now, reason });
    } else if (now - lastOverlayEmitMs > 300) {
      lastOverlayEmitMs = now;
      emitMainMessage('MENU_DETECTED', { ts: now, reason });
    }
    startMenuAutoClicker();
  }

  function installConsoleAndUnityLoaderHooks() {
    if (typeof console !== 'undefined' && typeof console.log === 'function' && !console.log[HOOKED_SYMBOL]) {
      const origLog = console.log.bind(console);
      const wrappedLog = function (...args) {
        try {
          const joined = args.map((a) => (typeof a === 'string' ? a : '')).join(' ').toLowerCase();
          if (
            joined.includes('gameplaystop') ||
            joined.includes('needhoverboard') ||
            joined.includes('need hoverboard') ||
            joined.includes('newhighscore') ||
            joined.includes('new high score') ||
            joined.includes('gameover')
          ) {
            onMenuOverlayDetected('console_log');
          }
        } catch (_) {
          // Ignore
        }
        return origLog(...args);
      };
      wrappedLog[HOOKED_SYMBOL] = true;
      try {
        console.log = wrappedLog;
      } catch (_) {
        // Ignore
      }
    }

    const desc = Object.getOwnPropertyDescriptor(window, 'UnityLoader');
    if (!desc || desc.configurable !== false) {
      let currentLoader = window.UnityLoader;
      const wrapLoader = (loader) => {
        if (!loader || typeof loader !== 'object' || loader[HOOKED_SYMBOL]) {
          return loader;
        }
        return new Proxy(loader, {
          get(target, prop, receiver) {
            if (prop === HOOKED_SYMBOL) {
              return true;
            }
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'instantiate' && typeof val === 'function') {
              return function (...args) {
                emitMainMessage('UNITY_INSTANTIATING');
                return val.apply(target, args);
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          }
        });
      };
      currentLoader = wrapLoader(currentLoader);
      try {
        Object.defineProperty(window, 'UnityLoader', {
          configurable: true,
          enumerable: true,
          get() {
            return currentLoader;
          },
          set(nextLoader) {
            currentLoader = wrapLoader(nextLoader);
          }
        });
      } catch (_) {
        // Ignore
      }
    }
  }

  function buildMethodHook(prop, originalFn, targetObj) {
    switch (prop) {
      case 'commercialBreak':
        return function hookedCommercialBreak() {
          return Promise.resolve();
        };

      case 'rewardedBreak':
        return function hookedRewardedBreak() {
          return Promise.resolve(false);
        };

      case 'gameLoadingFinished':
        return function hookedGameLoadingFinished(...args) {
          let result;
          if (typeof originalFn === 'function') {
            result = originalFn.apply(targetObj, args);
          }
          emitMainMessage('GAME_LOADED');
          startMenuAutoClicker();
          return result;
        };

      case 'gameplayStart':
        return function hookedGameplayStart(...args) {
          isRunning = true;
          stopMenuAutoClicker();
          startRadarScanner();
          const root = document.documentElement;
          const betArmedAttr =
            root && typeof root.getAttribute === 'function' ? root.getAttribute('data-ss-bet-armed') : null;
          if (betArmedAttr === 'false') {
            setRootClasses({ runActive: false, maskMenus: true });
          } else {
            setRootClasses({ runActive: true, maskMenus: false });
          }
          let result;
          if (typeof originalFn === 'function') {
            result = originalFn.apply(targetObj, args);
          }
          emitMainMessage('RUN_STARTED', { ts: Date.now() });
          return result;
        };

      case 'gameplayStop':
        return function hookedGameplayStop(...args) {
          isRunning = false;
          stopRadarScanner();
          setRootClasses({ runActive: false, maskMenus: true });
          emitMainMessage('RUN_CRASHED', { ts: Date.now(), reason: 'poki_gameplay_stop' });
          startMenuAutoClicker();
          if (typeof originalFn === 'function') {
            return originalFn.apply(targetObj, args);
          }
          return undefined;
        };

      default:
        return null;
    }
  }

  const HOOKED_METHODS = new Set([
    'commercialBreak',
    'rewardedBreak',
    'gameLoadingFinished',
    'gameplayStart',
    'gameplayStop'
  ]);

  function createPokiProxy(rawSdk) {
    if (!rawSdk || (typeof rawSdk !== 'object' && typeof rawSdk !== 'function')) {
      return rawSdk;
    }
    if (rawSdk[HOOKED_SYMBOL]) {
      return rawSdk;
    }

    const wrapperCache = new Map();

    return new Proxy(rawSdk, {
      get(target, prop, receiver) {
        if (prop === HOOKED_SYMBOL) {
          return true;
        }

        const originalValue = Reflect.get(target, prop, receiver);

        if (typeof prop === 'string' && HOOKED_METHODS.has(prop)) {
          const cached = wrapperCache.get(prop);
          if (cached && cached.original === originalValue) {
            return cached.wrapped;
          }
          const wrapped = buildMethodHook(prop, originalValue, target);
          wrapperCache.set(prop, { original: originalValue, wrapped });
          return wrapped;
        }

        if (typeof originalValue === 'function') {
          return originalValue.bind(target);
        }

        return originalValue;
      },

      set(target, prop, value) {
        if (typeof prop === 'string' && HOOKED_METHODS.has(prop)) {
          wrapperCache.delete(prop);
        }
        return Reflect.set(target, prop, value, target);
      }
    });
  }

  function installPokiSdkTrap() {
    let currentSdk = window.PokiSDK ? createPokiProxy(window.PokiSDK) : undefined;
    const descriptor = Object.getOwnPropertyDescriptor(window, 'PokiSDK');

    if (descriptor && descriptor.configurable === false) {
      if (window.PokiSDK) {
        for (const method of HOOKED_METHODS) {
          const orig = window.PokiSDK[method];
          window.PokiSDK[method] = buildMethodHook(method, orig, window.PokiSDK);
        }
      }
      return;
    }

    Object.defineProperty(window, 'PokiSDK', {
      configurable: true,
      enumerable: true,
      get() {
        return currentSdk;
      },
      set(nextSdk) {
        currentSdk = createPokiProxy(nextSdk);
      }
    });
  }

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || data.source !== UI_SOURCE) {
      return;
    }
    if (event.source && event.source !== window) {
      return;
    }

    if (data.action === 'TRIGGER_UNITY_SPACE') {
      sendSpaceToUnity();
    } else if (data.action === 'TRIGGER_UNITY_KEY') {
      dispatchUnityKey(data);
    } else if (data.action === 'START_MENU_AUTOCLICK') {
      startMenuAutoClicker();
    } else if (data.action === 'STOP_MENU_AUTOCLICK') {
      stopMenuAutoClicker();
    } else if (data.action === 'MUTE_UNITY_AUDIO') {
      muteUnityAudio();
    } else if (data.action === 'UNMUTE_UNITY_AUDIO') {
      unmuteUnityAudio();
    }
  });

  window.__subwaySlotSendSpaceToUnity = sendSpaceToUnity;
  window.__subwaySlotAnalyzeRadarBuffer = analyzeRadarBuffer;
  window.__subwaySlotRunRadarScan = runRadarScan;
  window.__subwaySlotIsRunning = () => isRunning;
  window.__subwaySlotAudioControl = {
    mute: muteUnityAudio,
    unmute: unmuteUnityAudio,
    isMuted: () => audioMuted
  };

  applyInitialIdleMask();
  seedInfiniteInventory();
  installCanvasPointerBlocker();
  installSpaceBlocker();
  installWebAudioHook();
  installWebAudioCoinHook();
  installWebGLPreservePatch();
  installConsoleAndUnityLoaderHooks();
  installPokiSdkTrap();
})();
