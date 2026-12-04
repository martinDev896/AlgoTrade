// ==========================================================
// AlgoTrade — sniper-trader.js
// The "Sniper Trader" tab: settings, Run / Stop, a trade log, and the
// last-digit distribution widget (last 1,000 ticks) at the bottom with
// a market dropdown.
//
// Rules this file follows:
//   - It never touches auth.js / api.js. It only CALLS derivAPI.send /
//     derivAPI.subscribe, exactly like trade.js and bot-runtime.js do.
//   - No second ticks subscription: live ticks come from the shared
//     "algotrade:tick" broadcast (markets.js owns the one subscription).
//   - The market is the app's single shared selection
//     (AppState.selectedSymbol / selectSymbol), same as Manual Trader and
//     the Blockly bot. The dropdown below the widget changes it, and it is
//     locked while the bot is running.
//   - Trades are ordinary proposal + buy requests on the same connection
//     as every other trade in the app (see sniper-engine.js).
// ==========================================================
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const tabEl = $("tab-sniper-trader");
  if (!tabEl) return;

  const el = {
    banner: $("sn-banner"), marketLine: $("sn-market-line"),
    contract: $("sn-contract"), prediction: $("sn-prediction"), duration: $("sn-duration"),
    nDigits: $("sn-ndigits"), confirm: $("sn-confirm"), compare: $("sn-compare"), threshold: $("sn-threshold"),
    maxRec: $("sn-maxrec"), stake: $("sn-stake"), mult: $("sn-mult"), tp: $("sn-tp"), sl: $("sn-sl"), hardStop: $("sn-hardstop"), fastRead: $("sn-fastread"), cooldown: $("sn-cooldown"), immediate: $("sn-immediate"),
    run: $("sn-run"), stop: $("sn-stop"), pause: $("sn-pause"), autoPause: $("sn-auto-pause"),
    status: $("sn-status"), last: $("sn-last"), trades: $("sn-trades"), wins: $("sn-wins"), losses: $("sn-losses"), next: $("sn-next"), profit: $("sn-profit"),
    log: $("sn-log"),
    digitsRow: $("sn-digits-row"), digitsLabel: $("sn-digits-label"), digitsNote: $("sn-digits-note"),
    marketSelect: $("sn-market-select"), windowSelect: $("sn-window"),
  };

  let session = null;           // running engine, if any
  let activeWinSet = null;      // digits that currently count as a win (while the bot's contract is open)
  let clearAfterTick = false;   // the contract has ended: keep its colours through the exit tick, clear on the NEXT tick

  // ---------- helpers ----------
  const RISE_GREEN = "#2ECC8F";
  const FALL_RED = "#FF5C5C";
  // Frequency view ring colours: most = green, 2nd most = blue, 2nd least = yellow, least = red, in between = grey.
  const RING_SECOND_MOST = "#4DA3FF";
  const RING_SECOND_LEAST = "#F4C430";
  const RING_MIDDLE = "#BFC5CE";

  function decimalPlacesFor(pipSize) {
    const str = String(pipSize);
    const dot = str.indexOf(".");
    return dot === -1 ? 0 : str.length - dot - 1;
  }
  function symbolMeta(symbol) {
    return (AppState.allSymbols || []).find((s) => s.symbol === symbol) || null;
  }
  function isSynthetic(meta) {
    return !!meta && meta.marketCode === "synthetic_index";
  }
  function activeAccount() {
    return AppState.accounts.find((a) => a.account_id === AppState.activeAccountId) || null;
  }
  function activeCurrency() {
    const a = activeAccount();
    return a ? a.currency : "USD";
  }
  function tabIsVisible() {
    return !tabEl.classList.contains("hidden");
  }
  // On-screen notice: only the latest IMPORTANT message is shown (errors, limits reached, warnings).
  // The detailed trade log (timings, every trade) stays in the browser console (F12) for troubleshooting.
  const QUIET = /^(timing:|speed:|debug |Pattern:|Started:|Stop requested|Fast loss reading ON|WON |LOST |Bot stopped)/;
  function log(text) {
    console.debug("[Over/Under bot] " + text);
    if (QUIET.test(text)) return;
    const bad = /^Error|stop loss|WARNING|Check settings|could take the loss|Not connected|Choose a synthetic|Account changed|is running/i.test(text);
    const good = /Take profit|^Reconnected/i.test(text);
    const warn = /^Connection lost|rate limit/i.test(text);
    el.log.textContent = text;
    el.log.className = "sniper-msg" + (bad ? " bad" : good ? " good" : warn ? " warn" : "");
  }
  function clearMsg() { el.log.textContent = ""; el.log.className = "sniper-msg hidden"; }

  const signed = (x) => (x > 0 ? "+" : "") + x.toFixed(2);
  const tone = (node, v) => { node.classList.toggle("sniper-pos", v > 0); node.classList.toggle("sniper-neg", v < 0); };
  let prevProfit = 0, prevTrades = 0;
  function paintStats(s) {
    el.profit.textContent = signed(s.profit);
    tone(el.profit, s.profit);
    if (s.trades > prevTrades) {                          // a trade just finished: show its result
      const d = Math.round((s.profit - prevProfit) * 100) / 100;
      el.last.textContent = "last trade " + signed(d);
      tone(el.last, d);
    }
    prevProfit = s.profit; prevTrades = s.trades;
    el.next.textContent = s.stake.toFixed(2);
    el.trades.textContent = s.trades;
    el.wins.textContent = s.wins;
    el.losses.textContent = Math.max(0, s.trades - s.wins);
  }
  function resetDash(stake) {
    prevProfit = 0; prevTrades = 0;
    el.profit.textContent = "0.00"; tone(el.profit, 0);
    el.last.textContent = ""; tone(el.last, 0);
    el.next.textContent = stake.toFixed(2);
    el.trades.textContent = "0"; el.wins.textContent = "0"; el.losses.textContent = "0";
    resetHistory();
  }

  // ---------- trade history (same table as the Pro Hedging tab) ----------
  // One row per contract, newest first. The engine sends a row when the trade is bought and again when it settles; a loss
  // read from the exit digit is marked with * until Deriv's confirmed figure replaces it.
  const histBody = $("sn-hist-body"), histEmpty = $("sn-hist-empty");
  const histRows = new Map();
  const MAX_HIST_ROWS = 500;
  function upsertRow(r) {
    if (!histBody) return;
    if (histEmpty) histEmpty.classList.add("hidden");
    let tr = histRows.get(r.id);
    const isNew = !tr;
    if (isNew) { tr = document.createElement("tr"); tr.dataset.rowId = r.id; histRows.set(r.id, tr); }
    const resCls = r.status === "won" ? "ph-won" : r.status === "lost" ? "ph-lost" : "ph-open";
    const resTxt = r.status === "won" ? "Won" : r.status === "lost" ? "Lost" : "Open";
    const est = r.status !== "open" && !r.confirmed;     // loss read from the exit digit, Deriv's figure still to come
    tr.innerHTML =
      "<td>" + r.id + "</td>" +
      '<td class="txt">' + r.stage + "</td>" +
      '<td class="txt">' + r.label + "</td>" +
      '<td class="r">' + r.stake.toFixed(2) + "</td>" +
      '<td class="' + resCls + '">' + resTxt + "</td>" +
      '<td class="r ' + resCls + '"' + (est ? ' title="Estimated - awaiting Deriv\'s confirmed figure"' : "") + ">" + (r.profit === null ? "—" : signed(r.profit) + (est ? "*" : "")) + "</td>";
    if (isNew) {
      histBody.insertBefore(tr, histBody.firstChild);
      while (histBody.children.length > MAX_HIST_ROWS) { const old = histBody.lastChild; histRows.delete(Number(old.dataset.rowId)); histBody.removeChild(old); }
    }
  }
  function resetHistory() {
    if (!histBody) return;
    histBody.innerHTML = ""; histRows.clear();
    if (histEmpty) histEmpty.classList.remove("hidden");
  }
  function setStatus(text) {
    el.status.textContent = text;
    const reconnecting = /^Reconnecting/.test(text);
    el.status.classList.toggle("running", !reconnecting && !/^(Idle|Stopped|Paused|Auto-paused)/.test(text));
    el.status.classList.toggle("warn", reconnecting);
    el.status.classList.toggle("auto-paused", /^Auto-paused/.test(text));
  }

  // ==========================================================
  // Digit distribution widget (same look + same math as digits.js)
  // ==========================================================
  // How many of the newest ticks the percentages use (shared with the Manual Trader widget).
  const WINDOW_CHOICES = [1000, 500, 250, 100, 50, 25];
  const WINDOW_KEY = "algotrade.digitWindow";
  let digitWindow = (function () {
    try {
      const saved = Number(localStorage.getItem(WINDOW_KEY));
      return WINDOW_CHOICES.indexOf(saved) !== -1 ? saved : 1000;
    } catch (_) { return 1000; }
  })();
  let history = [];              // last-digit values, most recent last (always up to 1,000 kept)
  let historySymbol = null;      // which symbol `history` belongs to
  let cellRefs = [];

  function buildCells() {
    el.digitsRow.innerHTML = "";
    cellRefs = [];
    for (let d = 0; d <= 9; d++) {
      const cell = document.createElement("div");
      cell.className = "digit-cell";
      cell.innerHTML =
        '<svg viewBox="0 0 44 44" class="digit-ring">' +
        '<circle cx="22" cy="22" r="18" class="digit-ring-bg" />' +
        '<circle cx="22" cy="22" r="14" class="digit-fill" fill="none" />' +
        '<circle cx="22" cy="22" r="18" class="digit-ring-fg" transform="rotate(-90 22 22)" />' +
        '<text x="22" y="27" class="digit-ring-text">' + d + "</text></svg>" +
        '<span class="digit-pct">0.0%</span><span class="digit-cursor hidden"></span>';
      el.digitsRow.appendChild(cell);
      cellRefs.push({
        root: cell,
        ringFg: cell.querySelector(".digit-ring-fg"),
        fill: cell.querySelector(".digit-fill"),
        text: cell.querySelector(".digit-ring-text"),
        pct: cell.querySelector(".digit-pct"),
        cursor: cell.querySelector(".digit-cursor"),
      });
    }
  }

  function renderDigits() {
    if (cellRefs.length !== 10) buildCells();
    const shown = history.length > digitWindow ? history.slice(-digitWindow) : history;
    const total = shown.length || 1;
    const counts = new Array(10).fill(0);
    shown.forEach((d) => counts[d]++);
    // Rank the digits by their share of the window (highest count first). Digits that tie share a colour.
    const ranks = Array.from(new Set(counts)).sort((a, b) => b - a);
    const mostCount = ranks[0], leastCount = ranks[ranks.length - 1];
    const secondMostCount = ranks.length > 1 ? ranks[1] : null;
    const secondLeastCount = ranks.length > 1 ? ranks[ranks.length - 2] : null;
    const ringColorFor = (c) => {
      if (ranks.length < 2) return RING_MIDDLE;         // nothing to tell apart (equal shares, or no ticks yet)
      if (c === mostCount) return RISE_GREEN;           // most frequent
      if (c === leastCount) return FALL_RED;            // least frequent
      if (c === secondMostCount) return RING_SECOND_MOST;     // second most frequent
      if (c === secondLeastCount) return RING_SECOND_LEAST;   // second least frequent
      return RING_MIDDLE;                               // everything in between
    };
    const last = history.length ? history[history.length - 1] : null;
    const circumference = 2 * Math.PI * 18;

    for (let d = 0; d <= 9; d++) {
      const ref = cellRefs[d];
      const isActive = last === d;
      if (activeWinSet) {
        // The bot has a contract open: ring shows win/lose zones, like Manual Trader.
        const color = activeWinSet.has(d) ? RISE_GREEN : FALL_RED;
        ref.ringFg.setAttribute("stroke", color);
        ref.ringFg.setAttribute("stroke-dasharray", circumference);
        ref.ringFg.setAttribute("stroke-dashoffset", 0);
        ref.fill.setAttribute("fill", isActive ? color : "none");
        ref.fill.setAttribute("fill-opacity", "0.85");
        ref.text.setAttribute("fill", isActive ? "#FFFFFF" : "#1A1D22");
      } else {
        const pct = (counts[d] / total) * 100;
        const ringColor = ringColorFor(counts[d]);
        const filled = ringColor === RISE_GREEN || ringColor === FALL_RED;
        // Most / least frequent digits (green / red) also get a matching fill inside the ring. The digit stays dark (#1A1D22, set by CSS): about 8.7:1 contrast on the green fill and 6.1:1 on the red (white would be only 1.9:1 and 2.8:1).
        ref.ringFg.setAttribute("stroke", ringColor);
        ref.ringFg.setAttribute("stroke-dasharray", circumference);
        ref.ringFg.setAttribute("stroke-dashoffset", circumference - (pct / 100) * circumference);
        ref.fill.setAttribute("fill", filled ? ringColor : "none");
        ref.fill.setAttribute("fill-opacity", "0.9");
        ref.text.setAttribute("fill", "#1A1D22");
      }
      ref.pct.textContent = ((counts[d] / total) * 100).toFixed(1) + "%";
      ref.root.classList.toggle("digit-cell-active", isActive);
      ref.cursor.classList.toggle("hidden", !isActive);
    }
  }

  async function loadHistoryFor(symbol) {
    const meta = symbolMeta(symbol);
    historySymbol = symbol;
    history = [];
    renderDigits();
    try {
      const res = await derivAPI.send({ ticks_history: symbol, style: "ticks", count: 1000, end: "latest" });
      const prices = (res.history && res.history.prices) || res.prices || [];
      if (historySymbol === symbol) {   // user may have switched market meanwhile
        const places = decimalPlacesFor(meta ? meta.pipSize : 0.01);
        history = prices.map((p) => Number(Number(p).toFixed(places).slice(-1)));
        renderDigits();
      }
    } catch (err) {
      console.error("Sniper digits history failed:", err.message);
    }
  }

  // Live ticks: shared broadcast from markets.js (no new subscription).
  document.addEventListener("algotrade:tick", (e) => {
    if (e.detail.symbol !== historySymbol) return;
    // Same behaviour as the Manual Trader widget: the exit tick is drawn with its win/lose colours,
    // and only the tick AFTER it draws the normal percentages again.
    if (clearAfterTick) { activeWinSet = null; clearAfterTick = false; }
    const meta = symbolMeta(historySymbol);
    const places = decimalPlacesFor(meta ? meta.pipSize : 0.01);
    history.push(Number(Number(e.detail.quote).toFixed(places).slice(-1)));
    if (history.length > 1000) history.shift();
    if (tabIsVisible()) renderDigits();
  });

  // ==========================================================
  // Market dropdown (shared selection — see header note)
  // ==========================================================
  function populateMarketSelect() {
    const synth = (AppState.allSymbols || []).filter(isSynthetic);
    el.marketSelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a synthetic index…";
    el.marketSelect.appendChild(placeholder);
    synth.forEach((s) => {
      const opt = document.createElement("option");
      opt.value = s.symbol;
      opt.textContent = s.displayName;
      el.marketSelect.appendChild(opt);
    });
    syncSelection();
  }

  function syncSelection() {
    const meta = symbolMeta(AppState.selectedSymbol);
    const ok = isSynthetic(meta);
    el.marketSelect.value = ok ? meta.symbol : "";
    el.marketLine.textContent = ok ? meta.displayName : "No synthetic index selected";
    el.digitsNote.classList.toggle("hidden", ok);
    el.digitsLabel.textContent = "Last digit distribution — last " + digitWindow.toLocaleString("en-US") + " ticks" +
      (ok ? " · " + meta.displayName : "");
    if (ok && tabIsVisible() && historySymbol !== meta.symbol) loadHistoryFor(meta.symbol);
    if (!ok) { history = []; historySymbol = null; renderDigits(); }
  }

  function setWindow(n, announce) {
    el.windowSelect.value = String(digitWindow);
    if (WINDOW_CHOICES.indexOf(n) === -1 || n === digitWindow) return;
    digitWindow = n;
    try { localStorage.setItem(WINDOW_KEY, String(n)); } catch (_) { /* setting just isn't remembered */ }
    el.windowSelect.value = String(n);
    syncSelection();            // refreshes the label
    renderDigits();
    if (announce) document.dispatchEvent(new CustomEvent("algotrade:digit-window-changed", { detail: { count: n } }));
  }
  el.windowSelect.value = String(digitWindow);
  el.windowSelect.addEventListener("change", () => setWindow(Number(el.windowSelect.value), true));
  document.addEventListener("algotrade:digit-window-changed", (e) => setWindow(e.detail.count, false));

  el.marketSelect.addEventListener("change", () => {
    const symbol = el.marketSelect.value;
    if (!symbol || (session && !(session.isPaused && session.isPaused()))) return;
    const meta = symbolMeta(symbol);
    if (typeof selectSymbol === "function") selectSymbol(symbol, meta ? meta.displayName : symbol);
    if (session && session.isPaused && session.isPaused()) {
      const cfg = readConfig();
      if (cfg) session.resetForMarket(cfg);
    }
  });

  document.addEventListener("algotrade:symbol-selected", () => {
    if (!(AppState.allSymbols || []).length) return;
    if (el.marketSelect.options.length <= 1) populateMarketSelect(); else syncSelection();
  });

  // ==========================================================
  // Settings -> config
  // ==========================================================
  function readConfig() {
    const num = (inp) => Number(inp.value);
    const meta = symbolMeta(AppState.selectedSymbol);
    if (!isSynthetic(meta)) { log("Choose a synthetic index in the market dropdown first (digits contracts only work on those)."); return null; }

    const cfg = {
      currency: activeCurrency(),
      symbol: meta.symbol,
      pipDecimals: decimalPlacesFor(meta.pipSize),
      contract: el.contract.value,
      prediction: num(el.prediction),
      duration: num(el.duration),
      nDigits: num(el.nDigits),
      confirmDigits: num(el.confirm),
      compare: el.compare.value,
      threshold: num(el.threshold),
      maxRecovery: num(el.maxRec),
      stake: num(el.stake),
      mult: num(el.mult),
      tp: num(el.tp),
      sl: num(el.sl),
      hardStop: !!el.hardStop.checked,
      fastRead: !!el.fastRead.checked,
      cooldown: !!el.cooldown.checked,
      immediate: !!el.immediate.checked,
      autoPauseAfter: Number(el.autoPause.value),
      sharedFeed: !window.DERIV_NO_SHARED_STREAM,
    };
    const over = cfg.contract === "DIGITOVER";
    const isDigit = (v) => Number.isInteger(v) && v >= 0 && v <= 9;
    let err = null;
    if (!(cfg.stake >= 0.35)) err = "Stake must be at least 0.35.";
    else if (!isDigit(cfg.prediction) || cfg.prediction < (over ? 0 : 1) || cfg.prediction > (over ? 8 : 9))
      err = over ? "Digit Over needs a prediction from 0 to 8." : "Digit Under needs a prediction from 1 to 9.";
    else if (!isDigit(cfg.threshold)) err = "Pattern digit must be from 0 to 9.";
    else if (!Number.isInteger(cfg.nDigits) || cfg.nDigits < 1 || cfg.nDigits > 10) err = "Digits in a row must be a whole number from 1 to 10.";
    else if (!Number.isInteger(cfg.confirmDigits) || cfg.confirmDigits < 0 || cfg.confirmDigits > 10) err = "Confirm digits must be a whole number from 0 to 10 (0 = off).";
    else if (!Number.isInteger(cfg.duration) || cfg.duration < 1) err = "Duration must be at least 1 tick.";
    else if (!Number.isInteger(cfg.maxRecovery) || cfg.maxRecovery < 1) err = "Max recovery trades must be at least 1.";
    else if (!Number.isInteger(cfg.autoPauseAfter) || cfg.autoPauseAfter < 0 || cfg.autoPauseAfter > 30) err = "Auto-pause threshold must be a whole number from 0 to 30.";
    else if (!(cfg.mult >= 1)) err = "Multiplier must be 1 or more.";
    else if (!(cfg.tp > 0) || !(cfg.sl > 0)) err = "Take profit and stop loss must be above 0.";
    else if (cfg.hardStop && cfg.stake > cfg.sl) err = "Stake is larger than the stop loss.";
    if (err) { log("Check settings: " + err); return null; }
    return cfg;
  }

  // ==========================================================
  // Run / Stop
  // ==========================================================
  // Talks to the app's shared connection (api.js) and tells the bot WHY a request failed, so it can wait out
  // a reconnect instead of stopping:
  //   notSent        - the socket was not open, nothing left the browser (safe to send again)
  //   connectionLost - the socket died while we waited for the reply (the request may or may not have arrived)
  //   timeout        - no reply within 20 s
  // Deriv shares one budget (360 requests a minute) between proposal, proposal_open_contract, buy and sell.
  // This keeps a running count of what THIS bot sends and mentions it in the browser console when it is high.
  const BUDGETED = { proposal: 1, proposal_open_contract: 1, buy: 1, sell: 1 };
  const stamps = [];
  let lastCountNote = 0;
  function countRequest(req) {
    if (!BUDGETED[Object.keys(req)[0]]) return;
    const t = Date.now();
    stamps.push(t);
    while (stamps.length && t - stamps[0] > 60000) stamps.shift();
    if (stamps.length >= 200 && t - lastCountNote > 20000) {
      lastCountNote = t;
      console.debug("[sniper] about " + stamps.length + " budgeted requests in the last minute (Deriv's limit is 360)");
    }
  }
  const isOpen = () => !!derivAPI.ws && derivAPI.ws.readyState === WebSocket.OPEN;
  function sendWithDiagnosis(req) {
    return new Promise((resolve, reject) => {
      if (!isOpen()) { const e = new Error("Connection is not open"); e.notSent = true; reject(e); return; }
      const ws = derivAPI.ws;
      let done = false, watch = null, timer = null;
      const finish = (fn, v) => { if (done) return; done = true; clearInterval(watch); clearTimeout(timer); fn(v); };
      watch = setInterval(() => {
        if (derivAPI.ws !== ws || ws.readyState !== WebSocket.OPEN) {
          const e = new Error("Connection lost before the reply arrived"); e.connectionLost = true; finish(reject, e);
        }
      }, 200);
      timer = setTimeout(() => { const e = new Error("No reply from Deriv within 20 seconds"); e.timeout = true; finish(reject, e); }, 20000);
      countRequest(req);
      derivAPI.send(req).then((r) => finish(resolve, r), (e) => finish(reject, e));
    });
  }

  const deps = {
    isOpen: isOpen,
    socketId: () => derivAPI.ws,
    send: sendWithDiagnosis,
    subscribe: (req, cb) => { countRequest(req); return derivAPI.subscribe(req, cb); },
    onTick: (fn) => {
      const h = (e) => fn(e.detail);
      document.addEventListener("algotrade:tick", h);
      return () => document.removeEventListener("algotrade:tick", h);
    },
    onReconnect: (fn) => {
      const h = () => fn();
      document.addEventListener("algotrade:reconnected", h);
      return () => document.removeEventListener("algotrade:reconnected", h);
    },
  };

  // The Even/Odd bot (sniper-evenodd.js) shares this tab. Only one sniper bot may run at a time.
  let otherRunning = false;
  document.addEventListener("algotrade:sniper-run-state", (e) => {
    if (e.detail.bot === "overunder") return;
    otherRunning = !!e.detail.running;
    setRunningUI(!!session);
  });
  // The Even/Odd bot colours the digit widget through this event while its contract is open.
  document.addEventListener("algotrade:sniper-contract", (e) => {
    if (e.detail.open) { activeWinSet = new Set(e.detail.winDigits); clearAfterTick = false; renderDigits(); }
    else clearAfterTick = true;
  });
  function announceRunState(on) {
    document.dispatchEvent(new CustomEvent("algotrade:sniper-run-state", { detail: { bot: "overunder", running: on } }));
  }

  function setRunningUI(on) {
    el.run.disabled = on || otherRunning;
    el.run.title = otherRunning && !on ? "The Even/Odd bot is running. Stop it first." : "";
    el.stop.disabled = !on;
    el.pause.disabled = !on;
    const paused = !!(session && session.isPaused && session.isPaused());
    el.pause.textContent = paused ? "▶ Resume" : "Ⅱ Pause";
    const lock = otherRunning || (on && !paused);
    el.marketSelect.disabled = lock;
    el.marketSelect.title = lock ? "Pause the bot before changing market" : "";
    [el.contract, el.prediction, el.duration, el.nDigits, el.confirm, el.compare, el.threshold,
     el.maxRec, el.stake, el.mult, el.tp, el.sl, el.hardStop, el.fastRead, el.cooldown, el.immediate, el.autoPause].forEach((x) => { x.disabled = on && !paused; });
  }

  function winSetFor(contract, prediction) {
    const win = new Set();
    for (let d = 0; d <= 9; d++) {
      if (contract === "DIGITOVER" ? d > prediction : d < prediction) win.add(d);
    }
    return win;
  }

  el.run.addEventListener("click", () => {
    if (session) return;
    if (otherRunning) { log("The Even/Odd bot is running. Stop it first."); return; }
    if (!derivAPI.ws || derivAPI.ws.readyState !== WebSocket.OPEN) { log("Not connected to Deriv yet."); return; }
    const cfg = readConfig();
    if (!cfg) return;

    const acct = activeAccount();
    if (acct && acct.account_type !== "demo") {
      if (!confirm("This bot will run on your REAL account and place real trades. Continue?")) return;
    }

    clearMsg();
    resetDash(cfg.stake);
    setRunningUI(true);
    session = startSniperEngine(deps, cfg, {
      log: log,
      status: setStatus,
      stats: paintStats,
      trade: upsertRow,
      bought: () => { activeWinSet = winSetFor(cfg.contract, cfg.prediction); clearAfterTick = false; renderDigits(); },
      settled: () => { clearAfterTick = true; },
      finished: () => { clearAfterTick = true; session = null; announceRunState(false); setRunningUI(false); },
    });
    announceRunState(true);
  });

  el.stop.addEventListener("click", () => { if (session) session.stop(); });
  el.pause.addEventListener("click", () => {
    if (!session) return;
    if (session.isPaused && session.isPaused()) {
      const cfg = readConfig();
      if (!cfg) return;
      session.updateConfig(cfg);
      session.resume();
      setRunningUI(true);
    } else {
      session.pause();
      setRunningUI(true);
    }
  });

  // Switching accounts rebuilds the session — never leave a bot running across that.
  document.addEventListener("algotrade:account-ready", () => {
    if (session) { log("Account changed - bot stopped."); session.stop(); }
    updateBanner();
  });

  function updateBanner() {
    const a = activeAccount();
    if (!a) { el.banner.textContent = ""; el.banner.className = "sniper-banner hidden"; return; }
    const demo = a.account_type === "demo";
    el.banner.textContent = demo ? "Demo account" : "Real account — trades use real money";
    el.banner.className = "sniper-banner " + (demo ? "sniper-banner-demo" : "sniper-banner-real");
  }

  // ---------- tab lifecycle ----------
  document.addEventListener("algotrade:tab-shown", (e) => {
    if (e.detail.tab !== "sniper-trader") return;
    updateBanner();
    if ((AppState.allSymbols || []).length) populateMarketSelect();
    renderDigits();
  });

  // After a reconnect the tick feed resumes by itself (markets.js); reload the history to cover the gap.
  document.addEventListener("algotrade:reconnected", () => {
    if (historySymbol && tabIsVisible()) loadHistoryFor(historySymbol);
  });

  // ---------- layout safety ----------
  // Tells the stylesheet when this tab is on screen, so sniper.css can keep the
  // page footer below the content (see "Layout safety" in sniper.css).
  const accountScreen = $("account-screen");
  function syncLayoutClass() {
    const on = !tabEl.classList.contains("hidden") && !!accountScreen && !accountScreen.classList.contains("hidden");
    document.body.classList.toggle("sniper-active", on);
  }
  const layoutObserver = new MutationObserver(syncLayoutClass);
  layoutObserver.observe(tabEl, { attributes: true, attributeFilter: ["class"] });
  if (accountScreen) layoutObserver.observe(accountScreen, { attributes: true, attributeFilter: ["class"] });
  syncLayoutClass();

  buildCells();
  renderDigits();
})();
