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

  const TRACK_TRAVEL_MS = 1250;
  const LANE_GEOMETRY = [
    { startLeft: 44.5, endLeft: 31.0 },
    { startLeft: 50.0, endLeft: 50.0 },
    { startLeft: 55.5, endLeft: 69.0 }
  ];

  const MULTIPLIER_POOL = [
    { value: 1.20, tier: 'common', weight: 28 },
    { value: 1.25, tier: 'common', weight: 24 },
    { value: 1.50, tier: 'common', weight: 18 },
    { value: 2.00, tier: 'rare', weight: 14 },
    { value: 3.00, tier: 'rare', weight: 10 },
    { value: 5.00, tier: 'jackpot', weight: 6 }
  ];

  const STATES = {
    IDLE_MASKED: 'IDLE_MASKED',
    STARTING_RUN: 'STARTING_RUN',
    RUNNING_UNMASKED: 'RUNNING_UNMASKED',
    CASHED_OUT_MASKED: 'CASHED_OUT_MASKED',
    CRASHED_MASKED: 'CRASHED_MASKED'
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
  let playerLane = 1;
  let runStartMs = 0;
  let runBonusMultiplier = 0;
  let runLiveCredited = 0;
  let currentMultiplier = 1.0;

  let activeTrackItems = [];
  let nextTrackItemId = 1;
  let trackSpawnTimer = null;
  let nextExitSpawnAtMs = 0;
  let exitSpawnToggle = false;

  let prepTimers = [];
  let startFallbackTimer = null;
  let loopHandle = null;
  let loopUsesRaf = false;
  let botOpeningTimer = null;
  let botRestartTimer = null;
  let botManeuverTimer = null;
  let botStepCounter = 0;
  let lastPredictiveSteerMs = 0;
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

  let trackItemsLayerEl = null;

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

  function setMaskState({ masked, runActive }) {
    const root = document.documentElement;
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
    if (botRestartTimer !== null) {
      clearTimeout(botRestartTimer);
      botRestartTimer = null;
    }
    if (botManeuverTimer !== null) {
      clearTimeout(botManeuverTimer);
      botManeuverTimer = null;
    }
  }

  function clearTrackSpawner() {
    if (trackSpawnTimer !== null) {
      clearTimeout(trackSpawnTimer);
      trackSpawnTimer = null;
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

  function clearTrackItems() {
    clearTrackSpawner();
    for (const item of activeTrackItems) {
      removeElementSafe(item.el);
    }
    activeTrackItems = [];
    if (trackItemsLayerEl) {
      if (typeof trackItemsLayerEl.innerHTML === 'string') {
        trackItemsLayerEl.innerHTML = '';
      } else {
        trackItemsLayerEl.textContent = '';
      }
      if (Array.isArray(trackItemsLayerEl.children)) {
        trackItemsLayerEl.children.length = 0;
      }
      setDisplaySafe(trackItemsLayerEl, 'none');
    }
  }

  function persistState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return;
    }
    chrome.storage.local.set({
      [STORAGE_KEY]: {
        ...slotState,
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
    const timeGrowth = (0.14 * elapsedSec + 0.045 * elapsedSec * elapsedSec) * riskCfg.timeRate * slotState.speedScale;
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

  function playCoinChime() {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioCtor !== 'function') {
      return;
    }
    try {
      if (!sfxContext) {
        sfxContext = new AudioCtor();
      }
      if (typeof sfxContext.createOscillator !== 'function' || typeof sfxContext.createGain !== 'function') {
        return;
      }
      if (sfxContext.state === 'suspended' && typeof sfxContext.resume === 'function') {
        Promise.resolve(sfxContext.resume()).catch(() => {});
      }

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

  function spawnPopupText(text, className = 'ss-money-popup', durationMs = 860) {
    if (!popupLayerEl || typeof document.createElement !== 'function') {
      return;
    }
    const popup = document.createElement('div');
    popup.className = className;
    popup.textContent = text;
    popupLayerEl.appendChild(popup);

    setTimeout(() => {
      removeElementSafe(popup);
    }, durationMs);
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

  function rollMultiplierSpec() {
    const totalWeight = MULTIPLIER_POOL.reduce((acc, entry) => acc + entry.weight, 0);
    let r = Math.random() * totalWeight;
    for (const entry of MULTIPLIER_POOL) {
      r -= entry.weight;
      if (r <= 0) {
        return { value: entry.value, tier: entry.tier };
      }
    }
    return { value: 1.25, tier: 'common' };
  }

  /**
   * Build volumetric Subway Surfers style 3D SVG sprite (Star / Spray Can / Mystery Chest).
   */
  function buildSybo3DSpriteSvg(kind, tier) {
    if (typeof document.createElementNS !== 'function') {
      return null;
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    setAttrSafe(svg, 'viewBox', '0 0 120 110');
    svg.setAttribute('class', 'ss-sprite-svg');

    if (kind === 'cashout' || kind === 'exit') {
      const boxFill = kind === 'cashout' ? '#f59e0b' : '#10b981';
      const lidFill = kind === 'cashout' ? '#fde047' : '#6ee7b7';
      const body = document.createElementNS(ns, 'rect');
      body.setAttribute('x', '16');
      body.setAttribute('y', '42');
      body.setAttribute('width', '88');
      body.setAttribute('height', '54');
      body.setAttribute('rx', '12');
      body.setAttribute('fill', boxFill);
      body.setAttribute('stroke', '#090d16');
      body.setAttribute('stroke-width', '6');

      const lid = document.createElementNS(ns, 'polygon');
      lid.setAttribute('points', '10,42 26,18 94,18 110,42');
      lid.setAttribute('fill', lidFill);
      lid.setAttribute('stroke', '#090d16');
      lid.setAttribute('stroke-width', '6');
      lid.setAttribute('stroke-linejoin', 'round');

      const clasp = document.createElementNS(ns, 'rect');
      clasp.setAttribute('x', '50');
      clasp.setAttribute('y', '36');
      clasp.setAttribute('width', '20');
      clasp.setAttribute('height', '22');
      clasp.setAttribute('rx', '4');
      clasp.setAttribute('fill', '#ffffff');
      clasp.setAttribute('stroke', '#090d16');
      clasp.setAttribute('stroke-width', '5');

      svg.appendChild(body);
      svg.appendChild(lid);
      svg.appendChild(clasp);
      return svg;
    }

    if (tier === 'rare') {
      // 3D Graffiti Spray Can
      const body = document.createElementNS(ns, 'rect');
      body.setAttribute('x', '34');
      body.setAttribute('y', '30');
      body.setAttribute('width', '52');
      body.setAttribute('height', '68');
      body.setAttribute('rx', '12');
      body.setAttribute('fill', '#3b82f6');
      body.setAttribute('stroke', '#090d16');
      body.setAttribute('stroke-width', '6');

      const shoulder = document.createElementNS(ns, 'polygon');
      shoulder.setAttribute('points', '36,30 48,14 72,14 84,30');
      shoulder.setAttribute('fill', '#e2e8f0');
      shoulder.setAttribute('stroke', '#090d16');
      shoulder.setAttribute('stroke-width', '5');

      const nozzle = document.createElementNS(ns, 'rect');
      nozzle.setAttribute('x', '52');
      nozzle.setAttribute('y', '4');
      nozzle.setAttribute('width', '16');
      nozzle.setAttribute('height', '12');
      nozzle.setAttribute('rx', '3');
      nozzle.setAttribute('fill', '#67e8f9');
      nozzle.setAttribute('stroke', '#090d16');
      nozzle.setAttribute('stroke-width', '4');

      svg.appendChild(body);
      svg.appendChild(shoulder);
      svg.appendChild(nozzle);
      return svg;
    }

    // 3D Volumetric Star (Gold for common, Ruby for jackpot)
    const starOuter = document.createElementNS(ns, 'polygon');
    starOuter.setAttribute('points', '60,6 75,38 110,43 85,68 91,103 60,86 29,103 35,68 10,43 45,38');
    starOuter.setAttribute('fill', tier === 'jackpot' ? '#ef4444' : '#fbbf24');
    starOuter.setAttribute('stroke', '#090d16');
    starOuter.setAttribute('stroke-width', '6');
    starOuter.setAttribute('stroke-linejoin', 'round');

    const starHighlight = document.createElementNS(ns, 'polygon');
    starHighlight.setAttribute('points', '60,16 70,40 94,44 76,62 80,86 60,75 40,86 44,62 26,44 50,40');
    starHighlight.setAttribute('fill', tier === 'jackpot' ? '#fca5a5' : '#fef08a');
    starHighlight.setAttribute('opacity', '0.7');

    svg.appendChild(starOuter);
    svg.appendChild(starHighlight);
    return svg;
  }

  /**
   * Spawn a fixed-lane 3D rail item (x1.20..x5.00 or 💰 ЗАБРАТЬ! / 🚪 ВЫЙТИ! Mystery Box).
   */
  function spawnTrackItem(options = {}) {
    if (!trackItemsLayerEl || typeof document.createElement !== 'function') {
      return null;
    }
    const nowMs = Date.now();
    const hasUpperCoin =
      latestRadarScan && typeof latestRadarScan.upperCoinLane === 'number' && latestRadarScan.upperCoinLane >= 0;

    // Fix lane at spawn time; never jump lanes mid-flight
    const lane =
      typeof options.lane === 'number' && options.lane >= 0 && options.lane <= 2
        ? options.lane
        : hasUpperCoin
          ? latestRadarScan.upperCoinLane
          : Math.floor(Math.random() * 3);

    const anchorXPercent =
      hasUpperCoin && latestRadarScan.upperCoinLane === lane ? latestRadarScan.upperCoinXPercent : null;

    let kind = options.kind;
    if (!kind) {
      if (nextExitSpawnAtMs > 0 && nowMs >= nextExitSpawnAtMs) {
        exitSpawnToggle = !exitSpawnToggle;
        kind = exitSpawnToggle ? 'cashout' : 'exit';
        nextExitSpawnAtMs = nowMs + 8000 + Math.floor(Math.random() * 2001);
      } else {
        kind = 'multiplier';
      }
    }

    let value = 0;
    let tier = kind;
    if (kind === 'multiplier') {
      if (typeof options.value === 'number') {
        value = options.value;
        tier = value >= 5 ? 'jackpot' : value >= 2 ? 'rare' : 'common';
      } else {
        const rolled = rollMultiplierSpec();
        value = rolled.value;
        tier = rolled.tier;
      }
    }

    const itemEl = document.createElement('div');
    itemEl.className = `ss-track-item ss-item-${tier}`;
    setAttrSafe(itemEl, 'data-lane', lane);
    setAttrSafe(itemEl, 'data-kind', kind);

    const spriteWrapEl = document.createElement('div');
    spriteWrapEl.className = 'ss-sprite-wrap';

    const svgSprite = buildSybo3DSpriteSvg(kind, tier);
    if (svgSprite) {
      spriteWrapEl.appendChild(svgSprite);
    }

    let labelEl = null;
    if (kind === 'cashout' || kind === 'exit') {
      const playBtnEl = document.createElement('div');
      playBtnEl.className = 'ss-pickup-play-btn';
      playBtnEl.textContent = kind === 'cashout' ? '💰 ЗАБРАТЬ!' : '🚪 ВЫЙТИ!';
      spriteWrapEl.appendChild(playBtnEl);
      labelEl = playBtnEl;
    } else {
      labelEl = document.createElement('span');
      labelEl.className = 'ss-track-token-label';
      labelEl.textContent = `x${value.toFixed(2)}`;
      spriteWrapEl.appendChild(labelEl);
    }

    const shadowEl = document.createElement('div');
    shadowEl.className = 'ss-track-shadow';

    itemEl.appendChild(spriteWrapEl);
    itemEl.appendChild(shadowEl);

    if (kind === 'cashout' || kind === 'exit') {
      itemEl.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        triggerInGameCashout();
      });
    }

    const laneGeo = LANE_GEOMETRY[lane];
    const initialLeft = anchorXPercent !== null ? anchorXPercent : laneGeo.startLeft;
    if (itemEl.style) {
      itemEl.style.top = '38%';
      itemEl.style.left = `${initialLeft}%`;
      itemEl.style.transform = 'translate(-50%, -50%) scale(0.28)';
    }

    trackItemsLayerEl.appendChild(itemEl);

    const itemObj = {
      id: nextTrackItemId++,
      kind,
      lane,
      value,
      tier,
      anchorXPercent,
      spawnedAtMs: typeof options.spawnedAtMs === 'number' ? options.spawnedAtMs : nowMs,
      progress: 0,
      prevProgress: 0,
      topPercent: 38,
      leftPercent: initialLeft,
      scale: 0.28,
      resolved: false,
      collected: false,
      missed: false,
      el: itemEl,
      labelEl
    };
    activeTrackItems.push(itemObj);
    return itemObj;
  }

  function scheduleNextTrackSpawn() {
    clearTrackSpawner();
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
    const delay = 1600 + Math.floor(Math.random() * 601);
    trackSpawnTimer = setTimeout(() => {
      if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
        return;
      }
      spawnTrackItem();
      scheduleNextTrackSpawn();
    }, delay);
  }

  /**
   * Immediately credit multiplier reward to live balance during the run (NO run interruption!).
   */
  function onMultiplierPickedUp(item, nowMs = Date.now()) {
    const prevBalance = slotState.balance;
    const reward = Number((activeBet * item.value).toFixed(2));

    slotState.balance = Number((slotState.balance + reward).toFixed(2));
    runLiveCredited = Number((runLiveCredited + reward).toFixed(2));
    runBonusMultiplier = Number((runBonusMultiplier + item.value).toFixed(2));
    currentMultiplier = computeCurrentMultiplier(nowMs);
    persistState();

    triggerBalanceFlashAndCountUp(prevBalance, slotState.balance);
    spawnSparkBurst();
    spawnPopupText(`+${formatMoney(reward)} (x${item.value.toFixed(2)})`, 'ss-money-popup', 920);
    playCoinChime();
  }

  function triggerInGameCashout() {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return false;
    }
    const totalWin = computeTotalRunWin(Date.now());
    spawnSparkBurst();
    spawnPopupText(`ВЫХОД УСПЕШЕН! +${formatMoney(totalWin)}`, 'ss-cashout-banner', 1100);
    playCoinChime();
    return cashOutRun();
  }

  /**
   * 60 FPS motion-locked rail interpolation with smooth lerp (no horizontal snapping).
   */
  function updateTrackItems(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED || !unityWorldMoving) {
      return;
    }

    const survivors = [];
    for (const item of activeTrackItems) {
      const progress = Math.max(0, (nowMs - item.spawnedAtMs) / TRACK_TRAVEL_MS);
      const laneGeo = LANE_GEOMETRY[item.lane] || LANE_GEOMETRY[1];
      const topPercent = 38 + (77 - 38) * progress;
      const baseLeft = laneGeo.startLeft + (laneGeo.endLeft - laneGeo.startLeft) * progress;

      let targetLeft = baseLeft;
      if (latestRadarScan && latestRadarScan.coinLane === item.lane && latestRadarScan.coinXPercent > 0) {
        targetLeft = baseLeft * 0.55 + latestRadarScan.coinXPercent * 0.45;
      } else if (item.anchorXPercent !== null) {
        targetLeft = item.anchorXPercent + (laneGeo.endLeft - item.anchorXPercent) * progress;
      }

      // Smooth lerp eliminates any sudden horizontal jumps
      const leftPercent = Number((item.leftPercent + (targetLeft - item.leftPercent) * 0.22).toFixed(2));
      const scale = 0.28 + (1.12 - 0.28) * progress;

      item.prevProgress = item.progress;
      item.progress = progress;
      item.topPercent = topPercent;
      item.leftPercent = leftPercent;
      item.scale = scale;

      if (item.el && item.el.style) {
        item.el.style.top = `${topPercent.toFixed(2)}%`;
        item.el.style.left = `${leftPercent.toFixed(2)}%`;
        item.el.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(3)})`;
      }

      // Predictive bot steering ~500ms before arrival
      if (
        slotState.autoPlayEnabled &&
        !item.resolved &&
        progress >= 0.56 &&
        progress < 0.85 &&
        item.lane !== playerLane &&
        nowMs - lastPredictiveSteerMs >= 140
      ) {
        lastPredictiveSteerMs = nowMs;
        const stepCmd = item.lane < playerLane ? BOT_KEY_MAP.left : BOT_KEY_MAP.right;
        switchLane(stepCmd.laneDelta);
        postToMain('TRIGGER_UNITY_KEY', {
          key: stepCmd.key,
          code: stepCmd.code,
          keyCode: stepCmd.keyCode
        });
      }

      const inPickupZone =
        (progress >= 0.85 && progress <= 1.15) ||
        (item.prevProgress < 0.85 && progress >= 0.85 && progress <= 1.25);

      if (!item.resolved && inPickupZone && playerLane === item.lane) {
        item.resolved = true;
        item.collected = true;
        removeElementSafe(item.el);

        if (item.kind === 'cashout' || item.kind === 'exit') {
          triggerInGameCashout();
          return;
        }

        onMultiplierPickedUp(item, nowMs);
        continue;
      }

      if (!item.resolved && progress > 1.15) {
        item.resolved = true;
        item.missed = true;
      }

      if (progress > 1.38) {
        removeElementSafe(item.el);
        continue;
      }

      survivors.push(item);
    }

    activeTrackItems = survivors;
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
    updateTrackItems(nowMs);
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
    currentMultiplier = computeCurrentMultiplier(nowMs);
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
   * Smart survival + multiplier-seeking Auto-Play Bot:
   * - 800ms after RUN_STARTED: clears guaranteed opening barrier via ArrowUp / side lane dodge.
   * - Every 420-580ms: alternates lane alignment onto target multiplier with preventive jumps/rolls.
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
      const openingCmd = playerLane === 1 ? BOT_KEY_MAP.up : BOT_KEY_MAP.right;
      postToMain('TRIGGER_UNITY_KEY', {
        key: openingCmd.key,
        code: openingCmd.code,
        keyCode: openingCmd.keyCode
      });
    }, 800);

    const scheduleNextManeuver = () => {
      if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED) {
        botManeuverTimer = null;
        return;
      }
      const delay = 420 + Math.floor(Math.random() * 161);
      botManeuverTimer = setTimeout(() => {
        if (!slotState.autoPlayEnabled || currentPipelineState !== STATES.RUNNING_UNMASKED) {
          botManeuverTimer = null;
          return;
        }

        botStepCounter += 1;
        const targetItem = activeTrackItems.find((item) => !item.resolved && item.progress < 0.92);
        let chosen;

        if (targetItem && targetItem.lane < playerLane) {
          chosen = BOT_KEY_MAP.left;
        } else if (targetItem && targetItem.lane > playerLane) {
          chosen = BOT_KEY_MAP.right;
        } else if (botStepCounter % 3 === 0) {
          chosen = BOT_KEY_MAP.down;
        } else if (botStepCounter % 2 === 0) {
          chosen = BOT_KEY_MAP.up;
        } else {
          chosen = playerLane < 2 ? BOT_KEY_MAP.right : BOT_KEY_MAP.left;
        }

        if (chosen.laneDelta !== 0) {
          switchLane(chosen.laneDelta);
        }
        postToMain('TRIGGER_UNITY_KEY', {
          key: chosen.key,
          code: chosen.code,
          keyCode: chosen.keyCode
        });

        if (currentPipelineState === STATES.RUNNING_UNMASKED) {
          scheduleNextManeuver();
        }
      }, delay);
    };

    scheduleNextManeuver();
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

    if (!trackItemsLayerEl && !document.getElementById('ss-track-items-layer')) {
      trackItemsLayerEl = document.createElement('div');
      trackItemsLayerEl.id = 'ss-track-items-layer';
      setDisplaySafe(trackItemsLayerEl, 'none');
      mountParent.appendChild(trackItemsLayerEl);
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
          topMaskBarEl,
          rightStatsShieldEl,
          trackItemsLayerEl,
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
    postToMain('START_MENU_AUTOCLICK');
  }

  function enterRunningUnmasked() {
    clearStartFallbackTimer();
    clearPrepTimers();
    clearTrackItems();
    postToMain('STOP_MENU_AUTOCLICK');

    currentPipelineState = STATES.RUNNING_UNMASKED;
    setBetArmedAttr(true);
    playerLane = 1;
    latestRadarScan = null;
    unityWorldMoving = true;
    pausedStartedAtMs = 0;
    pausedTotalMs = 0;
    runStartMs = Date.now();
    runBonusMultiplier = 0;
    runLiveCredited = 0;
    currentMultiplier = 1.0;
    nextExitSpawnAtMs = runStartMs + 8000 + Math.floor(Math.random() * 2001);

    setMaskState({ masked: false, runActive: true });
    setDisplaySafe(trackItemsLayerEl, 'block');
    renderAllUI();
    startMultiplierLoop();
    scheduleNextTrackSpawn();

    if (slotState.autoPlayEnabled) {
      startBotPlayLoop();
    }
  }

  /**
   * Seamless bet start: zero intermediate "ЗАПУСК ЗАБЕГА..." screen.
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
    displayedBalance = slotState.balance;
    persistState();

    clearPrepTimers();
    clearStartFallbackTimer();
    clearBotTimers();
    clearTrackItems();
    stopMultiplierLoop();

    setBetArmedAttr(true);
    currentMultiplier = 1.0;
    runBonusMultiplier = 0;
    runLiveCredited = 0;

    // Immediately lift curtain seamlessly without any flashing intermediate modal
    setMaskState({ masked: false, runActive: true });
    postToMain('UNMUTE_UNITY_AUDIO');

    const unityAlreadyRunning =
      backgroundSceneRunning || (typeof window.__subwaySlotIsRunning === 'function' && window.__subwaySlotIsRunning());

    if (unityAlreadyRunning) {
      backgroundSceneRunning = false;
      postToMain('HIDE_FREEZE_BACKDROP');
      enterRunningUnmasked();
      return true;
    }

    currentPipelineState = STATES.STARTING_RUN;
    renderAllUI();
    postToMain('SHOW_FREEZE_BACKDROP');
    postToMain('WAITING_FOR_UNITY_START');

    startFallbackTimer = setTimeout(() => {
      if (currentPipelineState === STATES.STARTING_RUN) {
        enterRunningUnmasked();
      }
    }, 250);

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
    clearTrackItems();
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

    // Avoid double-counting rewards already added live to balance on pickup
    const remainingToCredit = isExplicitOverride
      ? totalWin
      : Math.max(0, Number((totalWin - runLiveCredited).toFixed(2)));

    const prevBal = slotState.balance;
    slotState.balance = Number((slotState.balance + remainingToCredit).toFixed(2));
    displayedBalance = slotState.balance;
    if (remainingToCredit > 0) {
      triggerBalanceFlashAndCountUp(prevBal, slotState.balance);
    }
    pushHistoryMultiplier(lockedMult);

    currentPipelineState = STATES.CASHED_OUT_MASKED;
    setBetArmedAttr(false);
    setMaskState({ masked: true, runActive: false });
    postToMain('SHOW_FREEZE_BACKDROP');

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
   * Handle real Unity coin pickup detected via AudioBufferSourceNode.prototype.start.
   */
  function handleRealCoinPickup(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return false;
    }

    const matchingIdx = activeTrackItems.findIndex(
      (item) => !item.resolved && item.kind === 'multiplier' && item.lane === playerLane && item.progress >= 0.4
    );

    if (matchingIdx !== -1) {
      const matched = activeTrackItems[matchingIdx];
      matched.resolved = true;
      matched.collected = true;
      removeElementSafe(matched.el);
      activeTrackItems.splice(matchingIdx, 1);
      onMultiplierPickedUp(matched, nowMs);
      renderWalletAndLiveMetrics();
      renderBottomDeck();
      return true;
    }

    const rolled = rollMultiplierSpec();
    onMultiplierPickedUp({ value: rolled.value }, nowMs);
    renderWalletAndLiveMetrics();
    renderBottomDeck();
    return true;
  }

  /**
   * 48x48 Radar Auto-Bot Reaction:
   * Immediately escapes oncoming trains/barriers onto open/gold-coin lanes,
   * jumps over low barriers, or rolls under high signs.
   */
  function handleRadarForBot(scan, nowMs = Date.now()) {
    latestRadarScan = scan;
    if (!unityWorldMoving && scan && scan.motionActive) {
      unityWorldMoving = true;
      if (pausedStartedAtMs > 0) {
        const pauseDelta = Math.max(0, nowMs - pausedStartedAtMs);
        pausedTotalMs += pauseDelta;
        for (const item of activeTrackItems) {
          item.spawnedAtMs += pauseDelta;
        }
        pausedStartedAtMs = 0;
      }
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        setDisplaySafe(trackItemsLayerEl, 'block');
      }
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
    }
    setDisplaySafe(trackItemsLayerEl, 'none');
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
        postToMain('START_MENU_AUTOCLICK');
      }
      return;
    }

    if (type === 'UNITY_CENTER_CLEAR') {
      postToMain('HIDE_FREEZE_BACKDROP');
      if (currentPipelineState === STATES.STARTING_RUN) {
        backgroundSceneRunning = false;
        enterRunningUnmasked();
      }
      return;
    }

    if (type === 'RUN_STARTED') {
      slotState.lastRunTs = ts || Date.now();
      persistState();
      const awaitingClear = Boolean(data.awaitingClearCenter);
      if (!awaitingClear) {
        postToMain('HIDE_FREEZE_BACKDROP');
      }
      if (currentPipelineState === STATES.STARTING_RUN) {
        clearStartFallbackTimer();
        if (!awaitingClear) {
          backgroundSceneRunning = false;
          enterRunningUnmasked();
        }
      } else if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
        backgroundSceneRunning = true;
        setBetArmedAttr(false);
        setMaskState({ masked: true, runActive: false });
        postToMain('MUTE_UNITY_AUDIO');
      }
      return;
    }

    if (type === 'RUN_CRASHED') {
      backgroundSceneRunning = false;
      clearStartFallbackTimer();
      clearTrackItems();
      stopMultiplierLoop();
      setBetArmedAttr(false);
      setMaskState({ masked: true, runActive: false });
      postToMain('SHOW_FREEZE_BACKDROP');
      slotState.lastCrashTs = ts || Date.now();

      if (currentPipelineState === STATES.CASHED_OUT_MASKED || currentPipelineState === STATES.IDLE_MASKED) {
        persistState();
        prepareNextUnityRun();
        return;
      }

      if (currentPipelineState === STATES.CRASHED_MASKED) {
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
      pushHistoryMultiplier(crashedMult);

      currentPipelineState = STATES.CRASHED_MASKED;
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

  setBetArmedAttr(false);
  setMaskState({ masked: true, runActive: false });
  ensureOverlayElements();
  attachBodyObserverIfNeeded();
  initStorageState();

  globalThis.__subwaySlotTriggerUnitySpace = () => {
    postToMain('TRIGGER_UNITY_SPACE');
  };

  globalThis.__subwaySlotController = {
    STATES,
    RISK_CONFIG,
    TRACK_TRAVEL_MS,
    LANE_GEOMETRY,
    formatMoney,
    getState: () => currentPipelineState,
    getPlayerLane: () => playerLane,
    getSlotState: () => ({ ...slotState, history: [...slotState.history] }),
    getCurrentMultiplier: () => currentMultiplier,
    getTotalRunWin: () => computeTotalRunWin(Date.now()),
    getActiveTrackItems: () => [...activeTrackItems],
    getLatestRadarScan: () => latestRadarScan,
    isMotionPaused: () => !unityWorldMoving,
    spawnTrackItem,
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
