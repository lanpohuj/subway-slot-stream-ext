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

  function installWebGLPreservePatch() {
    const CanvasCtor = typeof HTMLCanvasElement !== 'undefined' ? HTMLCanvasElement : window.HTMLCanvasElement;
    const CanvasProto = CanvasCtor && CanvasCtor.prototype;
    if (!CanvasProto || typeof CanvasProto.getContext !== 'function' || CanvasProto.getContext[WEBGL_ATTR_SYMBOL]) {
      return;
    }
    const origGetContext = CanvasProto.getContext;
    const wrappedGetContext = function (type, attrs, ...rest) {
      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
        attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
      }
      return origGetContext.call(this, type, attrs, ...rest);
    };
    wrappedGetContext[WEBGL_ATTR_SYMBOL] = true;
    try {
      CanvasProto.getContext = wrappedGetContext;
    } catch (_) {
      // Ignore
    }
  }
  installWebGLPreservePatch();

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
  let hasUserAudioGesture = false;

  const markUserGesture = () => {
    hasUserAudioGesture = true;
    if (!audioMuted) {
      for (const ctx of trackedAudioContexts) {
        if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          try {
            Promise.resolve(ctx.resume()).catch(() => {});
          } catch (_) {
            // Ignore
          }
        }
      }
    }
  };
  markUserGesture.__ssAllowSpaceInUI = true;
  for (const evtType of ['pointerdown', 'mousedown', 'keydown']) {
    if (typeof window.addEventListener === 'function') {
      window.addEventListener(evtType, markUserGesture, true);
    }
  }

  let isRunning = false;
  let waitingForUnityStart = false;
  let backgroundRecoveryActive = false;
  let cleanRecoveryPolls = 0;
  let centerHasWhiteModal = false;
  let pendingStartAfterWhiteClear = false;
  let lastSkipDispatchMs = 0;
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

  window.__ssCenterWhiteModal = false;

  const SAMPLE_WIDTH = 96;
  const SAMPLE_HEIGHT = 54;
  const MODAL_SCAN_INTERVAL_MS = 60;
  const SKIP_INTERVAL_MS = 400;

  const RADAR_LANE_RATIOS = [
    { lane: 0, xMinRatio: 0.31, xMaxRatio: 0.415 },
    { lane: 1, xMinRatio: 0.45, xMaxRatio: 0.54 },
    { lane: 2, xMinRatio: 0.575, xMaxRatio: 0.68 }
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
    return document.querySelector('#canvas, #unity-canvas, canvas:not(#ss-ingame-2d-overlay)');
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
      if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') {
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
    if (hasUserAudioGesture) {
      for (const ctx of trackedAudioContexts) {
        if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          try {
            Promise.resolve(ctx.resume()).catch(() => {});
          } catch (_) {
            // Ignore
          }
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

          if (audioMuted && ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') {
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
        if (this && this.context && this.context.state === 'running') {
          const dur = this.buffer ? Number(this.buffer.duration) : 0;
          if (isRunning && window.__ssIsActuallyRunning && dur > 0.04 && dur < 0.65) {
            const now = Date.now();
            if (now - lastCoinEmitMs >= 450) {
              lastCoinEmitMs = now;
              emitMainMessage('REAL_INGAME_COIN_PICKUP', { ts: now, duration: dur });
            }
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
    }, 20);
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
    radarCanvas.width = SAMPLE_WIDTH;
    radarCanvas.height = SAMPLE_HEIGHT;
    if (typeof radarCanvas.getContext === 'function') {
      radarCtx = radarCanvas.getContext('2d', { willReadFrequently: true });
    }
    return radarCtx;
  }

  function confirmUnityRunStarted(reason = 'poki_gameplay_start', nowMs = Date.now()) {
    if (centerHasWhiteModal) {
      pendingStartAfterWhiteClear = true;
      isRunning = false;
      window.__ssIsActuallyRunning = false;
      window.__ssBlockUnitySpace = true;
      setRootClasses({ runActive: false, maskMenus: true });
      startMotionScanner(MODAL_SCAN_INTERVAL_MS);
      emitMainMessage('UNITY_CENTER_WHITE_MODAL', { ts: nowMs, reason: 'confirm_blocked_by_white_modal' });
      return;
    }

    const alreadyActive = isRunning && window.__ssIsActuallyRunning;
    pendingStartAfterWhiteClear = false;
    backgroundRecoveryActive = false;
    cleanRecoveryPolls = 0;
    isRunning = true;
    window.__ssIsActuallyRunning = true;
    window.__ssBlockUnitySpace = true;
    frozenMs = 0;

    stopUnityStartPipeline();
    stopMotionScanner();
    startMotionScanner(MODAL_SCAN_INTERVAL_MS);

    const root = document.documentElement;
    const betArmedAttr =
      root && typeof root.getAttribute === 'function' ? root.getAttribute('data-ss-bet-armed') : null;
    if (betArmedAttr === 'false') {
      setRootClasses({ runActive: false, maskMenus: true });
    } else {
      setRootClasses({ runActive: true, maskMenus: false });
    }

    if (!alreadyActive || betArmedAttr === 'true') {
      emitMainMessage('RUN_STARTED', { ts: nowMs, reason, centerClear: true });
    }
  }

  function extractGoldCoinClusters(rgbaData, w, h) {
    const total = w * h;
    const goldMask = new Uint8Array(total);
    const visited = new Uint8Array(total);
    const yStart = Math.max(0, Math.floor(h * 0.22));
    const yEnd = Math.min(h - 1, Math.floor(h * 0.89));
    const xStart = Math.max(0, Math.floor(w * 0.20));
    const xEnd = Math.min(w - 1, Math.floor(w * 0.80));

    for (let y = yStart; y <= yEnd; y++) {
      const yNorm = (y + 0.5) / h;
      for (let x = xStart; x <= xEnd; x++) {
        const xNorm = (x + 0.5) / w;
        if (xNorm > 0.72 && yNorm < 0.34) continue;
        if (xNorm < 0.26 && yNorm < 0.26) continue;
        const pIdx = y * w + x;
        const idx = pIdx * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        if (r > 235 && g >= 170 && g <= 225 && b < 55) {
          goldMask[pIdx] = 1;
        }
      }
    }

    const clusters = [];
    const queue = [];
    const dirs = [
      [-1, -1], [0, -1], [1, -1],
      [-1, 0],           [1, 0],
      [-1, 1],  [0, 1],  [1, 1]
    ];

    for (let y = yStart; y <= yEnd; y++) {
      for (let x = xStart; x <= xEnd; x++) {
        const startIdx = y * w + x;
        if (!goldMask[startIdx] || visited[startIdx]) {
          continue;
        }
        visited[startIdx] = 1;
        queue.length = 0;
        queue.push(startIdx);

        let head = 0;
        let count = 0;
        let sumX = 0;
        let sumY = 0;
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;

        while (head < queue.length) {
          const cur = queue[head++];
          const cx = cur % w;
          const cy = Math.floor(cur / w);
          count += 1;
          sumX += cx;
          sumY += cy;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          for (const [dx, dy] of dirs) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < xStart || nx > xEnd || ny < yStart || ny > yEnd) continue;
            const nIdx = ny * w + nx;
            if (goldMask[nIdx] && !visited[nIdx]) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }

        if (count >= 2 && count < total * 0.12) {
          const xNorm = Number((((sumX / count) + 0.5) / w).toFixed(4));
          const yNorm = Number((((sumY / count) + 0.5) / h).toFixed(4));
          const depthT = Math.max(0, Math.min(1, (yNorm - 0.25) / 0.50));
          const laneOffset = 0.035 + 0.055 * depthT;
          const lane = xNorm < 0.50 - laneOffset ? 0 : xNorm > 0.50 + laneOffset ? 2 : 1;

          const perspDiam = 22 + 30 * depthT;
          const spanPx = Math.max(((maxX - minX + 1) / w) * 1280, ((maxY - minY + 1) / h) * 720) * 0.72;
          const rawDiam = spanPx > 14 ? perspDiam * 0.7 + spanPx * 0.3 : perspDiam;
          const diameterPx = Number(Math.max(22, Math.min(52, rawDiam)).toFixed(1));

          clusters.push({
            xNorm,
            yNorm,
            lane,
            radiusPx: Number((diameterPx / 2).toFixed(1)),
            diameterPx,
            pixelCount: count
          });
        }
      }
    }

    clusters.sort((a, b) => a.yNorm - b.yNorm);
    return clusters.slice(0, 14);
  }

  /**
   * 96x54 (and 64x64 test-compatible) Real-Time Unity Coin Cluster Tracker, Motion Detector & 3-Lane Radar:
   * - Detects real gold coins (R>235, G>=170 && G<=225, B<55) with screen (xNorm, yNorm) & diameterPx (22..52px)
   * - Confirms start ONLY after 2 clean frames (>3% pixel change, zero white Score sheet)
   * - Pauses multiplier & overlay immediately if Unity stalls >300ms
   */
  function checkCanvasMotion(rgbaData, nowMs = Date.now(), explicitW = 0, explicitH = 0) {
    if (!rgbaData) {
      return null;
    }

    let w = explicitW;
    let h = explicitH;
    if (!w || !h) {
      if (rgbaData.length === SAMPLE_WIDTH * SAMPLE_HEIGHT * 4) {
        w = SAMPLE_WIDTH;
        h = SAMPLE_HEIGHT;
      } else if (rgbaData.length >= 64 * 64 * 4) {
        w = 64;
        h = 64;
      } else {
        return null;
      }
    }
    if (rgbaData.length < w * h * 4) {
      return null;
    }

    // 1. Strict Save me! / Score white-gray sheet check in center box x:38%..62%, y:28%..68%
    const wasWhiteModal = centerHasWhiteModal;
    const wasRunning = isRunning;
    let centerSheetTotal = 0;
    let whiteSheetPixels = 0;
    const wsXMin = Math.floor(w * 0.38);
    const wsXMax = Math.floor(w * 0.62);
    const wsYMin = Math.floor(h * 0.28);
    const wsYMax = Math.floor(h * 0.68);
    for (let y = wsYMin; y <= wsYMax; y++) {
      for (let x = wsXMin; x <= wsXMax; x++) {
        const idx = (y * w + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        centerSheetTotal += 1;
        if (r > 195 && g > 200 && b > 200 && Math.abs(r - b) < 25) {
          whiteSheetPixels += 1;
        }
      }
    }
    const whiteSheetRatio = centerSheetTotal > 0 ? whiteSheetPixels / centerSheetTotal : 0;
    const detectedWhiteModal = whiteSheetRatio > 0.45;
    centerHasWhiteModal = detectedWhiteModal;
    window.__ssCenterWhiteModal = detectedWhiteModal;

    // 2. Measure full w x h frame pixel diff against previous snapshot
    const totalPixels = w * h;
    const sameDimPrev = prevMotionFrame && prevMotionFrame.length === totalPixels * 3;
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

      if (sameDimPrev) {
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

    const hasPrev = Boolean(sameDimPrev);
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

    // 3. Center blue Hoverboard modal check
    let centerTotal = 0;
    let blueDialogPixels = 0;
    const cYMin = Math.floor(h * 0.25);
    const cYMax = Math.floor(h * 0.75);
    const cXMin = Math.floor(w * 0.34);
    const cXMax = Math.floor(w * 0.66);

    for (let y = cYMin; y <= cYMax; y++) {
      for (let x = cXMin; x <= cXMax; x++) {
        const idx = (y * w + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        centerTotal += 1;
        if (b > 180 && g > 130 && r < 90) {
          blueDialogPixels += 1;
        }
      }
    }

    const isBlueHoverboardModal = centerTotal > 0 && blueDialogPixels / centerTotal >= 0.35;
    const isWhiteMenuModal = detectedWhiteModal;
    const modalVisible = isBlueHoverboardModal || isWhiteMenuModal;
    prevFrameCleanForMotion = !modalVisible;

    if (isBlueHoverboardModal) {
      clickHoverboardClose();
    }

    if (detectedWhiteModal) {
      cleanRecoveryPolls = 0;
      window.__ssIsActuallyRunning = false;
      window.__ssBlockUnitySpace = true;
      setRootClasses({ runActive: false, maskMenus: true });
      backgroundRecoveryActive = true;

      if (wasRunning) {
        isRunning = false;
        frozenMs = 0;
        emitMainMessage('RUN_CRASHED', { ts: nowMs, reason: 'center_white_modal' });
      }
      if (!wasWhiteModal) {
        emitMainMessage('UNITY_CENTER_WHITE_MODAL', {
          ts: nowMs,
          whiteRatio: Number(whiteSheetRatio.toFixed(3))
        });
      }
      if ((waitingForUnityStart || wasRunning || backgroundRecoveryActive) && nowMs - lastSkipDispatchMs >= SKIP_INTERVAL_MS) {
        lastSkipDispatchMs = nowMs;
        dispatchCanvasPointerClick(0.33, 0.27);
        triggerUnityStartRun();
      }
    } else if (wasWhiteModal) {
      cleanRecoveryPolls = 0;
      emitMainMessage('UNITY_CENTER_CLEAR', { ts: nowMs });
      if (pendingStartAfterWhiteClear) {
        pendingStartAfterWhiteClear = false;
        confirmUnityRunStarted('center_cleared_after_gameplay_start', nowMs);
      }
    } else if (backgroundRecoveryActive && !isRunning && !waitingForUnityStart) {
      cleanRecoveryPolls += 1;
      if (cleanRecoveryPolls >= 25) {
        backgroundRecoveryActive = false;
        cleanRecoveryPolls = 0;
      }
    }

    // Require two clean non-modal frames with > 3% pixel change before confirming motion start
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
        menuModal: isWhiteMenuModal,
        centerHasWhiteModal: detectedWhiteModal
      });
    } else if (isRunning) {
      window.__ssIsActuallyRunning = true;
    }

    // 4. Extract real gold coin clusters + 3-lane obstacle radar
    const coinClusters = !modalVisible ? extractGoldCoinClusters(rgbaData, w, h) : [];

    const yGoldMin = Math.floor(h * 0.37);
    const yGoldMax = Math.floor(h * 0.66);
    const yObsMin = Math.floor(h * 0.50);
    const yUpperMax = Math.floor(h * 0.49);

    const laneStats = RADAR_LANE_RATIOS.map((cfg) => ({
      lane: cfg.lane,
      xMin: Math.floor(w * cfg.xMinRatio),
      xMax: Math.floor(w * cfg.xMaxRatio),
      total: 0,
      obstacle: 0,
      lowObstacle: 0,
      highObstacle: 0,
      upperGoldCount: 0,
      upperGoldXSum: 0,
      goldCount: 0,
      goldXSum: 0
    }));

    for (let y = yGoldMin; y <= yGoldMax; y++) {
      for (const ls of laneStats) {
        for (let x = ls.xMin; x <= ls.xMax; x++) {
          const idx = (y * w + x) * 4;
          const r = rgbaData[idx];
          const g = rgbaData[idx + 1];
          const b = rgbaData[idx + 2];

          const isGold = r > 235 && g >= 170 && g <= 225 && b < 55;
          if (isGold) {
            ls.goldCount += 1;
            ls.goldXSum += x;
            if (y <= yUpperMax) {
              ls.upperGoldCount += 1;
              ls.upperGoldXSum += x;
            }
          }

          if (y >= yObsMin) {
            ls.total += 1;
            if (isGold) continue;
            const isGravel = r >= 115 && r <= 200 && g >= 90 && g <= 160 && b >= 60 && b <= 125;
            if (isGravel) continue;
            const isDark = r < 85 && g < 85 && b < 85;
            const isSaturated = Math.max(r, g, b) - Math.min(r, g, b) > 55;
            if (isDark || isSaturated) {
              ls.obstacle += 1;
              if (y >= Math.floor(h * 0.58)) {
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
        coinXPercent = Number((((ls.goldXSum / ls.goldCount) + 0.5) / w * 100).toFixed(2));
      }
      if (ls.upperGoldCount >= 2 && ls.upperGoldCount > bestUpperGold) {
        bestUpperGold = ls.upperGoldCount;
        upperCoinLane = ls.lane;
        upperCoinXPercent = Number((((ls.upperGoldXSum / ls.upperGoldCount) + 0.5) / w * 100).toFixed(2));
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
      sampleWidth: w,
      sampleHeight: h,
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
      upperCoinXPercent,
      coinClusters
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
      ctx.drawImage(unityCanvas, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      const img = ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      return checkCanvasMotion(img && img.data, Date.now(), SAMPLE_WIDTH, SAMPLE_HEIGHT);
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

  function startMotionScanner(intervalMs = MODAL_SCAN_INTERVAL_MS) {
    if (motionPollingTimer !== null) {
      return;
    }
    prevMotionFrame = null;
    prevFrameCleanForMotion = false;
    lastMotionScanMs = 0;
    frozenMs = 0;
    runMotionAndRadarScan();
    motionPollingTimer = setInterval(() => {
      if (!isRunning && !waitingForUnityStart && !centerHasWhiteModal && !backgroundRecoveryActive) {
        stopMotionScanner();
        return;
      }
      runMotionAndRadarScan();
    }, intervalMs);
  }

  function stopUnityStartPipeline() {
    waitingForUnityStart = false;
    if (startUnityRunTimer !== null) {
      clearInterval(startUnityRunTimer);
      startUnityRunTimer = null;
    }
    if (!isRunning && !centerHasWhiteModal && !backgroundRecoveryActive) {
      stopMotionScanner();
    }
  }

  /**
   * Synchronized start pipeline:
   * Repeatedly sends Space (20ms unlock) + PLAY click (0.58, 0.84) + SaveMe skip (0.33, 0.27) every 400ms
   * until center white modal is clear AND Unity movement / PokiSDK.gameplayStart() confirms run start.
   */
  function startUnityStartPipeline() {
    waitingForUnityStart = true;
    startMotionScanner(MODAL_SCAN_INTERVAL_MS);

    if (isRunning && window.__ssIsActuallyRunning && !centerHasWhiteModal) {
      confirmUnityRunStarted('already_running', Date.now());
      return;
    }

    if (startUnityRunTimer !== null) {
      return;
    }

    let attempts = 0;
    lastSkipDispatchMs = Date.now();
    triggerUnityStartRun();
    startUnityRunTimer = setInterval(() => {
      if (!waitingForUnityStart || (isRunning && window.__ssIsActuallyRunning && !centerHasWhiteModal)) {
        stopUnityStartPipeline();
        return;
      }
      attempts += 1;
      lastSkipDispatchMs = Date.now();
      if (attempts >= 1 || centerHasWhiteModal) {
        dispatchCanvasPointerClick(0.33, 0.27);
      }
      triggerUnityStartRun();
    }, SKIP_INTERVAL_MS);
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
          const wasWaiting = waitingForUnityStart;
          isRunning = false;
          pendingStartAfterWhiteClear = false;
          backgroundRecoveryActive = true;
          window.__ssIsActuallyRunning = false;
          window.__ssBlockUnitySpace = true;
          stopUnityStartPipeline();
          setRootClasses({ runActive: false, maskMenus: true });
          emitMainMessage('RUN_CRASHED', { ts: Date.now(), reason: 'poki_gameplay_stop' });
          startMotionScanner(MODAL_SCAN_INTERVAL_MS);
          if (wasWaiting) {
            startUnityStartPipeline();
          }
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
      backgroundRecoveryActive = false;
      pendingStartAfterWhiteClear = false;
      stopUnityStartPipeline();
      stopMotionScanner();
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
