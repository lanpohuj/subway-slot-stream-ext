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
              const isSyntheticRelease = e.type === 'keyup' && e.__ssAllowSpaceRelease === true;
              if (!isSyntheticRelease && window.__ssBlockUnitySpace !== false) {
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
  let startUnityRunTimer = null;
  let startKeyupTimer = null;
  let motionPollingTimer = null;
  let radarCanvas = null;
  let radarCtx = null;
  let prevMotionFrame = null;
  let prevFrameCleanForMotion = false;
  let lastMotionScanMs = 0;
  let frozenMs = 0;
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

  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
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

  function createUnityKeyboardEvent(type, { key = ' ', code = 'Space', keyCode = 32, allowSpaceRelease = false } = {}) {
    const evt = new KeyboardEvent(type, {
      key,
      code,
      keyCode,
      which: keyCode,
      charCode: type === 'keypress' ? keyCode : 0,
      bubbles: true,
      cancelable: true
    });

    if (allowSpaceRelease) {
      evt.__ssAllowSpaceRelease = true;
    }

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
   * Actively trigger a run start inside Unity:
   * 1) Focus unityCanvas
   * 2) Temporarily allow Space (__ssBlockUnitySpace = false)
   * 3) Dispatch real Space keydown (+ keypress) and keyup 50ms later on window, document, unityCanvas
   * 4) Click green PLAY button on Score / Title screen at (0.58, 0.84)
   */
  function triggerUnityStartRun() {
    const canvas = getGameCanvas();
    if (canvas && typeof canvas.focus === 'function') {
      try {
        canvas.focus();
      } catch (_) {
        // Ignore
      }
    }

    if (startKeyupTimer !== null) {
      clearTimeout(startKeyupTimer);
      startKeyupTimer = null;
    }

    window.__ssBlockUnitySpace = false;

    const spaceInit = { key: ' ', code: 'Space', keyCode: 32 };
    dispatchKeyEventToTargets('keydown', spaceInit, canvas);
    dispatchKeyEventToTargets('keypress', spaceInit, canvas);

    // Click green PLAY button on Score / Menu at rect.left + rect.width * 0.58, rect.top + rect.height * 0.84
    dispatchCanvasPointerClick(0.58, 0.84);

    startKeyupTimer = setTimeout(() => {
      startKeyupTimer = null;
      dispatchKeyEventToTargets('keyup', { ...spaceInit, allowSpaceRelease: true }, getGameCanvas() || canvas);
      window.__ssBlockUnitySpace = true;
    }, 50);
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

  function confirmUnityRunStarted(reason = 'poki_gameplay_start', nowMs = Date.now()) {
    const alreadyActive = isRunning && window.__ssIsActuallyRunning;
    isRunning = true;
    window.__ssIsActuallyRunning = true;
    window.__ssBlockUnitySpace = true;
    frozenMs = 0;

    stopUnityStartPipeline();
    startMotionScanner();

    const root = document.documentElement;
    const betArmedAttr =
      root && typeof root.getAttribute === 'function' ? root.getAttribute('data-ss-bet-armed') : null;
    if (betArmedAttr === 'false') {
      setRootClasses({ runActive: false, maskMenus: true });
    } else {
      setRootClasses({ runActive: true, maskMenus: false });
    }

    if (!alreadyActive || betArmedAttr === 'true') {
      emitMainMessage('RUN_STARTED', { ts: nowMs, reason });
    }
  }

  /**
   * 64x64 Live Canvas Motion Detector, Modal Blocker & 3-Lane Radar (100ms):
   * - Measures pixel difference across frames (`> 3%` = real 3D motion, no white Score sheet in center)
   * - During STARTING: promotes slot to RUNNING only when Unity actually moves or gameplayStart() fires
   * - During RUNNING: if motion stalls for > 300ms, emits UNITY_PAUSED_OR_MODAL to halt multiplier & item spawning
   */
  function checkCanvasMotion(rgbaData, nowMs = Date.now()) {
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

    // 2. Measure full 64x64 frame pixel diff against previous snapshot (100ms interval)
    const totalPixels = 64 * 64;
    let changedPixels = 0;
    const currentSnapshot = new Uint8Array(totalPixels * 3);
    let snapIdx = 0;

    for (let i = 0; i < totalPixels; i++) {
      const idx = i * 4;
      const r = rgbaData[idx];
      const g = rgbaData[idx + 1];
      const b = rgbaData[idx + 2];

      currentSnapshot[snapIdx] = r;
      currentSnapshot[snapIdx + 1] = g;
      currentSnapshot[snapIdx + 2] = b;

      if (prevMotionFrame) {
        const diff =
          Math.abs(r - prevMotionFrame[snapIdx]) +
          Math.abs(g - prevMotionFrame[snapIdx + 1]) +
          Math.abs(b - prevMotionFrame[snapIdx + 2]);
        if (diff > 24) {
          changedPixels += 1;
        }
      }
      snapIdx += 3;
    }

    const hasPrev = Boolean(prevMotionFrame);
    const wasPrevClean = prevFrameCleanForMotion;
    prevMotionFrame = currentSnapshot;
    const diffRatio = hasPrev ? changedPixels / totalPixels : 0;

    const dt = lastMotionScanMs > 0 && nowMs > lastMotionScanMs ? Math.min(500, nowMs - lastMotionScanMs) : 100;
    lastMotionScanMs = nowMs;

    if (hasPrev && diffRatio <= 0.015) {
      frozenMs += dt;
    } else {
      frozenMs = 0;
    }
    const isFrozen = isRunning && hasPrev && frozenMs > 300;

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
    prevFrameCleanForMotion = !modalVisible;

    if (isBlueHoverboardModal) {
      clickHoverboardClose();
    }

    // Require two clean non-modal frames (~100ms apart) with > 3% pixel change before confirming motion start
    const canvasMovingStart = hasPrev && wasPrevClean && diffRatio > 0.03 && !modalVisible;
    if (waitingForUnityStart && !isRunning && canvasMovingStart) {
      confirmUnityRunStarted('canvas_motion', nowMs);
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
      diffRatio,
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
    if (Number(unityCanvas.width) === 0 || Number(unityCanvas.height) === 0) {
      return null;
    }
    try {
      ctx.drawImage(unityCanvas, 0, 0, 64, 64);
      const img = ctx.getImageData(0, 0, 64, 64);
      return checkCanvasMotion(img && img.data, Date.now());
    } catch (_) {
      return null;
    }
  }

  function stopMotionScanner() {
    if (motionPollingTimer !== null) {
      clearInterval(motionPollingTimer);
      motionPollingTimer = null;
    }
  }

  function startMotionScanner() {
    if (motionPollingTimer !== null) {
      return;
    }
    prevMotionFrame = null;
    prevFrameCleanForMotion = false;
    lastMotionScanMs = 0;
    frozenMs = 0;
    runMotionAndRadarScan();
    motionPollingTimer = setInterval(() => {
      if (!isRunning && !waitingForUnityStart) {
        stopMotionScanner();
        return;
      }
      runMotionAndRadarScan();
    }, 100);
  }

  function stopUnityStartPipeline() {
    waitingForUnityStart = false;
    if (startUnityRunTimer !== null) {
      clearInterval(startUnityRunTimer);
      startUnityRunTimer = null;
    }
    if (!isRunning) {
      stopMotionScanner();
    }
  }

  /**
   * Synchronized start pipeline:
   * Repeatedly sends Space + PLAY click (0.58, 0.84) every 550ms until EITHER
   * PokiSDK.gameplayStart() OR checkCanvasMotion() (>3% diff over 100ms, no white Score sheet) confirms real movement.
   */
  function startUnityStartPipeline() {
    waitingForUnityStart = true;
    startMotionScanner();

    if (isRunning && window.__ssIsActuallyRunning) {
      confirmUnityRunStarted('already_running', Date.now());
      return;
    }

    if (startUnityRunTimer !== null) {
      return;
    }

    let attempts = 0;
    triggerUnityStartRun();
    startUnityRunTimer = setInterval(() => {
      if (!waitingForUnityStart || (isRunning && window.__ssIsActuallyRunning)) {
        stopUnityStartPipeline();
        return;
      }
      attempts += 1;
      if (attempts >= 1) {
        // Skip Save me! outside tap only after initial Space + PLAY attempt if still waiting
        dispatchCanvasPointerClick(0.33, 0.27);
      }
      triggerUnityStartRun();
    }, 550);
  }

  function installConsoleAndUnityLoaderHooks() {
    if (typeof console !== 'undefined' && typeof console.log === 'function' && !console.log[HOOKED_SYMBOL]) {
      const origLog = console.log.bind(console);
      const wrappedLog = function (...args) {
        try {
          const joined = args.map((a) => (typeof a === 'string' ? a : '')).join(' ').toLowerCase();
          if (joined.includes('needhoverboard') || joined.includes('need hoverboard')) {
            window.__ssIsActuallyRunning = false;
            clickHoverboardClose();
            emitMainMessage('UNITY_PAUSED_OR_MODAL', { ts: Date.now(), hoverboardModal: true });
          } else if (joined.includes('newhighscore') || joined.includes('new high score')) {
            window.__ssIsActuallyRunning = false;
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
          return result;
        };

      case 'gameplayStart':
        return function hookedGameplayStart(...args) {
          confirmUnityRunStarted('poki_gameplay_start', Date.now());
          if (typeof originalFn === 'function') {
            return originalFn.apply(targetObj, args);
          }
          return undefined;
        };

      case 'gameplayStop':
        return function hookedGameplayStop(...args) {
          isRunning = false;
          window.__ssIsActuallyRunning = false;
          window.__ssBlockUnitySpace = true;
          stopUnityStartPipeline();
          stopMotionScanner();
          setRootClasses({ runActive: false, maskMenus: true });
          emitMainMessage('RUN_CRASHED', { ts: Date.now(), reason: 'poki_gameplay_stop' });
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
    } else if (data.action === 'WAITING_FOR_UNITY_START' || data.action === 'START_UNITY_RUN') {
      startUnityStartPipeline();
    } else if (data.action === 'STOP_UNITY_START_WAIT' || data.action === 'STOP_MENU_AUTOCLICK') {
      stopUnityStartPipeline();
    } else if (data.action === 'TRIGGER_HOVERBOARD_CLOSE') {
      clickHoverboardClose();
    } else if (data.action === 'TRIGGER_UNITY_KEY') {
      dispatchUnityKey(data);
    } else if (data.action === 'MUTE_UNITY_AUDIO') {
      muteUnityAudio();
    } else if (data.action === 'UNMUTE_UNITY_AUDIO') {
      unmuteUnityAudio();
    }
  });

  window.__subwaySlotTriggerUnityStartRun = triggerUnityStartRun;
  window.__subwaySlotClickHoverboardClose = clickHoverboardClose;
  window.__subwaySlotCheckCanvasMotion = checkCanvasMotion;
  window.__subwaySlotCheckMotionAndModals = checkCanvasMotion;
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
