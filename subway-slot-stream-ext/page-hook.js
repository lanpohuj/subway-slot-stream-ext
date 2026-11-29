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

  const trackedAudioContexts = new Set();
  const trackedGainNodes = new Set();
  const savedGainValues = new WeakMap();
  let audioMuted = false;

  let isRunning = false;
  let autoClickTimer = null;
  let lastOverlayEmitMs = 0;

  /**
   * Post a structured lifecycle message from MAIN world to ISOLATED world.
   */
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

  /**
   * Toggle root HTML classes synchronously for instant canvas masking.
   */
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

  /**
   * Ensure initial page load starts masked (IDLE_MASKED) before first paint.
   */
  function applyInitialIdleMask() {
    if (document.documentElement && document.documentElement.classList) {
      setRootClasses({ runActive: false, maskMenus: true });
      return;
    }
    if (typeof document.addEventListener === 'function') {
      const onReady = () => {
        setRootClasses({ runActive: false, maskMenus: true });
      };
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    }
  }

  /**
   * Pre-seed localStorage with ample hoverboards and coins before Unity initializes.
   */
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
          } else if (lower.includes('coin') && !lower.includes('subwaySlot')) {
            ls.setItem(key, '999999');
          }
        }
      }
    } catch (_) {
      // Ignore storage restrictions
    }
  }

  /**
   * Highest-priority capture-phase Space blocker during active runs so Unity NEVER
   * activates a hoverboard or opens "Need Hoverboards? You have: 0".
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
          // Ignore suspend errors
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
          // Ignore resume errors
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
            const gainNode = origCreateGain.apply(this, args);
            return registerGainNode(gainNode);
          };
          wrappedCreateGain[AUDIO_PATCHED_SYMBOL] = true;
          try {
            OriginalCtor.prototype.createGain = wrappedCreateGain;
          } catch (_) {
            // Fallback per-instance below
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
              // Ignore non-writable instance createGain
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
        // Ignore non-writable AudioContext
      }
    }
  }

  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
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
      // Ignore if non-configurable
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

  function dispatchCanvasClickAtRatio(canvas, ratioX, ratioY) {
    if (!canvas || typeof canvas.dispatchEvent !== 'function') {
      return;
    }

    const rawWidth = Number(canvas.width) || 0;
    const rawHeight = Number(canvas.height) || 0;
    const rect =
      typeof canvas.getBoundingClientRect === 'function'
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0, width: rawWidth, height: rawHeight };

    const rectWidth = Number(rect.width) || rawWidth;
    const rectHeight = Number(rect.height) || rawHeight;
    const clientX = (Number(rect.left) || 0) + rectWidth * ratioX;
    const clientY = (Number(rect.top) || 0) + rectHeight * ratioY;

    const PointerEvt = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    const baseInit = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY,
      button: 0
    };

    if (typeof PointerEvent === 'function') {
      canvas.dispatchEvent(
        new PointerEvt('pointerdown', {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          buttons: 1
        })
      );
    }
    canvas.dispatchEvent(new MouseEvent('mousedown', { ...baseInit, buttons: 1 }));

    if (typeof PointerEvent === 'function') {
      canvas.dispatchEvent(
        new PointerEvt('pointerup', {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          buttons: 0
        })
      );
    }
    canvas.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, buttons: 0 }));
    canvas.dispatchEvent(new MouseEvent('click', { ...baseInit, buttons: 0 }));
  }

  function clickHoverboardClose(canvas = getGameCanvas()) {
    dispatchCanvasClickAtRatio(canvas, 0.358, 0.252);
  }

  function clickUnityPlayButton(canvas = getGameCanvas()) {
    dispatchCanvasClickAtRatio(canvas, 0.58, 0.89);
  }

  /**
   * Advance Unity menus (Space only when isRunning === false + click PLAY button).
   */
  function sendSpaceToUnity() {
    if (isRunning) {
      return;
    }

    const canvas = getGameCanvas();
    if (canvas && typeof canvas.focus === 'function') {
      try {
        canvas.focus();
      } catch (_) {
        // Ignore focus restrictions
      }
    }

    dispatchKeyEventToTargets('keydown', { key: ' ', code: 'Space', keyCode: 32 }, canvas);
    setTimeout(() => {
      if (!isRunning) {
        dispatchKeyEventToTargets('keyup', { key: ' ', code: 'Space', keyCode: 32 }, getGameCanvas() || canvas);
      }
    }, 60);

    clickUnityPlayButton(canvas);
  }

  /**
   * Send a maneuver key (ArrowLeft/Right/Up/Down) directly into Unity for the Auto-Play Bot.
   */
  function dispatchUnityKey({ key, code, keyCode }) {
    const canvas = getGameCanvas();
    dispatchKeyEventToTargets('keydown', { key, code, keyCode }, canvas);
    setTimeout(() => {
      dispatchKeyEventToTargets('keyup', { key, code, keyCode }, getGameCanvas() || canvas);
    }, 60);
  }

  /**
   * Menu recovery clicker: sends Space/PLAY at most once every 700ms ONLY when isRunning === false,
   * and halts instantaneously on PokiSDK.gameplayStart().
   */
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
      const canvas = getGameCanvas();
      if (!canvas) {
        return;
      }
      clickHoverboardClose(canvas);
      clickUnityPlayButton(canvas);
      dispatchKeyEventToTargets('keydown', { key: ' ', code: 'Space', keyCode: 32 }, canvas);
      setTimeout(() => {
        if (!isRunning) {
          dispatchKeyEventToTargets('keyup', { key: ' ', code: 'Space', keyCode: 32 }, getGameCanvas() || canvas);
        }
      }, 60);
    }, 700);
  }

  function onMenuOverlayDetected(reason) {
    const now = Date.now();
    if (isRunning) {
      isRunning = false;
      setRootClasses({ runActive: false, maskMenus: true });
      lastOverlayEmitMs = now;
      emitMainMessage('RUN_CRASHED', { ts: now, reason });
    } else if (now - lastOverlayEmitMs > 300) {
      lastOverlayEmitMs = now;
      emitMainMessage('MENU_DETECTED', { ts: now, reason });
    }
    startMenuAutoClicker();
  }

  /**
   * Lightweight console.log and UnityLoader hooks (zero WebGL GPU stall overhead).
   */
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
          // Ignore formatting errors
        }
        return origLog(...args);
      };
      wrappedLog[HOOKED_SYMBOL] = true;
      try {
        console.log = wrappedLog;
      } catch (_) {
        // Ignore non-writable console.log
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
        // Ignore if UnityLoader cannot be defined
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
    } else if (data.action === 'CLICK_HOVERBOARD_CLOSE') {
      clickHoverboardClose();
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
  window.__subwaySlotClickHoverboardClose = clickHoverboardClose;
  window.__subwaySlotIsRunning = () => isRunning;
  window.__subwaySlotAudioControl = {
    mute: muteUnityAudio,
    unmute: unmuteUnityAudio,
    isMuted: () => audioMuted
  };

  applyInitialIdleMask();
  seedInfiniteInventory();
  installSpaceBlocker();
  installWebAudioHook();
  installConsoleAndUnityLoaderHooks();
  installPokiSdkTrap();
})();
