(() => {
  'use strict';

  if (globalThis.__SUBWAY_SLOT_CONTENT_BOOTSTRAPPED__) {
    return;
  }
  globalThis.__SUBWAY_SLOT_CONTENT_BOOTSTRAPPED__ = true;

  const MAIN_SOURCE = 'SUBWAY_SLOT_MAIN';
  const UI_SOURCE = 'SUBWAY_SLOT_UI';
  const STORAGE_KEY = 'subwaySlotState';
  const DEFAULT_BALANCE = 1200;
  const DEFAULT_HISTORY = [1.42, 3.18, 1.15, 6.75, 2.04, 12.40, 1.88, 4.10];

  const MULTIPLIER_POOL = [
    { value: 1.2, tier: 'common', weight: 32 },
    { value: 1.5, tier: 'common', weight: 28 },
    { value: 2.0, tier: 'rare', weight: 22 },
    { value: 3.0, tier: 'rare', weight: 12 },
    { value: 5.0, tier: 'jackpot', weight: 6 }
  ];

  const COIN_LOCK_MIN_MS = 1800;
  const COIN_LOCK_MAX_MS = 2500;
  const RAIL_TRAVEL_SECONDS = 1.35;
  const CAMERA_FOCAL = 18;
  const P_MIN_PERSP = CAMERA_FOCAL / (CAMERA_FOCAL + 69);
  const P_MAX_PERSP = CAMERA_FOCAL / (CAMERA_FOCAL + 4);
  const P_JAKE_PERSP = CAMERA_FOCAL / (CAMERA_FOCAL + (1 - 0.90) * 65 + 4);

  const STATES = {
    IDLE_MASKED: 'IDLE_MASKED',
    STARTING_RUN: 'STARTING_RUN',
    RUNNING_UNMASKED: 'RUNNING_UNMASKED',
    CASHED_OUT_MASKED: 'CASHED_OUT_MASKED',
    CRASHED_MASKED: 'CRASHED_MASKED'
  };

  const STATUS_BY_STATE = {
    IDLE_MASKED: 'IDLE',
    STARTING_RUN: 'STARTING',
    RUNNING_UNMASKED: 'RUNNING',
    CASHED_OUT_MASKED: 'WIN',
    CRASHED_MASKED: 'CRASHED'
  };

  const RISK_CONFIG = {
    x1: { label: 'x1 СТАНДАРТ', timeRate: 1.0 },
    x2: { label: 'x2 ТУРБО', timeRate: 1.45 },
    x5: { label: 'x5 ХАРДКОР', timeRate: 2.1 }
  };

  const BOT_KEY_MAP = {
    left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, laneDelta: -1 },
    right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, laneDelta: 1 },
    up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, laneDelta: 0 },
    down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, laneDelta: 0 }
  };

  const DEFAULT_STATE = {
    balance: DEFAULT_BALANCE,
    currency: '€',
    bet: 50,
    risk: 'x1',
    autoCashoutEnabled: false,
    autoCashoutMult: 2.5,
    autoPlayEnabled: false,
    speedScale: 1.0,
    history: [...DEFAULT_HISTORY],
    lastRunTs: 0,
    lastCrashTs: 0
  };

  let slotState = { ...DEFAULT_STATE, history: [...DEFAULT_HISTORY] };
  let currentPipelineState = STATES.IDLE_MASKED;
  let backgroundSceneRunning = false;
  let activeBet = 0;
  let runBaseBalance = DEFAULT_BALANCE;
  let playerLane = 1;
  let runStartMs = 0;
  let runBonusMultiplier = 0;
  let runLiveCredited = 0;
  let currentMultiplier = 1.0;

  let activeCoinTokens = [];
  let activeCanvasSparks = [];
  let nextCoinTokenId = 1;
  let nextCoinLockAtMs = 0;
  let lastRailTickMs = 0;
  let nextExitSpawnAtMs = 0;
  let exitSpawnToggle = false;

  let prepTimers = [];
  let startFallbackTimer = null;
  let loopHandle = null;
  let loopUsesRaf = false;
  let botOpeningTimer = null;
  let botOpeningJumpTimer = null;
  let botRestartTimer = null;
  let botManeuverTimer = null;
  let botStepCounter = 0;
  let botSidePreferenceToggle = false;
  let latestRadarScan = null;
  let lastRadarSteerMs = 0;
  let unityWorldMoving = true;
  let pausedStartedAtMs = 0;
  let pausedTotalMs = 0;

  let balanceFlashTimer = null;
  let balanceCountUpHandle = null;
  let displayedBalance = DEFAULT_BALANCE;
  let sfxContext = null;

  // DOM references
  let topMaskBarEl = null;
  let rightStatsShieldEl = null;
  let shieldTopListEl = null;
  let historyRibbonEl = null;
  let liveMultiplierEl = null;
  let livePayoutEl = null;
  let walletCardEl = null;
  let balanceValueEl = null;

  let overlayCanvasEl = null;
  let overlayCtx = null;

  let curtainEl = null;
  let curtainBadgeEl = null;
  let curtainTitleEl = null;
  let curtainPayoutEl = null;
  let curtainMultEl = null;
  let curtainSubtitleEl = null;
  let betStartBtnEl = null;

  let bottomDeckEl = null;
  let betLabelEl = null;
  let betInputEl = null;
  let riskButtons = {};
  let autoCashoutToggleEl = null;
  let autoCashoutInputEl = null;
  let autoPlayBtnEl = null;
  let mainActionBtnEl = null;
  let mainActionTitleEl = null;
  let mainActionSubEl = null;

  let popupLayerEl = null;
  let streamerModalEl = null;
  let modalBalanceInputEl = null;
  let modalSpeedInputEl = null;
  let modalCurrencyButtons = {};

  function formatMoney(amount, currency = slotState.currency) {
    const num = Number(amount);
    const safe = Number.isFinite(num) ? num : 0;
    const [intPart, decPart] = safe.toFixed(2).split('.');
    const spaced = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${spaced}.${decPart} ${currency}`;
  }

  function formatMultiplier(mult) {
    const num = Number(mult);
    const safe = Number.isFinite(num) ? Math.max(1, num) : 1;
    return `${safe.toFixed(2)}x`;
  }

  function setAttrSafe(el, name, value) {
    if (el && typeof el.setAttribute === 'function') {
      el.setAttribute(name, String(value));
    }
  }

  function setDisplaySafe(el, displayVal) {
    if (el && el.style) {
      el.style.display = displayVal;
    }
  }

  function setBetArmedAttr(armed) {
    setAttrSafe(document.documentElement, 'data-ss-bet-armed', armed ? 'true' : 'false');
  }

  function setMaskState({ masked, runActive, status }) {
    const resolvedStatus = status || STATUS_BY_STATE[currentPipelineState] || 'IDLE';
    const root = document.documentElement;
    setAttrSafe(root, 'data-ss-status', resolvedStatus);
    setAttrSafe(curtainEl, 'data-status', resolvedStatus);

    if (curtainEl) {
      setDisplaySafe(curtainEl, runActive === true || resolvedStatus === 'RUNNING' ? 'none' : 'flex');
    }

    if (!root || !root.classList) {
      return;
    }
    if (typeof masked === 'boolean') {
      if (masked) {
        root.classList.add('ss-mask-menus');
      } else {
        root.classList.remove('ss-mask-menus');
      }
    }
    if (typeof runActive === 'boolean') {
      if (runActive) {
        root.classList.add('ss-run-active');
      } else {
        root.classList.remove('ss-run-active');
      }
    }
  }

  function postToMain(action, extra = {}) {
    window.postMessage(
      {
        source: UI_SOURCE,
        action,
        ...extra
      },
      '*'
    );
  }

  function clearPrepTimers() {
    for (const id of prepTimers) {
      clearTimeout(id);
    }
    prepTimers = [];
  }

  function clearStartFallbackTimer() {
    if (startFallbackTimer !== null) {
      clearTimeout(startFallbackTimer);
      startFallbackTimer = null;
    }
  }

  function stopMultiplierLoop() {
    if (loopHandle !== null) {
      if (loopUsesRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(loopHandle);
      } else {
        clearTimeout(loopHandle);
      }
      loopHandle = null;
    }
  }

  function clearBotTimers() {
    if (botOpeningTimer !== null) {
      clearTimeout(botOpeningTimer);
      botOpeningTimer = null;
    }
    if (botOpeningJumpTimer !== null) {
      clearTimeout(botOpeningJumpTimer);
      botOpeningJumpTimer = null;
    }
    if (botRestartTimer !== null) {
      clearTimeout(botRestartTimer);
      botRestartTimer = null;
    }
    if (botManeuverTimer !== null) {
      clearTimeout(botManeuverTimer);
      botManeuverTimer = null;
    }
  }

  function removeElementSafe(el) {
    if (!el) return;
    if (el.parentNode && typeof el.parentNode.removeChild === 'function') {
      el.parentNode.removeChild(el);
    } else if (typeof el.remove === 'function') {
      el.remove();
    }
  }

  function clearOverlayAndCoins() {
    activeCoinTokens = [];
    activeCanvasSparks = [];
    if (overlayCtx && overlayCanvasEl) {
      const w = Number(overlayCanvasEl.width) || Number(window.innerWidth) || 1280;
      const h = Number(overlayCanvasEl.height) || Number(window.innerHeight) || 720;
      if (typeof overlayCtx.clearRect === 'function') {
        overlayCtx.clearRect(0, 0, w, h);
      }
    }
    setDisplaySafe(overlayCanvasEl, 'none');
  }

  function persistState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return;
    }
    const persistedBalance =
      currentPipelineState === STATES.RUNNING_UNMASKED ? runBaseBalance : slotState.balance;
    chrome.storage.local.set({
      [STORAGE_KEY]: {
        ...slotState,
        balance: persistedBalance,
        history: [...slotState.history]
      }
    });
  }

  function initStorageState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return;
    }

    chrome.storage.local.get([STORAGE_KEY], (result) => {
      const saved = result && result[STORAGE_KEY];
      if (!saved) {
        persistState();
        return;
      }

      slotState = {
        ...DEFAULT_STATE,
        ...saved,
        balance: Number.isFinite(Number(saved.balance)) ? Number(saved.balance) : DEFAULT_BALANCE,
        bet: Number.isFinite(Number(saved.bet)) && Number(saved.bet) > 0 ? Number(saved.bet) : DEFAULT_STATE.bet,
        currency: ['€', '$', '₽'].includes(saved.currency) ? saved.currency : '€',
        risk: RISK_CONFIG[saved.risk] ? saved.risk : 'x1',
        autoCashoutEnabled: Boolean(saved.autoCashoutEnabled),
        autoCashoutMult:
          Number.isFinite(Number(saved.autoCashoutMult)) && Number(saved.autoCashoutMult) >= 1.05
            ? Number(saved.autoCashoutMult)
            : 2.5,
        autoPlayEnabled: Boolean(saved.autoPlayEnabled),
        speedScale:
          Number.isFinite(Number(saved.speedScale)) && Number(saved.speedScale) > 0
            ? Number(saved.speedScale)
            : 1.0,
        history: Array.isArray(saved.history) && saved.history.length > 0 ? saved.history.slice(0, 8) : [...DEFAULT_HISTORY]
      };
      runBaseBalance = slotState.balance;
      displayedBalance = slotState.balance;

      renderAllUI();
      if (slotState.autoPlayEnabled && currentPipelineState !== STATES.RUNNING_UNMASKED) {
        scheduleAutoPlayRestart(1200);
      }
    });
  }

  function pushHistoryMultiplier(mult) {
    const val = Number(Number(mult).toFixed(2));
    slotState.history = [val, ...slotState.history].slice(0, 8);
    persistState();
    renderHistoryRibbon();
    renderRightStatsShield();
  }

  function renderHistoryRibbon() {
    if (!historyRibbonEl || typeof document.createElement !== 'function') {
      return;
    }
    historyRibbonEl.textContent = '';
    if (Array.isArray(historyRibbonEl.children)) {
      historyRibbonEl.children.length = 0;
    }

    for (const val of slotState.history.slice(0, 8)) {
      const pill = document.createElement('span');
      const tierClass = val >= 5 ? 'ss-hist-high' : val >= 2 ? 'ss-hist-mid' : 'ss-hist-low';
      pill.className = `ss-history-pill ${tierClass}`;
      pill.textContent = formatMultiplier(val);
      historyRibbonEl.appendChild(pill);
    }
  }

  function renderRightStatsShield() {
    if (!shieldTopListEl || typeof document.createElement !== 'function') {
      return;
    }
    shieldTopListEl.textContent = '';
    if (Array.isArray(shieldTopListEl.children)) {
      shieldTopListEl.children.length = 0;
    }
    const topThree = [...slotState.history].sort((a, b) => b - a).slice(0, 3);
    topThree.forEach((val, idx) => {
      const row = document.createElement('div');
      row.className = 'ss-shield-top-item';
      const rank = document.createElement('span');
      rank.textContent = `#${idx + 1}`;
      const mult = document.createElement('span');
      mult.textContent = formatMultiplier(val);
      row.appendChild(rank);
      row.appendChild(mult);
      shieldTopListEl.appendChild(row);
    });
  }

  function computeTimeMultiplier(nowMs = Date.now()) {
    const effectiveNow = unityWorldMoving ? nowMs : pausedStartedAtMs;
    const elapsedSec = Math.max(0, effectiveNow - runStartMs - pausedTotalMs) / 1000;
    const riskCfg = RISK_CONFIG[slotState.risk] || RISK_CONFIG.x1;
    // Realistic baseline slot climb: +0.02x per second without pickups
    const timeGrowth = 0.02 * elapsedSec * riskCfg.timeRate * slotState.speedScale;
    return Number((1 + timeGrowth).toFixed(2));
  }

  function computeCurrentMultiplier(nowMs = Date.now()) {
    return Number((computeTimeMultiplier(nowMs) + runBonusMultiplier).toFixed(2));
  }

  function computeTotalRunWin(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return 0;
    }
    const timeMult = computeTimeMultiplier(nowMs);
    return Number((activeBet * timeMult + runLiveCredited).toFixed(2));
  }

  function formatShortMultiplier(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return 'x1.2';
    return Number.isInteger(num) ? `x${num}` : `x${Number(num.toFixed(1))}`;
  }

  function triggerBalanceFlashAndCountUp(fromVal, toVal) {
    if (walletCardEl) {
      walletCardEl.className = 'ss-balance-flash';
      if (balanceFlashTimer !== null) {
        clearTimeout(balanceFlashTimer);
      }
      balanceFlashTimer = setTimeout(() => {
        balanceFlashTimer = null;
        if (walletCardEl) {
          walletCardEl.className = '';
        }
      }, 450);
    }

    if (balanceCountUpHandle !== null) {
      clearTimeout(balanceCountUpHandle);
      balanceCountUpHandle = null;
    }

    // Immediate text update + smooth count-up steps when animation loop runs
    const startMs = Date.now();
    const durationMs = 280;
    const stepCountUp = () => {
      const p = Math.min(1, (Date.now() - startMs) / durationMs);
      displayedBalance = Number((fromVal + (toVal - fromVal) * p).toFixed(2));
      if (balanceValueEl) {
        balanceValueEl.textContent = `БАЛАНС: ${formatMoney(displayedBalance)}`;
      }
      if (p < 1) {
        balanceCountUpHandle = setTimeout(stepCountUp, 32);
      } else {
        displayedBalance = toVal;
        balanceCountUpHandle = null;
      }
    };

    displayedBalance = toVal;
    if (balanceValueEl) {
      balanceValueEl.textContent = `БАЛАНС: ${formatMoney(toVal)}`;
    }
    if (fromVal !== toVal) {
      balanceCountUpHandle = setTimeout(stepCountUp, 32);
    }
  }

  function renderWalletAndLiveMetrics() {
    if (balanceValueEl && balanceCountUpHandle === null) {
      displayedBalance = slotState.balance;
      balanceValueEl.textContent = `БАЛАНС: ${formatMoney(slotState.balance)}`;
    }
    const displayMult = currentPipelineState === STATES.RUNNING_UNMASKED ? currentMultiplier : 1.0;
    const displayPayout = currentPipelineState === STATES.RUNNING_UNMASKED ? computeTotalRunWin() : 0;

    if (liveMultiplierEl) {
      liveMultiplierEl.textContent = formatMultiplier(displayMult);
    }
    if (livePayoutEl) {
      livePayoutEl.textContent = `+ ${formatMoney(displayPayout)}`;
    }
  }

  function renderBottomDeck() {
    if (betLabelEl) {
      betLabelEl.textContent = `СТАВКА, ${slotState.currency}`;
    }
    if (betInputEl && String(betInputEl.value) !== String(slotState.bet)) {
      betInputEl.value = String(slotState.bet);
    }
    for (const [key, btn] of Object.entries(riskButtons)) {
      if (btn) {
        btn.className = `ss-risk-btn${slotState.risk === key ? ' is-active' : ''}`;
      }
    }
    if (autoCashoutToggleEl) {
      autoCashoutToggleEl.checked = Boolean(slotState.autoCashoutEnabled);
    }
    if (autoCashoutInputEl && String(autoCashoutInputEl.value) !== String(slotState.autoCashoutMult)) {
      autoCashoutInputEl.value = Number(slotState.autoCashoutMult).toFixed(2);
    }
    if (autoPlayBtnEl) {
      autoPlayBtnEl.className = slotState.autoPlayEnabled ? 'is-active' : '';
      autoPlayBtnEl.textContent = slotState.autoPlayEnabled ? '🤖 АВТО-ИГРА: ВКЛ' : '🤖 АВТО-ИГРА: ВЫКЛ';
    }

    if (mainActionBtnEl && mainActionTitleEl && mainActionSubEl) {
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        const liveWin = computeTotalRunWin();
        mainActionBtnEl.className = 'is-cashout';
        mainActionBtnEl.disabled = false;
        mainActionTitleEl.textContent = `ЗАБРАТЬ ${formatMoney(liveWin)}`;
        mainActionSubEl.textContent = `${formatMultiplier(currentMultiplier)} • ENTER / E`;
      } else if (currentPipelineState === STATES.STARTING_RUN) {
        mainActionBtnEl.className = '';
        mainActionBtnEl.disabled = true;
        mainActionTitleEl.textContent = 'СДЕЛАТЬ СТАВКУ';
        mainActionSubEl.textContent = formatMoney(activeBet || slotState.bet);
      } else {
        mainActionBtnEl.className = '';
        mainActionBtnEl.disabled = false;
        mainActionTitleEl.textContent = 'СДЕЛАТЬ СТАВКУ';
        mainActionSubEl.textContent = formatMoney(slotState.bet);
      }
    }
  }

  function renderCurtain({
    mode = 'idle',
    badge = 'ГОТОВ К ЗАБЕГУ',
    title = 'ГОТОВ К ЗАБЕГУ — ВЫБЕРИТЕ СТАВКУ',
    payout = '',
    mult = '',
    subtitle = 'Нажмите SPACE или «СДЕЛАТЬ СТАВКУ» для старта',
    buttonText = 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
    buttonDisabled = false
  }) {
    setAttrSafe(curtainEl, 'data-curtain-mode', mode);

    if (curtainBadgeEl) {
      curtainBadgeEl.textContent = badge;
    }
    if (curtainTitleEl) {
      curtainTitleEl.textContent = title;
    }
    if (curtainPayoutEl) {
      curtainPayoutEl.textContent = payout;
      setDisplaySafe(curtainPayoutEl, payout ? 'block' : 'none');
    }
    if (curtainMultEl) {
      curtainMultEl.textContent = mult;
      setDisplaySafe(curtainMultEl, mult ? 'inline-block' : 'none');
    }
    if (curtainSubtitleEl) {
      curtainSubtitleEl.textContent = subtitle;
    }
    if (betStartBtnEl) {
      betStartBtnEl.textContent = buttonText;
      betStartBtnEl.disabled = buttonDisabled;
    }
  }

  function renderAllUI() {
    renderHistoryRibbon();
    renderRightStatsShield();
    renderWalletAndLiveMetrics();
    renderBottomDeck();
  }

  function unlockSlotAudioOnGesture(event) {
    if (event && event.isTrusted === false) {
      return;
    }
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtor !== 'function') {
      return;
    }
    try {
      if (!sfxContext) {
        sfxContext = new AudioCtor();
      }
      if (sfxContext && sfxContext.state === 'suspended' && typeof sfxContext.resume === 'function') {
        Promise.resolve(sfxContext.resume()).catch(() => {});
      }
    } catch (_) {
      // Ignore audio unlock errors
    }
  }
  unlockSlotAudioOnGesture.__ssAllowSpaceInUI = true;

  function playCoinChime() {
    if (!sfxContext || sfxContext.state !== 'running') {
      return;
    }
    if (typeof sfxContext.createOscillator !== 'function' || typeof sfxContext.createGain !== 'function') {
      return;
    }
    try {
      const now = Number(sfxContext.currentTime) || 0;
      const osc = sfxContext.createOscillator();
      const gain = sfxContext.createGain();
      osc.type = 'triangle';
      if (osc.frequency && typeof osc.frequency.setValueAtTime === 'function') {
        osc.frequency.setValueAtTime(1046.5, now);
        osc.frequency.setValueAtTime(1567.98, now + 0.055);
      }
      if (gain.gain && typeof gain.gain.setValueAtTime === 'function') {
        gain.gain.setValueAtTime(0.14, now);
        if (typeof gain.gain.exponentialRampToValueAtTime === 'function') {
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
        }
      }
      osc.connect(gain);
      gain.connect(sfxContext.destination);
      osc.start(now);
      osc.stop(now + 0.19);
    } catch (_) {
      // Ignore audio errors
    }
  }

  function spawnPopupText(text, className = 'ss-money-popup', durationMs = 850, leftPercent = null) {
    if (!popupLayerEl || typeof document.createElement !== 'function') {
      return null;
    }
    const popup = document.createElement('div');
    popup.className = className;
    popup.textContent = text;
    if (typeof leftPercent === 'number' && popup.style) {
      const safeLeft = Math.max(18, Math.min(82, Number(leftPercent)));
      popup.style.left = `${safeLeft.toFixed(1)}%`;
    }
    popupLayerEl.appendChild(popup);

    setTimeout(() => {
      removeElementSafe(popup);
    }, durationMs);
    return popup;
  }

  function spawnSparkBurst() {
    if (!popupLayerEl || typeof document.createElement !== 'function') {
      return;
    }
    const burst = document.createElement('div');
    burst.className = 'ss-spark-burst';
    popupLayerEl.appendChild(burst);

    setTimeout(() => {
      removeElementSafe(burst);
    }, 540);
  }

  function spawnCanvasSparks(xPx, yPx, colorHex = '#fde047') {
    const now = Date.now();
    for (let i = 0; i < 12; i++) {
      const angle = (Math.PI * 2 * i) / 12 + (Math.random() - 0.5) * 0.25;
      const speed = 2.2 + Math.random() * 2.6;
      activeCanvasSparks.push({
        x: xPx,
        y: yPx,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.2,
        size: 3 + Math.random() * 3.5,
        color: i % 2 === 0 ? colorHex : '#ffffff',
        bornAtMs: now,
        ttlMs: 420
      });
    }
  }

  function rollMultiplierSpec() {
    const totalWeight = MULTIPLIER_POOL.reduce((acc, entry) => acc + entry.weight, 0);
    let r = Math.random() * totalWeight;
    for (const entry of MULTIPLIER_POOL) {
      r -= entry.weight;
      if (r <= 0) {
        return { value: entry.value, tier: entry.tier };
      }
    }
    return { value: 1.2, tier: 'common' };
  }

  function ensureOverlayCanvasContext() {
    if (!overlayCanvasEl) {
      return null;
    }
    if (!overlayCtx && typeof overlayCanvasEl.getContext === 'function') {
      overlayCtx = overlayCanvasEl.getContext('2d');
    }
    if (!overlayCtx) {
      return null;
    }
    const w = Number(window.innerWidth) || 1280;
    const h = Number(window.innerHeight) || 720;
    if (overlayCanvasEl.width !== w) overlayCanvasEl.width = w;
    if (overlayCanvasEl.height !== h) overlayCanvasEl.height = h;
    return { ctx: overlayCtx, width: w, height: h };
  }

  function drawCircle(ctx, x, y, r, fillStyle, strokeStyle = null, lineWidth = 2) {
    ctx.beginPath();
    if (typeof ctx.arc === 'function') {
      ctx.arc(x, y, Math.max(1, r), 0, Math.PI * 2);
    }
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      if (typeof ctx.fill === 'function') ctx.fill();
    }
    if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
  }

  function drawEllipseSafe(ctx, x, y, rx, ry, fillStyle, strokeStyle = null, lineWidth = 2) {
    ctx.beginPath();
    if (typeof ctx.ellipse === 'function') {
      ctx.ellipse(x, y, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
    } else if (typeof ctx.arc === 'function') {
      ctx.arc(x, y, Math.max(1, (rx + ry) * 0.5), 0, Math.PI * 2);
    }
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      if (typeof ctx.fill === 'function') ctx.fill();
    }
    if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
  }

  function computeRailProjection(item, width = 1280, height = 720) {
    const zProg = Math.max(0, Number(item.zProgress) || 0);
    const worldZ = (1 - zProg) * 65 + 4;
    const perspective = CAMERA_FOCAL / (CAMERA_FOCAL + worldZ);
    const pNorm = (perspective - P_MIN_PERSP) / (P_MAX_PERSP - P_MIN_PERSP);

    const yHorizon = 0.35 * height;
    const yCamera = 0.90 * height;
    const groundY = yHorizon + (yCamera - yHorizon) * pNorm;

    const laneSpreadRatio = 0.045 + 0.165 * pNorm;
    const xNorm = 0.50 + ((Number(item.lane) || 0) - 1) * laneSpreadRatio;
    const screenX = xNorm * width;

    const scaleAtJake = perspective / P_JAKE_PERSP;
    const hoverPx = (24 + (Number(item.roofOffset) || 0) * 135) * scaleAtJake;
    const itemY = groundY - hoverPx;
    const diameterPx = Math.max(18, Math.min(68, 56 * scaleAtJake));

    return {
      worldZ: Number(worldZ.toFixed(2)),
      perspective: Number(perspective.toFixed(4)),
      pNorm,
      xNorm: Number(xNorm.toFixed(4)),
      yNorm: Number((itemY / height).toFixed(4)),
      screenX: Number(screenX.toFixed(1)),
      groundY: Number(groundY.toFixed(1)),
      itemY: Number(itemY.toFixed(1)),
      diameterPx: Number(diameterPx.toFixed(1))
    };
  }

  function drawRailMultiplier3D(ctx, proj, item, nowMs) {
    const x = proj.screenX;
    const y = proj.itemY;
    const r = Math.max(9, Math.min(34, proj.diameterPx / 2));
    const spinPhase = (nowMs / 1000) * 4 + (item.id || 1);
    const spinSin = Math.sin(spinPhase);
    const squashX = 0.72 + 0.28 * Math.abs(Math.cos(spinPhase));
    const rx = Math.max(6, r * squashX);
    const extrudeX = -spinSin * Math.max(3, r * 0.24);
    const extrudeY = Math.max(2, r * 0.14);
    const val = Number(item.value) || 1.2;

    let palette;
    if (val >= 5.0) {
      palette = {
        halo: 'rgba(225, 29, 72, 0.42)',
        edge: '#881337',
        rim: '#facc15',
        innerRing: '#fda4af',
        faceTop: '#fb7185',
        faceMid: '#e11d48',
        faceBot: '#be123c',
        text: '#ffffff'
      };
    } else if (val >= 2.0) {
      palette = {
        halo: 'rgba(56, 189, 248, 0.38)',
        edge: '#0c4a6e',
        rim: '#38bdf8',
        innerRing: '#fb923c',
        faceTop: '#38bdf8',
        faceMid: '#0284c7',
        faceBot: '#0369a1',
        text: '#fde047'
      };
    } else {
      palette = {
        halo: 'rgba(250, 204, 21, 0.34)',
        edge: '#92400e',
        rim: '#f59e0b',
        innerRing: '#fef08a',
        faceTop: '#fef08a',
        faceMid: '#fde047',
        faceBot: '#eab308',
        text: '#ffffff'
      };
    }

    ctx.save();

    // Perspectivized oval shadow on track ties or train roof
    drawEllipseSafe(ctx, x, proj.groundY, r * 0.96, Math.max(3, r * 0.30), 'rgba(0, 0, 0, 0.48)');

    // Soft glowing booster aura
    drawCircle(ctx, x, y, r * 1.28, palette.halo);

    // 3D metallic edge thickness
    drawEllipseSafe(ctx, x + extrudeX, y + extrudeY, rx, r, palette.edge, '#091e3a', 2.2);

    // Front bezel rim
    drawEllipseSafe(ctx, x, y, rx, r, palette.rim, '#091e3a', 2.2);

    // Radiant front face
    let faceFill = palette.faceMid;
    if (typeof ctx.createLinearGradient === 'function') {
      const grad = ctx.createLinearGradient(x, y - r, x, y + r);
      grad.addColorStop(0, palette.faceTop);
      grad.addColorStop(0.55, palette.faceMid);
      grad.addColorStop(1, palette.faceBot);
      faceFill = grad;
    }
    drawEllipseSafe(ctx, x, y, rx * 0.82, r * 0.82, faceFill, palette.innerRing, Math.max(1.4, r * 0.1));

    // Cartoon top gloss highlight
    drawEllipseSafe(ctx, x - rx * 0.22, y - r * 0.25, rx * 0.24, r * 0.24, 'rgba(255, 255, 255, 0.52)');

    // Bold beveled lettering (strokeText BEFORE fillText so fill stays 100% pure)
    const label = item.label || formatShortMultiplier(val);
    const fontSize = Math.max(9, Math.min(24, Math.round(r * 0.86)));
    ctx.font = `900 ${fontSize}px "Titan One", "Lilita One", "Rubik", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = Math.max(2.6, r * 0.24);
    ctx.strokeText(label, x, y + 1);
    ctx.fillStyle = palette.text;
    ctx.fillText(label, x, y + 1);

    ctx.restore();
  }

  function drawRailMysteryChest3D(ctx, proj, item, nowMs) {
    const x = proj.screenX;
    const y = proj.itemY;
    const r = Math.max(11, Math.min(34, proj.diameterPx / 2));
    const pulse = 1 + 0.08 * Math.sin(nowMs / 150);
    const wobble = 0.88 + 0.12 * Math.sin((nowMs / 1000) * 4 + (item.id || 1));

    ctx.save();

    // Perspectivized shadow directly on rail
    drawEllipseSafe(ctx, x, proj.groundY, r * 1.05, Math.max(3, r * 0.32), 'rgba(0, 0, 0, 0.50)');

    // Rotating emerald/gold portal aura
    drawCircle(ctx, x, y, r * 1.38 * pulse, 'rgba(74, 222, 128, 0.34)');
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((nowMs / 500) % (Math.PI * 2));
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 2;
    if (typeof ctx.setLineDash === 'function') {
      ctx.setLineDash([4, 4]);
    }
    drawCircle(ctx, 0, 0, r * 1.24, null, '#fde047', 2);
    ctx.restore();

    // 3D Mystery Box / Exit Portal chest silhouette
    const boxW = r * 1.75 * wobble;
    const boxH = r * 1.45;
    const bx = x - boxW / 2;
    const by = y - boxH / 2;

    if (typeof ctx.fillRect === 'function') {
      ctx.fillStyle = '#14532d';
      ctx.fillRect(bx + 3, by + 4, boxW, boxH);
      ctx.fillStyle = '#16a34a';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.fillStyle = '#fde047';
      ctx.fillRect(bx - 2, by - Math.max(3, boxH * 0.16), boxW + 4, Math.max(6, boxH * 0.34));
      if (typeof ctx.strokeRect === 'function') {
        ctx.strokeStyle = '#091e3a';
        ctx.lineWidth = Math.max(1.8, r * 0.12);
        ctx.strokeRect(bx, by, boxW, boxH);
      }
    } else {
      drawEllipseSafe(ctx, x, y, boxW * 0.5, boxH * 0.5, '#16a34a', '#091e3a', 2);
    }

    const fontSize = Math.max(8, Math.min(15, Math.round(r * 0.52)));
    ctx.font = `900 ${fontSize}px "Titan One", "Lilita One", "Rubik", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = Math.max(2.4, r * 0.22);
    ctx.strokeText('ЗАБРАТЬ', x, y + Math.max(2, boxH * 0.12));
    ctx.fillStyle = '#ffffff';
    ctx.fillText('ЗАБРАТЬ', x, y + Math.max(2, boxH * 0.12));

    ctx.restore();
  }

  function renderOverlayCanvas(nowMs = Date.now()) {
    const info = ensureOverlayCanvasContext();
    if (!info) {
      return false;
    }
    const { ctx, width, height } = info;
    if (typeof ctx.clearRect === 'function') {
      ctx.clearRect(0, 0, width, height);
    }

    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return false;
    }

    for (const item of activeCoinTokens) {
      if (item.resolved && item.collected) continue;
      if (item.zProgress > 1.15) continue;
      const proj = computeRailProjection(item, width, height);
      item.worldZ = proj.worldZ;
      item.perspective = proj.perspective;
      item.xNorm = proj.xNorm;
      item.yNorm = proj.yNorm;
      item.diameterPx = proj.diameterPx;

      if (item.kind === 'cashout' || item.kind === 'exit') {
        drawRailMysteryChest3D(ctx, proj, item, nowMs);
      } else {
        drawRailMultiplier3D(ctx, proj, item, nowMs);
      }
    }

    const aliveSparks = [];
    for (const sp of activeCanvasSparks) {
      const age = nowMs - sp.bornAtMs;
      if (age >= sp.ttlMs) continue;
      const t = age / sp.ttlMs;
      const px = sp.x + sp.vx * (age / 16);
      const py = sp.y + sp.vy * (age / 16);
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - t);
      drawCircle(ctx, px, py, sp.size * (1 - t * 0.5), sp.color, '#091e3a', 1);
      ctx.restore();
      aliveSparks.push(sp);
    }
    activeCanvasSparks = aliveSparks;
    return true;
  }

  function rollLockedCoinSpec(nowMs = Date.now()) {
    if (nextExitSpawnAtMs > 0 && nowMs >= nextExitSpawnAtMs) {
      exitSpawnToggle = !exitSpawnToggle;
      nextExitSpawnAtMs = nowMs + 8000 + Math.floor(Math.random() * 2001);
      return {
        kind: exitSpawnToggle ? 'cashout' : 'exit',
        value: 0,
        tier: 'cashout',
        label: 'ЗАБРАТЬ'
      };
    }
    const rolled = rollMultiplierSpec();
    return {
      kind: 'multiplier',
      value: rolled.value,
      tier: rolled.tier,
      label: formatShortMultiplier(rolled.value)
    };
  }

  function lockCoinToken(cluster = {}, options = {}, nowMs = Date.now()) {
    const spec =
      typeof options.value === 'number' || options.kind
        ? {
            kind: options.kind || 'multiplier',
            value: typeof options.value === 'number' ? options.value : 1.5,
            tier: (options.value || 1.5) >= 5 ? 'jackpot' : (options.value || 1.5) >= 2 ? 'rare' : 'common',
            label: options.kind === 'cashout' || options.kind === 'exit' ? 'ЗАБРАТЬ' : formatShortMultiplier(options.value || 1.5)
          }
        : rollLockedCoinSpec(nowMs);

    const lane =
      typeof options.lane === 'number'
        ? options.lane
        : typeof cluster.lane === 'number'
          ? cluster.lane
          : 1;
    const roofOffset =
      typeof options.roofOffset === 'number'
        ? options.roofOffset
        : cluster && typeof cluster.roofOffset === 'number'
          ? cluster.roofOffset
          : 0;
    const zProgress = typeof options.zProgress === 'number' ? options.zProgress : 0.0;

    const token = {
      id: nextCoinTokenId++,
      kind: spec.kind,
      value: spec.value,
      tier: spec.tier,
      label: spec.label,
      lane,
      roofOffset,
      zProgress,
      worldZ: (1 - zProgress) * 65 + 4,
      perspective: CAMERA_FOCAL / (CAMERA_FOCAL + (1 - zProgress) * 65 + 4),
      xNorm: typeof cluster.xNorm === 'number' ? cluster.xNorm : 0.5 + (lane - 1) * 0.045,
      yNorm: typeof cluster.yNorm === 'number' ? cluster.yNorm : 0.35,
      diameterPx: 20,
      spawnedAtMs: nowMs,
      lastMatchedMs: nowMs,
      resolved: false,
      collected: false,
      missed: false
    };
    const proj = computeRailProjection(token, Number(window.innerWidth) || 1280, Number(window.innerHeight) || 720);
    token.worldZ = proj.worldZ;
    token.perspective = proj.perspective;
    token.xNorm = proj.xNorm;
    token.yNorm = proj.yNorm;
    token.diameterPx = proj.diameterPx;

    activeCoinTokens.push(token);
    return token;
  }

  /**
   * Immediately credit profit on pickup (`+0.78 €` / `+3.12 €`, profit-only popup)
   * and update Balance + Live Payout synchronously on the exact same millisecond.
   */
  function onMultiplierPickedUp(item, nowMs = Date.now()) {
    const val = Number(item && item.value) || 1.2;
    const bonusDelta = Number(Math.max(0.05, val - 1).toFixed(2));
    const prevBalance = slotState.balance;
    const reward = Number((activeBet * bonusDelta).toFixed(2));

    slotState.balance = Number((slotState.balance + reward).toFixed(2));
    runLiveCredited = Number((runLiveCredited + reward).toFixed(2));
    runBonusMultiplier = Number((runBonusMultiplier + bonusDelta).toFixed(2));
    currentMultiplier = computeCurrentMultiplier(nowMs);
    persistState();

    const screenW = Number(window.innerWidth) || 1280;
    const screenH = Number(window.innerHeight) || 720;
    const xPct = typeof item.xNorm === 'number' ? item.xNorm * 100 : playerLane === 0 ? 33 : playerLane === 2 ? 67 : 50;
    const yPx = typeof item.yNorm === 'number' ? item.yNorm * screenH : screenH * 0.68;
    const xPx = (xPct / 100) * screenW;

    renderWalletAndLiveMetrics();
    renderBottomDeck();
    triggerBalanceFlashAndCountUp(prevBalance, slotState.balance);
    spawnSparkBurst();
    spawnCanvasSparks(xPx, yPx, val >= 2 ? '#4ade80' : '#fde047');

    // Profit-only bright floating text above Jake (e.g. "+0.78 €" or "+3.12 €")
    const cls = val >= 2 ? 'ss-money-popup is-high' : 'ss-money-popup';
    spawnPopupText(`+${formatMoney(reward)}`, cls, 850, xPct);
    playCoinChime();
  }

  function triggerInGameCashout() {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return false;
    }
    const totalWin = computeTotalRunWin(Date.now());
    const screenW = Number(window.innerWidth) || 1280;
    const screenH = Number(window.innerHeight) || 720;
    spawnSparkBurst();
    spawnCanvasSparks(screenW * 0.5, screenH * 0.68, '#4ade80');
    spawnPopupText(`+${formatMoney(totalWin)}`, 'ss-cashout-banner', 1100);
    playCoinChime();
    return cashOutRun();
  }

  function collectCoinToken(token, nowMs = Date.now()) {
    if (!token || token.resolved) {
      return false;
    }
    token.resolved = true;
    token.collected = true;
    const idx = activeCoinTokens.indexOf(token);
    if (idx !== -1) {
      activeCoinTokens.splice(idx, 1);
    }
    if (token.kind === 'cashout' || token.kind === 'exit') {
      triggerInGameCashout();
      return true;
    }
    onMultiplierPickedUp(token, nowMs);
    renderWalletAndLiveMetrics();
    renderBottomDeck();
    return true;
  }

  function spawnAnchoredRailItemFromScan(nowMs = Date.now()) {
    const scan = latestRadarScan;
    let lane = Math.floor(Math.random() * 3);
    let roofOffset = 0;

    if (scan) {
      const clusters = Array.isArray(scan.coinClusters) ? scan.coinClusters : [];
      const aheadCoin = clusters.find((c) => c.yNorm >= 0.22 && c.yNorm <= 0.58);
      if (aheadCoin) {
        lane = aheadCoin.lane;
        const onRoof = aheadCoin.yNorm <= 0.34 && scan.obstacles && scan.obstacles[lane];
        roofOffset = onRoof ? 0.28 : 0;
      } else if (typeof scan.upperCoinLane === 'number' && scan.upperCoinLane >= 0) {
        lane = scan.upperCoinLane;
      } else if (typeof scan.coinLane === 'number' && scan.coinLane >= 0) {
        lane = scan.coinLane;
      } else if (scan.lanesOpen) {
        const openLanes = [0, 1, 2].filter((l) => scan.lanesOpen[l]);
        if (openLanes.length > 0) {
          lane = openLanes[Math.floor(Math.random() * openLanes.length)];
        }
      }
    }

    return lockCoinToken({ lane, roofOffset }, { zProgress: 0.0, lane, roofOffset }, nowMs);
  }

  /**
   * 60 FPS persistent world-space rail physics (zProgress += dt / 1.35):
   * Objects NEVER blink or vanish early while zProgress < 0.86!
   * Pickups trigger strictly in [0.86, 0.96] on Jake's lane; misses ride smoothly to 1.15 before cleanup.
   */
  function updateRailItems60Fps(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return;
    }

    const dt = lastRailTickMs > 0 ? Math.min(0.1, Math.max(0, (nowMs - lastRailTickMs) / 1000)) : 0;
    lastRailTickMs = nowMs;

    if (activeCoinTokens.length === 0 && nowMs >= nextCoinLockAtMs) {
      spawnAnchoredRailItemFromScan(nowMs);
      nextCoinLockAtMs = nowMs + COIN_LOCK_MIN_MS + Math.floor(Math.random() * (COIN_LOCK_MAX_MS - COIN_LOCK_MIN_MS + 1));
    }

    const survivors = [];
    for (const item of activeCoinTokens) {
      if (dt > 0) {
        item.zProgress = Number((item.zProgress + dt / RAIL_TRAVEL_SECONDS).toFixed(4));
      }

      if (!item.resolved && item.zProgress >= 0.86 && item.zProgress <= 0.96 && item.lane === playerLane) {
        item.resolved = true;
        item.collected = true;
        if (item.kind === 'cashout' || item.kind === 'exit') {
          activeCoinTokens = [];
          triggerInGameCashout();
          return;
        }
        onMultiplierPickedUp(item, nowMs);
        continue;
      }

      if (!item.resolved && item.zProgress > 0.96) {
        item.resolved = true;
        item.missed = true;
      }

      if (item.zProgress > 1.15) {
        continue;
      }

      survivors.push(item);
    }

    activeCoinTokens = survivors;
    renderOverlayCanvas(nowMs);
  }

  function syncCoinsWithRadar(coinClusters, nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return;
    }
    // Never allow radar frames to prematurely delete or collect existing rail objects (zProgress < 0.86);
    // only anchor the NEXT spawned item at zProgress=0.0 onto real coin lane/roof!
    if (activeCoinTokens.length === 0 && nowMs >= nextCoinLockAtMs) {
      if (Array.isArray(coinClusters) && coinClusters.length > 0) {
        const aheadCoin = coinClusters.find((c) => c.yNorm >= 0.22 && c.yNorm <= 0.58) || coinClusters[0];
        const onRoof = aheadCoin.yNorm <= 0.34 && latestRadarScan && latestRadarScan.obstacles && latestRadarScan.obstacles[aheadCoin.lane];
        lockCoinToken(
          { lane: aheadCoin.lane, roofOffset: onRoof ? 0.28 : 0 },
          { zProgress: 0.0, lane: aheadCoin.lane, roofOffset: onRoof ? 0.28 : 0 },
          nowMs
        );
        nextCoinLockAtMs = nowMs + COIN_LOCK_MIN_MS + Math.floor(Math.random() * (COIN_LOCK_MAX_MS - COIN_LOCK_MIN_MS + 1));
      }
    }
    renderOverlayCanvas(nowMs);
  }

  function checkExplicitAutoCashout(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return false;
    }
    if (slotState.autoCashoutEnabled && computeTimeMultiplier(nowMs) >= slotState.autoCashoutMult) {
      cashOutRun();
      return true;
    }
    return false;
  }

  function updateRunTick(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return;
    }
    currentMultiplier = computeCurrentMultiplier(nowMs);
    updateRailItems60Fps(nowMs);
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
    renderWalletAndLiveMetrics();
    renderBottomDeck();
    checkExplicitAutoCashout(nowMs);
  }

  function startMultiplierLoop() {
    stopMultiplierLoop();

    const step = () => {
      if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
        stopMultiplierLoop();
        return;
      }
      updateRunTick(Date.now());
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        if (typeof requestAnimationFrame === 'function') {
          loopUsesRaf = true;
          loopHandle = requestAnimationFrame(step);
        } else {
          loopUsesRaf = false;
          loopHandle = setTimeout(step, 16);
        }
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      loopUsesRaf = true;
      loopHandle = requestAnimationFrame(step);
    } else {
      loopUsesRaf = false;
      loopHandle = setTimeout(step, 16);
    }
  }

  function switchLane(delta) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return playerLane;
    }
    playerLane = Math.max(0, Math.min(2, playerLane + delta));
    return playerLane;
  }

  function scheduleAutoPlayRestart(delayMs = 1200) {
    if (botRestartTimer !== null) {
      clearTimeout(botRestartTimer);
      botRestartTimer = null;
    }
    if (!slotState.autoPlayEnabled) {
      return;
    }
    botRestartTimer = setTimeout(() => {
      botRestartTimer = null;
      if (
        slotState.autoPlayEnabled &&
        currentPipelineState !== STATES.RUNNING_UNMASKED &&
        currentPipelineState !== STATES.STARTING_RUN
      ) {
        startBetRun();
      }
    }, delayMs);
  }

  /**
   * Survival + Coin-Seeking Auto-Play Bot:
   * - 600ms after RUN_STARTED: immediately leaves dangerous center lane (ArrowLeft or ArrowRight)
   * - 400ms later (1000ms): executes ArrowUp jump to clear early barrier
   * - Continuously avoids dark/red/blue train obstacles and steers toward gold coins
   */
  function startBotPlayLoop() {
    clearBotTimers();
    if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }

    botStepCounter = 0;

    botOpeningTimer = setTimeout(() => {
      botOpeningTimer = null;
      if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED) {
        return;
      }

      botSidePreferenceToggle = !botSidePreferenceToggle;
      let sideCmd = botSidePreferenceToggle ? BOT_KEY_MAP.left : BOT_KEY_MAP.right;
      if (latestRadarScan && latestRadarScan.lanesOpen) {
        if (latestRadarScan.coinLane === 0 && latestRadarScan.lanesOpen[0]) {
          sideCmd = BOT_KEY_MAP.left;
        } else if (latestRadarScan.coinLane === 2 && latestRadarScan.lanesOpen[2]) {
          sideCmd = BOT_KEY_MAP.right;
        } else if (!latestRadarScan.lanesOpen[sideCmd.laneDelta === -1 ? 0 : 2]) {
          sideCmd = sideCmd.laneDelta === -1 ? BOT_KEY_MAP.right : BOT_KEY_MAP.left;
        }
      }

      if (playerLane === 1) {
        switchLane(sideCmd.laneDelta);
        postToMain('TRIGGER_UNITY_KEY', {
          key: sideCmd.key,
          code: sideCmd.code,
          keyCode: sideCmd.keyCode
        });
      }

      botOpeningJumpTimer = setTimeout(() => {
        botOpeningJumpTimer = null;
        if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED) {
          return;
        }
        postToMain('TRIGGER_UNITY_KEY', {
          key: BOT_KEY_MAP.up.key,
          code: BOT_KEY_MAP.up.code,
          keyCode: BOT_KEY_MAP.up.keyCode
        });
      }, 400);
    }, 600);
  }

  function toggleAutoPlay(forceState) {
    const nextEnabled = typeof forceState === 'boolean' ? forceState : !slotState.autoPlayEnabled;
    slotState.autoPlayEnabled = nextEnabled;
    persistState();
    renderBottomDeck();

    if (nextEnabled) {
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        startBotPlayLoop();
      } else if (currentPipelineState !== STATES.STARTING_RUN) {
        scheduleAutoPlayRestart(1200);
      }
    } else {
      clearBotTimers();
    }
    return slotState.autoPlayEnabled;
  }

  function setBetAmount(nextBet) {
    const parsed = Number(nextBet);
    if (!Number.isFinite(parsed)) {
      return;
    }
    const maxAllowed = Math.max(1, slotState.balance);
    const clamped = Math.min(maxAllowed, Math.max(1, Number(parsed.toFixed(2))));
    slotState.bet = clamped;
    persistState();
    renderBottomDeck();
  }

  function applyQuickBet(action) {
    const cur = Number(slotState.bet) || 1;
    if (action === '/2') setBetAmount(cur / 2);
    else if (action === 'x2') setBetAmount(cur * 2);
    else if (action === '+5') setBetAmount(cur + 5);
    else if (action === '+10') setBetAmount(cur + 10);
    else if (action === '+50') setBetAmount(cur + 50);
    else if (action === 'MAX') setBetAmount(slotState.balance);
  }

  function toggleStreamerModal(forceState) {
    if (!streamerModalEl) {
      return;
    }
    const isOpen =
      typeof forceState === 'boolean'
        ? forceState
        : !(streamerModalEl.getAttribute && streamerModalEl.getAttribute('data-open') === 'true');

    setAttrSafe(streamerModalEl, 'data-open', isOpen ? 'true' : 'false');
    if (isOpen) {
      if (modalBalanceInputEl) {
        modalBalanceInputEl.value = String(slotState.balance.toFixed(2));
      }
      if (modalSpeedInputEl) {
        modalSpeedInputEl.value = String(slotState.speedScale);
      }
      for (const [curr, btn] of Object.entries(modalCurrencyButtons)) {
        if (btn) {
          btn.className = `ss-currency-btn${slotState.currency === curr ? ' is-active' : ''}`;
        }
      }
    }
  }

  function resetBalanceSilently() {
    slotState.balance = DEFAULT_BALANCE;
    runBaseBalance = DEFAULT_BALANCE;
    displayedBalance = DEFAULT_BALANCE;
    persistState();
    renderWalletAndLiveMetrics();
    renderBottomDeck();
  }

  function ensureOverlayElements() {
    const mountParent = document.body || document.documentElement;
    if (!mountParent || typeof document.createElement !== 'function') {
      return;
    }

    if (!topMaskBarEl && !document.getElementById('ss-top-mask-bar')) {
      topMaskBarEl = document.createElement('div');
      topMaskBarEl.id = 'ss-top-mask-bar';

      const leftCol = document.createElement('div');
      leftCol.className = 'ss-top-left';

      const providerRow = document.createElement('div');
      providerRow.className = 'ss-provider-row';

      const brandEl = document.createElement('div');
      brandEl.className = 'ss-top-brand';
      brandEl.textContent = 'SUBWAY SURFERS: CRASH EDITION';

      const fairBadgeEl = document.createElement('span');
      fairBadgeEl.className = 'ss-fair-badge';
      const fairDotEl = document.createElement('span');
      fairDotEl.className = 'ss-fair-dot';
      const fairTextEl = document.createElement('span');
      fairTextEl.textContent = 'PROVABLY FAIR';
      fairBadgeEl.appendChild(fairDotEl);
      fairBadgeEl.appendChild(fairTextEl);

      providerRow.appendChild(brandEl);
      providerRow.appendChild(fairBadgeEl);

      historyRibbonEl = document.createElement('div');
      historyRibbonEl.id = 'ss-history-ribbon';

      leftCol.appendChild(providerRow);
      leftCol.appendChild(historyRibbonEl);

      const centerCol = document.createElement('div');
      centerCol.className = 'ss-top-center';

      const multBlock = document.createElement('div');
      multBlock.className = 'ss-metric-block';
      const multLabel = document.createElement('span');
      multLabel.className = 'ss-metric-label';
      multLabel.textContent = 'МНОЖИТЕЛЬ';
      liveMultiplierEl = document.createElement('span');
      liveMultiplierEl.id = 'ss-live-multiplier';
      liveMultiplierEl.textContent = '1.00x';
      multBlock.appendChild(multLabel);
      multBlock.appendChild(liveMultiplierEl);

      const payoutBlock = document.createElement('div');
      payoutBlock.className = 'ss-metric-block';
      const payoutLabel = document.createElement('span');
      payoutLabel.className = 'ss-metric-label';
      payoutLabel.textContent = 'ТЕКУЩИЙ ВЫИГРЫШ';
      livePayoutEl = document.createElement('span');
      livePayoutEl.id = 'ss-live-payout';
      livePayoutEl.textContent = '+ 0.00 €';
      payoutBlock.appendChild(payoutLabel);
      payoutBlock.appendChild(livePayoutEl);

      centerCol.appendChild(multBlock);
      centerCol.appendChild(payoutBlock);

      const rightCol = document.createElement('div');
      rightCol.className = 'ss-top-right';

      walletCardEl = document.createElement('div');
      walletCardEl.id = 'ss-wallet-card';
      const coinIcon = document.createElement('span');
      coinIcon.className = 'ss-wallet-icon';
      coinIcon.textContent = '◈';
      balanceValueEl = document.createElement('span');
      balanceValueEl.id = 'ss-balance-value';
      balanceValueEl.textContent = `БАЛАНС: ${formatMoney(slotState.balance)}`;
      walletCardEl.appendChild(coinIcon);
      walletCardEl.appendChild(balanceValueEl);

      rightCol.appendChild(walletCardEl);

      topMaskBarEl.appendChild(leftCol);
      topMaskBarEl.appendChild(centerCol);
      topMaskBarEl.appendChild(rightCol);
      mountParent.appendChild(topMaskBarEl);
    }

    if (!rightStatsShieldEl && !document.getElementById('ss-right-stats-shield')) {
      rightStatsShieldEl = document.createElement('div');
      rightStatsShieldEl.id = 'ss-right-stats-shield';

      const shieldText = document.createElement('div');
      shieldText.className = 'ss-shield-text';
      shieldText.textContent = 'ТОП ИКСЫ СЕССИИ';

      const rtpLabel = document.createElement('div');
      rtpLabel.className = 'ss-shield-rtp';
      rtpLabel.textContent = 'LIVE RTP 98.5%';

      shieldTopListEl = document.createElement('div');
      shieldTopListEl.className = 'ss-shield-top-list';

      rightStatsShieldEl.appendChild(shieldText);
      rightStatsShieldEl.appendChild(rtpLabel);
      rightStatsShieldEl.appendChild(shieldTopListEl);

      if (typeof document.createElementNS === 'function') {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        setAttrSafe(svg, 'viewBox', '0 0 140 26');
        svg.setAttribute('class', 'ss-shield-sparkline');
        const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        pathEl.setAttribute('fill', 'none');
        pathEl.setAttribute('stroke', '#34d399');
        pathEl.setAttribute('stroke-width', '2.2');
        pathEl.setAttribute('points', '2,22 24,18 46,20 70,11 94,14 116,5 138,2');
        svg.appendChild(pathEl);
        rightStatsShieldEl.appendChild(svg);
      }

      mountParent.appendChild(rightStatsShieldEl);
    }

    if (!overlayCanvasEl && !document.getElementById('ss-ingame-2d-overlay')) {
      overlayCanvasEl = document.createElement('canvas');
      overlayCanvasEl.id = 'ss-ingame-2d-overlay';
      overlayCanvasEl.width = Number(window.innerWidth) || 1280;
      overlayCanvasEl.height = Number(window.innerHeight) || 720;
      setDisplaySafe(overlayCanvasEl, 'none');
      mountParent.appendChild(overlayCanvasEl);
    }

    if (!popupLayerEl && !document.getElementById('ss-popup-layer')) {
      popupLayerEl = document.createElement('div');
      popupLayerEl.id = 'ss-popup-layer';
      mountParent.appendChild(popupLayerEl);
    }

    if (!curtainEl && !document.getElementById('ss-casino-curtain')) {
      curtainEl = document.createElement('div');
      curtainEl.id = 'ss-casino-curtain';
      setAttrSafe(curtainEl, 'data-curtain-mode', 'idle');

      curtainBadgeEl = document.createElement('div');
      curtainBadgeEl.className = 'ss-curtain-badge';
      curtainBadgeEl.textContent = 'ГОТОВ К ЗАБЕГУ';

      curtainTitleEl = document.createElement('h1');
      curtainTitleEl.className = 'ss-curtain-title';
      curtainTitleEl.textContent = 'ГОТОВ К ЗАБЕГУ — ВЫБЕРИТЕ СТАВКУ';

      curtainPayoutEl = document.createElement('div');
      curtainPayoutEl.className = 'ss-curtain-payout';
      curtainPayoutEl.textContent = '';
      setDisplaySafe(curtainPayoutEl, 'none');

      curtainMultEl = document.createElement('div');
      curtainMultEl.className = 'ss-curtain-mult';
      curtainMultEl.textContent = '';
      setDisplaySafe(curtainMultEl, 'none');

      curtainSubtitleEl = document.createElement('p');
      curtainSubtitleEl.className = 'ss-curtain-subtitle';
      curtainSubtitleEl.textContent = 'Нажмите SPACE или «СДЕЛАТЬ СТАВКУ» для старта';

      betStartBtnEl = document.createElement('button');
      betStartBtnEl.id = 'ss-bet-start-btn';
      betStartBtnEl.type = 'button';
      betStartBtnEl.textContent = 'СДЕЛАТЬ СТАВКУ (СТАРТ)';
      betStartBtnEl.addEventListener('click', () => {
        startBetRun();
      });

      curtainEl.appendChild(curtainBadgeEl);
      curtainEl.appendChild(curtainTitleEl);
      curtainEl.appendChild(curtainPayoutEl);
      curtainEl.appendChild(curtainMultEl);
      curtainEl.appendChild(curtainSubtitleEl);
      curtainEl.appendChild(betStartBtnEl);
      mountParent.appendChild(curtainEl);
    }

    if (!bottomDeckEl && !document.getElementById('ss-bottom-bet-deck')) {
      bottomDeckEl = document.createElement('div');
      bottomDeckEl.id = 'ss-bottom-bet-deck';

      const betGroup = document.createElement('div');
      betGroup.className = 'ss-deck-group';
      betLabelEl = document.createElement('span');
      betLabelEl.className = 'ss-deck-label';
      betLabelEl.textContent = `СТАВКА, ${slotState.currency}`;

      const betRow = document.createElement('div');
      betRow.className = 'ss-bet-row';
      betInputEl = document.createElement('input');
      betInputEl.id = 'ss-bet-input';
      betInputEl.type = 'number';
      betInputEl.value = String(slotState.bet);
      betInputEl.addEventListener('change', () => {
        setBetAmount(betInputEl.value);
      });
      betRow.appendChild(betInputEl);

      for (const action of ['/2', 'x2', '+5', '+10', '+50', 'MAX']) {
        const qBtn = document.createElement('button');
        qBtn.type = 'button';
        qBtn.className = 'ss-quick-bet-btn';
        qBtn.textContent = action;
        qBtn.addEventListener('click', () => {
          applyQuickBet(action);
        });
        betRow.appendChild(qBtn);
      }
      betGroup.appendChild(betLabelEl);
      betGroup.appendChild(betRow);

      const riskGroup = document.createElement('div');
      riskGroup.className = 'ss-deck-group';
      const riskLabel = document.createElement('span');
      riskLabel.className = 'ss-deck-label';
      riskLabel.textContent = 'РИСК / ВОЛАТИЛЬНОСТЬ';
      const riskRow = document.createElement('div');
      riskRow.className = 'ss-risk-row';

      for (const [riskKey, cfg] of Object.entries(RISK_CONFIG)) {
        const rBtn = document.createElement('button');
        rBtn.type = 'button';
        rBtn.className = `ss-risk-btn${slotState.risk === riskKey ? ' is-active' : ''}`;
        rBtn.textContent = cfg.label;
        rBtn.addEventListener('click', () => {
          slotState.risk = riskKey;
          persistState();
          renderBottomDeck();
        });
        riskButtons[riskKey] = rBtn;
        riskRow.appendChild(rBtn);
      }
      riskGroup.appendChild(riskLabel);
      riskGroup.appendChild(riskRow);

      const autoGroup = document.createElement('div');
      autoGroup.className = 'ss-deck-group';
      const autoLabel = document.createElement('span');
      autoLabel.className = 'ss-deck-label';
      autoLabel.textContent = 'АВТО-ВЫВОД И БОТ';
      const autoRow = document.createElement('div');
      autoRow.className = 'ss-autocash-row';

      autoCashoutToggleEl = document.createElement('input');
      autoCashoutToggleEl.id = 'ss-auto-cashout-toggle';
      autoCashoutToggleEl.type = 'checkbox';
      autoCashoutToggleEl.checked = slotState.autoCashoutEnabled;
      autoCashoutToggleEl.addEventListener('change', () => {
        slotState.autoCashoutEnabled = Boolean(autoCashoutToggleEl.checked);
        persistState();
      });

      autoCashoutInputEl = document.createElement('input');
      autoCashoutInputEl.id = 'ss-auto-cashout-input';
      autoCashoutInputEl.type = 'number';
      autoCashoutInputEl.value = slotState.autoCashoutMult.toFixed(2);
      autoCashoutInputEl.addEventListener('change', () => {
        const val = Number(autoCashoutInputEl.value);
        slotState.autoCashoutMult = Number.isFinite(val) && val >= 1.05 ? Number(val.toFixed(2)) : 2.5;
        persistState();
        renderBottomDeck();
      });

      autoPlayBtnEl = document.createElement('button');
      autoPlayBtnEl.id = 'ss-auto-play-btn';
      autoPlayBtnEl.type = 'button';
      autoPlayBtnEl.textContent = '🤖 АВТО-ИГРА: ВЫКЛ';
      autoPlayBtnEl.addEventListener('click', () => {
        toggleAutoPlay();
      });

      autoRow.appendChild(autoCashoutToggleEl);
      autoRow.appendChild(autoCashoutInputEl);
      autoRow.appendChild(autoPlayBtnEl);
      autoGroup.appendChild(autoLabel);
      autoGroup.appendChild(autoRow);

      mainActionBtnEl = document.createElement('button');
      mainActionBtnEl.id = 'ss-main-action-btn';
      mainActionBtnEl.type = 'button';
      mainActionTitleEl = document.createElement('span');
      mainActionTitleEl.className = 'ss-action-main-text';
      mainActionSubEl = document.createElement('span');
      mainActionSubEl.className = 'ss-action-sub-text';
      mainActionBtnEl.appendChild(mainActionTitleEl);
      mainActionBtnEl.appendChild(mainActionSubEl);
      mainActionBtnEl.addEventListener('click', () => {
        if (currentPipelineState === STATES.RUNNING_UNMASKED) {
          cashOutRun();
        } else {
          startBetRun();
        }
      });

      bottomDeckEl.appendChild(betGroup);
      bottomDeckEl.appendChild(riskGroup);
      bottomDeckEl.appendChild(autoGroup);
      bottomDeckEl.appendChild(mainActionBtnEl);
      mountParent.appendChild(bottomDeckEl);
    }

    if (!streamerModalEl && !document.getElementById('ss-streamer-modal')) {
      streamerModalEl = document.createElement('div');
      streamerModalEl.id = 'ss-streamer-modal';
      setAttrSafe(streamerModalEl, 'data-open', 'false');

      const card = document.createElement('div');
      card.className = 'ss-modal-card';

      const title = document.createElement('h2');
      title.className = 'ss-modal-title';
      title.textContent = 'НАСТРОЙКИ КОШЕЛЬКА И КРИВОЙ';

      const currField = document.createElement('div');
      currField.className = 'ss-modal-field';
      const currLabel = document.createElement('span');
      currLabel.className = 'ss-deck-label';
      currLabel.textContent = 'ВАЛЮТА';
      const currRow = document.createElement('div');
      currRow.className = 'ss-currency-row';

      for (const curr of ['€', '$', '₽']) {
        const cBtn = document.createElement('button');
        cBtn.type = 'button';
        cBtn.className = `ss-currency-btn${slotState.currency === curr ? ' is-active' : ''}`;
        cBtn.textContent = curr;
        cBtn.addEventListener('click', () => {
          slotState.currency = curr;
          persistState();
          renderAllUI();
          toggleStreamerModal(true);
        });
        modalCurrencyButtons[curr] = cBtn;
        currRow.appendChild(cBtn);
      }
      currField.appendChild(currLabel);
      currField.appendChild(currRow);

      const balField = document.createElement('div');
      balField.className = 'ss-modal-field';
      const balLabel = document.createElement('span');
      balLabel.className = 'ss-deck-label';
      balLabel.textContent = 'БАЛАНС';
      modalBalanceInputEl = document.createElement('input');
      modalBalanceInputEl.id = 'ss-modal-balance-input';
      modalBalanceInputEl.className = 'ss-modal-input';
      modalBalanceInputEl.type = 'number';
      modalBalanceInputEl.value = String(slotState.balance.toFixed(2));
      balField.appendChild(balLabel);
      balField.appendChild(modalBalanceInputEl);

      const spdField = document.createElement('div');
      spdField.className = 'ss-modal-field';
      const spdLabel = document.createElement('span');
      spdLabel.className = 'ss-deck-label';
      spdLabel.textContent = 'СКОРОСТЬ РОСТА МНОЖИТЕЛЯ';
      modalSpeedInputEl = document.createElement('input');
      modalSpeedInputEl.id = 'ss-modal-speed-input';
      modalSpeedInputEl.className = 'ss-modal-input';
      modalSpeedInputEl.type = 'number';
      modalSpeedInputEl.value = String(slotState.speedScale);
      spdField.appendChild(spdLabel);
      spdField.appendChild(modalSpeedInputEl);

      const saveBtn = document.createElement('button');
      saveBtn.id = 'ss-modal-save-btn';
      saveBtn.type = 'button';
      saveBtn.className = 'ss-modal-save-btn';
      saveBtn.textContent = 'ПРИМЕНИТЬ (ESC)';
      saveBtn.addEventListener('click', () => {
        const nextBal = Number(modalBalanceInputEl.value);
        if (Number.isFinite(nextBal) && nextBal >= 0) {
          slotState.balance = Number(nextBal.toFixed(2));
          runBaseBalance = slotState.balance;
          displayedBalance = slotState.balance;
        }
        const nextSpd = Number(modalSpeedInputEl.value);
        if (Number.isFinite(nextSpd) && nextSpd > 0) {
          slotState.speedScale = Number(nextSpd.toFixed(2));
        }
        persistState();
        renderAllUI();
        toggleStreamerModal(false);
      });

      card.appendChild(title);
      card.appendChild(currField);
      card.appendChild(balField);
      card.appendChild(spdField);
      card.appendChild(saveBtn);
      streamerModalEl.appendChild(card);
      mountParent.appendChild(streamerModalEl);
    }

    renderAllUI();
  }

  function attachBodyObserverIfNeeded() {
    if (document.body || typeof document.addEventListener !== 'function') {
      return;
    }
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (!document.body) {
          return;
        }
        for (const el of [
          overlayCanvasEl,
          topMaskBarEl,
          rightStatsShieldEl,
          popupLayerEl,
          curtainEl,
          bottomDeckEl,
          streamerModalEl
        ]) {
          if (el && el.parentNode !== document.body) {
            document.body.appendChild(el);
          }
        }
      },
      { once: true }
    );
  }

  function prepareNextUnityRun() {
    clearPrepTimers();
    postToMain('STOP_UNITY_START_WAIT');
  }

  function enterRunningUnmasked() {
    clearStartFallbackTimer();
    clearPrepTimers();
    clearOverlayAndCoins();
    postToMain('STOP_UNITY_START_WAIT');

    currentPipelineState = STATES.RUNNING_UNMASKED;
    setBetArmedAttr(true);
    playerLane = 1;
    latestRadarScan = null;
    unityWorldMoving = true;
    pausedStartedAtMs = 0;
    pausedTotalMs = 0;
    runStartMs = Date.now();
    lastRailTickMs = runStartMs;
    runBonusMultiplier = 0;
    runLiveCredited = 0;
    currentMultiplier = 1.0;
    nextCoinLockAtMs = runStartMs + 350;
    nextExitSpawnAtMs = runStartMs + 8000 + Math.floor(Math.random() * 2001);

    setMaskState({ masked: false, runActive: true, status: 'RUNNING' });
    setDisplaySafe(overlayCanvasEl, 'block');
    renderAllUI();
    startMultiplierLoop();

    if (slotState.autoPlayEnabled) {
      startBotPlayLoop();
    }
  }

  /**
   * Strict synchronized bet start:
   * Enters STARTING_RUN (1.00x, zero growth, zero coin overlay) and waits until
   * page-hook.js confirms real Unity movement / PokiSDK.gameplayStart().
   */
  function startBetRun() {
    if (currentPipelineState === STATES.STARTING_RUN || currentPipelineState === STATES.RUNNING_UNMASKED) {
      return false;
    }

    const desiredBet = Number(slotState.bet) || 0;
    if (slotState.balance <= 0 || desiredBet <= 0) {
      return false;
    }

    activeBet = Math.min(slotState.balance, desiredBet);
    slotState.balance = Number((slotState.balance - activeBet).toFixed(2));
    runBaseBalance = slotState.balance;
    displayedBalance = slotState.balance;
    persistState();

    clearPrepTimers();
    clearStartFallbackTimer();
    clearBotTimers();
    clearOverlayAndCoins();
    stopMultiplierLoop();

    setBetArmedAttr(true);
    currentPipelineState = STATES.STARTING_RUN;
    currentMultiplier = 1.0;
    runBonusMultiplier = 0;
    runLiveCredited = 0;
    unityWorldMoving = false;

    setMaskState({ masked: true, runActive: false, status: 'STARTING' });
    if (betStartBtnEl) {
      betStartBtnEl.disabled = true;
      betStartBtnEl.textContent = 'ЗАПУСК ЗАБЕГА...';
    }
    renderAllUI();

    postToMain('UNMUTE_UNITY_AUDIO');
    postToMain('WAITING_FOR_UNITY_START');
    return true;
  }

  function cashOutRun(explicitPayoutOverride) {
    if (
      currentPipelineState !== STATES.RUNNING_UNMASKED &&
      currentPipelineState !== STATES.STARTING_RUN
    ) {
      return false;
    }

    clearStartFallbackTimer();
    clearBotTimers();
    clearOverlayAndCoins();
    stopMultiplierLoop();

    const nowMs = Date.now();
    if (currentPipelineState === STATES.RUNNING_UNMASKED && typeof explicitPayoutOverride !== 'number') {
      currentMultiplier = computeCurrentMultiplier(nowMs);
    }

    const lockedMult = currentMultiplier;
    const isExplicitOverride = typeof explicitPayoutOverride === 'number';
    const totalWin = isExplicitOverride
      ? Number(explicitPayoutOverride)
      : computeTotalRunWin(nowMs);

    const prevBal = slotState.balance;
    const finalSettledBalance = Number((runBaseBalance + totalWin).toFixed(2));
    const deltaDisplayed = Number((finalSettledBalance - prevBal).toFixed(2));

    slotState.balance = finalSettledBalance;
    runBaseBalance = finalSettledBalance;
    displayedBalance = finalSettledBalance;
    runLiveCredited = 0;

    if (deltaDisplayed > 0) {
      triggerBalanceFlashAndCountUp(prevBal, finalSettledBalance);
    }

    currentPipelineState = STATES.CASHED_OUT_MASKED;
    pushHistoryMultiplier(lockedMult);
    setBetArmedAttr(false);
    setMaskState({ masked: true, runActive: false, status: 'WIN' });

    renderCurtain({
      mode: 'win',
      badge: 'ВЫИГРЫШ',
      title: isExplicitOverride ? `ВЫИГРЫШ ЗАБРАН! +${totalWin} €` : 'ВЫИГРЫШ ЗАЧИСЛЕН!',
      payout: `+ ${formatMoney(totalWin)}`,
      mult: formatMultiplier(lockedMult),
      subtitle: 'Средства зачислены на баланс',
      buttonText: 'НОВАЯ СТАВКА (SPACE)',
      buttonDisabled: false
    });
    renderAllUI();

    postToMain('MUTE_UNITY_AUDIO');
    if (slotState.autoPlayEnabled) {
      scheduleAutoPlayRestart(1200);
    }
    return true;
  }

  function handleGlobalKeyDown(event) {
    if (!event || event.isTrusted === false) {
      return;
    }

    const keyLower = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    const code = event.code || '';
    const targetTag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : '';
    const isTyping = targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT';

    if (event.altKey && (code === 'KeyR' || keyLower === 'r' || keyLower === 'к')) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      resetBalanceSilently();
      return;
    }

    if (event.altKey && (code === 'KeyB' || keyLower === 'b' || keyLower === 'и')) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      toggleStreamerModal();
      return;
    }

    if (event.key === 'Escape' || code === 'Escape') {
      if (streamerModalEl && streamerModalEl.getAttribute && streamerModalEl.getAttribute('data-open') === 'true') {
        toggleStreamerModal(false);
        return;
      }
    }

    if (streamerModalEl && streamerModalEl.getAttribute && streamerModalEl.getAttribute('data-open') === 'true') {
      return;
    }

    if (currentPipelineState === STATES.RUNNING_UNMASKED) {
      if (!isTyping && !event.repeat) {
        if (code === 'ArrowLeft' || code === 'KeyA' || keyLower === 'arrowleft' || keyLower === 'a' || keyLower === 'ф') {
          switchLane(-1);
          return;
        }
        if (code === 'ArrowRight' || code === 'KeyD' || keyLower === 'arrowright' || keyLower === 'd' || keyLower === 'в') {
          switchLane(1);
          return;
        }
        if (
          code === 'ArrowUp' ||
          code === 'ArrowDown' ||
          code === 'KeyW' ||
          code === 'KeyS' ||
          keyLower === 'arrowup' ||
          keyLower === 'arrowdown' ||
          keyLower === 'w' ||
          keyLower === 's' ||
          keyLower === 'ц' ||
          keyLower === 'ы'
        ) {
          return;
        }
      }

      if (!isTyping && (keyLower === 'enter' || code === 'Enter' || code === 'KeyE' || keyLower === 'e' || keyLower === 'у')) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        cashOutRun();
      }
      return;
    }

    if (
      !isTyping &&
      (currentPipelineState === STATES.IDLE_MASKED ||
        currentPipelineState === STATES.CRASHED_MASKED ||
        currentPipelineState === STATES.CASHED_OUT_MASKED)
    ) {
      if (code === 'Space' || event.key === ' ' || keyLower === 'enter' || code === 'Enter') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        startBetRun();
      }
    }
  }

  /**
   * Only allow REAL_INGAME_COIN_PICKUP to collect a rail object once it has physically
   * reached Jake's pickup zone (zProgress >= 0.88 && zProgress <= 0.96) on Jake's active lane.
   */
  function handleRealCoinPickup(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return false;
    }

    const matchingIdx = activeCoinTokens.findIndex(
      (item) => !item.resolved && item.zProgress >= 0.88 && item.zProgress <= 0.96 && item.lane === playerLane
    );

    if (matchingIdx !== -1) {
      return collectCoinToken(activeCoinTokens[matchingIdx], nowMs);
    }

    return false;
  }

  /**
   * Real-time 33ms Radar & Auto-Bot Reaction:
   * Escapes trains/barriers onto open/gold-coin lanes, jumps or rolls, and updates coin overlay.
   */
  function handleRadarForBot(scan, nowMs = Date.now()) {
    latestRadarScan = scan;
    if (!unityWorldMoving && scan && scan.motionActive) {
      unityWorldMoving = true;
      lastRailTickMs = nowMs;
      if (pausedStartedAtMs > 0) {
        const pauseDelta = Math.max(0, nowMs - pausedStartedAtMs);
        pausedTotalMs += pauseDelta;
        for (const token of activeCoinTokens) {
          token.lastMatchedMs += pauseDelta;
        }
        pausedStartedAtMs = 0;
      }
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        setDisplaySafe(overlayCanvasEl, 'block');
      }
    }

    if (currentPipelineState === STATES.RUNNING_UNMASKED && unityWorldMoving && scan) {
      syncCoinsWithRadar(scan.coinClusters, nowMs);
    }

    if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED || !scan || !unityWorldMoving) {
      return false;
    }
    if (nowMs - lastRadarSteerMs < 100) {
      return false;
    }

    if (scan.obstacles && scan.obstacles[playerLane]) {
      const candidates = [0, 1, 2]
        .filter((l) => l !== playerLane && scan.lanesOpen && scan.lanesOpen[l])
        .sort((a, b) => {
          const coinA = scan.coinLane === a ? -10 : 0;
          const coinB = scan.coinLane === b ? -10 : 0;
          return coinA + Math.abs(a - playerLane) - (coinB + Math.abs(b - playerLane));
        });

      if (candidates.length > 0) {
        const targetLane = candidates[0];
        const cmd = targetLane < playerLane ? BOT_KEY_MAP.left : BOT_KEY_MAP.right;
        lastRadarSteerMs = nowMs;
        switchLane(cmd.laneDelta);
        postToMain('TRIGGER_UNITY_KEY', { key: cmd.key, code: cmd.code, keyCode: cmd.keyCode });
        return true;
      }

      const dodgeCmd = scan.centerObstacleType === 'low' ? BOT_KEY_MAP.up : BOT_KEY_MAP.down;
      lastRadarSteerMs = nowMs;
      postToMain('TRIGGER_UNITY_KEY', { key: dodgeCmd.key, code: dodgeCmd.code, keyCode: dodgeCmd.keyCode });
      return true;
    }

    if (
      typeof scan.coinLane === 'number' &&
      scan.coinLane >= 0 &&
      scan.coinLane !== playerLane &&
      scan.lanesOpen &&
      scan.lanesOpen[scan.coinLane]
    ) {
      const cmd = scan.coinLane < playerLane ? BOT_KEY_MAP.left : BOT_KEY_MAP.right;
      lastRadarSteerMs = nowMs;
      switchLane(cmd.laneDelta);
      postToMain('TRIGGER_UNITY_KEY', { key: cmd.key, code: cmd.code, keyCode: cmd.keyCode });
      return true;
    }

    return false;
  }

  function handleUnityPausedOrModal(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
    if (unityWorldMoving) {
      unityWorldMoving = false;
      pausedStartedAtMs = nowMs;
      lastRailTickMs = 0;
    }
    setDisplaySafe(overlayCanvasEl, 'none');
    if (overlayCtx && overlayCanvasEl && typeof overlayCtx.clearRect === 'function') {
      overlayCtx.clearRect(0, 0, overlayCanvasEl.width || 1280, overlayCanvasEl.height || 720);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source && event.source !== window) {
      return;
    }
    const data = event && event.data;
    if (!data || data.source !== MAIN_SOURCE) {
      return;
    }

    const { type, ts } = data;

    if (type === 'UNITY_PAUSED_OR_MODAL') {
      handleUnityPausedOrModal(ts || Date.now());
      return;
    }

    if (type === 'REAL_INGAME_COIN_PICKUP') {
      if (unityWorldMoving) {
        handleRealCoinPickup(ts || Date.now());
      }
      return;
    }

    if (type === 'RADAR_SCAN') {
      handleRadarForBot(data, Date.now());
      return;
    }

    if (type === 'GAME_LOADED') {
      if (currentPipelineState === STATES.IDLE_MASKED) {
        setMaskState({ masked: true, runActive: false, status: 'IDLE' });
        renderCurtain({
          mode: 'idle',
          badge: 'ГОТОВ К ЗАБЕГУ',
          title: 'ГОТОВ К ЗАБЕГУ — ВЫБЕРИТЕ СТАВКУ',
          payout: '',
          mult: '',
          subtitle: 'Нажмите SPACE или «СДЕЛАТЬ СТАВКУ» для старта',
          buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
          buttonDisabled: false
        });
        postToMain('MUTE_UNITY_AUDIO');
      }
      return;
    }

    if (type === 'RUN_STARTED') {
      slotState.lastRunTs = ts || Date.now();
      persistState();
      if (currentPipelineState === STATES.STARTING_RUN) {
        clearStartFallbackTimer();
        backgroundSceneRunning = false;
        enterRunningUnmasked();
      } else if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
        backgroundSceneRunning = true;
        setBetArmedAttr(false);
        setMaskState({ masked: true, runActive: false, status: STATUS_BY_STATE[currentPipelineState] || 'IDLE' });
        postToMain('MUTE_UNITY_AUDIO');
      }
      return;
    }

    if (type === 'RUN_CRASHED') {
      backgroundSceneRunning = false;
      clearStartFallbackTimer();
      clearOverlayAndCoins();
      stopMultiplierLoop();
      slotState.lastCrashTs = ts || Date.now();

      if (currentPipelineState === STATES.STARTING_RUN) {
        postToMain('WAITING_FOR_UNITY_START');
        return;
      }

      setBetArmedAttr(false);

      if (currentPipelineState === STATES.CASHED_OUT_MASKED || currentPipelineState === STATES.IDLE_MASKED) {
        setMaskState({ masked: true, runActive: false, status: STATUS_BY_STATE[currentPipelineState] });
        persistState();
        prepareNextUnityRun();
        return;
      }

      if (currentPipelineState === STATES.CRASHED_MASKED) {
        setMaskState({ masked: true, runActive: false, status: 'CRASHED' });
        persistState();
        prepareNextUnityRun();
        return;
      }

      clearBotTimers();
      const crashedMult =
        currentPipelineState === STATES.RUNNING_UNMASKED
          ? computeCurrentMultiplier(Date.now())
          : currentMultiplier;

      currentMultiplier = crashedMult;

      // Burn any unsettled live pickup credits on crash so balance reflects honest bet loss
      slotState.balance = Number(runBaseBalance.toFixed(2));
      displayedBalance = slotState.balance;
      runLiveCredited = 0;
      if (balanceCountUpHandle !== null) {
        clearTimeout(balanceCountUpHandle);
        balanceCountUpHandle = null;
      }

      currentPipelineState = STATES.CRASHED_MASKED;
      pushHistoryMultiplier(crashedMult);
      setMaskState({ masked: true, runActive: false, status: 'CRASHED' });
      renderCurtain({
        mode: 'crash',
        badge: 'РАУНД ЗАВЕРШЁН',
        title: 'КРАШ! СТОЛКНОВЕНИЕ',
        payout: `- ${formatMoney(activeBet)}`,
        mult: formatMultiplier(crashedMult),
        subtitle: 'Ставка сгорела при столкновении',
        buttonText: 'ПОВТОРИТЬ СТАВКУ (SPACE)',
        buttonDisabled: false
      });
      renderAllUI();
      postToMain('MUTE_UNITY_AUDIO');
      prepareNextUnityRun();

      if (slotState.autoPlayEnabled) {
        scheduleAutoPlayRestart(1200);
      }
    }
  });

  handleGlobalKeyDown.__ssAllowSpaceInUI = true;
  window.addEventListener('keydown', handleGlobalKeyDown, true);
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pointerdown', unlockSlotAudioOnGesture, true);
    window.addEventListener('mousedown', unlockSlotAudioOnGesture, true);
    window.addEventListener('keydown', unlockSlotAudioOnGesture, true);
  }

  setBetArmedAttr(false);
  ensureOverlayElements();
  setMaskState({ masked: true, runActive: false, status: 'IDLE' });
  attachBodyObserverIfNeeded();
  initStorageState();

  globalThis.__subwaySlotTriggerUnitySpace = () => {
    postToMain('TRIGGER_UNITY_SPACE');
  };

  globalThis.__subwaySlotController = {
    STATES,
    RISK_CONFIG,
    RAIL_TRAVEL_SECONDS,
    formatMoney,
    formatShortMultiplier,
    getState: () => currentPipelineState,
    getStatus: () => STATUS_BY_STATE[currentPipelineState] || 'IDLE',
    getPlayerLane: () => playerLane,
    getSlotState: () => ({ ...slotState, history: [...slotState.history] }),
    getCurrentMultiplier: () => currentMultiplier,
    getTotalRunWin: () => computeTotalRunWin(Date.now()),
    getRunBaseBalance: () => runBaseBalance,
    getActiveTrackItems: () => [...activeCoinTokens],
    getActiveCoinTokens: () => [...activeCoinTokens],
    getLatestRadarScan: () => latestRadarScan,
    isMotionPaused: () => !unityWorldMoving,
    computeRailProjection,
    updateRailItems60Fps,
    lockCoinToken,
    syncCoinsWithRadar,
    collectCoinToken,
    renderOverlayCanvas,
    onMultiplierPickedUp,
    triggerInGameCashout,
    startBetRun,
    cashOutRun,
    prepareNextUnityRun,
    tickMultiplier: updateRunTick,
    resetBalanceSilently,
    toggleStreamerModal,
    toggleAutoPlay
  };
})();
