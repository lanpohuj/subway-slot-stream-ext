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

  // By default Space in Unity is ALWAYS blocked to prevent "Need Hoverboards?"
  window.__ssBlockUnitySpace = true;
  window.__ssIsActuallyRunning = false;

  // Hook EventTarget.prototype.addEventListener at the very top (document_start)
  // to intercept Unity / Emscripten internal keyboard listeners.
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
  let autoClickTimer = null;
  let radarTimer = null;
  let radarCanvas = null;
  let radarCtx = null;
  let prevRoadFrame = null;
  let frozenMs = 0;
  let lastCoinEmitMs = 0;
  let lastCanvasDownMs = 0;

  const RADAR_LANE_X_64 = [
    { lane: 0, xMin: 20, xMax: 26 },
    { lane: 1, xMin: 29, xMax: 34 },
    { lane: 2, xMin: 37, xMax: 43 }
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
   * Allow single mouse clicks on <canvas>, but block dblclick and rapid (< 400ms)
   * repeat clicks during active runs so Unity NEVER triggers double-tap Hoverboard.
   */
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

  function getGameCanvas() {
    return document.querySelector('#canvas, #unity-canvas, canvas');
  }

  function dispatchCanvasSingleClick(ratioX, ratioY) {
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

    for (const [evtType, buttons] of [
      ['mousedown', 1],
      ['mouseup', 0],
      ['click', 0]
    ]) {
      const evt = new MouseEvent(evtType, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX,
        clientY,
        screenX: clientX,
        screenY: clientY,
        button: 0,
        buttons
      });
      evt.__ssSynthetic = true;
      canvas.dispatchEvent(evt);
    }
  }

  function clickPlayButton() {
    dispatchCanvasSingleClick(0.60, 0.89);
  }

  function clickHoverboardClose() {
    dispatchCanvasSingleClick(0.358, 0.252);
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
   * Temporarily unlock Space for 20ms ONLY for "New High Score! Press Space to continue",
   * send ONE Space keydown/keyup, and immediately lock __ssBlockUnitySpace = true again.
   */
  function sendSingleHighScoreSpace() {
    const canvas = getGameCanvas();
    window.__ssBlockUnitySpace = false;
    dispatchKeyEventToTargets('keydown', { key: ' ', code: 'Space', keyCode: 32 }, canvas);
    setTimeout(() => {
      window.__ssBlockUnitySpace = true;
    }, 20);
    setTimeout(() => {
      dispatchKeyEventToTargets('keyup', { key: ' ', code: 'Space', keyCode: 32 }, getGameCanvas() || canvas);
    }, 60);
  }

  /**
   * Launch next run in Unity via single PLAY button click (0.60, 0.89) without Space,
   * optionally allowing a 20ms Space only if requested for High Score screen.
   */
  function advanceUnityMenuWithoutHoverboard({ allowHighScoreSpace = false } = {}) {
    if (isRunning && window.__ssIsActuallyRunning) {
      return;
    }
    clickPlayButton();
    if (allowHighScoreSpace) {
      sendSingleHighScoreSpace();
    }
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
   * 64x64 Motion, Modal & 3-Lane Radar Detector (every 80ms):
   * 1. Compares road/side strip (y = 40..55) with previous frame: <1.5% diff for >160ms = paused/frozen.
   * 2. Detects center modal boxes (x = 22..42, y = 16..48):
   *    - Blue Need Hoverboards? (B > 180, G > 130, R < 90) + red X (0.358, 0.252) -> clicks red X immediately!
   *    - White/Gray Score or Single Use modal -> clicks PLAY (0.60, 0.89).
   * 3. Tracks gold coins (R > 225, G > 170, B < 65) at y = 38%..48% (y = 24..31) and obstacles at y = 50%..65% (y = 32..42).
   */
  function checkUnityMotionAndModals(rgbaData) {
    if (!rgbaData || rgbaData.length < 64 * 64 * 4) {
      return null;
    }

    // 1. Check 3D world motion on y = 40..55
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

    // 2. Center modal detection (x = 22..42, y = 16..48)
    let centerTotal = 0;
    let blueDialogPixels = 0;
    let whiteMenuPixels = 0;
    let orangeHighScorePixels = 0;

    for (let y = 16; y <= 48; y++) {
      for (let x = 22; x <= 42; x++) {
        const idx = (y * 64 + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        centerTotal += 1;

        if (b > 180 && g > 130 && r < 90) {
          blueDialogPixels += 1;
        } else if (r > 205 && g > 205 && b > 205) {
          whiteMenuPixels += 1;
        } else if (r > 210 && g > 110 && g < 185 && b < 80) {
          orangeHighScorePixels += 1;
        }
      }
    }

    // Check red X button around (35.8%, 25.2%) -> x = 21..25, y = 14..18
    let redXDetected = false;
    for (let y = 14; y <= 18 && !redXDetected; y++) {
      for (let x = 21; x <= 25; x++) {
        const idx = (y * 64 + x) * 4;
        if (rgbaData[idx] > 190 && rgbaData[idx + 1] < 60 && rgbaData[idx + 2] < 60) {
          redXDetected = true;
          break;
        }
      }
    }

    const isBlueHoverboardModal = centerTotal > 0 && blueDialogPixels / centerTotal >= 0.35;
    const isGenericMenuModal = centerTotal > 0 && whiteMenuPixels / centerTotal >= 0.45;
    const isHighScoreModal = centerTotal > 0 && orangeHighScorePixels / centerTotal >= 0.45;
    const modalVisible = isBlueHoverboardModal || isGenericMenuModal || isHighScoreModal;

    if (isBlueHoverboardModal || (redXDetected && isFrozen)) {
      clickHoverboardClose();
    } else if (isHighScoreModal) {
      sendSingleHighScoreSpace();
    } else if (isGenericMenuModal) {
      clickPlayButton();
    }

    const pausedOrModal = isFrozen || modalVisible;
    if (pausedOrModal) {
      window.__ssIsActuallyRunning = false;
      emitMainMessage('UNITY_PAUSED_OR_MODAL', {
        ts: Date.now(),
        frozen: isFrozen,
        hoverboardModal: isBlueHoverboardModal,
        menuModal: isGenericMenuModal || isHighScoreModal
      });
    } else if (isRunning) {
      window.__ssIsActuallyRunning = true;
    }

    // 3. Gold coin detection (R > 225, G > 170, B < 65) at y = 24..31 (38%..48%) and y = 24..42
    //    + 3-lane obstacle radar at y = 32..42 (50%..65%)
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
            if (isGold) {
              continue;
            }
            const isGravel = r >= 115 && r <= 200 && g >= 90 && g <= 160 && b >= 60 && b <= 125;
            if (isGravel) {
              continue;
            }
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
      return checkUnityMotionAndModals(img && img.data);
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

  function stopMenuAutoClicker() {
    if (autoClickTimer !== null) {
      clearInterval(autoClickTimer);
      autoClickTimer = null;
    }
  }

  function startMenuAutoClicker() {
    if ((isRunning && window.__ssIsActuallyRunning) || autoClickTimer !== null) {
      return;
    }
    autoClickTimer = setInterval(() => {
      if (isRunning && window.__ssIsActuallyRunning) {
        stopMenuAutoClicker();
        return;
      }
      // Single click on PLAY (0.60, 0.89); no Space spam!
      advanceUnityMenuWithoutHoverboard({ allowHighScoreSpace: false });
    }, 700);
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
            sendSingleHighScoreSpace();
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
          startMenuAutoClicker();
          return result;
        };

      case 'gameplayStart':
        return function hookedGameplayStart(...args) {
          isRunning = true;
          window.__ssIsActuallyRunning = true;
          window.__ssBlockUnitySpace = true;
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
          window.__ssIsActuallyRunning = false;
          window.__ssBlockUnitySpace = true;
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
      advanceUnityMenuWithoutHoverboard({ allowHighScoreSpace: Boolean(data.allowHighScoreSpace) });
    } else if (data.action === 'TRIGGER_UNITY_PLAY_CLICK') {
      clickPlayButton();
    } else if (data.action === 'TRIGGER_HOVERBOARD_CLOSE') {
      clickHoverboardClose();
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

  window.__subwaySlotClickPlay = clickPlayButton;
  window.__subwaySlotClickHoverboardClose = clickHoverboardClose;
  window.__subwaySlotSendHighScoreSpace = sendSingleHighScoreSpace;
  window.__subwaySlotCheckMotionAndModals = checkUnityMotionAndModals;
  window.__subwaySlotRunRadarScan = runMotionAndRadarScan;
  window.__subwaySlotIsRunning = () => isRunning;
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
