// ==========================================================
// AlgoTrade — sniper-evenodd.js
// The Sniper Trader tab's bot picker (two cards) and the
// "Even/Odd Sniper Trader" interface.
//
// Same rules as sniper-trader.js: it never touches auth.js / api.js,
// it only CALLS derivAPI.send / derivAPI.subscribe, live ticks come from
// the shared "algotrade:tick" broadcast, and the market is the app's single
// shared selection (the dropdown under the digit widget).
//
// Only ONE sniper bot can run at a time. The two bots tell each other when
// they start/stop through the "algotrade:sniper-run-state" event.
// ==========================================================
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const tabEl = $("tab-sniper-trader");
  if (!tabEl || !$("sn-eo-card")) return;

  const el = {
    pickOU: $("sn-pick-ou"), pickEO: $("sn-pick-eo"), cardOU: $("sn-ou-card"), cardEO: $("sn-eo-card"),
    histOU: $("sn-ou-history-card"), histEO: $("sn-eo-history-card"),
    banner: $("eo-banner"), marketLine: $("eo-market-line"), hint: $("eo-hint"),
    mode: $("eo-mode"), duration: $("eo-duration"), nDigits: $("eo-ndigits"), confirm: $("eo-confirm"), maxRec: $("eo-maxrec"),
    stake: $("eo-stake"), mult: $("eo-mult"), autoPause: $("eo-auto-pause"), tp: $("eo-tp"), sl: $("eo-sl"), maxTrades: $("eo-maxtrades"),
    hardStop: $("eo-hardstop"), fastRead: $("eo-fastread"), cooldown: $("eo-cooldown"), immediate: $("eo-immediate"),
    run: $("eo-run"), stop: $("eo-stop"), pause: $("eo-pause"),
    status: $("eo-status"), last: $("eo-last"), trades: $("eo-trades"), wins: $("eo-wins"), losses: $("eo-losses"), next: $("eo-next"), profit: $("eo-profit"),
    log: $("eo-log"),
  };

  let session = null;            // the running Even/Odd engine, if any
  let otherRunning = false;      // the Over/Under bot is running
  const running = { overunder: false, evenodd: false };

  // ---------- helpers ----------
  function decimalPlacesFor(pipSize) {
    const str = String(pipSize);
    const dot = str.indexOf(".");
    return dot === -1 ? 0 : str.length - dot - 1;
  }
  function symbolMeta(symbol) { return (AppState.allSymbols || []).find((s) => s.symbol === symbol) || null; }
  const isSynthetic = (meta) => !!meta && meta.marketCode === "synthetic_index";
  function activeAccount() { return AppState.accounts.find((a) => a.account_id === AppState.activeAccountId) || null; }
  function activeCurrency() { const a = activeAccount(); return a ? a.currency : "USD"; }
  // On-screen notice: only the latest IMPORTANT message is shown (errors, limits reached, warnings).
  // The detailed trade log (timings, every trade) stays in the browser console (F12) for troubleshooting.
  const QUIET = /^(timing:|speed:|debug |Pattern:|Started:|Stop requested|Fast loss reading ON|WON |LOST |Bot stopped)/;
  function log(text) {
    console.debug("[Even/Odd bot] " + text);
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
  const histBody = $("eo-hist-body"), histEmpty = $("eo-hist-empty");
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
    el.status.classList.toggle("running", !reconnecting && !/^(Idle|Stopped)/.test(text));
    el.status.classList.toggle("warn", reconnecting || text === "Auto-paused" || text === "Paused");
  }
  const announce = (bot, on) => document.dispatchEvent(new CustomEvent("algotrade:sniper-run-state", { detail: { bot: bot, running: on } }));

  // ==========================================================
  // Bot picker: two cards side by side; clicking one shows its interface
  // ==========================================================
  const PICK_KEY = "algotrade.sniperBot";
  function showBot(bot) {
    const eo = bot === "evenodd";
    el.cardOU.classList.toggle("hidden", eo);
    el.cardEO.classList.toggle("hidden", !eo);
    if (el.histOU) el.histOU.classList.toggle("hidden", eo);       // the trade history under the digit widget follows the picker
    if (el.histEO) el.histEO.classList.toggle("hidden", !eo);
    el.pickOU.classList.toggle("active", !eo);
    el.pickEO.classList.toggle("active", eo);
    el.pickOU.setAttribute("aria-pressed", String(!eo));
    el.pickEO.setAttribute("aria-pressed", String(eo));
    try { localStorage.setItem(PICK_KEY, bot); } catch (_) { /* choice just isn't remembered */ }
  }
  el.pickOU.addEventListener("click", () => showBot("overunder"));
  el.pickEO.addEventListener("click", () => showBot("evenodd"));
  (function restore() {
    let saved = null;
    try { saved = localStorage.getItem(PICK_KEY); } catch (_) {}
    showBot(saved === "evenodd" ? "evenodd" : "overunder");
  })();

  // "Running" badge on each card + remember whether the other bot is running
  function paintBadges() {
    el.pickOU.querySelector(".sniper-pick-badge").classList.toggle("hidden", !running.overunder);
    el.pickEO.querySelector(".sniper-pick-badge").classList.toggle("hidden", !running.evenodd);
  }
  document.addEventListener("algotrade:sniper-run-state", (e) => {
    running[e.detail.bot] = !!e.detail.running;
    otherRunning = running.overunder;
    paintBadges();
    setRunningUI(!!session, !!(session && session.isPaused && session.isPaused()));
  });

  // ==========================================================
  // Settings -> config
  // ==========================================================
  function updateHint() {
    const n = el.nDigits.value || "3";
    const mode = el.mode.value;
    const odd = "<b>EVEN</b> after " + n + " odd digits in a row";
    const even = "<b>ODD</b> after " + n + " even digits in a row";
    const k = Number(el.confirm.value) || 0;
    const wait = k > 0 ? " Then it waits for <b>" + k + "</b> winning digit" + (k === 1 ? "" : "s") + " before trading." : "";
    el.hint.innerHTML = "Buys " + (mode === "even" ? odd : mode === "odd" ? even : odd + " and " + even) + "." + wait;
  }
  [el.mode, el.nDigits, el.confirm].forEach((x) => x.addEventListener("input", updateHint));
  updateHint();

  function readConfig() {
    const meta = symbolMeta(AppState.selectedSymbol);
    if (!isSynthetic(meta)) { log("Choose a synthetic index in the market dropdown first (digits contracts only work on those)."); return null; }
    const num = (inp) => Number(inp.value);
    const cfg = {
      currency: activeCurrency(), symbol: meta.symbol, pipDecimals: decimalPlacesFor(meta.pipSize),
      mode: el.mode.value, duration: num(el.duration), nDigits: num(el.nDigits), confirmDigits: num(el.confirm), maxRecovery: num(el.maxRec),
      stake: num(el.stake), mult: num(el.mult), autoPauseLosses: num(el.autoPause), tp: num(el.tp), sl: num(el.sl), maxTrades: num(el.maxTrades),
      hardStop: !!el.hardStop.checked, fastRead: !!el.fastRead.checked, cooldown: !!el.cooldown.checked, immediate: !!el.immediate.checked, sharedFeed: !window.DERIV_NO_SHARED_STREAM,
    };
    let err = null;
    if (!(cfg.stake >= 0.35)) err = "Stake must be at least 0.35.";
    else if (!Number.isInteger(cfg.nDigits) || cfg.nDigits < 2 || cfg.nDigits > 10) err = "Digits in a row must be a whole number from 2 to 10.";
    else if (!Number.isInteger(cfg.confirmDigits) || cfg.confirmDigits < 0 || cfg.confirmDigits > 10) err = "Confirm digits must be a whole number from 0 to 10 (0 = off).";
    else if (!Number.isInteger(cfg.duration) || cfg.duration < 1 || cfg.duration > 10) err = "Duration must be a whole number of ticks from 1 to 10.";
    else if (!Number.isInteger(cfg.maxRecovery) || cfg.maxRecovery < 0) err = "Max recovery trades must be 0 or more (0 = no recovery).";
    else if (!(cfg.mult >= 1)) err = "Multiplier must be 1 or more.";
    else if (!Number.isInteger(cfg.autoPauseLosses) || cfg.autoPauseLosses < 0 || cfg.autoPauseLosses > 30) err = "Auto-pause losses must be a whole number from 0 to 30.";
    else if (!(cfg.tp > 0) || !(cfg.sl > 0)) err = "Take profit and stop loss must be above 0.";
    else if (!Number.isInteger(cfg.maxTrades) || cfg.maxTrades < 0) err = "Max trades must be 0 or more (0 = no limit).";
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

  function setRunningUI(on, paused) {
    const editing = on && !!paused;
    el.run.disabled = on || otherRunning;
    el.run.title = otherRunning && !on ? "The Over/Under bot is running. Stop it first." : "";
    el.stop.disabled = !on;
    el.pause.disabled = !on;
    el.pause.textContent = paused ? "▶ Resume" : "Ⅱ Pause";
    [el.mode, el.duration, el.nDigits, el.confirm, el.maxRec, el.stake, el.mult, el.autoPause, el.tp, el.sl, el.maxTrades, el.hardStop, el.fastRead, el.cooldown, el.immediate]
      .forEach((x) => { x.disabled = on && !editing; });
    // The shared market dropdown may be changed while this bot is manually paused.
    const lock = (on && !editing) || otherRunning;
    const sel = $("sn-market-select");
    if (sel) { sel.disabled = lock; sel.title = lock ? "Pause this bot to change market" : ""; }
  }

  const WIN_DIGITS = { DIGITEVEN: [0, 2, 4, 6, 8], DIGITODD: [1, 3, 5, 7, 9] };
  const widget = (detail) => document.dispatchEvent(new CustomEvent("algotrade:sniper-contract", { detail: detail }));

  el.run.addEventListener("click", () => {
    if (session) return;
    if (otherRunning) { log("The Over/Under bot is running. Stop it first."); return; }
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
    session = startEvenOddEngine(deps, cfg, {
      log: log,
      status: setStatus,
      stats: paintStats,
      trade: upsertRow,
      bought: (b) => widget({ open: true, winDigits: WIN_DIGITS[b.contract] || [] }),
      settled: () => widget({ open: false }),
      finished: () => { widget({ open: false }); session = null; announce("evenodd", false); setRunningUI(false, false); },
    });
    announce("evenodd", true);
  });

  el.stop.addEventListener("click", () => { if (session) session.stop(); });
  el.pause.addEventListener("click", () => {
    if (!session) return;
    if (!session.isPaused()) {
      session.pause();
      setRunningUI(true, true);
    } else {
      const cfg = readConfig();
      if (!cfg) return;
      session.resume(cfg);
      setRunningUI(true, false);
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
  function updateMarketLine() {
    const meta = symbolMeta(AppState.selectedSymbol);
    el.marketLine.textContent = isSynthetic(meta) ? meta.displayName : "No synthetic index selected";
  }

  document.addEventListener("algotrade:tab-shown", (e) => {
    if (e.detail.tab !== "sniper-trader") return;
    updateBanner(); updateMarketLine();
  });
  document.addEventListener("algotrade:symbol-selected", updateMarketLine);
  paintBadges();
})();
