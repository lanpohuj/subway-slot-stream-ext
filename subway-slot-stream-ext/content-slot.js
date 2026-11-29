(() => {
  'use strict';

  if (globalThis.__SUBWAY_SLOT_CONTENT_BOOTSTRAPPED__) {
    return;
  }
  globalThis.__SUBWAY_SLOT_CONTENT_BOOTSTRAPPED__ = true;

  const MAIN_SOURCE = 'SUBWAY_SLOT_MAIN';
  const UI_SOURCE = 'SUBWAY_SLOT_UI';
  const STORAGE_KEY = 'subwaySlotState';

  const STATES = {
    IDLE_MASKED: 'IDLE_MASKED',
    STARTING_RUN: 'STARTING_RUN',
    RUNNING_UNMASKED: 'RUNNING_UNMASKED',
    CASHED_OUT_MASKED: 'CASHED_OUT_MASKED',
    CRASHED_MASKED: 'CRASHED_MASKED'
  };

  const DEFAULT_STATE = {
    balance: 1000,
    bet: 10,
    lastRunTs: 0,
    lastCrashTs: 0
  };

  let currentPipelineState = STATES.IDLE_MASKED;
  let prepTimers = [];
  let startFallbackTimer = null;

  let curtainEl = null;
  let curtainTitleEl = null;
  let curtainSubtitleEl = null;
  let betStartBtnEl = null;
  let topMaskBarEl = null;
  let cashOutBtnEl = null;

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

  /**
   * Clear pending prepareNextUnityRun timers.
   */
  function clearPrepTimers() {
    for (const id of prepTimers) {
      clearTimeout(id);
    }
    prepTimers = [];
  }

  /**
   * Clear pending 250ms start fallback timer.
   */
  function clearStartFallbackTimer() {
    if (startFallbackTimer !== null) {
      clearTimeout(startFallbackTimer);
      startFallbackTimer = null;
    }
  }

  /**
   * Update curtain text and start-button availability.
   */
  function renderCurtainContent({ title, subtitle, buttonText, buttonDisabled }) {
    if (curtainTitleEl && typeof title === 'string') {
      curtainTitleEl.textContent = title;
    }
    if (curtainSubtitleEl && typeof subtitle === 'string') {
      curtainSubtitleEl.textContent = subtitle;
    }
    if (betStartBtnEl) {
      if (typeof buttonText === 'string') {
        betStartBtnEl.textContent = buttonText;
      }
      if (typeof buttonDisabled === 'boolean') {
        betStartBtnEl.disabled = buttonDisabled;
      }
    }
  }

  /**
   * Mount #ss-top-mask-bar and #ss-casino-curtain onto the page immediately.
   */
  function ensureOverlayElements() {
    const mountParent = document.body || document.documentElement;
    if (!mountParent || typeof document.createElement !== 'function') {
      return;
    }

    if (!topMaskBarEl) {
      topMaskBarEl = document.getElementById('ss-top-mask-bar');
      if (!topMaskBarEl) {
        topMaskBarEl = document.createElement('div');
        topMaskBarEl.id = 'ss-top-mask-bar';

        const brandEl = document.createElement('div');
        brandEl.className = 'ss-top-brand';
        brandEl.textContent = 'SUBWAY CRASH SLOT';

        cashOutBtnEl = document.createElement('button');
        cashOutBtnEl.id = 'ss-cashout-btn';
        cashOutBtnEl.type = 'button';
        cashOutBtnEl.textContent = 'ЗАБРАТЬ ВЫИГРЫШ (CASH OUT)';
        cashOutBtnEl.addEventListener('click', () => {
          cashOutRun();
        });

        topMaskBarEl.appendChild(brandEl);
        topMaskBarEl.appendChild(cashOutBtnEl);
        mountParent.appendChild(topMaskBarEl);
      }
    }

    if (!curtainEl) {
      curtainEl = document.getElementById('ss-casino-curtain');
      if (!curtainEl) {
        curtainEl = document.createElement('div');
        curtainEl.id = 'ss-casino-curtain';

        const badgeEl = document.createElement('div');
        badgeEl.className = 'ss-curtain-badge';
        badgeEl.textContent = 'CASINO STREAM SHIELD';

        curtainTitleEl = document.createElement('h1');
        curtainTitleEl.className = 'ss-curtain-title';
        curtainTitleEl.textContent = 'СДЕЛАЙТЕ СТАВКУ ДЛЯ СТАРТА';

        curtainSubtitleEl = document.createElement('p');
        curtainSubtitleEl.className = 'ss-curtain-subtitle';
        curtainSubtitleEl.textContent = 'Игра подготовлена за шторкой';

        betStartBtnEl = document.createElement('button');
        betStartBtnEl.id = 'ss-bet-start-btn';
        betStartBtnEl.type = 'button';
        betStartBtnEl.textContent = 'СДЕЛАТЬ СТАВКУ (СТАРТ)';
        betStartBtnEl.addEventListener('click', () => {
          startBetRun();
        });

        curtainEl.appendChild(badgeEl);
        curtainEl.appendChild(curtainTitleEl);
        curtainEl.appendChild(curtainSubtitleEl);
        curtainEl.appendChild(betStartBtnEl);
        mountParent.appendChild(curtainEl);
      }
    }
  }

  /**
   * Ensure overlays move cleanly under <body> once DOMContentLoaded fires.
   */
  function attachBodyObserverIfNeeded() {
    if (document.body || typeof document.addEventListener !== 'function') {
      return;
    }
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (document.body) {
          if (topMaskBarEl && topMaskBarEl.parentNode !== document.body) {
            document.body.appendChild(topMaskBarEl);
          }
          if (curtainEl && curtainEl.parentNode !== document.body) {
            document.body.appendChild(curtainEl);
          }
        }
      },
      { once: true }
    );
  }

  /**
   * Ensure persistent casino slot state exists in chrome.storage.local.
   */
  function initStorageState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return;
    }

    chrome.storage.local.get([STORAGE_KEY], (result) => {
      if (!result || !result[STORAGE_KEY]) {
        chrome.storage.local.set({ [STORAGE_KEY]: { ...DEFAULT_STATE } });
      }
    });
  }

  function updateStorageTimestamp(field, value) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return;
    }
    chrome.storage.local.get([STORAGE_KEY], (result) => {
      const current = (result && result[STORAGE_KEY]) || { ...DEFAULT_STATE };
      current[field] = value;
      chrome.storage.local.set({ [STORAGE_KEY]: current });
    });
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
   * Transition from STARTING_RUN to RUNNING_UNMASKED and lift the curtain smoothly.
   */
  function enterRunningUnmasked() {
    clearStartFallbackTimer();
    clearPrepTimers();
    currentPipelineState = STATES.RUNNING_UNMASKED;
    setMaskState({ masked: false, runActive: true });
    renderCurtainContent({
      buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
      buttonDisabled: false
    });
  }

  /**
   * Called when streamer clicks "СДЕЛАТЬ СТАВКУ (СТАРТ)".
   * Unmutes Unity audio, sends Space + PLAY click, and waits for RUN_STARTED
   * (or 250ms fallback) before removing #ss-casino-curtain.
   */
  function startBetRun() {
    if (currentPipelineState === STATES.STARTING_RUN || currentPipelineState === STATES.RUNNING_UNMASKED) {
      return false;
    }

    clearPrepTimers();
    clearStartFallbackTimer();

    currentPipelineState = STATES.STARTING_RUN;
    setMaskState({ masked: true, runActive: false });
    renderCurtainContent({
      title: 'ЗАПУСК ЗАБЕГА...',
      subtitle: 'Синхронизация со стартом игры',
      buttonText: 'ЗАПУСК...',
      buttonDisabled: true
    });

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
   * Called when streamer clicks "ЗАБРАТЬ ВЫИГРЫШ (CASH OUT)" mid-run.
   * Shows #ss-casino-curtain in 0ms and mutes Unity audio while character finishes behind curtain.
   */
  function cashOutRun(payoutAmount = 150) {
    if (
      currentPipelineState !== STATES.RUNNING_UNMASKED &&
      currentPipelineState !== STATES.STARTING_RUN
    ) {
      return false;
    }

    clearStartFallbackTimer();
    currentPipelineState = STATES.CASHED_OUT_MASKED;
    setMaskState({ masked: true, runActive: false });

    const formatted = Number(payoutAmount);
    const displayPayout = Number.isFinite(formatted) ? formatted : 0;
    renderCurtainContent({
      title: `ВЫИГРЫШ ЗАБРАН! +${displayPayout} €`,
      subtitle: 'Ожидание новой ставки под шторкой',
      buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
      buttonDisabled: false
    });

    postToMain('MUTE_UNITY_AUDIO');
    return true;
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
        renderCurtainContent({
          title: 'СДЕЛАЙТЕ СТАВКУ ДЛЯ СТАРТА',
          subtitle: 'Игра загружена и готова под шторкой',
          buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
          buttonDisabled: false
        });
      }
      return;
    }

    if (type === 'RUN_STARTED') {
      updateStorageTimestamp('lastRunTs', ts || Date.now());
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
      setMaskState({ masked: true, runActive: false });
      updateStorageTimestamp('lastCrashTs', ts || Date.now());

      if (currentPipelineState === STATES.CASHED_OUT_MASKED) {
        // Keep cash-out banner and muted audio while advancing menus silently behind curtain
        prepareNextUnityRun();
        return;
      }

      currentPipelineState = STATES.CRASHED_MASKED;
      renderCurtainContent({
        title: 'РАУНД ЗАВЕРШЁН (КРАШ)',
        subtitle: 'Подготовка следующего забега...',
        buttonText: 'СДЕЛАТЬ СТАВКУ (СТАРТ)',
        buttonDisabled: false
      });
      prepareNextUnityRun();
    }
  });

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
    getState: () => currentPipelineState,
    startBetRun,
    cashOutRun,
    prepareNextUnityRun
  };
})();
