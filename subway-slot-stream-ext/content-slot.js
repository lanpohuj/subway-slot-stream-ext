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

  const SAMPLER_W = 160;
  const SAMPLER_H = 90;
  const MAX_TRACKED_COINS = 2;
  const COIN_LOCK_MIN_MS = 1400;
  const COIN_LOCK_MAX_MS = 2000;
  const GRACE_PERIOD_MS = 350;
  const STATIC_CHECK_AGE_MS = 200;
  const EXIT_SPAWN_MIN_MS = 7000;
  const EXIT_SPAWN_MAX_MS = 10000;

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
  let hasActiveStake = false;
  let pendingRevealOnCenterClear = false;
  let centerWhiteModalActive = false;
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
  let samplerCanvasEl = null;
  let samplerCtx = null;
  let lastLiveSamplerMs = 0;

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
      const w = Number(overlayCanvasEl.width) || Number(window.innerWidth) || 2560;
      const h = Number(overlayCanvasEl.height) || Number(window.innerHeight) || 1440;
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
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !hasActiveStake) {
      return 0;
    }
    const timePart = Number((activeBet * computeTimeMultiplier(nowMs)).toFixed(2));
    return Number((timePart + runLiveCredited).toFixed(2));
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
    const showLiveStake = currentPipelineState === STATES.RUNNING_UNMASKED && hasActiveStake;
    const displayMult = showLiveStake ? currentMultiplier : 1.0;
    const displayPayout = showLiveStake ? computeTotalRunWin() : 0;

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
      if (currentPipelineState === STATES.RUNNING_UNMASKED && hasActiveStake) {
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
    if (!event || event.isTrusted !== true) {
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
      const ctx = sfxContext;
      if (ctx) {
        try {
          if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
          }
        } catch (_) {
          // Ignore resume errors
        }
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
    const sparkCount = 12;
    for (let i = 0; i < sparkCount; i++) {
      const angle = (Math.PI * 2 * i) / sparkCount + (Math.random() - 0.5) * 0.22;
      const speed = 2.4 + Math.random() * 2.8;
      activeCanvasSparks.push({
        x: xPx,
        y: yPx,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.4,
        size: 5 + Math.random() * 4.5,
        rot: (Math.PI * 2 * i) / sparkCount,
        color: i % 3 === 0 ? '#ffffff' : i % 2 === 0 ? colorHex : '#fbbf24',
        bornAtMs: now,
        ttlMs: 480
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
    const cssW = Number(window.innerWidth) || 1280;
    const cssH = Number(window.innerHeight) || 720;
    const dpr = Math.min(2.5, Math.max(1, Number(window.devicePixelRatio) || 1));
    const pixelW = Math.round(cssW * dpr);
    const pixelH = Math.round(cssH * dpr);
    if (overlayCanvasEl.width !== pixelW) overlayCanvasEl.width = pixelW;
    if (overlayCanvasEl.height !== pixelH) overlayCanvasEl.height = pixelH;
    if (overlayCanvasEl.style) {
      overlayCanvasEl.style.width = `${cssW}px`;
      overlayCanvasEl.style.height = `${cssH}px`;
    }
    if (typeof overlayCtx.setTransform === 'function') {
      overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return { ctx: overlayCtx, width: cssW, height: cssH, dpr };
  }

  function ensureSamplerContext() {
    if (samplerCtx) {
      return samplerCtx;
    }
    if (typeof document.createElement !== 'function') {
      return null;
    }
    samplerCanvasEl = document.createElement('canvas');
    samplerCanvasEl.width = SAMPLER_W;
    samplerCanvasEl.height = SAMPLER_H;
    if (typeof samplerCanvasEl.getContext === 'function') {
      samplerCtx = samplerCanvasEl.getContext('2d', { willReadFrequently: true });
    }
    return samplerCtx;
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

  function traceRoundedStarPolygon(ctx, cx, cy, outerRx, innerRx, outerRy = outerRx, innerRy = innerRx, points = 8) {
    ctx.beginPath();
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function') {
      const totalVerts = points * 2;
      for (let i = 0; i < totalVerts; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / points;
        const rx = i % 2 === 0 ? outerRx : innerRx;
        const ry = i % 2 === 0 ? outerRy : innerRy;
        const px = cx + Math.cos(angle) * rx;
        const py = cy + Math.sin(angle) * ry;
        if (i === 0) {
          ctx.moveTo(px, py);
        } else {
          ctx.lineTo(px, py);
        }
      }
      if (typeof ctx.closePath === 'function') {
        ctx.closePath();
      }
    } else if (typeof ctx.ellipse === 'function') {
      ctx.ellipse(cx, cy, Math.max(1, outerRx), Math.max(1, outerRy), 0, 0, Math.PI * 2);
    } else if (typeof ctx.arc === 'function') {
      ctx.arc(cx, cy, Math.max(1, (outerRx + outerRy) * 0.5), 0, Math.PI * 2);
    }
  }

  function drawStarSpark(ctx, cx, cy, outerR, rotRad, fillStyle) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rotRad);
    traceRoundedStarPolygon(ctx, 0, 0, Math.max(2, outerR), Math.max(1, outerR * 0.42), Math.max(2, outerR), Math.max(1, outerR * 0.42), 5);
    ctx.fillStyle = fillStyle;
    if (typeof ctx.fill === 'function') ctx.fill();
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = 1.4;
    if (typeof ctx.stroke === 'function') ctx.stroke();
    ctx.restore();
  }

  function drawRailMultiplier3D(ctx, screenX, screenY, item, nowMs) {
    const baseR = Number(item.renderRadius) || 30;
    const spinPhase =
      typeof item.spinPhase === 'number'
        ? item.spinPhase
        : (nowMs / 1000) * 4.2 + (item.id || 1);
    const flip = Math.max(0.45, Math.abs(Math.cos(spinPhase * 0.7)));
    const depthShiftX = Math.sin(spinPhase) * Math.max(4, baseR * 0.22);
    const bobY = Math.sin(spinPhase * 1.3) * 4;
    const r = Math.max(29, Math.min(46, baseR));
    const rx = r * flip;
    const x = screenX;
    const y = screenY + bobY;
    const val = Number(item.value) || 1.2;

    let palette;
    if (val >= 5.0) {
      palette = {
        haloInner: 'rgba(244, 63, 94, 0.58)',
        haloOuter: 'rgba(244, 63, 94, 0)',
        edge: '#881337',
        rim: '#facc15',
        faceTop: '#fb7185',
        faceMid: '#e11d48',
        faceBot: '#9f1239',
        text: '#fde047'
      };
    } else if (val >= 2.0) {
      palette = {
        haloInner: 'rgba(56, 189, 248, 0.56)',
        haloOuter: 'rgba(56, 189, 248, 0)',
        edge: '#075985',
        rim: '#38bdf8',
        faceTop: '#7dd3fc',
        faceMid: '#0284c7',
        faceBot: '#0369a1',
        text: '#ffffff'
      };
    } else {
      palette = {
        haloInner: 'rgba(250, 204, 21, 0.58)',
        haloOuter: 'rgba(250, 204, 21, 0)',
        edge: '#92400e',
        rim: '#fbbf24',
        faceTop: '#fef9c3',
        faceMid: '#facc15',
        faceBot: '#d97706',
        text: '#ffffff'
      };
    }

    ctx.save();
    ctx.lineJoin = 'round';

    // 1. Contact shadow directly on the rail or train roof below the spinning icon
    drawEllipseSafe(ctx, x, y + r * 1.15 - bobY * 0.35, r * 0.85, Math.max(4, r * 0.28), 'rgba(0, 0, 0, 0.5)');

    // 2. Soft radial booster underglow
    let haloFill = palette.haloInner;
    if (typeof ctx.createRadialGradient === 'function') {
      const haloGrad = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 1.38);
      haloGrad.addColorStop(0, palette.haloInner);
      haloGrad.addColorStop(1, palette.haloOuter);
      haloFill = haloGrad;
    }
    drawCircle(ctx, x, y, r * 1.35, haloFill);

    // 3. 3D beveled coin/shield edge thickness + side extrusion controlled by Math.sin(spinPhase)
    drawEllipseSafe(ctx, x + depthShiftX, y + 7, rx, r, palette.edge, '#091e3a', 3);

    // Reeded coin edge notches along the visible depth side
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function') {
      ctx.beginPath();
      for (let i = -3; i <= 3; i++) {
        const angle = (i * Math.PI) / 9;
        const edgeX = x + Math.cos(angle) * rx * (depthShiftX >= 0 ? 0.94 : -0.94);
        const edgeY = y + Math.sin(angle) * r * 0.88;
        ctx.moveTo(edgeX, edgeY);
        ctx.lineTo(edgeX + depthShiftX * 0.85, edgeY + 6);
      }
      ctx.strokeStyle = '#091e3a';
      ctx.lineWidth = 1.8;
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }

    // 4. Outer metallic 3D coin rim + inner 8-point starburst medallion
    drawEllipseSafe(ctx, x, y, rx, r, palette.rim, '#091e3a', 3);

    let faceFill = palette.faceMid;
    if (typeof ctx.createRadialGradient === 'function') {
      const grad = ctx.createRadialGradient(x - rx * 0.24, y - r * 0.28, r * 0.08, x, y, r);
      grad.addColorStop(0, palette.faceTop);
      grad.addColorStop(0.56, palette.faceMid);
      grad.addColorStop(1, palette.faceBot);
      faceFill = grad;
    } else if (typeof ctx.createLinearGradient === 'function') {
      const grad = ctx.createLinearGradient(x, y - r, x, y + r);
      grad.addColorStop(0, palette.faceTop);
      grad.addColorStop(0.56, palette.faceMid);
      grad.addColorStop(1, palette.faceBot);
      faceFill = grad;
    }
    traceRoundedStarPolygon(ctx, x, y, rx * 0.92, rx * 0.74, r * 0.92, r * 0.74, 8);
    ctx.fillStyle = faceFill;
    if (typeof ctx.fill === 'function') ctx.fill();

    // Crisp white inner rim + outer ink-blue contour
    traceRoundedStarPolygon(ctx, x, y, rx * 0.85, rx * 0.68, r * 0.85, r * 0.68, 8);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    if (typeof ctx.stroke === 'function') ctx.stroke();

    // 5. Dynamic sliding diagonal glossy sheen across rotating surface
    const sheenX = x + Math.sin(spinPhase * 0.8) * rx * 0.26 - rx * 0.14;
    drawEllipseSafe(ctx, sheenX, y - r * 0.30, rx * 0.30, r * 0.15, 'rgba(255, 255, 255, 0.48)');

    // 6. Plump perspective-scaled arcade typography (extrusion stroke FIRST, crisp bright fill SECOND)
    const label = item.label || formatShortMultiplier(val);
    const fontSize = Math.max(22, Math.round(r * 0.78));
    ctx.save();
    ctx.translate(x, y + 1);
    if (typeof ctx.scale === 'function') {
      ctx.scale(Math.max(0.62, flip), 1);
    }
    ctx.font = `900 ${fontSize}px "Titan One", "Lilita One", "Rubik", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = 7.5;
    ctx.strokeText(label, 0, 2);
    ctx.lineWidth = 6;
    ctx.strokeText(label, 0, 0);
    ctx.fillStyle = palette.text;
    ctx.fillText(label, 0, 0);
    ctx.restore();

    ctx.restore();
  }

  function drawFeatheredWing3D(ctx, anchorX, anchorY, dir, wingLen, wingH, flapRad) {
    ctx.save();
    ctx.translate(anchorX, anchorY);
    ctx.rotate(dir * flapRad);
    ctx.beginPath();
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function') {
      ctx.moveTo(0, -wingH * 0.18);
      ctx.lineTo(dir * wingLen, -wingH * 0.84);
      ctx.lineTo(dir * wingLen * 0.78, -wingH * 0.08);
      ctx.lineTo(dir * wingLen * 0.94, wingH * 0.28);
      ctx.lineTo(dir * wingLen * 0.58, wingH * 0.58);
      ctx.lineTo(0, wingH * 0.36);
      if (typeof ctx.closePath === 'function') ctx.closePath();
    } else if (typeof ctx.arc === 'function') {
      ctx.arc(dir * wingLen * 0.45, 0, Math.max(4, wingH * 0.45), 0, Math.PI * 2);
    }
    ctx.fillStyle = '#ffffff';
    if (typeof ctx.fill === 'function') ctx.fill();
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = 2.8;
    if (typeof ctx.stroke === 'function') ctx.stroke();

    // Inner silver-blue wing feather shadow line
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function') {
      ctx.beginPath();
      ctx.moveTo(dir * wingLen * 0.14, 0);
      ctx.lineTo(dir * wingLen * 0.72, -wingH * 0.35);
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 2;
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
    ctx.restore();
  }

  function drawRailMysteryChest3D(ctx, screenX, screenY, item, nowMs) {
    const baseR = Number(item.renderRadius) || 42;
    const spinPhase =
      typeof item.spinPhase === 'number'
        ? item.spinPhase
        : (nowMs / 1000) * 4.2 + (item.id || 1);
    const flip = Math.max(0.68, 0.78 + 0.22 * Math.abs(Math.cos(spinPhase * 0.65)));
    const depthShiftX = Math.sin(spinPhase * 0.85) * Math.max(4, baseR * 0.16);
    const flapRad = Math.sin(spinPhase * 1.5) * 0.16;
    const bobY = Math.sin(spinPhase * 1.3) * 4;
    const r = Math.max(38, Math.min(48, baseR));
    const x = screenX;
    const y = screenY + bobY;

    ctx.save();
    ctx.lineJoin = 'round';

    // Contact shadow right on the rail under Mystery Case
    drawEllipseSafe(ctx, x, y + r * 1.15 - bobY * 0.35, r * 0.92, Math.max(5, r * 0.28), 'rgba(0, 0, 0, 0.5)');

    // Emerald-gold radial portal underglow
    let glowFill = 'rgba(74, 222, 128, 0.44)';
    if (typeof ctx.createRadialGradient === 'function') {
      const grad = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 1.45);
      grad.addColorStop(0, 'rgba(74, 222, 128, 0.50)');
      grad.addColorStop(1, 'rgba(74, 222, 128, 0)');
      glowFill = grad;
    }
    drawCircle(ctx, x, y, r * 1.42, glowFill);

    // Flapping white wings on left & right in authentic Super Sneakers / Mystery Box style
    const boxW = r * 1.84 * flip;
    const boxH = r * 1.28;
    drawFeatheredWing3D(ctx, x - boxW * 0.44, y - boxH * 0.04, -1, r * 0.66, r * 0.70, flapRad);
    drawFeatheredWing3D(ctx, x + boxW * 0.44, y - boxH * 0.04, 1, r * 0.66, r * 0.70, flapRad);

    // 3D emerald-gold Mystery Case body (+7px deep bottom bevel & horizontal turn side)
    const bx = x - boxW / 2;
    const by = y - boxH / 2;
    if (typeof ctx.fillRect === 'function') {
      ctx.fillStyle = '#064e3b';
      ctx.fillRect(bx + depthShiftX, by + 7, boxW, boxH);
      if (typeof ctx.strokeRect === 'function') {
        ctx.strokeStyle = '#091e3a';
        ctx.lineWidth = 3;
        ctx.strokeRect(bx + depthShiftX, by + 7, boxW, boxH);
      }

      let bodyFill = '#16a34a';
      if (typeof ctx.createLinearGradient === 'function') {
        const grad = ctx.createLinearGradient(x, by, x, by + boxH);
        grad.addColorStop(0, '#4ade80');
        grad.addColorStop(0.55, '#16a34a');
        grad.addColorStop(1, '#14532d');
        bodyFill = grad;
      }
      ctx.fillStyle = bodyFill;
      ctx.fillRect(bx, by, boxW, boxH);

      // Golden chest trim band + inner white gloss border + dark #091e3a contour
      ctx.fillStyle = '#facc15';
      ctx.fillRect(bx + 2, by + 2, boxW - 4, Math.max(7, boxH * 0.2));
      if (typeof ctx.strokeRect === 'function') {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(bx + 2.5, by + 2.5, boxW - 5, boxH - 5);
        ctx.strokeStyle = '#091e3a';
        ctx.lineWidth = 3;
        ctx.strokeRect(bx, by, boxW, boxH);
      }
    } else {
      drawEllipseSafe(ctx, x, y, boxW * 0.5, boxH * 0.5, '#16a34a', '#091e3a', 3);
    }

    // Golden 3-point royal crown on top of chest
    ctx.beginPath();
    if (typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function') {
      const crownBaseY = by + 2;
      const cw = boxW * 0.48;
      const ch = r * 0.38;
      ctx.moveTo(x - cw * 0.5, crownBaseY);
      ctx.lineTo(x - cw * 0.58, crownBaseY - ch * 0.86);
      ctx.lineTo(x - cw * 0.22, crownBaseY - ch * 0.42);
      ctx.lineTo(x, crownBaseY - ch);
      ctx.lineTo(x + cw * 0.22, crownBaseY - ch * 0.42);
      ctx.lineTo(x + cw * 0.58, crownBaseY - ch * 0.86);
      ctx.lineTo(x + cw * 0.5, crownBaseY);
      if (typeof ctx.closePath === 'function') ctx.closePath();
    } else if (typeof ctx.arc === 'function') {
      ctx.arc(x, by - r * 0.14, r * 0.22, 0, Math.PI * 2);
    }
    ctx.fillStyle = '#fde047';
    if (typeof ctx.fill === 'function') ctx.fill();
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = 2.8;
    if (typeof ctx.stroke === 'function') ctx.stroke();

    // Sliding diagonal glass sheen
    const sheenX = x + Math.sin(spinPhase * 0.7) * boxW * 0.18 - boxW * 0.14;
    drawEllipseSafe(ctx, sheenX, by + boxH * 0.26, boxW * 0.24, boxH * 0.12, 'rgba(255, 255, 255, 0.38)');

    // Crisp 3D "ЗАБРАТЬ" plate lettering
    const fontSize = Math.max(15, Math.min(20, Math.round(r * 0.45)));
    ctx.font = `900 ${fontSize}px "Titan One", "Lilita One", "Rubik", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#091e3a';
    ctx.lineWidth = 6.5;
    ctx.strokeText('ЗАБРАТЬ', x, y + 4);
    ctx.fillStyle = '#ffffff';
    ctx.fillText('ЗАБРАТЬ', x, y + 4);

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

    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving || centerWhiteModalActive) {
      return false;
    }

    if (hasActiveStake) {
      for (const item of activeCoinTokens) {
        if (item.resolved) continue;
        const screenX = typeof item.x === 'number' ? item.x : (Number(item.xNorm) || 0.5) * width;
        const screenY = typeof item.y === 'number' ? item.y : (Number(item.yNorm) || 0.5) * height;
        if (item.kind === 'cashout' || item.kind === 'exit') {
          drawRailMysteryChest3D(ctx, screenX, screenY, item, nowMs);
        } else {
          drawRailMultiplier3D(ctx, screenX, screenY, item, nowMs);
        }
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
      drawStarSpark(ctx, px, py, sp.size * (1 - t * 0.45), (sp.rot || 0) + age * 0.014, sp.color);
      ctx.restore();
      aliveSparks.push(sp);
    }
    activeCanvasSparks = aliveSparks;
    return true;
  }

  function rollLockedCoinSpec(nowMs = Date.now()) {
    if (nextExitSpawnAtMs > 0 && nowMs >= nextExitSpawnAtMs) {
      exitSpawnToggle = !exitSpawnToggle;
      nextExitSpawnAtMs = nowMs + EXIT_SPAWN_MIN_MS + Math.floor(Math.random() * (EXIT_SPAWN_MAX_MS - EXIT_SPAWN_MIN_MS + 1));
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

    const screenW = Number(window.innerWidth) || 1280;
    const screenH = Number(window.innerHeight) || 720;
    const xNorm =
      typeof options.xNorm === 'number'
        ? options.xNorm
        : typeof cluster.xNorm === 'number'
          ? cluster.xNorm
          : 0.5 + ((typeof options.lane === 'number' ? options.lane : typeof cluster.lane === 'number' ? cluster.lane : 1) - 1) * 0.14;
    const yNorm =
      typeof options.yNorm === 'number'
        ? options.yNorm
        : typeof cluster.yNorm === 'number'
          ? cluster.yNorm
          : 0.42;
    const lane =
      typeof options.lane === 'number'
        ? options.lane
        : typeof cluster.lane === 'number'
          ? cluster.lane
          : xNorm < 0.43
            ? 0
            : xNorm > 0.57
              ? 2
              : 1;
    const x = Number((xNorm * screenW).toFixed(2));
    const y = Number((yNorm * screenH).toFixed(2));
    const gridX = typeof cluster.gridX === 'number' ? cluster.gridX : xNorm * SAMPLER_W;
    const gridY = typeof cluster.gridY === 'number' ? cluster.gridY : yNorm * SAMPLER_H;
    const rawCoinRadius =
      typeof options.coinRadius === 'number'
        ? options.coinRadius
        : typeof cluster.coinRadius === 'number'
          ? cluster.coinRadius
          : 18;
    const baseRenderRadius = Math.max(29, Math.min(46, rawCoinRadius * 1.65));
    const renderRadius =
      spec.kind === 'cashout' || spec.kind === 'exit'
        ? Number(Math.max(38, Math.min(48, baseRenderRadius * 1.12)).toFixed(1))
        : Number(baseRenderRadius.toFixed(1));

    const initVy = Number(
      Math.max(screenH * 0.16, screenH * (0.16 + Math.max(0, yNorm - 0.35) * 0.72)).toFixed(2)
    );
    const initVx = Number(((xNorm - 0.5) * 0.45 * initVy).toFixed(2));
    const id = nextCoinTokenId++;

    const token = {
      id,
      kind: spec.kind,
      value: spec.value,
      tier: spec.tier,
      label: spec.label,
      lane,
      x,
      y,
      vx: initVx,
      vy: initVy,
      spawnX: x,
      spawnY: y,
      prevMatchX: x,
      prevMatchY: y,
      prevMatchMs: nowMs,
      lastTickMs: nowMs,
      gridX,
      gridY,
      xNorm: Number(xNorm.toFixed(4)),
      yNorm: Number(yNorm.toFixed(4)),
      coinRadius: rawCoinRadius,
      renderRadius,
      diameterPx: Number((renderRadius * 2).toFixed(1)),
      spinPhase: Number((((nowMs / 1000) * 4.2 + id * 0.9) % (Math.PI * 200)).toFixed(4)),
      coasting: false,
      staticDetached: false,
      spawnedAtMs: nowMs,
      lastMatchedMs: nowMs,
      missingSinceMs: 0,
      resolved: false,
      collected: false,
      missed: false
    };

    activeCoinTokens.push(token);
    return token;
  }

  /**
   * Immediately credit profit on pickup (`+0.78 €` / `+3.12 €`, profit-only popup)
   * and update Balance + Live Payout synchronously on the exact same millisecond.
   */
  function onMultiplierPickedUp(item, nowMs = Date.now()) {
    if (!hasActiveStake || currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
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
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !hasActiveStake) {
      return false;
    }
    return cashOutRun();
  }

  function collectCoinToken(token, nowMs = Date.now()) {
    if (!token || token.resolved || !hasActiveStake) {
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

  function extractCoinBlobs160x90(rgbaData, w = SAMPLER_W, h = SAMPLER_H) {
    if (!rgbaData || rgbaData.length < w * h * 4) {
      return [];
    }
    const total = w * h;
    const goldMask = new Uint8Array(total);
    const visited = new Uint8Array(total);
    const xStart = Math.max(0, Math.floor(w * 0.30));
    const xEnd = Math.min(w - 1, Math.floor(w * 0.70));
    const yStart = Math.max(0, Math.floor(h * 0.32));
    const yEnd = Math.min(h - 1, Math.floor(h * 0.78));

    for (let y = yStart; y <= yEnd; y++) {
      for (let x = xStart; x <= xEnd; x++) {
        const pIdx = y * w + x;
        const idx = pIdx * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        if (r >= 230 && g >= 165 && g <= 228 && b <= 55 && r - b >= 180) {
          goldMask[pIdx] = 1;
        }
      }
    }

    const cssW = Number(window.innerWidth) || 1280;
    const cssH = Number(window.innerHeight) || 720;
    const maxBox = w === SAMPLER_W ? 9 : Math.max(6, Math.round((9 * w) / SAMPLER_W));
    const blobs = [];
    const queue = [];
    const dirs = [
      [-1, -1], [0, -1], [1, -1],
      [-1, 0],           [1, 0],
      [-1, 1],  [0, 1],  [1, 1]
    ];

    for (let y = yStart; y <= yEnd; y++) {
      for (let x = xStart; x <= xEnd; x++) {
        const startIdx = y * w + x;
        if (!goldMask[startIdx] || visited[startIdx]) continue;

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
          const cy = Math.floor(cur / w);
          const cx = cur - cy * w;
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

        const bboxW = maxX - minX + 1;
        const bboxH = maxY - minY + 1;
        if (count < 3 || bboxW < 2 || bboxW > maxBox || bboxH < 2 || bboxH > maxBox) {
          continue;
        }

        const meanX = sumX / count + 0.5;
        const meanY = sumY / count + 0.5;
        const xNorm = meanX / w;
        const yNorm = meanY / h;
        const gridX = xNorm * SAMPLER_W;
        const gridY = yNorm * SAMPLER_H;
        const lane = xNorm < 0.43 ? 0 : xNorm > 0.57 ? 2 : 1;
        const coinRadius = Number(Math.max((bboxW * (cssW / w)) / 2, (bboxH * (cssH / h)) / 2).toFixed(1));
        const renderRadius = Number(Math.max(29, Math.min(46, coinRadius * 1.65)).toFixed(1));

        blobs.push({
          gridX: Number(gridX.toFixed(2)),
          gridY: Number(gridY.toFixed(2)),
          xNorm: Number(xNorm.toFixed(4)),
          yNorm: Number(yNorm.toFixed(4)),
          bboxW,
          bboxH,
          count,
          lane,
          coinRadius,
          renderRadius,
          diameterPx: Number((renderRadius * 2).toFixed(1))
        });
      }
    }

    blobs.sort((a, b) => a.yNorm - b.yNorm);
    return blobs;
  }

  function updateTrackedCoinsFromBlobs(blobs, nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving || !hasActiveStake || centerWhiteModalActive) {
      activeCoinTokens = [];
      return [];
    }

    const screenW = Number(window.innerWidth) || 1280;
    const screenH = Number(window.innerHeight) || 720;
    const list = Array.isArray(blobs) ? blobs : [];
    const normalized = list.map((b) => {
      const xNorm = typeof b.xNorm === 'number' ? b.xNorm : 0.5;
      const yNorm = typeof b.yNorm === 'number' ? b.yNorm : 0.45;
      const gridX = typeof b.gridX === 'number' ? b.gridX : xNorm * SAMPLER_W;
      const gridY = typeof b.gridY === 'number' ? b.gridY : yNorm * SAMPLER_H;
      const coinRadius = typeof b.coinRadius === 'number' ? b.coinRadius : Math.max(12, Math.min(26, ((b.diameterPx || 32) / 2)));
      const renderRadius = typeof b.renderRadius === 'number' ? b.renderRadius : Math.max(29, Math.min(46, coinRadius * 1.65));
      return {
        ...b,
        gridX,
        gridY,
        xNorm,
        yNorm,
        lane: typeof b.lane === 'number' ? b.lane : xNorm < 0.43 ? 0 : xNorm > 0.57 ? 2 : 1,
        coinRadius,
        renderRadius
      };
    });

    const used = new Set();
    const survivors = [];

    for (const token of activeCoinTokens) {
      if (token.resolved) continue;

      const dt = token.lastTickMs > 0 && nowMs > token.lastTickMs ? Math.min(0.1, (nowMs - token.lastTickMs) / 1000) : 0;
      token.lastTickMs = nowMs;
      token.spinPhase = (token.spinPhase || 0) + dt * 4.2;

      const curX = typeof token.x === 'number' ? token.x : token.xNorm * screenW;
      const curY = typeof token.y === 'number' ? token.y : token.yNorm * screenH;
      const vx = typeof token.vx === 'number' ? token.vx : 0;
      const vy = typeof token.vy === 'number' ? token.vy : screenH * 0.25;
      const predX = curX + vx * dt;
      const predY = curY + vy * dt;
      const predGridX = (predX / screenW) * SAMPLER_W;
      const predGridY = (predY / screenH) * SAMPLER_H;

      // Narrow forward search cone strictly ahead (dy from -2 to +18 from predicted position; never jump back to previous coin)
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < normalized.length; i++) {
        if (used.has(i)) continue;
        const b = normalized[i];
        const dx = Math.abs(b.gridX - predGridX);
        const dyFromPred = b.gridY - predGridY;
        const dyFromCur = b.gridY - token.gridY;
        if (dx <= 10 && dyFromPred >= -2 && dyFromPred <= 18 && dyFromCur >= -2) {
          const score = Math.hypot(dx, dyFromPred);
          if (score < bestDist) {
            bestDist = score;
            bestIdx = i;
          }
        }
      }

      if (bestIdx !== -1) {
        used.add(bestIdx);
        const b = normalized[bestIdx];
        const targetX = b.xNorm * screenW;
        const targetY = b.yNorm * screenH;
        const rawBaseR = Math.max(29, Math.min(46, b.renderRadius));
        const targetRadius =
          token.kind === 'cashout' || token.kind === 'exit'
            ? Number(Math.max(38, Math.min(48, rawBaseR * 1.12)).toFixed(1))
            : Number(rawBaseR.toFixed(1));

        // Measure actual velocity & guard against stationary yellow walls/roof signs after 200ms
        const ageMs = nowMs - (token.spawnedAtMs || nowMs);
        const mDt = token.prevMatchMs > 0 && nowMs > token.prevMatchMs ? Math.min(0.25, (nowMs - token.prevMatchMs) / 1000) : 0;
        if (mDt > 0) {
          const instVx = (targetX - (typeof token.prevMatchX === 'number' ? token.prevMatchX : curX)) / mDt;
          const instVy = (targetY - (typeof token.prevMatchY === 'number' ? token.prevMatchY : curY)) / mDt;
          token.vx = Number(Math.max(-220, Math.min(220, vx * 0.6 + instVx * 0.4)).toFixed(2));
          const safeDownVy = Math.max(screenH * 0.12, Math.min(screenH * 0.85, instVy));
          token.vy = Number((vy * 0.55 + safeDownVy * 0.45).toFixed(2));
          token.prevMatchX = targetX;
          token.prevMatchY = targetY;
          token.prevMatchMs = nowMs;
        }

        const totalDownwardPx = targetY - (typeof token.spawnY === 'number' ? token.spawnY : curY);
        if (ageMs >= STATIC_CHECK_AGE_MS && totalDownwardPx < screenH * 0.025) {
          token.resolved = true;
          token.staticDetached = true;
          continue;
        }

        // Smooth Exponential Moving Average (EMA) locking
        token.x = Number((curX + (targetX - curX) * 0.25).toFixed(2));
        token.y = Number((curY + (targetY - curY) * 0.25).toFixed(2));
        token.renderRadius = Number(((token.renderRadius || rawBaseR) + (targetRadius - (token.renderRadius || rawBaseR)) * 0.20).toFixed(2));
        token.xNorm = Number((token.x / screenW).toFixed(4));
        token.yNorm = Number((token.y / screenH).toFixed(4));
        token.gridX = Number((token.xNorm * SAMPLER_W).toFixed(2));
        token.gridY = Number((token.yNorm * SAMPLER_H).toFixed(2));
        token.lane = token.xNorm < 0.43 ? 0 : token.xNorm > 0.57 ? 2 : 1;
        token.coinRadius = b.coinRadius;
        token.diameterPx = Number((token.renderRadius * 2).toFixed(1));
        token.lastMatchedMs = nowMs;
        token.missingSinceMs = 0;
        token.coasting = false;
        survivors.push(token);
      } else {
        // Velocity Coasting + Grace Period 350ms (NEVER vanish mid-screen on edge-on coins or 1-3 occluded frames!)
        if (!token.missingSinceMs) {
          token.missingSinceMs = nowMs;
        }
        const missingDurationMs = nowMs - token.missingSinceMs;
        token.coasting = true;
        token.x = Number((curX + vx * dt).toFixed(2));
        token.y = Number((curY + vy * dt).toFixed(2));
        const maxR = token.kind === 'cashout' || token.kind === 'exit' ? 48 : 46;
        token.renderRadius = Number(Math.min(maxR, (token.renderRadius || 30) * (1 + 0.65 * dt)).toFixed(2));
        token.xNorm = Number((token.x / screenW).toFixed(4));
        token.yNorm = Number((token.y / screenH).toFixed(4));
        token.gridX = Number((token.xNorm * SAMPLER_W).toFixed(2));
        token.gridY = Number((token.yNorm * SAMPLER_H).toFixed(2));
        token.lane = token.xNorm < 0.43 ? 0 : token.xNorm > 0.57 ? 2 : 1;
        token.diameterPx = Number((token.renderRadius * 2).toFixed(1));

        // Only collect or exit near/past bottom pickup zone at Jake's feet (y > 76%)
        if (token.yNorm > 0.76) {
          if (token.lane === playerLane) {
            token.resolved = true;
            token.collected = true;
            if (token.kind === 'cashout' || token.kind === 'exit') {
              activeCoinTokens = [];
              triggerInGameCashout();
              return [];
            }
            onMultiplierPickedUp(token, nowMs);
            continue;
          }
          if (token.yNorm > 0.88 || missingDurationMs >= GRACE_PERIOD_MS) {
            token.resolved = true;
            token.missed = true;
            continue;
          }
          survivors.push(token);
          continue;
        }

        // Hold & keep coasting visibly mid-screen throughout 350ms Grace Period
        if (missingDurationMs >= GRACE_PERIOD_MS) {
          token.resolved = true;
          token.missed = true;
          continue;
        }
        survivors.push(token);
      }
    }

    activeCoinTokens = survivors;

    // Spawn new objects strictly inside center track rails (x: 34%..66%, y: 35%..55%)
    const dueForExit = nextExitSpawnAtMs > 0 && nowMs >= nextExitSpawnAtMs;
    if (activeCoinTokens.length < MAX_TRACKED_COINS && (activeCoinTokens.length === 0 || dueForExit || nowMs >= nextCoinLockAtMs)) {
      let candidate = null;
      const inZone = normalized.filter((b, i) => {
        if (used.has(i)) return false;
        if (b.xNorm < 0.34 || b.xNorm > 0.66 || b.yNorm < 0.35 || b.yNorm > 0.55) return false;
        return activeCoinTokens.every(
          (ex) => Math.hypot(b.gridX - ex.gridX, b.gridY - ex.gridY) >= 12
        );
      });
      if (inZone.length > 0) {
        if (dueForExit) {
          inZone.sort((a, b) => Math.abs(a.lane - playerLane) - Math.abs(b.lane - playerLane));
        }
        candidate = inZone[0];
      }
      if (candidate) {
        lockCoinToken(candidate, {}, nowMs);
        nextCoinLockAtMs = nowMs + COIN_LOCK_MIN_MS + Math.floor(Math.random() * (COIN_LOCK_MAX_MS - COIN_LOCK_MIN_MS + 1));
      }
    }

    return activeCoinTokens;
  }

  function processCoinFrame160x90(rgbaData, nowMs = Date.now(), w = SAMPLER_W, h = SAMPLER_H) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return [];
    }
    const blobs = extractCoinBlobs160x90(rgbaData, w, h);
    updateTrackedCoinsFromBlobs(blobs, nowMs);
    renderOverlayCanvas(nowMs);
    return blobs;
  }

  function sampleUnityCoins60Fps(nowMs = Date.now()) {
    const unityCanvas = document.querySelector('#canvas, #unity-canvas, canvas:not(#ss-ingame-2d-overlay)');
    const ctx = ensureSamplerContext();
    if (!unityCanvas || !ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') {
      return false;
    }
    if (Number(unityCanvas.width) === 0 || Number(unityCanvas.height) === 0) {
      return false;
    }
    try {
      ctx.drawImage(unityCanvas, 0, 0, SAMPLER_W, SAMPLER_H);
      const img = ctx.getImageData(0, 0, SAMPLER_W, SAMPLER_H);
      if (!img || !img.data || img.data.length < SAMPLER_W * SAMPLER_H * 4) {
        return false;
      }
      lastLiveSamplerMs = nowMs;
      processCoinFrame160x90(img.data, nowMs, SAMPLER_W, SAMPLER_H);
      return true;
    } catch (_) {
      return false;
    }
  }

  function syncCoinsWithRadar(coinClusters, nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return;
    }
    if (lastLiveSamplerMs > 0 && nowMs - lastLiveSamplerMs <= 100) {
      return;
    }
    updateTrackedCoinsFromBlobs(Array.isArray(coinClusters) ? coinClusters : [], nowMs);
    renderOverlayCanvas(nowMs);
  }

  function checkExplicitAutoCashout(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving || !hasActiveStake) {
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
    if (hasActiveStake) {
      currentMultiplier = computeCurrentMultiplier(nowMs);
    } else {
      currentMultiplier = 1.0;
    }
    const sampledLive = sampleUnityCoins60Fps(nowMs);
    if (!sampledLive) {
      renderOverlayCanvas(nowMs);
    }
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
        if (!hasActiveStake) {
          startBetRun();
        }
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
        if (currentPipelineState === STATES.RUNNING_UNMASKED && hasActiveStake) {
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
    hasActiveStake = true;
    pendingRevealOnCenterClear = false;
    centerWhiteModalActive = false;
    setBetArmedAttr(true);
    playerLane = 1;
    latestRadarScan = null;
    unityWorldMoving = true;
    pausedStartedAtMs = 0;
    pausedTotalMs = 0;
    runStartMs = Date.now();
    lastRailTickMs = runStartMs;
    lastLiveSamplerMs = 0;
    runBonusMultiplier = 0;
    runLiveCredited = 0;
    currentMultiplier = 1.0;
    nextCoinLockAtMs = runStartMs + 250;
    nextExitSpawnAtMs = runStartMs + EXIT_SPAWN_MIN_MS + Math.floor(Math.random() * (EXIT_SPAWN_MAX_MS - EXIT_SPAWN_MIN_MS + 1));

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
   * - If already RUNNING_UNMASKED without an active stake (post-cashout in-run re-bet),
   *   arms a new round seamlessly at 0ms without closing the game!
   * - Otherwise enters STARTING_RUN (masked) until page-hook confirms Unity movement + clear center.
   */
  function startBetRun() {
    const desiredBet = Number(slotState.bet) || 0;
    if (slotState.balance <= 0 || desiredBet <= 0) {
      return false;
    }

    if (currentPipelineState === STATES.RUNNING_UNMASKED) {
      if (hasActiveStake) {
        return false;
      }
      const nowMs = Date.now();
      activeBet = Math.min(slotState.balance, desiredBet);
      slotState.balance = Number((slotState.balance - activeBet).toFixed(2));
      runBaseBalance = slotState.balance;
      displayedBalance = slotState.balance;
      hasActiveStake = true;
      setBetArmedAttr(true);
      runStartMs = nowMs;
      pausedStartedAtMs = 0;
      pausedTotalMs = 0;
      runBonusMultiplier = 0;
      runLiveCredited = 0;
      currentMultiplier = 1.0;
      activeCoinTokens = [];
      lastLiveSamplerMs = 0;
      nextCoinLockAtMs = nowMs + 250;
      nextExitSpawnAtMs = nowMs + EXIT_SPAWN_MIN_MS + Math.floor(Math.random() * (EXIT_SPAWN_MAX_MS - EXIT_SPAWN_MIN_MS + 1));
      persistState();
      setMaskState({ masked: false, runActive: true, status: 'RUNNING' });
      setDisplaySafe(overlayCanvasEl, 'block');
      renderAllUI();
      return true;
    }

    if (currentPipelineState === STATES.STARTING_RUN) {
      return false;
    }

    activeBet = Math.min(slotState.balance, desiredBet);
    slotState.balance = Number((slotState.balance - activeBet).toFixed(2));
    runBaseBalance = slotState.balance;
    displayedBalance = slotState.balance;
    hasActiveStake = true;
    pendingRevealOnCenterClear = false;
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
    if (!hasActiveStake && typeof explicitPayoutOverride !== 'number') {
      return false;
    }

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

    pushHistoryMultiplier(lockedMult);

    // Seamless in-run cashout: credit balance, flash top celebratory banner & keep Jake running!
    if (currentPipelineState === STATES.RUNNING_UNMASKED) {
      const screenW = Number(window.innerWidth) || 1280;
      const screenH = Number(window.innerHeight) || 720;
      spawnSparkBurst();
      spawnCanvasSparks(screenW * 0.5, screenH * 0.68, '#4ade80');
      spawnPopupText(`ВЫИГРЫШ ЗАБРАН: +${formatMoney(totalWin)}!`, 'ss-cashout-banner', 1600);
      playCoinChime();

      activeCoinTokens = [];
      runStartMs = nowMs;
      pausedTotalMs = 0;
      pausedStartedAtMs = 0;
      runBonusMultiplier = 0;
      runLiveCredited = 0;
      currentMultiplier = 1.0;
      lastLiveSamplerMs = 0;
      nextExitSpawnAtMs = nowMs + EXIT_SPAWN_MIN_MS + Math.floor(Math.random() * (EXIT_SPAWN_MAX_MS - EXIT_SPAWN_MIN_MS + 1));

      if (slotState.autoPlayEnabled && slotState.balance > 0 && Number(slotState.bet) > 0) {
        activeBet = Math.min(slotState.balance, Number(slotState.bet) || 0);
        slotState.balance = Number((slotState.balance - activeBet).toFixed(2));
        runBaseBalance = slotState.balance;
        displayedBalance = slotState.balance;
        hasActiveStake = activeBet > 0;
        setBetArmedAttr(hasActiveStake);
        nextCoinLockAtMs = nowMs + 350;
      } else {
        hasActiveStake = false;
        activeBet = 0;
        setBetArmedAttr(false);
      }

      persistState();
      currentPipelineState = STATES.RUNNING_UNMASKED;
      setMaskState({ masked: false, runActive: true, status: 'RUNNING' });
      setDisplaySafe(overlayCanvasEl, 'block');
      renderAllUI();
      renderOverlayCanvas(nowMs);
      return true;
    }

    clearStartFallbackTimer();
    clearBotTimers();
    clearOverlayAndCoins();
    stopMultiplierLoop();

    hasActiveStake = false;
    currentPipelineState = STATES.CASHED_OUT_MASKED;
    setBetArmedAttr(false);
    setMaskState({ masked: true, runActive: false, status: 'WIN' });

    renderCurtain({
      mode: 'win',
      badge: 'ВЫИГРЫШ',
      title: `ВЫИГРЫШ ЗАБРАН: +${formatMoney(totalWin)}!`,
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

      if (!isTyping && hasActiveStake && (keyLower === 'enter' || code === 'Enter' || code === 'KeyE' || keyLower === 'e' || keyLower === 'у')) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        cashOutRun();
      } else if (!isTyping && !hasActiveStake && (code === 'Space' || event.key === ' ' || keyLower === 'enter' || code === 'Enter')) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        startBetRun();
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
   * Only allow REAL_INGAME_COIN_PICKUP to collect a tracked object once it has physically
   * reached Jake's pickup zone (yNorm >= 0.68 && yNorm <= 0.86) on Jake's active lane.
   */
  function handleRealCoinPickup(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving || !hasActiveStake) {
      return false;
    }

    const matchingIdx = activeCoinTokens.findIndex(
      (item) => !item.resolved && item.yNorm >= 0.68 && item.yNorm <= 0.86 && item.lane === playerLane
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
          token.lastTickMs += pauseDelta;
          token.prevMatchMs += pauseDelta;
          token.spawnedAtMs += pauseDelta;
          if (token.missingSinceMs > 0) {
            token.missingSinceMs += pauseDelta;
          }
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

    if (type === 'UNITY_CENTER_WHITE_MODAL') {
      centerWhiteModalActive = true;
      if (currentPipelineState === STATES.STARTING_RUN) {
        pendingRevealOnCenterClear = true;
        setMaskState({ masked: true, runActive: false, status: 'STARTING' });
      } else if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
        setMaskState({ masked: true, runActive: false, status: STATUS_BY_STATE[currentPipelineState] || 'IDLE' });
      }
      return;
    }

    if (type === 'UNITY_CENTER_CLEAR') {
      centerWhiteModalActive = false;
      if (pendingRevealOnCenterClear && currentPipelineState === STATES.STARTING_RUN && backgroundSceneRunning) {
        pendingRevealOnCenterClear = false;
        backgroundSceneRunning = false;
        clearStartFallbackTimer();
        enterRunningUnmasked();
      }
      return;
    }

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
        if (data.centerClear === false || centerWhiteModalActive) {
          pendingRevealOnCenterClear = true;
          backgroundSceneRunning = true;
          setMaskState({ masked: true, runActive: false, status: 'STARTING' });
          return;
        }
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
      pendingRevealOnCenterClear = false;
      clearStartFallbackTimer();
      clearOverlayAndCoins();
      stopMultiplierLoop();
      slotState.lastCrashTs = ts || Date.now();

      if (data.reason === 'center_white_modal') {
        centerWhiteModalActive = true;
      }

      if (currentPipelineState === STATES.STARTING_RUN) {
        setMaskState({ masked: true, runActive: false, status: 'STARTING' });
        postToMain('WAITING_FOR_UNITY_START');
        return;
      }

      const crashedWithStake = currentPipelineState === STATES.RUNNING_UNMASKED && hasActiveStake;
      hasActiveStake = false;
      setBetArmedAttr(false);

      if (currentPipelineState === STATES.RUNNING_UNMASKED && !crashedWithStake) {
        clearBotTimers();
        currentMultiplier = 1.0;
        currentPipelineState = STATES.IDLE_MASKED;
        setMaskState({ masked: true, runActive: false, status: 'IDLE' });
        renderCurtain({
          mode: 'idle',
          badge: 'ГОТОВ К ЗАБЕГУ',
          title: 'ЗАБЕГ ЗАВЕРШЁН — ГОТОВ К НОВОЙ СТАВКЕ',
          payout: '',
          mult: '',
          subtitle: 'Нажмите SPACE или «СДЕЛАТЬ СТАВКУ» для нового старта',
          buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
          buttonDisabled: false
        });
        renderAllUI();
        postToMain('MUTE_UNITY_AUDIO');
        prepareNextUnityRun();
        if (slotState.autoPlayEnabled) {
          scheduleAutoPlayRestart(1200);
        }
        return;
      }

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
    SAMPLER_W,
    SAMPLER_H,
    GRACE_PERIOD_MS,
    formatMoney,
    formatShortMultiplier,
    getState: () => currentPipelineState,
    getStatus: () => STATUS_BY_STATE[currentPipelineState] || 'IDLE',
    hasActiveStake: () => hasActiveStake,
    getPlayerLane: () => playerLane,
    getSlotState: () => ({ ...slotState, history: [...slotState.history] }),
    getCurrentMultiplier: () => currentMultiplier,
    getTotalRunWin: () => computeTotalRunWin(Date.now()),
    getRunBaseBalance: () => runBaseBalance,
    getActiveTrackItems: () => [...activeCoinTokens],
    getActiveCoinTokens: () => [...activeCoinTokens],
    getTrackedCoins: () => [...activeCoinTokens],
    getLatestRadarScan: () => latestRadarScan,
    isMotionPaused: () => !unityWorldMoving,
    extractCoinBlobs160x90,
    updateTrackedCoinsFromBlobs,
    processCoinFrame160x90,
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
