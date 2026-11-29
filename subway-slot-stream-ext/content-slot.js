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

  const STATES = {
    IDLE_MASKED: 'IDLE_MASKED',
    STARTING_RUN: 'STARTING_RUN',
    RUNNING_UNMASKED: 'RUNNING_UNMASKED',
    CASHED_OUT_MASKED: 'CASHED_OUT_MASKED',
    CRASHED_MASKED: 'CRASHED_MASKED'
  };

  const RISK_CONFIG = {
    x1: { label: 'x1 СТАНДАРТ', maneuverBonus: 0.08, timeRate: 1.0 },
    x2: { label: 'x2 ТУРБО', maneuverBonus: 0.15, timeRate: 1.45 },
    x5: { label: 'x5 ХАРДКОР', maneuverBonus: 0.28, timeRate: 2.1 }
  };

  const MANEUVER_CODES = new Set([
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'KeyA',
    'KeyD',
    'KeyW',
    'KeyS'
  ]);

  const MANEUVER_KEYS = new Set([
    'arrowleft',
    'arrowright',
    'arrowup',
    'arrowdown',
    'a',
    'd',
    'w',
    's',
    'ф',
    'в',
    'ц',
    'ы'
  ]);

  const DEFAULT_STATE = {
    balance: DEFAULT_BALANCE,
    currency: '€',
    bet: 50,
    risk: 'x1',
    autoCashoutEnabled: false,
    autoCashoutMult: 2.5,
    speedScale: 1.0,
    history: [...DEFAULT_HISTORY],
    lastRunTs: 0,
    lastCrashTs: 0
  };

  let slotState = { ...DEFAULT_STATE, history: [...DEFAULT_HISTORY] };
  let currentPipelineState = STATES.IDLE_MASKED;
  let activeBet = 0;
  let runStartMs = 0;
  let runBonusMultiplier = 0;
  let currentMultiplier = 1.0;

  let prepTimers = [];
  let startFallbackTimer = null;
  let loopHandle = null;
  let loopUsesRaf = false;
  let sfxContext = null;

  // DOM references
  let topMaskBarEl = null;
  let historyRibbonEl = null;
  let liveMultiplierEl = null;
  let livePayoutEl = null;
  let balanceValueEl = null;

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
  let mainActionBtnEl = null;
  let mainActionTitleEl = null;
  let mainActionSubEl = null;

  let popupLayerEl = null;
  let streamerModalEl = null;
  let modalBalanceInputEl = null;
  let modalSpeedInputEl = null;
  let modalCurrencyButtons = {};

  /**
   * Format numeric money with space thousands separator and 2 decimal places: e.g. "1 200.00 €".
   */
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

  /**
   * Synchronously toggle root mask/run classes.
   */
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

  /**
   * Post command from ISOLATED world UI to MAIN world page-hook.js.
   */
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

  /**
   * Persist current slotState into chrome.storage.local.
   */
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

  /**
   * Hydrate persisted state from chrome.storage.local on load.
   */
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
        speedScale:
          Number.isFinite(Number(saved.speedScale)) && Number(saved.speedScale) > 0
            ? Number(saved.speedScale)
            : 1.0,
        history: Array.isArray(saved.history) && saved.history.length > 0 ? saved.history.slice(0, 8) : [...DEFAULT_HISTORY]
      };

      renderAllUI();
    });
  }

  /**
   * Record a finished round multiplier into the 8-capsule history ribbon.
   */
  function pushHistoryMultiplier(mult) {
    const val = Number(Number(mult).toFixed(2));
    slotState.history = [val, ...slotState.history].slice(0, 8);
    persistState();
    renderHistoryRibbon();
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

  function renderWalletAndLiveMetrics() {
    if (balanceValueEl) {
      balanceValueEl.textContent = `БАЛАНС: ${formatMoney(slotState.balance)}`;
    }
    const displayMult = currentPipelineState === STATES.RUNNING_UNMASKED ? currentMultiplier : 1.0;
    const displayPayout =
      currentPipelineState === STATES.RUNNING_UNMASKED ? activeBet * currentMultiplier : 0;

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

    if (mainActionBtnEl && mainActionTitleEl && mainActionSubEl) {
      if (currentPipelineState === STATES.RUNNING_UNMASKED) {
        const liveWin = activeBet * currentMultiplier;
        mainActionBtnEl.className = 'is-cashout';
        mainActionBtnEl.disabled = false;
        mainActionTitleEl.textContent = `ЗАБРАТЬ ${formatMoney(liveWin)}`;
        mainActionSubEl.textContent = `${formatMultiplier(currentMultiplier)} • ENTER / E`;
      } else if (currentPipelineState === STATES.STARTING_RUN) {
        mainActionBtnEl.className = '';
        mainActionBtnEl.disabled = true;
        mainActionTitleEl.textContent = 'ЗАПУСК ЗАБЕГА...';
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
    renderWalletAndLiveMetrics();
    renderBottomDeck();
  }

  /**
   * Synthesize a crisp casino coin/register chime via Web Audio API.
   */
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
      // Ignore audio synthesis issues in restricted environments
    }
  }

  /**
   * Spawn a floating 3D money popup over the center of the game viewport.
   */
  function spawnMoneyPopup(deltaMoney) {
    if (!popupLayerEl || typeof document.createElement !== 'function') {
      return;
    }
    const popup = document.createElement('div');
    popup.className = 'ss-money-popup';
    popup.textContent = `+${formatMoney(deltaMoney)}`;
    if (popup.style) {
      const jitter = Math.round((Math.random() - 0.5) * 14);
      popup.style.left = `${50 + jitter}%`;
    }
    popupLayerEl.appendChild(popup);

    setTimeout(() => {
      if (popup.parentNode && typeof popup.parentNode.removeChild === 'function') {
        popup.parentNode.removeChild(popup);
      } else if (typeof popup.remove === 'function') {
        popup.remove();
      }
    }, 860);
  }

  /**
   * Compute live multiplier from elapsed time + maneuver bonus.
   */
  function computeCurrentMultiplier(nowMs = Date.now()) {
    const elapsedSec = Math.max(0, nowMs - runStartMs) / 1000;
    const riskCfg = RISK_CONFIG[slotState.risk] || RISK_CONFIG.x1;
    const timeGrowth = (0.14 * elapsedSec + 0.045 * elapsedSec * elapsedSec) * riskCfg.timeRate * slotState.speedScale;
    return Number((1 + timeGrowth + runBonusMultiplier).toFixed(2));
  }

  function checkAutoCashout() {
    if (
      currentPipelineState === STATES.RUNNING_UNMASKED &&
      slotState.autoCashoutEnabled &&
      currentMultiplier >= slotState.autoCashoutMult
    ) {
      cashOutRun();
      return true;
    }
    return false;
  }

  function updateRunTick(nowMs = Date.now()) {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return;
    }
    currentMultiplier = computeCurrentMultiplier(nowMs);
    renderWalletAndLiveMetrics();
    renderBottomDeck();
    checkAutoCashout();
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

  /**
   * Handle player maneuver (WASD / Arrow keys) during active run:
   * boosts multiplier according to volatility and spawns 3D money popup + coin chime.
   */
  function handlePlayerManeuver() {
    if (currentPipelineState !== STATES.RUNNING_UNMASKED) {
      return false;
    }
    const riskCfg = RISK_CONFIG[slotState.risk] || RISK_CONFIG.x1;
    runBonusMultiplier = Number((runBonusMultiplier + riskCfg.maneuverBonus).toFixed(4));
    const deltaMoney = activeBet * riskCfg.maneuverBonus;

    currentMultiplier = computeCurrentMultiplier(Date.now());
    renderWalletAndLiveMetrics();
    renderBottomDeck();
    spawnMoneyPopup(deltaMoney);
    playCoinChime();
    checkAutoCashout();
    return true;
  }

  /**
   * Adjust bet amount from quick-bet controls or input.
   */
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
    persistState();
    renderWalletAndLiveMetrics();
    renderBottomDeck();
  }

  /**
   * Mount #ss-top-mask-bar, #ss-popup-layer, #ss-casino-curtain,
   * #ss-bottom-bet-deck, and hidden #ss-streamer-modal.
   */
  function ensureOverlayElements() {
    const mountParent = document.body || document.documentElement;
    if (!mountParent || typeof document.createElement !== 'function') {
      return;
    }

    if (!topMaskBarEl && !document.getElementById('ss-top-mask-bar')) {
      topMaskBarEl = document.createElement('div');
      topMaskBarEl.id = 'ss-top-mask-bar';

      // Left: Provider + Provably Fair + 8-capsule history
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

      // Center: Live Multiplier + Live Win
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

      // Right: Casino Wallet
      const rightCol = document.createElement('div');
      rightCol.className = 'ss-top-right';

      const walletCard = document.createElement('div');
      walletCard.id = 'ss-wallet-card';
      const coinIcon = document.createElement('span');
      coinIcon.className = 'ss-wallet-icon';
      coinIcon.textContent = '◈';
      balanceValueEl = document.createElement('span');
      balanceValueEl.id = 'ss-balance-value';
      balanceValueEl.textContent = `БАЛАНС: ${formatMoney(slotState.balance)}`;
      walletCard.appendChild(coinIcon);
      walletCard.appendChild(balanceValueEl);

      rightCol.appendChild(walletCard);

      topMaskBarEl.appendChild(leftCol);
      topMaskBarEl.appendChild(centerCol);
      topMaskBarEl.appendChild(rightCol);
      mountParent.appendChild(topMaskBarEl);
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

      // Group 1: Bet amount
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

      // Group 2: Risk / Volatility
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

      // Group 3: Auto-Cashout
      const autoGroup = document.createElement('div');
      autoGroup.className = 'ss-deck-group';
      const autoLabel = document.createElement('span');
      autoLabel.className = 'ss-deck-label';
      autoLabel.textContent = 'АВТО-ВЫВОД';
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

      autoRow.appendChild(autoCashoutToggleEl);
      autoRow.appendChild(autoCashoutInputEl);
      autoGroup.appendChild(autoLabel);
      autoGroup.appendChild(autoRow);

      // Group 4: Primary Action Button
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

      // Currency selector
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

      // Custom balance input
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

      // Speed scale input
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
        for (const el of [topMaskBarEl, popupLayerEl, curtainEl, bottomDeckEl, streamerModalEl]) {
          if (el && el.parentNode !== document.body) {
            document.body.appendChild(el);
          }
        }
      },
      { once: true }
    );
  }

  /**
   * Under #ss-casino-curtain, automatically advance Unity post-crash screens
   * ("Save me!", "New High Score! Press Space to continue") to the Score/PLAY screen.
   */
  function prepareNextUnityRun() {
    clearPrepTimers();

    const t1 = setTimeout(() => {
      postToMain('TRIGGER_UNITY_SPACE');
    }, 900);

    const t2 = setTimeout(() => {
      postToMain('TRIGGER_UNITY_SPACE');
    }, 1800);

    prepTimers.push(t1, t2);
  }

  /**
   * Enter active run state, lift curtain, and begin 60 FPS multiplier growth.
   */
  function enterRunningUnmasked() {
    clearStartFallbackTimer();
    clearPrepTimers();
    currentPipelineState = STATES.RUNNING_UNMASKED;
    runStartMs = Date.now();
    runBonusMultiplier = 0;
    currentMultiplier = 1.0;

    setMaskState({ masked: false, runActive: true });
    renderAllUI();
    startMultiplierLoop();
  }

  /**
   * Deduct stake, unmute Unity audio, trigger Space + PLAY, and wait for RUN_STARTED
   * (or 250ms fallback) before revealing the run.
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
    persistState();

    clearPrepTimers();
    clearStartFallbackTimer();
    stopMultiplierLoop();

    currentPipelineState = STATES.STARTING_RUN;
    currentMultiplier = 1.0;
    runBonusMultiplier = 0;

    setMaskState({ masked: true, runActive: false });
    renderCurtain({
      mode: 'idle',
      badge: 'ЗАПУСК ЗАБЕГА',
      title: 'ЗАПУСК ЗАБЕГА...',
      payout: '',
      mult: '',
      subtitle: 'Синхронизация со стартом игры',
      buttonText: 'ЗАПУСК...',
      buttonDisabled: true
    });
    renderAllUI();

    postToMain('UNMUTE_UNITY_AUDIO');
    postToMain('TRIGGER_UNITY_SPACE');

    startFallbackTimer = setTimeout(() => {
      if (currentPipelineState === STATES.STARTING_RUN) {
        enterRunningUnmasked();
      }
    }, 250);

    return true;
  }

  /**
   * Cash out active run: lock multiplier, credit balance, mute Unity audio,
   * and display golden WIN curtain in 0ms.
   */
  function cashOutRun(explicitPayoutOverride) {
    if (
      currentPipelineState !== STATES.RUNNING_UNMASKED &&
      currentPipelineState !== STATES.STARTING_RUN
    ) {
      return false;
    }

    clearStartFallbackTimer();
    stopMultiplierLoop();

    if (currentPipelineState === STATES.RUNNING_UNMASKED && typeof explicitPayoutOverride !== 'number') {
      currentMultiplier = computeCurrentMultiplier(Date.now());
    }

    const lockedMult = currentMultiplier;
    const isExplicitOverride = typeof explicitPayoutOverride === 'number';
    const payout = isExplicitOverride
      ? Number(explicitPayoutOverride)
      : Number((activeBet * lockedMult).toFixed(2));

    slotState.balance = Number((slotState.balance + payout).toFixed(2));
    pushHistoryMultiplier(lockedMult);

    currentPipelineState = STATES.CASHED_OUT_MASKED;
    setMaskState({ masked: true, runActive: false });

    renderCurtain({
      mode: 'win',
      badge: 'ВЫИГРЫШ',
      title: isExplicitOverride ? `ВЫИГРЫШ ЗАБРАН! +${payout} €` : 'ВЫИГРЫШ ЗАЧИСЛЕН!',
      payout: `+ ${formatMoney(payout)}`,
      mult: formatMultiplier(lockedMult),
      subtitle: 'Средства мгновенно зачислены на баланс',
      buttonText: 'НОВАЯ СТАВКА (SPACE)',
      buttonDisabled: false
    });
    renderAllUI();

    postToMain('MUTE_UNITY_AUDIO');
    return true;
  }

  /**
   * Handle keyboard shortcuts (Alt+R, Alt+B, Esc, WASD/Arrows, Space/Enter/E).
   */
  function handleGlobalKeyDown(event) {
    if (!event || event.isTrusted === false) {
      return;
    }

    const keyLower = typeof event.key === 'string' ? event.key.toLowerCase() : '';
    const code = event.code || '';
    const targetTag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : '';
    const isTyping = targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT';

    // Alt + R: silent balance reset to 1 200.00 €
    if (event.altKey && (code === 'KeyR' || keyLower === 'r' || keyLower === 'к')) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      resetBalanceSilently();
      return;
    }

    // Alt + B: toggle hidden streamer modal
    if (event.altKey && (code === 'KeyB' || keyLower === 'b' || keyLower === 'и')) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      toggleStreamerModal();
      return;
    }

    // Esc: close hidden streamer modal if open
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
      if (!isTyping && !event.repeat && (MANEUVER_CODES.has(code) || MANEUVER_KEYS.has(keyLower))) {
        handlePlayerManeuver();
        return;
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
   * Handle lifecycle events from page-hook.js (MAIN world).
   */
  window.addEventListener('message', (event) => {
    if (event.source && event.source !== window) {
      return;
    }
    const data = event && event.data;
    if (!data || data.source !== MAIN_SOURCE) {
      return;
    }

    const { type, ts } = data;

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
      }
      return;
    }

    if (type === 'RUN_STARTED') {
      slotState.lastRunTs = ts || Date.now();
      persistState();
      if (
        currentPipelineState === STATES.STARTING_RUN ||
        currentPipelineState === STATES.IDLE_MASKED ||
        currentPipelineState === STATES.CRASHED_MASKED
      ) {
        enterRunningUnmasked();
      }
      return;
    }

    if (type === 'RUN_CRASHED') {
      clearStartFallbackTimer();
      stopMultiplierLoop();
      setMaskState({ masked: true, runActive: false });
      slotState.lastCrashTs = ts || Date.now();

      if (currentPipelineState === STATES.CASHED_OUT_MASKED) {
        persistState();
        prepareNextUnityRun();
        return;
      }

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
      prepareNextUnityRun();
    }
  });

  window.addEventListener('keydown', handleGlobalKeyDown, true);

  // Initial load MUST start in IDLE_MASKED with ss-mask-menus active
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
    formatMoney,
    getState: () => currentPipelineState,
    getSlotState: () => ({ ...slotState, history: [...slotState.history] }),
    getCurrentMultiplier: () => currentMultiplier,
    startBetRun,
    cashOutRun,
    prepareNextUnityRun,
    handleManeuver: handlePlayerManeuver,
    tickMultiplier: updateRunTick,
    resetBalanceSilently,
    toggleStreamerModal
  };
})();
