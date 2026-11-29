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
  const WEBGL_PATCHED_SYMBOL = Symbol('SUBWAY_SLOT_WEBGL_PATCHED');

  const trackedAudioContexts = new Set();
  const trackedGainNodes = new Set();
  const savedGainValues = new WeakMap();
  let audioMuted = false;

  let isRunning = false;
  let autoClickTimer = null;
  let lastPixelCheckMs = 0;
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
   * Capture-phase Space blocker during active runs so Unity NEVER triggers Hoverboard
   * or opens the "Need Hoverboards? You have: 0" pause popup.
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
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }
    };

    for (const target of [window, document]) {
      if (target && typeof target.addEventListener === 'function') {
        for (const evtType of ['keydown', 'keypress', 'keyup']) {
          target.addEventListener(evtType, handler, { capture: true });
        }
      }
    }
  }

  /**
   * Register a GainNode so it can be silenced instantly on cash-out or background scenes.
   */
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

  /**
   * Mute all Unity Web Audio contexts and tracked GainNodes immediately.
   */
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

  /**
   * Restore Unity Web Audio contexts and GainNodes when an active bet starts.
   */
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

  /**
   * Wrap AudioContext / webkitAudioContext constructors to track Unity audio graphs.
   */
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

  /**
   * Locate the active Unity WebGL canvas element.
   */
  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
  }

  /**
   * Create a KeyboardEvent marked isTrusted = false so ISOLATED UI listeners ignore synthetic skips.
   */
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

  /**
   * Dispatch a realistic Pointer + Mouse click sequence on the Unity canvas at normalized ratios.
   */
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

  /**
   * Click the red "X" close button on the "Need Hoverboards?" popup (0.358, 0.252).
   */
  function clickHoverboardClose(canvas = getGameCanvas()) {
    dispatchCanvasClickAtRatio(canvas, 0.358, 0.252);
  }

  /**
   * Click the green PLAY button at the bottom of the Score notebook (0.58, 0.89).
   */
  function clickUnityPlayButton(canvas = getGameCanvas()) {
    dispatchCanvasClickAtRatio(canvas, 0.58, 0.89);
  }

  /**
   * Advance Unity menus (Space when not running + click PLAY button).
   */
  function sendSpaceToUnity() {
    const canvas = getGameCanvas();
    if (canvas && typeof canvas.focus === 'function') {
      try {
        canvas.focus();
      } catch (_) {
        // Ignore focus restrictions
      }
    }

    if (!isRunning) {
      dispatchKeyEventToTargets('keydown', { key: ' ', code: 'Space', keyCode: 32 }, canvas);
      setTimeout(() => {
        if (!isRunning) {
          dispatchKeyEventToTargets('keyup', { key: ' ', code: 'Space', keyCode: 32 }, getGameCanvas() || canvas);
        }
      }, 60);
    }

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
   * Background 350ms auto-clicker that clears "Need Hoverboards?" X and clicks PLAY
   * so Unity never remains stuck on the Score / Yutani table.
   */
  function stopMenuAutoClicker() {
    if (autoClickTimer !== null) {
      clearInterval(autoClickTimer);
      autoClickTimer = null;
    }
  }

  function startMenuAutoClicker() {
    if (autoClickTimer !== null) {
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
    }, 350);
  }

  /**
   * Called whenever WebGL pixel inspection, console logs, or UnityLoader detect a menu/pause screen.
   */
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
   * Inspect center WebGL pixel for Score notebook gray (#d8dad9) or Need Hoverboards red X.
   */
  function inspectWebGLFrame(gl) {
    if (!gl || typeof gl.readPixels !== 'function') {
      return null;
    }
    const now = Date.now();
    if (now - lastPixelCheckMs < 120) {
      return null;
    }
    lastPixelCheckMs = now;

    const w = Number(gl.drawingBufferWidth) || 0;
    const h = Number(gl.drawingBufferHeight) || 0;
    if (w <= 0 || h <= 0) {
      return null;
    }

    const buf = new Uint8Array(4);
    try {
      // Sample center of canvas for #d8dad9 Score notebook background
      gl.readPixels(Math.floor(w * 0.5), Math.floor(h * 0.5), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const [r, g, b, a] = buf;
      if (
        a >= 240 &&
        r >= 202 &&
        r <= 230 &&
        g >= 204 &&
        g <= 232 &&
        b >= 203 &&
        b <= 231 &&
        Math.abs(r - g) <= 10 &&
        Math.abs(g - b) <= 10
      ) {
        onMenuOverlayDetected('webgl_score_notebook');
        return 'score_notebook';
      }

      // Sample Need Hoverboards red X button (WebGL Y is bottom-up: 1 - 0.252 = 0.748)
      gl.readPixels(Math.floor(w * 0.358), Math.floor(h * 0.748), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const [xr, xg, xb, xa] = buf;
      if (xa >= 240 && xr >= 195 && xg <= 75 && xb <= 75) {
        onMenuOverlayDetected('webgl_hoverboard_popup');
        return 'hoverboard_popup';
      }
    } catch (_) {
      // Ignore WebGL readPixels context-lost errors
    }
    return null;
  }

  /**
   * Force preserveDrawingBuffer: true on WebGL contexts and hook clear/drawElements for pixel detection.
   */
  function installWebGLHooks() {
    const CanvasProto = window.HTMLCanvasElement && window.HTMLCanvasElement.prototype;
    if (CanvasProto && typeof CanvasProto.getContext === 'function' && !CanvasProto.getContext[WEBGL_PATCHED_SYMBOL]) {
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
      wrappedGetContext[WEBGL_PATCHED_SYMBOL] = true;
      try {
        CanvasProto.getContext = wrappedGetContext;
      } catch (_) {
        // Ignore if non-writable
      }
    }

    for (const ctorName of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
      const Ctor = window[ctorName];
      const proto = Ctor && Ctor.prototype;
      if (!proto) {
        continue;
      }
      for (const methodName of ['clear', 'drawElements']) {
        const origMethod = proto[methodName];
        if (typeof origMethod === 'function' && !origMethod[WEBGL_PATCHED_SYMBOL]) {
          const wrappedMethod = function (...args) {
            const res = origMethod.apply(this, args);
            inspectWebGLFrame(this);
            return res;
          };
          wrappedMethod[WEBGL_PATCHED_SYMBOL] = true;
          try {
            proto[methodName] = wrappedMethod;
          } catch (_) {
            // Ignore non-writable
          }
        }
      }
    }
  }

  /**
   * Intercept console.log and window.UnityLoader to catch Unity pause/gameover signals.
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

  /**
   * Build wrapped method implementations for PokiSDK lifecycle & ad-break hooks.
   */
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
  window.__subwaySlotInspectWebGL = inspectWebGLFrame;
  window.__subwaySlotIsRunning = () => isRunning;
  window.__subwaySlotAudioControl = {
    mute: muteUnityAudio,
    unmute: unmuteUnityAudio,
    isMuted: () => audioMuted
  };

  applyInitialIdleMask();
  installSpaceBlocker();
  installWebAudioHook();
  installWebGLHooks();
  installConsoleAndUnityLoaderHooks();
  installPokiSdkTrap();
})();
