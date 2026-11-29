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
   * Register a GainNode so it can be silenced instantly on cash-out.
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
          // Ignore suspend errors on closed contexts
        }
      }
    }
    emitMainMessage('AUDIO_MUTED', { muted: true });
  }

  /**
   * Restore Unity Web Audio contexts and GainNodes when the next bet starts.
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
          // Ignore resume errors on closed contexts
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
            // Fallback handled per-instance below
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
        // Ignore non-writable global AudioContext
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
          return result;
        };

      case 'gameplayStart':
        return function hookedGameplayStart(...args) {
          setRootClasses({ runActive: true, maskMenus: false });
          let result;
          if (typeof originalFn === 'function') {
            result = originalFn.apply(targetObj, args);
          }
          emitMainMessage('RUN_STARTED', { ts: Date.now() });
          return result;
        };

      case 'gameplayStop':
        return function hookedGameplayStop(...args) {
          // Synchronous 0ms masking before Unity renders post-crash overlays
          setRootClasses({ runActive: false, maskMenus: true });
          emitMainMessage('RUN_CRASHED', { ts: Date.now() });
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

  /**
   * Wrap a PokiSDK object in a Proxy that intercepts hooked methods even if
   * properties are added or overwritten later by poki-sdk.js / poki-sdk-core.js.
   */
  function createPokiProxy(rawSdk) {
    if (!rawSdk || (typeof rawSdk !== 'object' && typeof rawSdk !== 'function')) {
      return rawSdk;
    }
    if (rawSdk[HOOKED_SYMBOL]) {
      return rawSdk;
    }

    const wrapperCache = new Map();

    const proxy = new Proxy(rawSdk, {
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

    return proxy;
  }

  /**
   * Install Object.defineProperty trap on window.PokiSDK before SDK scripts load.
   */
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

  /**
   * Locate the active Unity WebGL canvas element.
   */
  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
  }

  /**
   * Create a realistic Space KeyboardEvent with keyCode/which = 32.
   */
  function createSpaceKeyboardEvent(type) {
    const evt = new KeyboardEvent(type, {
      key: ' ',
      code: 'Space',
      keyCode: 32,
      which: 32,
      charCode: type === 'keypress' ? 32 : 0,
      bubbles: true,
      cancelable: true
    });

    try {
      if (evt.keyCode !== 32) {
        Object.defineProperty(evt, 'keyCode', { get: () => 32 });
      }
      if (evt.which !== 32) {
        Object.defineProperty(evt, 'which', { get: () => 32 });
      }
      if (typeof evt.isTrusted === 'undefined') {
        Object.defineProperty(evt, 'isTrusted', { value: false });
      }
    } catch (_) {
      // Ignore if non-configurable
    }

    return evt;
  }

  /**
   * Dispatch a keyboard event type across window, document, and the Unity canvas.
   */
  function dispatchSpaceEventToTargets(type, canvas) {
    const targets = [window, document];
    if (canvas) {
      targets.push(canvas);
    }

    for (const target of targets) {
      if (target && typeof target.dispatchEvent === 'function') {
        target.dispatchEvent(createSpaceKeyboardEvent(type));
      }
    }
  }

  /**
   * Dispatch a synthetic pointer/mouse click at the Unity PLAY button coordinates
   * (x: canvas.width * 0.57, y: canvas.height * 0.90).
   */
  function dispatchPlayClick(canvas) {
    if (!canvas || typeof canvas.dispatchEvent !== 'function') {
      return;
    }

    const rawWidth = Number(canvas.width) || 0;
    const rawHeight = Number(canvas.height) || 0;
    const rect =
      typeof canvas.getBoundingClientRect === 'function'
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0, width: rawWidth, height: rawHeight };

    const targetWidth = rawWidth || Number(rect.width) || 0;
    const targetHeight = rawHeight || Number(rect.height) || 0;

    const canvasX = targetWidth * 0.57;
    const canvasY = targetHeight * 0.90;

    const scaleX = rect.width && rawWidth ? rect.width / rawWidth : 1;
    const scaleY = rect.height && rawHZeroCheck(rawHeight) ? rect.height / rawHeight : 1;

    const clientX = (Number(rect.left) || 0) + canvasX * scaleX;
    const clientY = (Number(rect.top) || 0) + canvasY * scaleY;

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
        new PointerEvt('pointerdown', { ...baseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 })
      );
    }
    canvas.dispatchEvent(new MouseEvent('mousedown', { ...baseInit, buttons: 1 }));

    if (typeof PointerEvent === 'function') {
      canvas.dispatchEvent(
        new PointerEvt('pointerup', { ...baseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 })
      );
    }
    canvas.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, buttons: 0 }));
    canvas.dispatchEvent(new MouseEvent('click', { ...baseInit, buttons: 0 }));
  }

  function rawHZeroCheck(val) {
    return val > 0;
  }

  /**
   * Send Space keydown (+ keyup after 60ms) to window, document, and canvas,
   * and click the Unity PLAY button coordinates to dismiss post-crash screens & start a run.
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

    dispatchSpaceEventToTargets('keydown', canvas);
    setTimeout(() => {
      dispatchSpaceEventToTargets('keyup', getGameCanvas() || canvas);
    }, 60);

    dispatchPlayClick(canvas);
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
    } else if (data.action === 'MUTE_UNITY_AUDIO') {
      muteUnityAudio();
    } else if (data.action === 'UNMUTE_UNITY_AUDIO') {
      unmuteUnityAudio();
    }
  });

  window.__subwaySlotSendSpaceToUnity = sendSpaceToUnity;
  window.__subwaySlotAudioControl = {
    mute: muteUnityAudio,
    unmute: unmuteUnityAudio,
    isMuted: () => audioMuted
  };

  applyInitialIdleMask();
  installWebAudioHook();
  installPokiSdkTrap();
})();
