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

  window.__ssBlockUnitySpace = true;
  window.__ssIsActuallyRunning = false;

  // Intercept Emscripten / Unity internal keyboard listeners at document_start
  if (typeof EventTarget !== 'undefined' && EventTarget.prototype && typeof EventTarget.prototype.addEventListener === 'function') {
    const origAddEventListener = EventTarget.prototype.addEventListener;
    if (!origAddEventListener[HOOKED_SYMBOL]) {
      const hookedAddEventListener = function (type, listener, options) {
        if (
          (type === 'keydown' || type === 'keypress' || type === 'keyup') &&
          typeof listener === 'function' &&
          !listener.__ssAllowSpaceInUI
        ) {
          const wrappedListener = function (e) {
            if (e && (e.code === 'Space' || e.keyCode === 32 || e.which === 32 || e.key === ' ')) {
              if (window.__ssBlockUnitySpace !== false) {
                if (typeof e.preventDefault === 'function') e.preventDefault();
                if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
                return false;
              }
            }
            return listener.apply(this, arguments);
          };
          return origAddEventListener.call(this, type, wrappedListener, options);
        }
        return origAddEventListener.call(this, type, listener, options);
      };
      hookedAddEventListener[HOOKED_SYMBOL] = true;
      EventTarget.prototype.addEventListener = hookedAddEventListener;
    }
  }

  const trackedAudioContexts = new Set();
  const trackedGainNodes = new Set();
  const savedGainValues = new WeakMap();
  let audioMuted = false;

  let isRunning = false;
  let waitingForUnityStart = false;
  let sawWhiteModalInTransition = false;
  let autoSkipTimer = null;
  let radarTimer = null;
  let radarCanvas = null;
  let radarCtx = null;
  let freezeCanvas = null;
  let freezeCtx = null;
  let prevRoadFrame = null;
  let frozenMs = 0;
  let lastFreezeCaptureMs = 0;
  let lastCoinEmitMs = 0;
  let lastCanvasDownMs = 0;

  const RADAR_LANE_X_64 = [
    { lane: 0, xMin: 20, xMax: 26 },
    { lane: 1, xMin: 29, xMax: 34 },
    { lane: 2, xMin: 37, xMax: 43 }
  ];

  // 9 center sampling points on 64x64 grid for white Save me! / Score sheet detection
  const CENTER_9_POINTS = [
    [24, 22], [32, 22], [40, 22],
    [24, 30], [32, 30], [40, 30],
    [24, 38], [32, 38], [40, 38]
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

  function setRootClasses({ runActive, maskMenus, freezeActive }) {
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

    if (typeof freezeActive === 'boolean') {
      if (freezeActive) {
        root.classList.add('ss-freeze-active');
      } else {
        root.classList.remove('ss-freeze-active');
      }
    }
  }

  function applyInitialIdleMask() {
    if (document.documentElement && document.documentElement.classList) {
      setRootClasses({ runActive: false, maskMenus: true, freezeActive: false });
      return;
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          setRootClasses({ runActive: false, maskMenus: true, freezeActive: false });
        },
        { once: true }
      );
    }
  }

  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas:not(#ss-3d-freeze-backdrop)');
  }

  /**
   * Ensure fullscreen <canvas id="ss-3d-freeze-backdrop"> exists over Unity canvas
   * and beneath result cards (z-index: 99990).
   */
  function ensureFreezeBackdropCanvas() {
    if (freezeCanvas && freezeCtx) {
      return { freezeCanvas, freezeCtx };
    }
    const existing = typeof document.getElementById === 'function' ? document.getElementById('ss-3d-freeze-backdrop') : null;
    if (existing) {
      freezeCanvas = existing;
      if (typeof freezeCanvas.getContext === 'function') {
        freezeCtx = freezeCanvas.getContext('2d');
      }
      return { freezeCanvas, freezeCtx };
    }
    if (typeof document.createElement !== 'function') {
      return { freezeCanvas: null, freezeCtx: null };
    }
    const mountParent = document.body || document.documentElement;
    if (!mountParent || typeof mountParent.appendChild !== 'function') {
      return { freezeCanvas: null, freezeCtx: null };
    }

    freezeCanvas = document.createElement('canvas');
    freezeCanvas.id = 'ss-3d-freeze-backdrop';
    freezeCanvas.width = Number(window.innerWidth) || 1280;
    freezeCanvas.height = Number(window.innerHeight) || 720;
    if (freezeCanvas.style) {
      freezeCanvas.style.display = 'none';
    }
    mountParent.appendChild(freezeCanvas);
    if (typeof freezeCanvas.getContext === 'function') {
      freezeCtx = freezeCanvas.getContext('2d');
    }
    return { freezeCanvas, freezeCtx };
  }

  function showFreezeBackdrop() {
    const { freezeCanvas: fc } = ensureFreezeBackdropCanvas();
    if (fc && fc.style) {
      fc.style.display = 'block';
    }
    setRootClasses({ freezeActive: true });
  }

  function hideFreezeBackdrop() {
    const { freezeCanvas: fc } = ensureFreezeBackdropCanvas();
    if (fc && fc.style) {
      fc.style.display = 'none';
    }
    setRootClasses({ freezeActive: false });
  }

  /**
   * Copy clean 3D rails/trains frame from Unity canvas into #ss-3d-freeze-backdrop every 250ms.
   */
  function captureCleanFreezeFrame(nowMs = Date.now()) {
    if (nowMs - lastFreezeCaptureMs < 250) {
      return false;
    }
    const unityCanvas = getGameCanvas();
    const { freezeCanvas: fc, freezeCtx: fctx } = ensureFreezeBackdropCanvas();
    if (!unityCanvas || !fc || !fctx || typeof fctx.drawImage !== 'function') {
      return false;
    }
    try {
      const targetW = Number(unityCanvas.width) || Number(fc.width) || 1280;
      const targetH = Number(unityCanvas.height) || Number(fc.height) || 720;
      if (targetW > 0 && targetH > 0) {
        if (fc.width !== targetW) fc.width = targetW;
        if (fc.height !== targetH) fc.height = targetH;
      }
      fctx.drawImage(unityCanvas, 0, 0, fc.width, fc.height);
      lastFreezeCaptureMs = nowMs;
      return true;
    } catch (_) {
      return false;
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
      // Ignore
    }
  }

  function installCanvasDoubleClickGuard() {
    const dblHandler = (e) => {
      const target = e && e.target;
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      if (tag !== 'CANVAS') return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      return false;
    };

    const rapidClickHandler = (e) => {
      if (!isRunning || (e && e.__ssSynthetic)) {
        return;
      }
      const target = e && e.target;
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      if (tag !== 'CANVAS') return;

      const now = Date.now();
      if (now - lastCanvasDownMs < 400) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        return false;
      }
      lastCanvasDownMs = now;
    };

    for (const target of [window, document]) {
      if (target && typeof target.addEventListener === 'function') {
        target.addEventListener('dblclick', dblHandler, true);
        target.addEventListener('mousedown', rapidClickHandler, true);
        target.addEventListener('pointerdown', rapidClickHandler, true);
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
            // Fallback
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
        if (isRunning && window.__ssIsActuallyRunning && dur > 0.04 && dur < 0.65) {
          const now = Date.now();
          if (now - lastCoinEmitMs >= 450) {
            lastCoinEmitMs = now;
            emitMainMessage('REAL_INGAME_COIN_PICKUP', { ts: now, duration: dur });
          }
        }
      } catch (_) {
        // Ignore
      }
      return origStart.apply(this, args);
    };
    wrappedStart[AUDIO_PATCHED_SYMBOL] = true;
    try {
      proto.start = wrappedStart;
    } catch (_) {
      // Ignore
    }
  }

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

  function dispatchCanvasPointerClick(ratioX, ratioY) {
    const canvas = getGameCanvas();
    if (!canvas || typeof canvas.dispatchEvent !== 'function') {
      return;
    }
    const rect =
      typeof canvas.getBoundingClientRect === 'function'
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0, width: Number(canvas.width) || 0, height: Number(canvas.height) || 0 };

    const width = Number(rect.width) || Number(canvas.width) || 0;
    const height = Number(rect.height) || Number(canvas.height) || 0;
    const clientX = (Number(rect.left) || 0) + width * ratioX;
    const clientY = (Number(rect.top) || 0) + height * ratioY;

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

    const dispatchSynthetic = (evt) => {
      evt.__ssSynthetic = true;
      canvas.dispatchEvent(evt);
    };

    if (typeof PointerEvent === 'function') {
      dispatchSynthetic(
        new PointerEvt('pointerdown', {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          buttons: 1
        })
      );
    }
    dispatchSynthetic(new MouseEvent('mousedown', { ...baseInit, buttons: 1 }));

    if (typeof PointerEvent === 'function') {
      dispatchSynthetic(
        new PointerEvt('pointerup', {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          buttons: 0
        })
      );
    }
    dispatchSynthetic(new MouseEvent('mouseup', { ...baseInit, buttons: 0 }));
    dispatchSynthetic(new MouseEvent('click', { ...baseInit, buttons: 0 }));
  }

  function clickHoverboardClose() {
    dispatchCanvasPointerClick(0.358, 0.252);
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
   * Two-phase auto-skip pipeline ("Save me! -> Score -> PLAY"):
   * a) Temporarily unlocks Space (__ssBlockUnitySpace = false)
   * b) Dispatches keydown + keypress + keyup for Space (keyCode: 32)
   * c) Clicks green PLAY button at (0.57, 0.825) & (0.57, 0.88) via PointerEvent + MouseEvent
   * d) Re-locks __ssBlockUnitySpace = true after 25ms so running never triggers Need Hoverboards?
   */
  function triggerUnityStartRun() {
    const canvas = getGameCanvas();
    window.__ssBlockUnitySpace = false;

    const spaceInit = { key: ' ', code: 'Space', keyCode: 32 };
    dispatchKeyEventToTargets('keydown', spaceInit, canvas);
    dispatchKeyEventToTargets('keypress', spaceInit, canvas);
    dispatchKeyEventToTargets('keyup', spaceInit, canvas);

    dispatchCanvasPointerClick(0.57, 0.825);
    dispatchCanvasPointerClick(0.57, 0.88);

    setTimeout(() => {
      window.__ssBlockUnitySpace = true;
    }, 25);
  }

  function dispatchUnityKey({ key, code, keyCode }) {
    const canvas = getGameCanvas();
    dispatchKeyEventToTargets('keydown', { key, code, keyCode }, canvas);
    setTimeout(() => {
      dispatchKeyEventToTargets('keyup', { key, code, keyCode }, getGameCanvas() || canvas);
    }, 60);
  }

  function ensureRadarContext() {
    if (radarCtx) {
      return radarCtx;
    }
    if (typeof document.createElement !== 'function') {
      return null;
    }
    radarCanvas = document.createElement('canvas');
    radarCanvas.width = 64;
    radarCanvas.height = 64;
    if (typeof radarCanvas.getContext === 'function') {
      radarCtx = radarCanvas.getContext('2d', { willReadFrequently: true });
    }
    return radarCtx;
  }

  /**
   * 64x64 Motion, Modal, Save-Me/Score 9-point White Detector & 3-Lane Radar (80ms):
   * - Checks 9 center points for white Save me! / Score sheet (R>210, G>210, B>210).
   * - Captures clean 3D frame into #ss-3d-freeze-backdrop every 250ms when clean & running.
   * - Immediately activates #ss-3d-freeze-backdrop on modal/pause detection.
   * - Unfreezes ONLY once gameplayStart() fired AND center is clear of Score/Save me!.
   */
  function checkUnityMotionAndModals(rgbaData, nowMs = Date.now()) {
    if (!rgbaData || rgbaData.length < 64 * 64 * 4) {
      return null;
    }

    // 1. Check 9 center points for white Save me! / Score sheet
    let whiteCenterPoints = 0;
    for (const [cx, cy] of CENTER_9_POINTS) {
      const idx = (cy * 64 + cx) * 4;
      if (rgbaData[idx] > 210 && rgbaData[idx + 1] > 210 && rgbaData[idx + 2] > 210) {
        whiteCenterPoints += 1;
      }
    }
    const centerHasWhiteModal = whiteCenterPoints >= 2;

    // 2. Check 3D world motion on y = 40..55
    let roadPixels = 0;
    let changedRoadPixels = 0;
    const currentRoadSnapshot = new Uint8Array(64 * 16 * 3);
    let snapIdx = 0;

    for (let y = 40; y <= 55; y++) {
      for (let x = 0; x < 64; x++) {
        const idx = (y * 64 + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];

        currentRoadSnapshot[snapIdx] = r;
        currentRoadSnapshot[snapIdx + 1] = g;
        currentRoadSnapshot[snapIdx + 2] = b;

        if (prevRoadFrame) {
          const diff =
            Math.abs(r - prevRoadFrame[snapIdx]) +
            Math.abs(g - prevRoadFrame[snapIdx + 1]) +
            Math.abs(b - prevRoadFrame[snapIdx + 2]);
          if (diff > 24) {
            changedRoadPixels += 1;
          }
        }
        roadPixels += 1;
        snapIdx += 3;
      }
    }

    const hasPrev = Boolean(prevRoadFrame);
    prevRoadFrame = currentRoadSnapshot;
    const diffRatio = hasPrev && roadPixels > 0 ? changedRoadPixels / roadPixels : 1;

    if (hasPrev && diffRatio < 0.015) {
      frozenMs += 80;
    } else {
      frozenMs = 0;
    }
    const isFrozen = frozenMs > 160;

    // 3. Center modal check (x = 22..42, y = 16..48)
    let centerTotal = 0;
    let blueDialogPixels = 0;
    let whiteMenuPixels = 0;

    for (let y = 16; y <= 48; y++) {
      for (let x = 22; x <= 42; x++) {
        const idx = (y * 64 + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        centerTotal += 1;
        if (b > 180 && g > 130 && r < 90) {
          blueDialogPixels += 1;
        } else if (r > 210 && g > 210 && b > 210) {
          whiteMenuPixels += 1;
        }
      }
    }

    const isBlueHoverboardModal = centerTotal > 0 && blueDialogPixels / centerTotal >= 0.35;
    const isWhiteMenuModal = centerHasWhiteModal || (centerTotal > 0 && whiteMenuPixels / centerTotal >= 0.42);
    const modalVisible = isBlueHoverboardModal || isWhiteMenuModal;

    if (isBlueHoverboardModal) {
      clickHoverboardClose();
    }

    if (isWhiteMenuModal || isBlueHoverboardModal) {
      sawWhiteModalInTransition = true;
      showFreezeBackdrop();
    }

    const pausedOrModal = isFrozen || modalVisible;
    if (pausedOrModal) {
      window.__ssIsActuallyRunning = false;
      emitMainMessage('UNITY_PAUSED_OR_MODAL', {
        ts: nowMs,
        frozen: isFrozen,
        hoverboardModal: isBlueHoverboardModal,
        menuModal: isWhiteMenuModal
      });
    } else if (isRunning) {
      window.__ssIsActuallyRunning = true;
      sawWhiteModalInTransition = false;
      captureCleanFreezeFrame(nowMs);
      const root = document.documentElement;
      const betArmedAttr = root && typeof root.getAttribute === 'function' ? root.getAttribute('data-ss-bet-armed') : null;
      if (betArmedAttr !== 'false') {
        hideFreezeBackdrop();
      }
      emitMainMessage('UNITY_CENTER_CLEAR', { ts: nowMs });
    }

    // 4. Gold coins & 3-lane obstacle radar
    const laneStats = RADAR_LANE_X_64.map((cfg) => ({
      lane: cfg.lane,
      xMin: cfg.xMin,
      xMax: cfg.xMax,
      total: 0,
      obstacle: 0,
      lowObstacle: 0,
      highObstacle: 0,
      upperGoldCount: 0,
      upperGoldXSum: 0,
      goldCount: 0,
      goldXSum: 0
    }));

    for (let y = 24; y <= 42; y++) {
      for (const ls of laneStats) {
        for (let x = ls.xMin; x <= ls.xMax; x++) {
          const idx = (y * 64 + x) * 4;
          const r = rgbaData[idx];
          const g = rgbaData[idx + 1];
          const b = rgbaData[idx + 2];

          const isGold = r > 225 && g > 170 && b < 65;
          if (isGold) {
            ls.goldCount += 1;
            ls.goldXSum += x;
            if (y >= 24 && y <= 31) {
              ls.upperGoldCount += 1;
              ls.upperGoldXSum += x;
            }
          }

          if (y >= 32 && y <= 42) {
            ls.total += 1;
            if (isGold) continue;
            const isGravel = r >= 115 && r <= 200 && g >= 90 && g <= 160 && b >= 60 && b <= 125;
            if (isGravel) continue;
            const isDark = r < 85 && g < 85 && b < 85;
            const isSaturated = Math.max(r, g, b) - Math.min(r, g, b) > 55;
            if (isDark || isSaturated) {
              ls.obstacle += 1;
              if (y >= 37) {
                ls.lowObstacle += 1;
              } else {
                ls.highObstacle += 1;
              }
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
    let upperCoinLane = -1;
    let upperCoinXPercent = 50;
    let bestUpperGold = 0;

    for (const ls of laneStats) {
      if (ls.goldCount >= 2 && ls.goldCount > bestGold) {
        bestGold = ls.goldCount;
        coinLane = ls.lane;
        coinXPercent = Number((((ls.goldXSum / ls.goldCount) + 0.5) / 64 * 100).toFixed(2));
      }
      if (ls.upperGoldCount >= 2 && ls.upperGoldCount > bestUpperGold) {
        bestUpperGold = ls.upperGoldCount;
        upperCoinLane = ls.lane;
        upperCoinXPercent = Number((((ls.upperGoldXSum / ls.upperGoldCount) + 0.5) / 64 * 100).toFixed(2));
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

    const result = {
      motionActive: !pausedOrModal,
      frozen: isFrozen,
      centerHasWhiteModal,
      modalDetected: modalVisible,
      hoverboardModal: isBlueHoverboardModal,
      lanesOpen,
      obstacles,
      centerObstacleType,
      coinLane,
      coinXPercent,
      upperCoinLane,
      upperCoinXPercent
    };

    if (isRunning && !pausedOrModal) {
      emitMainMessage('RADAR_SCAN', result);
    }

    return result;
  }

  function runMotionAndRadarScan() {
    const unityCanvas = getGameCanvas();
    const ctx = ensureRadarContext();
    if (!unityCanvas || !ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') {
      return null;
    }
    try {
      ctx.drawImage(unityCanvas, 0, 0, 64, 64);
      const img = ctx.getImageData(0, 0, 64, 64);
      return checkUnityMotionAndModals(img && img.data, Date.now());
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
    prevRoadFrame = null;
    frozenMs = 0;
    radarTimer = setInterval(() => {
      if (!isRunning) {
        stopRadarScanner();
        return;
      }
      runMotionAndRadarScan();
    }, 80);
  }

  function stopAutoSkipPipeline() {
    waitingForUnityStart = false;
    if (autoSkipTimer !== null) {
      clearInterval(autoSkipTimer);
      autoSkipTimer = null;
    }
  }

  /**
   * Under #ss-3d-freeze-backdrop, continuously advance Save me! -> Score -> PLAY
   * every 450ms until PokiSDK.gameplayStart() confirms run start.
   */
  function startAutoSkipPipeline() {
    if (isRunning && window.__ssIsActuallyRunning) {
      return;
    }
    waitingForUnityStart = true;
    if (autoSkipTimer !== null) {
      return;
    }
    autoSkipTimer = setInterval(() => {
      if (isRunning && window.__ssIsActuallyRunning) {
        stopAutoSkipPipeline();
        return;
      }
      // Skip Save me! top-left dismiss / outside tap + trigger Score PLAY + HighScore Space
      dispatchCanvasPointerClick(0.33, 0.27);
      triggerUnityStartRun();
    }, 450);
  }

  function installConsoleAndUnityLoaderHooks() {
    if (typeof console !== 'undefined' && typeof console.log === 'function' && !console.log[HOOKED_SYMBOL]) {
      const origLog = console.log.bind(console);
      const wrappedLog = function (...args) {
        try {
          const joined = args.map((a) => (typeof a === 'string' ? a : '')).join(' ').toLowerCase();
          if (joined.includes('needhoverboard') || joined.includes('need hoverboard')) {
            window.__ssIsActuallyRunning = false;
            showFreezeBackdrop();
            clickHoverboardClose();
            emitMainMessage('UNITY_PAUSED_OR_MODAL', { ts: Date.now(), hoverboardModal: true });
          } else if (joined.includes('newhighscore') || joined.includes('new high score')) {
            window.__ssIsActuallyRunning = false;
            showFreezeBackdrop();
            triggerUnityStartRun();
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
          startAutoSkipPipeline();
          return result;
        };

      case 'gameplayStart':
        return function hookedGameplayStart(...args) {
          isRunning = true;
          window.__ssIsActuallyRunning = true;
          window.__ssBlockUnitySpace = true;
          stopAutoSkipPipeline();
          startRadarScanner();
          const root = document.documentElement;
          const betArmedAttr =
            root && typeof root.getAttribute === 'function' ? root.getAttribute('data-ss-bet-armed') : null;
          if (betArmedAttr === 'false') {
            setRootClasses({ runActive: false, maskMenus: true, freezeActive: true });
          } else {
            // Only hide freeze backdrop if radar didn't flag a lingering Score sheet
            if (!sawWhiteModalInTransition) {
              hideFreezeBackdrop();
            }
            setRootClasses({ runActive: true, maskMenus: false });
          }
          let result;
          if (typeof originalFn === 'function') {
            result = originalFn.apply(targetObj, args);
          }
          emitMainMessage('RUN_STARTED', { ts: Date.now(), awaitingClearCenter: sawWhiteModalInTransition });
          return result;
        };

      case 'gameplayStop':
        return function hookedGameplayStop(...args) {
          isRunning = false;
          window.__ssIsActuallyRunning = false;
          window.__ssBlockUnitySpace = true;
          stopRadarScanner();
          // 0ms synchronous freeze-frame activation to cover Save me! & Score!
          showFreezeBackdrop();
          setRootClasses({ runActive: false, maskMenus: true, freezeActive: true });
          emitMainMessage('RUN_CRASHED', { ts: Date.now(), reason: 'poki_gameplay_stop' });
          startAutoSkipPipeline();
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

    if (data.action === 'TRIGGER_UNITY_START_RUN' || data.action === 'TRIGGER_UNITY_SPACE') {
      triggerUnityStartRun();
    } else if (data.action === 'WAITING_FOR_UNITY_START') {
      startAutoSkipPipeline();
      triggerUnityStartRun();
    } else if (data.action === 'SHOW_FREEZE_BACKDROP') {
      showFreezeBackdrop();
    } else if (data.action === 'HIDE_FREEZE_BACKDROP') {
      if (isRunning && !sawWhiteModalInTransition) {
        hideFreezeBackdrop();
      }
    } else if (data.action === 'TRIGGER_HOVERBOARD_CLOSE') {
      clickHoverboardClose();
    } else if (data.action === 'TRIGGER_UNITY_KEY') {
      dispatchUnityKey(data);
    } else if (data.action === 'START_MENU_AUTOCLICK') {
      startAutoSkipPipeline();
    } else if (data.action === 'STOP_MENU_AUTOCLICK') {
      stopAutoSkipPipeline();
    } else if (data.action === 'MUTE_UNITY_AUDIO') {
      muteUnityAudio();
    } else if (data.action === 'UNMUTE_UNITY_AUDIO') {
      unmuteUnityAudio();
    }
  });

  window.__subwaySlotTriggerUnityStartRun = triggerUnityStartRun;
  window.__subwaySlotClickHoverboardClose = clickHoverboardClose;
  window.__subwaySlotCaptureFreezeFrame = captureCleanFreezeFrame;
  window.__subwaySlotShowFreezeBackdrop = showFreezeBackdrop;
  window.__subwaySlotHideFreezeBackdrop = hideFreezeBackdrop;
  window.__subwaySlotCheckMotionAndModals = checkUnityMotionAndModals;
  window.__subwaySlotRunRadarScan = runMotionAndRadarScan;
  window.__subwaySlotIsRunning = () => isRunning;
  window.__subwaySlotIsWaitingStart = () => waitingForUnityStart;
  window.__subwaySlotAudioControl = {
    mute: muteUnityAudio,
    unmute: unmuteUnityAudio,
    isMuted: () => audioMuted
  };

  applyInitialIdleMask();
  seedInfiniteInventory();
  installCanvasDoubleClickGuard();
  installWebAudioHook();
  installWebAudioCoinHook();
  installWebGLPreservePatch();
  installConsoleAndUnityLoaderHooks();
  installPokiSdkTrap();
})();
