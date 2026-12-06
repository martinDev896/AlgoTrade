// ==========================================================
// AlgoTrade — sniper-evenodd-engine.js
// The Even/Odd Sniper Trader strategy, with no DOM access
// (sniper-evenodd.js is the UI that drives it).
//
//   - Watches the last digits. After N odd digits in a row it buys EVEN;
//     after N even digits in a row it buys ODD (the opposite of the run).
//     The contract setting can limit it to one side only.
//   - After a LOSS it buys the same contract again immediately (recovery
//     trade), up to `maxRecovery` recovery trades in a row. If they all
//     lose, recovery mode switches off and LOCKS: only pattern trades are
//     taken until one wins, and only then can recovery start again.
//   - Martingale: the stake is multiplied after EVERY loss, and only a
//     WIN resets it.
//   - Stops on take profit / stop loss / max trades / Stop button / any error.
//
// This is a sibling of sniper-engine.js (Over/Under). It is a separate
// file on purpose, so the Over/Under bot is untouched.
//
// SPEED (why a recovery buy can go out before Deriv's "sold" message):
//   A digits contract is decided by its exit tick's last digit. Deriv
//   publishes that exit tick as soon as the contract expires, and the
//   final "is_sold" update can arrive later. After a loss the engine
//   reads the exit digit straight from that early update, starts the
//   next buy immediately (using a quote cached while the contract was
//   open), and only afterwards reconciles with the final result. A win
//   always waits for the final result (no speed needed there). If the
//   early read ever disagrees with the final result, the engine logs a
//   warning and switches the early path off for the rest of the run.
//   The log shows timings so you can see where any remaining delay is.
//
// It talks to Deriv only through the `deps` it is given (send /
// subscribe from the app's own derivAPI), so it uses the same
// connection, proposal and buy requests as Manual Trader — it never
// authorizes or connects anything itself.
// ==========================================================

function startEvenOddEngine(deps, cfg, hooks) {
  hooks = hooks || {};
  const log = hooks.log || function () {};
  // `status` remembers the last status so it can be restored after a reconnect, and stays quiet while reconnecting.
  let lastStatus = "", reconnectNoticeOn = false;
  const status = function (s) { lastStatus = s; if (!reconnectNoticeOn && hooks.status) hooks.status(s); };
  const stats = hooks.stats || function () {};
  // Trade history rows for the screen (optional "trade" hook): one row per contract, sent when it is bought and again
  // when it settles. A loss read from the exit digit is sent as "estimated" (confirmed: false) until Deriv's final result
  // replaces it. Nothing here touches trading: it is only called after the next buy has already been sent.
  let tradeSeq = 0;
  function tradeRow(stage, label, stake, contractId) {
    return { id: ++tradeSeq, contractId: contractId, stage: stage, label: label, stake: stake, status: "open", profit: null, confirmed: false };
  }
  function tradeUpdate(row, won, profit, confirmed) {
    row.status = won ? "won" : "lost"; row.profit = profit; row.confirmed = confirmed;
    if (hooks.trade) hooks.trade(Object.assign({}, row));
  }
  const round2 = (x) => Math.round(x * 100) / 100;
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const ms = (a, b) => Math.round(b - a) + " ms";

  // recoveryLocked: set when a full set of recovery trades fails. While locked, the bot only
  // takes pattern trades (martingale still running) and a loss does NOT start recovery mode.
  // The first win clears it, and only then can recovery mode start again.
  const st = { stake: cfg.stake, contract: null, recovery: false, recCount: 0, recoveryLocked: false, profit: 0, trades: 0, wins: 0, window: [] };
  // Immediate recovery (checkbox, default ON = the behaviour the bot always had): after a loss the recovery trades are
  // bought straight away, with no waiting for a tick. When it is OFF the bot instead goes back to waiting for its entry
  // pattern (and confirm digits) before EVERY recovery trade, exactly as it does for a pattern trade (so the pattern, not the lost contract, decides what is bought). The stake is still
  // multiplied after each loss, and the recovery limit / cooldown rules are unchanged.
  let running = true, busy = false, ended = false;
  let manuallyPaused = false, autoPaused = false;
  let consecutiveRecoveryLosses = 0;
  let shadowTrade = null;
  let resumeTickAt = null;
  let marketResetPending = false;
  let offTick = null, offReconnect = null, watchdog = null, lastSpecs = null;
  const immediateRecovery = () => cfg.immediate !== false;
  const autoPauseThreshold = () => Math.max(0, Number(cfg.autoPauseLosses) || 0);
  let earlyDisabled = false;
  // Tick timing and timestamped market-feed history for calibrated exit-tick detection.
  let lastTickAt = null, tickInterval = null;
  const tickBuffer = [];
  let tickSequence = 0;
  let current = null;
  // Immediate Recovery automatically enables ultra-fast exit-tick reading.
  // The separate Fast loss reading option remains supported for backward compatibility.
  const fast = { enabled: false, k: null, streak: 0, need: 3 };
  let resolveDone;
  const done = new Promise((res) => { resolveDone = res; });

  // ---------- Proposal / quote helpers (same request shape as trade.js) ----------
  // Even/Odd contracts have no barrier / prediction digit.
  function proposalReq(contract, stake) {
    return {
      proposal: 1,
      amount: stake,
      basis: "stake",
      contract_type: contract,
      currency: cfg.currency,
      underlying_symbol: cfg.symbol,
      duration: cfg.duration,
      duration_unit: "t",
    };
  }

  // Which contracts the chosen setting allows: "both" (opposite of the run), "even" only, or "odd" only.
  function allowedContracts() {
    return cfg.mode === "even" ? ["DIGITEVEN"] : cfg.mode === "odd" ? ["DIGITODD"] : ["DIGITEVEN", "DIGITODD"];
  }

  // Live quotes kept ready, keyed by "CONTRACT|stake", so a buy can go out the instant it is
  // needed (the same cached-proposal approach Manual Trader uses).
  const quotes = new Map();
  const qKey = (contract, stake) => contract + "|" + stake;
  function openQuote(contract, stake) {
    const q = { contract: contract, stake: stake, latest: null, updatedAt: null, error: null, unsub: null, socket: socketId() };
    try {
      q.unsub = deps.subscribe(proposalReq(contract, stake), function (data) {
        if (data.error) { q.latest = null; q.error = data.error.message || "quote error"; return; }
        if (data.proposal) { q.latest = data.proposal; q.updatedAt = now(); q.error = null; }
      });
    } catch (_) { /* no cached quote: a fresh one is requested at buy time */ }
    return q;
  }
  function closeQuote(q) {
    if (q && q.unsub) { try { q.unsub(); } catch (_) {} }
  }
  function closeAllQuotes() {
    quotes.forEach(closeQuote);
    quotes.clear();
  }
  // Keep exactly these quotes open (closes the others, opens any that are missing).
  function setQuotes(specs) {
    lastSpecs = specs;
    const want = new Set(specs.map((x) => qKey(x.contract, x.stake)));
    quotes.forEach(function (q, k) { if (!want.has(k)) { closeQuote(q); quotes.delete(k); } });
    specs.forEach(function (x) {
      const k = qKey(x.contract, x.stake);
      if (!quotes.has(k)) quotes.set(k, openQuote(x.contract, x.stake));
    });
  }
  const patternQuotes = (stake) => allowedContracts().map((c) => ({ contract: c, stake: stake }));

  let lastTrace = "";   // how the most recent buy was made (shown in the timing line)
  let pendingFinal = null; // the previous contract's final "sold" update, while we're acting on the early read

  // Deriv refused the buy because of the quote itself (stale / expired / changed price).
  const QUOTE_PROBLEM = /proposal|price|expired|invalid|not found/i;
  // Deriv refused the buy because the previous contract isn't fully closed yet.
  const NOT_READY = /wait|clos|settl|still|already|open|pending/i;
  const pause = (t) => new Promise((res) => setTimeout(res, t));

  // ---------- Connection resilience ----------
  // The app's socket can drop and rebuild itself (api.js / auth.js). While that happens the bot PAUSES
  // and carries on by itself instead of stopping:
  //  - requests wait for the connection to be back (up to 3 minutes),
  //  - a request that never left the browser (socket still "CONNECTING") is simply sent again,
  //  - a lost price request is simply asked again,
  //  - a BUY whose reply was lost is checked against Deriv's own records first, so it is never bought twice,
  //  - contract watching and price quotes are re-opened on the new connection.
  const RECONNECT_WAIT_MS = cfg.reconnectWaitMs || 180000;
  const isOpen = () => (deps.isOpen ? deps.isOpen() : true);
  const socketId = () => (deps.socketId ? deps.socketId() : null);
  const NOT_SENT = /Still in CONNECTING|CLOSING|CLOSED|not open|not connected/i;
  const trackedContracts = new Set();
  function stopAbortError() { const e = new Error("Stopped"); e.stopAbort = true; return e; }

  // Shown whenever the connection is down while the bot runs (a watchdog also calls these, so the
  // screen says "Reconnecting…" even when the bot is only waiting for a contract result).
  function markDown() {
    if (reconnectNoticeOn) return;
    reconnectNoticeOn = true;
    if (hooks.status) hooks.status("Reconnecting…");
    log("Connection lost - waiting to reconnect. The bot resumes by itself.");
  }
  function markUp() {
    if (!reconnectNoticeOn) return;
    reconnectNoticeOn = false;
    if (hooks.status && lastStatus) hooks.status(lastStatus);
    log("Reconnected - bot resumed.");
  }

  async function waitForConnection() {
    if (isOpen()) return;
    const t0 = now();
    markDown();
    while (!isOpen()) {
      if (ended) throw stopAbortError();
      if (now() - t0 > RECONNECT_WAIT_MS) throw new Error("Connection was not restored in time. Check your open positions on Deriv");
      await pause(250);
    }
    await pause(400);   // let the new connection settle
    markUp();
  }

  // ctx is given for BUY requests only: { contract, stake }.
  async function sendSafe(req, ctx) {
    const sentEpoch = Math.floor(Date.now() / 1000);
    let lastErr = null, rl = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      await waitForConnection();
      if (ctx && !running) throw stopAbortError();                  // Stop was pressed before the buy left
      try {
        return await deps.send(req);
      } catch (e) {
        lastErr = e;
        // Deriv's request budget is used up: wait a little (a refused buy was not placed, so asking again is safe).
        if (isRateLimit(e)) { if (++rl > 8) throw e; noteRateLimit(); await pause(rateWait(rl - 1)); attempt--; continue; }
        const msg = (e && e.message) || "";
        if ((e && e.notSent) || NOT_SENT.test(msg)) continue;       // it never left the browser: send it again
        if (e && (e.connectionLost || e.timeout)) {
          if (!ctx) continue;                                       // a lost price request is harmless
          const found = await findPurchasedContract(ctx, sentEpoch);   // did the buy go through?
          if (found) {
            log("Connection dropped while buying - the trade had gone through, carrying on with it.");
            return { buy: { contract_id: found } };
          }
          continue;                                                 // confirmed NOT bought: try again
        }
        throw e;
      }
    }
    throw lastErr || new Error("Connection kept dropping");
  }

  // After a lost buy reply: look in Deriv's open positions and recent closed trades for it.
  // Only when BOTH lists could be read and neither has it do we treat the buy as "not placed".
  async function findPurchasedContract(ctx, sentEpoch) {
    await waitForConnection();
    await pause(1500);                       // give Deriv a moment to finish anything it was processing
    const untracked = (id) => !trackedContracts.has(String(id));
    const recent = (t) => Number(t) >= sentEpoch - 30;
    const sameStake = (p) => Math.abs(Number(p) - ctx.stake) < 0.005;
    let checked = 0;
    try {
      const pf = await sendSafe({ portfolio: 1 });
      const list = pf.portfolio && pf.portfolio.contracts;
      if (Array.isArray(list)) {
        checked++;
        const hit = list.find((c) => c.contract_type === ctx.contract && sameStake(c.buy_price) && recent(c.purchase_time) && untracked(c.contract_id));
        if (hit) return hit.contract_id;
      }
    } catch (_) { /* counted as not checked */ }
    try {
      const pt = await sendSafe({ profit_table: 1, description: 1, limit: 15, sort: "DESC" });
      const list = pt.profit_table && pt.profit_table.transactions;
      if (Array.isArray(list)) {
        checked++;
        const hit = list.find((t) => String(t.shortcode || "").indexOf(ctx.contract) === 0 && sameStake(t.buy_price) && recent(t.purchase_time) && untracked(t.contract_id));
        if (hit) return hit.contract_id;
      }
    } catch (_) { /* counted as not checked */ }
    if (checked < 2) throw new Error("Connection dropped while placing a trade and Deriv's records could not be checked. Check your open positions");
    return null;
  }

  async function buyContract(contract, stake) {
    const parts = [];
    const q = quotes.get(qKey(contract, stake));
    let cached = q && q.socket === socketId() ? q.latest : null;
    if (!cached) {
      parts.push(q ? (q.error ? "quote error: " + q.error : "no quote had arrived yet") : "no quote prepared for this stake");
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let proposal = cached;
        if (proposal) {
          parts.push("cached quote, " + ms(q.updatedAt, now()) + " old");
        } else {
          const tp = now();
          const res = await sendSafe(proposalReq(contract, stake));
          parts.push("fresh quote " + ms(tp, now()));
          if (!res.proposal) throw new Error((res.error && res.error.message) || "No price available for this trade.");
          proposal = res.proposal;
        }
        const tb = now();
        const r = await sendSafe({ buy: proposal.id, price: proposal.ask_price }, { contract: contract, stake: stake });
        parts.push("buy " + ms(tb, now()));
        lastTrace = parts.join(" -> ");
        if (!r.buy || !r.buy.contract_id) throw new Error("Trade did not go through.");
        return r;
      } catch (e) {
        if (e && e.stopAbort) { lastTrace = parts.join(" -> "); throw e; }
        const msg = (e && e.message) || "";
        parts.push("buy REJECTED (" + msg + ")");
        // A rejected buy created no contract, so one retry is safe.
        if (attempt === 0 && pendingFinal && NOT_READY.test(msg)) {
          const tw = now();
          await Promise.race([pendingFinal, pause(5000)]);   // let the previous contract close first
          parts.push("waited " + ms(tw, now()) + " for the previous contract to close");
          cached = null;
          continue;
        }
        if (attempt === 0 && cached && QUOTE_PROBLEM.test(msg)) { cached = null; continue; }
        lastTrace = parts.join(" -> ");
        throw e;
      }
    }
  }

  // ---------- Rate limits ----------
  // Deriv shares ONE budget (360 requests a minute) between proposal, proposal_open_contract, buy and sell.
  // Hitting it must never stop the bot: it waits a little (longer each time) and carries on.
  const RATE_BACKOFF_MS = cfg.rateBackoffMs || 2000;
  const isRateLimit = (e) => !!e && (e.code === "RateLimit" || /rate limit/i.test(e.message || ""));
  const rateWait = (n) => Math.min(RATE_BACKOFF_MS * Math.pow(2, n), 20000);
  let rateNoticeAt = -1e9;
  function noteRateLimit() {
    if (now() - rateNoticeAt > 8000) { rateNoticeAt = now(); log("Deriv's rate limit was reached - slowing down, the bot continues."); }
  }

  // ---------- One shared stream for ALL open contracts ----------
  // Instead of one proposal_open_contract request per trade, ONE stream (no contract_id) carries the updates
  // of every open contract and each trade picks out its own. That saves a budgeted request on every trade.
  // If the stream does not deliver (checked on the first trade) the bot goes back to one request per trade.
  // A page can force the old way with: window.DERIV_NO_SHARED_STREAM = true
  const FEED_WAIT_MS = cfg.feedWaitMs || 4000;     // how long a trade waits for its first update from the stream
  const STALL_MS = cfg.stallMs || 10000;           // no update for this long -> ask for the contract directly
  const feed = { on: cfg.sharedFeed !== false, unsub: null, socket: null, retryTimer: null, rl: 0, proven: false };
  const watchers = new Map();                      // contract_id -> { handle(poc, viaFeed), startOwn() }
  const dbg = (t) => { if (typeof console !== "undefined" && console.debug) console.debug("[sniper] " + t); };

  function closeFeed() {
    if (feed.unsub) { try { feed.unsub(); } catch (_) {} }
    feed.unsub = null; feed.socket = null;
  }
  function openFeed() {
    if (!feed.on || ended) return;
    const sid = socketId();
    if (feed.unsub && (sid === null || feed.socket === sid)) return;   // already open on this connection
    closeFeed();
    try {
      feed.unsub = deps.subscribe({ proposal_open_contract: 1 }, function (data) {
        if (data.error) { feedError(data.error); return; }
        const poc = data.proposal_open_contract;
        if (!poc) return;
        const w = watchers.get(String(poc.contract_id));
        if (w) w.handle(poc, true);
      });
      feed.socket = sid;
    } catch (_) { feed.unsub = null; feed.socket = null; }              // not ready: retried by the next trade / reconnect
  }
  function feedError(err) {
    closeFeed();
    if (isRateLimit(err)) {
      noteRateLimit();
      if (!feed.retryTimer) feed.retryTimer = setTimeout(function () { feed.retryTimer = null; openFeed(); }, rateWait(feed.rl++));
    } else {
      feed.on = false;                                                  // not usable here: one request per trade from now on
      dbg("shared contract stream unavailable (" + ((err && (err.message || err.code)) || "?") + ") - using one request per trade");
      watchers.forEach(function (w) { w.startOwn(); });
    }
  }

  // ---------- Contract watching ----------
  const wonOf = (poc) => (poc.status ? poc.status === "won" : Number(poc.profit) > 0);

  // Last digit of the exit tick, read from the contract update itself.
  const EXIT_DISPLAY_FIELDS = ["exit_tick_display_value", "exit_spot_display_value", "sell_spot_display_value"];
  const EXIT_RAW_FIELDS = ["exit_tick", "exit_spot", "sell_spot"];
  function exitDigitOf(poc) {
    for (let i = 0; i < EXIT_DISPLAY_FIELDS.length; i++) {
      const v = poc[EXIT_DISPLAY_FIELDS[i]];
      if (v !== undefined && v !== null && String(v) !== "") return Number(String(v).slice(-1));
    }
    for (let i = 0; i < EXIT_RAW_FIELDS.length; i++) {
      const v = poc[EXIT_RAW_FIELDS[i]];
      if (v !== undefined && v !== null && String(v) !== "") return Number(Number(v).toFixed(cfg.pipDecimals).slice(-1));
    }
    return null;
  }

  // Diagnostic: shows exactly what Deriv's contract updates contain and when they arrive
  // (first two contracts of a run only, to keep the log short).
  let debugContracts = 0;
  function debugUpdate(poc, openedAt, label) {
    const f = function (k) { return poc[k] === undefined ? "-" : String(poc[k]); };
    log("debug " + label + " +" + ms(openedAt, now()) + ": status=" + f("status") + " expired=" + f("is_expired") + " sold=" + f("is_sold") +
        " exit_tick=" + f("exit_tick") + " exit_display=" + f("exit_tick_display_value") + " sell_spot=" + f("sell_spot") +
        " tick_count=" + f("tick_count") + " | fields: " + Object.keys(poc).join(","));
  }
  // EVEN loses on an odd exit digit; ODD loses on an even exit digit.
  const digitLoses = (d, contract) => (contract === "DIGITEVEN" ? d % 2 !== 0 : d % 2 === 0);

  // Returns { earlyLoss, final }:
  //   earlyLoss resolves the moment an update shows the contract has ended on a LOSING digit;
  //   final resolves with the settled contract (is_sold / status no longer "open").
  // Updates come from the shared stream (or, as a fallback, this trade's own request).
  // Re-subscribes if the socket is rebuilt.
  function watchContract(contractId, contract) {
    let unsub = null, offRe = null, finished = false, earlySent = false, gotUpdate = false;
    let latestEntryEpoch = null;
    let resolveEarly, resolveFinal, rejectFinal;
    let fallbackTimer = null, stallTimer = null, ownTimer = null, ownRl = 0, subSocket = null;
    const openedAt = now();
    const doDebug = debugContracts < 2;
    let tickTrigger = false;
    debugContracts++;
    let lastSig = "";
    const earlyLoss = new Promise((res) => { resolveEarly = res; });
    const final = new Promise((res, rej) => { resolveFinal = res; rejectFinal = rej; });
    const cleanup = function () {
      finished = true;
      if (unsub) { try { unsub(); } catch (_) {} }
      if (offRe) offRe();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (ownTimer) clearTimeout(ownTimer);
      watchers.delete(String(contractId));
    };
    // If updates stop arriving, ask for this contract directly (it may have settled while the stream was quiet).
    const armStall = function () {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(function () { stallTimer = null; if (!finished) openOwn(); }, STALL_MS);
    };
    // One contract update, from the shared stream or from this trade's own request.
    const handle = function (poc, viaFeed) {
      if (finished) return;
      gotUpdate = true;
      if (viaFeed) feed.proven = true;
      armStall();
      const settled = poc.is_sold || (poc.status && poc.status !== "open");
      const entryTime = poc.entry_spot_time ?? poc.entry_tick_time;
      if (entryTime !== undefined && entryTime !== null && Number.isFinite(Number(entryTime))) {
        latestEntryEpoch = Number(entryTime);
        if (current && current.watch === api) setEntryEpoch(current, latestEntryEpoch);
      }
      if (doDebug) {
        const sig = [poc.status, poc.is_expired, poc.is_sold, poc.exit_tick, poc.tick_count].join("|");
        if (sig !== lastSig) { lastSig = sig; debugUpdate(poc, openedAt, viaFeed ? "stream" : "update"); }   // only when something changed
      }
      if (!earlyDisabled && !earlySent && (poc.is_expired || settled)) {
        const d = exitDigitOf(poc);
        if (d !== null && digitLoses(d, contract)) { earlySent = true; resolveEarly({ early: true }); }
      }
      if (settled) {
        if (current && current.watch === api) current.kAtFinal = current.ticks.length;
        cleanup(); resolveFinal(poc);
      }
    };
    // This trade's OWN request (the old way): used as a fallback and after a reconnect.
    const openOwn = function () {
      if (finished) return;
      const sid = socketId();
      if (unsub && sid !== null && subSocket === sid) return;     // already watching on this connection
      if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
      try {
        unsub = deps.subscribe({ proposal_open_contract: 1, contract_id: contractId }, function (data) {
          if (finished) return;
          if (data.error) {
            if (isRateLimit(data.error)) {                          // too many requests: wait, then ask again
              noteRateLimit();
              try { if (unsub) unsub(); } catch (_) {}
              unsub = null; subSocket = null;
              if (!ownTimer) ownTimer = setTimeout(function () { ownTimer = null; if (!finished) openOwn(); }, rateWait(ownRl++));
              return;
            }
            cleanup(); return rejectFinal(new Error(data.error.message || "Could not watch the contract."));
          }
          if (data.proposal_open_contract) handle(data.proposal_open_contract, false);
        });
        subSocket = sid;
      } catch (e) {
        // The socket is not ready right now (e.g. still CONNECTING): try again as soon as it is back.
        unsub = null; subSocket = null;
        waitForConnection().then(
          function () { if (!finished) openOwn(); },
          function (err) { if (!finished) { cleanup(); rejectFinal(err); } });
      }
    };
    const api = {
      earlyLoss: earlyLoss,
      final: final,
      entryEpoch: function () { return latestEntryEpoch; },
      // Fast loss reading: the calibrated exit tick has arrived on the market tick feed.
      triggerEarly: function () { if (!earlySent && !finished) { earlySent = true; tickTrigger = true; resolveEarly({ early: true, fromTick: true }); } },
    };
    watchers.set(String(contractId), { handle: handle, startOwn: openOwn });
    if (feed.on) {
      openFeed();
      fallbackTimer = setTimeout(function () {
        fallbackTimer = null;
        if (finished || gotUpdate) return;
        if (!feed.proven) {                                          // the stream never delivered: stop relying on it
          feed.on = false; closeFeed();
          dbg("shared contract stream gave no updates - using one request per trade");
        }
        openOwn();
      }, FEED_WAIT_MS);
      armStall();
    } else {
      openOwn();
    }
    // After a reconnect the stream is re-opened and this contract is also asked for directly
    // (a contract that settled while offline no longer appears in a stream of OPEN contracts).
    offRe = deps.onReconnect ? deps.onReconnect(function () { openOwn(); }) : null;
    return api;
  }

  function end() {
    if (ended) return;
    ended = true;
    running = false;
    if (offTick) offTick();
    if (offReconnect) offReconnect();
    if (watchdog) clearInterval(watchdog);
    if (feed.retryTimer) clearTimeout(feed.retryTimer);
    closeFeed();
    reconnectNoticeOn = false;
    closeAllQuotes();
    status("Stopped");
    log("Bot stopped.");
    if (hooks.finished) hooks.finished();
    resolveDone();
  }

  // N odd digits in a row -> EVEN; N even digits in a row -> ODD (limited by the contract setting).
  function patternContract() {
    if (st.window.length < cfg.nDigits) return null;
    const allOdd = st.window.every((d) => d % 2 === 1);
    const allEven = st.window.every((d) => d % 2 === 0);
    if (allOdd && cfg.mode !== "odd") return "DIGITEVEN";
    if (allEven && cfg.mode !== "even") return "DIGITODD";
    return null;
  }

  // ---------- Confirmation digits ----------
  // With "confirm digits" above 0, the bot does not trade the moment the pattern appears. It arms itself for
  // the contract the pattern points to, then waits until that many digits on the WINNING side of that contract
  // have appeared (any such digits, not necessarily in a row) and only then trades. This keeps it out of a
  // streak that is still running. A fresh appearance of the pattern starts the count again. At 0 this is
  // switched off and the bot trades on the pattern alone, exactly as before.
  const arm = { contract: null, count: 0 };
  function disarm() { arm.contract = null; arm.count = 0; }
  function confirmedEntry(digit) {
    if (arm.contract && !digitLoses(digit, arm.contract)) {      // a winning-side digit since the pattern appeared
      arm.count++;
      if (arm.count >= cfg.confirmDigits) { const c = arm.contract; disarm(); return c; }
      status("Confirming " + arm.count + "/" + cfg.confirmDigits);
    }
    const p = patternContract();
    if (p) { arm.contract = p; arm.count = 0; status("Confirming 0/" + cfg.confirmDigits); }
    return null;
  }

  function pushStats() {
    stats({ trades: st.trades, wins: st.wins, profit: st.profit, stake: st.stake });
  }
  // Optional hard stop loss: never place a trade whose stake could take the total loss past the stop loss.
  function wouldBreachStop() {
    return !!cfg.hardStop && round2(st.profit - st.stake) < -cfg.sl;
  }
  function limitHit() {
    if (st.profit >= cfg.tp) return "Take profit reached. Stopped.";
    if (st.profit <= -cfg.sl) return "Stop loss reached. Stopped.";
    return null;
  }

  // Applies one trade's result to the martingale / recovery state.
  //   - Pattern trade loses (not locked)  -> recovery mode ON (up to maxRecovery trades, right away).
  //   - Recovery trades all lose          -> recovery OFF and LOCKED: only pattern trades until one wins.
  //   - Pattern trade loses while locked  -> stays pattern-only (stake keeps growing, no recovery).
  //   - Any win                           -> stake reset, recovery unlocked (can start again on the next loss).
  function applyOutcome(won, profit) {
    st.trades++;
    st.profit = round2(st.profit + profit);
    if (won) {
      const wasLocked = st.recoveryLocked;
      st.wins++; st.stake = cfg.stake; st.recovery = false; st.recCount = 0; st.recoveryLocked = false;
      consecutiveRecoveryLosses = 0;
      return wasLocked ? "Pattern trade won - stake reset and recovery mode is armed again." : null;
    }
    const wasRecovery = st.recovery;
    if (wasRecovery) consecutiveRecoveryLosses++;
    else consecutiveRecoveryLosses = 0;
    st.stake = round2(st.stake * cfg.mult); // martingale: only a win resets it
    if (wasRecovery) {
      st.recCount++;
      if (st.recCount >= cfg.maxRecovery) {
        st.recovery = false; st.recCount = 0;
        if (cfg.cooldown) {
          // Cooldown: act as if starting again. The stake goes back to the starting stake and recovery stays
          // available, so the next pattern trade (at the starting stake) can start martingale + recovery again.
          // Profit/loss, trade count and everything else recorded so far are left as they are.
          st.stake = cfg.stake; st.recoveryLocked = false;
          return "Recovery limit reached - cooldown: stake reset to the starting stake, starting again.";
        }
        st.recoveryLocked = true;
        return "Recovery limit reached - pattern trades only, recovery mode stays off until a pattern trade wins (stake kept).";
      }
    } else if (!st.recoveryLocked && cfg.maxRecovery > 0) {
      st.recovery = true; st.recCount = 0;
    }
    return null;
  }

  // Ultra-fast exit-tick reading is automatically active whenever Immediate Recovery is ON.
  // The separate Fast loss reading option remains supported.
  function fastReadingActive() {
    return cfg.immediate !== false || !!cfg.fastRead;
  }

  function processTradeTick(rec, item) {
    if (!fastReadingActive() || !fast.enabled || !rec || rec.firedEarly ||
        rec.entryEpoch === null || !Number.isFinite(item.epoch) || item.epoch <= rec.entryEpoch) return;

    if (item.tickId !== undefined && item.tickId !== null) {
      const key = String(item.tickId);
      if (rec.seenTickIds.has(key)) return;
      rec.seenTickIds.add(key);
    } else if (rec.tickEpochs.has(item.epoch)) {
      return;
    } else {
      rec.tickEpochs.add(item.epoch);
    }

    rec.ticksAfterEntry++;
    if (rec.ticksAfterEntry === fast.k && digitLoses(item.digit, rec.contract)) {
      rec.firedEarly = true;
      rec.exitTickAt = item.receivedAt || now();
      if (rec.watch) rec.watch.triggerEarly();
    }
  }

  // Deriv's entry_spot_time / exit_spot_time are authoritative. Calibrate the number
  // of market-feed ticks between those timestamps; never train on a guessed position
  // based on when the browser happened to receive the settlement message.
  function setEntryEpoch(rec, epoch) {
    const value = Number(epoch);
    if (!rec || !Number.isFinite(value) || value <= 0 || rec.entryEpoch === value) return;
    rec.entryEpoch = value;
    rec.ticksAfterEntry = 0;
    rec.seenTickIds.clear();
    rec.tickEpochs.clear();

    const buffered = tickBuffer
      .filter((x) => x.symbol === cfg.symbol && x.epoch > value)
      .sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < buffered.length; i++) processTradeTick(rec, buffered[i]);
  }

  function learnFromFinal(rec, actualLoss, poc) {
    if (!fastReadingActive() || !rec || !poc) return;
    const entryEpoch = Number(poc.entry_spot_time ?? poc.entry_tick_time ?? rec.entryEpoch);
    const exitEpoch = Number(poc.exit_spot_time ?? poc.exit_tick_time);
    if (!Number.isFinite(entryEpoch) || !Number.isFinite(exitEpoch) || exitEpoch <= entryEpoch) return;

    const relevant = tickBuffer
      .filter((x) => x.symbol === cfg.symbol && x.epoch > entryEpoch && x.epoch <= exitEpoch)
      .sort((a, b) => a.seq - b.seq);
    const exitTick = relevant.find((x) => x.epoch === exitEpoch);
    if (!exitTick || !relevant.length) return;

    const k = relevant.length;
    const predictedLoss = digitLoses(exitTick.digit, rec.contract);
    if (predictedLoss !== actualLoss) {
      fast.enabled = false;
      fast.k = null;
      fast.streak = 0;
      fast.need = 10;
      log("Fast exit-tick calibration rejected: the market-feed digit did not match Deriv settlement. Re-learning required.");
      return;
    }

    if (fast.enabled) {
      if (k !== fast.k) {
        fast.enabled = false;
        fast.k = k;
        fast.streak = 1;
        fast.need = 6;
        log("Fast exit-tick offset changed; recalibrating before using early recovery.");
      }
      return;
    }

    if (fast.k === k) fast.streak++;
    else { fast.k = k; fast.streak = 1; }

    if (fast.streak >= fast.need) {
      fast.enabled = true;
      log("Ultra-fast loss detection enabled: Deriv entry/exit timestamps confirmed tick offset " +
          fast.k + " across " + fast.streak + " contracts.");
    }
  }

  // The early (exit-digit) read said LOSS; this checks it against Deriv's final result.
  function reconcile(poc, stakeAtTrade, seenAt, fromTick, rec) {
    const actual = Number(poc.profit) || 0;
    log("timing: Deriv's final 'sold' update came " + ms(seenAt, now()) + " after the loss was seen from the exit tick.");
    if (!wonOf(poc)) learnFromFinal(rec, true, poc);
    if (wonOf(poc)) {
      earlyDisabled = true;
      if (fromTick) { fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 10; }
      st.wins++;
      st.profit = round2(st.profit + actual + stakeAtTrade); // replace the assumed loss with the real result
      log(fromTick
        ? "WARNING: fast loss reading was wrong on that trade (it was a WIN). It is switched off and will re-learn."
        : "WARNING: that trade was actually a WIN. Early reading switched off for the rest of this run.");
      pushStats();
    } else if (Math.abs(actual + stakeAtTrade) > 0.005) {
      st.profit = round2(st.profit + actual + stakeAtTrade);
      pushStats();
    }
    const hit = limitHit();
    if (hit && running) { log(hit); running = false; if (!busy) end(); }
  }

  async function cycle(tickAt) {
    busy = true;
    disarm();
    let nextBuy = null;   // a recovery buy already sent, waiting to be tracked
    let lossSeenAt = null, lossExitTickAt = null, lossResultLag = 0;
    try {
      do {
        const stage = st.recovery ? "Recovery" : "Pattern";
        status(st.recovery ? "Recovery trade" : "Pattern trade");
        const stakeNow = st.stake;
        const contractNow = st.contract;       // a recovery trade repeats the contract that just lost
        const sentAt = nextBuy ? nextBuy.sentAt : now();
        if (tickAt !== null) {
          const run = contractNow === "DIGITEVEN" ? "odd" : "even";
          log("Pattern: " + cfg.nDigits + " " + run + " digits in a row" + (cfg.confirmDigits > 0 ? " + " + cfg.confirmDigits + " confirming digits" : "") + " -> buying " + (contractNow === "DIGITEVEN" ? "EVEN" : "ODD") + " (stake " + stakeNow.toFixed(2) + ").");
        }
        const bought = await (nextBuy ? nextBuy.promise : buyContract(contractNow, stakeNow));
        nextBuy = null;
        const confirmedAt = now();
        trackedContracts.add(String(bought.buy.contract_id));
        log(lossSeenAt !== null
          ? "timing: loss seen -> next buy confirmed in " + ms(lossSeenAt, confirmedAt) + " [" + lastTrace + "]"
          : (tickAt !== null ? "timing: pattern tick -> buy confirmed in " + ms(tickAt, confirmedAt) + " [" + lastTrace + "]" : ""));
        tickAt = null;
        if (lossSeenAt !== null && lossExitTickAt !== null && tickInterval !== null) {
          const afterExit = confirmedAt - lossExitTickAt;
          const spare = Math.round(tickInterval - afterExit);
          log("speed: result reached us " + Math.round(lossResultLag) + " ms after the exit tick; the next buy was confirmed " + Math.round(afterExit) +
              " ms after it; ticks come every ~" + Math.round(tickInterval) + " ms -> " +
              (spare > 0 ? "lands before the next tick (" + spare + " ms to spare)." : "MISSED the next tick by " + (-spare) + " ms."));
        }
        lossSeenAt = null; lossExitTickAt = null;

        // That quote is used up. While this contract is open, get the quote for the stake we'd use after a loss.
        const used = quotes.get(qKey(contractNow, stakeNow));
        closeQuote(used); quotes.delete(qKey(contractNow, stakeNow));
        setQuotes([{ contract: contractNow, stake: round2(stakeNow * cfg.mult) }]);
        if (hooks.bought) hooks.bought({ stake: stakeNow, contractId: bought.buy.contract_id, contract: contractNow });

        const watch = watchContract(bought.buy.contract_id, contractNow);
        current = {
          confirmedAt: confirmedAt, ticks: [], watch: watch, firedEarly: false, kAtFinal: null, contract: contractNow,
          entryEpoch: null, ticksAfterEntry: 0, seenTickIds: new Set(), tickEpochs: new Set(), exitTickAt: null
        };
        const rec = current;
        if (watch.entryEpoch()) setEntryEpoch(rec, watch.entryEpoch());
        const row = tradeRow(stage, contractNow === "DIGITEVEN" ? "Even" : "Odd", stakeNow, bought.buy.contract_id);
        if (hooks.trade) hooks.trade(Object.assign({}, row));
        const first = await Promise.race([watch.earlyLoss, watch.final]);
        const seenAt = now();
        const exitTickAt = lastTickAt;   // the most recent tick before the result reached us
        let won, profit, provisional = false;
        if (first && first.early) {
          won = false; profit = -stakeNow; provisional = true;
          const finalP = watch.final.then(
            function (poc) { if (pendingFinal === finalP) pendingFinal = null; reconcile(poc, stakeNow, seenAt, first.fromTick, rec); tradeUpdate(row, wonOf(poc), Number(poc.profit) || 0, true); },
            function () { if (pendingFinal === finalP) pendingFinal = null; });
          pendingFinal = finalP;
        } else {
          won = wonOf(first);
          profit = Number(first.profit) || 0;
          learnFromFinal(rec, !won, first);
        }

        const wasRecoveryTrade = st.recovery;
        const note = applyOutcome(won, profit);
        const resetAfterCurrent = marketResetPending;
        if (resetAfterCurrent) {
          marketResetPending = false;
          autoPaused = false; shadowTrade = null; consecutiveRecoveryLosses = 0;
          st.window.length = 0; disarm(); st.contract = null;
          st.recovery = false; st.recCount = 0; st.recoveryLocked = false;
          st.stake = cfg.stake; resumeTickAt = null;
          fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 3;
        }
        let hit = limitHit();
        if (!hit && cfg.maxTrades > 0 && st.trades >= cfg.maxTrades) hit = "Max trades (" + cfg.maxTrades + ") reached. Stopped.";
        if (!hit && wouldBreachStop()) {
          hit = "Next stake " + st.stake.toFixed(2) + " could take the loss past the stop loss (" + cfg.sl + "). Stopped.";
        }
        if (hit) running = false;

        // Automatic pause is triggered only by consecutive losses on recovery contracts.
        if (!hit && !resetAfterCurrent && wasRecoveryTrade && autoPauseThreshold() > 0 &&
            consecutiveRecoveryLosses >= autoPauseThreshold()) {
          autoPaused = true;
          // The automatic pause interrupts the recovery sequence; recovery resumes
          // after its confirmation/shadow conditions rather than becoming pattern-only.
          st.recovery = true;
          st.recoveryLocked = false;
          shadowTrade = null;
          st.window.length = 0;
          disarm();
          status("Auto-paused");
          log("Auto-paused after " + consecutiveRecoveryLosses + " consecutive recovery losses.");
        }

        // Start the next buy BEFORE any screen/log work, so nothing delays it.
        if (running && !resetAfterCurrent && !manuallyPaused && !autoPaused && st.recovery && immediateRecovery()) {
          nextBuy = { promise: buyContract(st.contract, st.stake), sentAt: now() };
          lossSeenAt = seenAt;
          lossExitTickAt = exitTickAt;
          lossResultLag = seenAt - exitTickAt;
        }

        tradeUpdate(row, won, profit, !provisional);
        if (hooks.settled) hooks.settled();
        pushStats();
        log((won ? "WON " : "LOST ") + profit.toFixed(2) + (provisional ? " (from exit tick)" : "") +
            " | total " + st.profit.toFixed(2) + " | next stake " + st.stake.toFixed(2));
        if (note) log(note);
        if (hit) log(hit);
        else if (!nextBuy) setQuotes(patternQuotes(st.stake)); // keep live quotes ready for the next pattern
        // Recovery loop: the next buy is already on its way — track it, no waiting for a tick.
      } while (nextBuy || (running && !manuallyPaused && !autoPaused && st.recovery && immediateRecovery()));
    } catch (e) {
      if (!(e && e.stopAbort)) log("Error: " + ((e && e.message) || "unknown") + " - bot stopped.");
      running = false;
    }
    busy = false;
    if (running) {
      if (manuallyPaused) status("Paused");
      else if (autoPaused) status("Auto-paused");
      else status("Waiting for pattern");
      if (resumeTickAt !== null && !manuallyPaused && !autoPaused) {
        const at = resumeTickAt; resumeTickAt = null;
        if (st.recovery) cycle(at);
      }
    } else end();
  }

  // After a reconnect: ticks were missed (a pattern must be built from fresh digits), the learned
  // exit-tick position can't be trusted, and the old price quotes belonged to the old connection.
  offReconnect = deps.onReconnect ? deps.onReconnect(function () {
    st.window.length = 0;
    disarm();
    fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 3;
    tickBuffer.length = 0;
    quotes.clear();
    if (lastSpecs) setQuotes(lastSpecs);
    feed.unsub = null; feed.socket = null;       // the old stream died with the old connection
    openFeed();
  }) : null;

  watchdog = deps.isOpen ? setInterval(function () {
    if (ended) return;
    if (!isOpen()) markDown(); else if (reconnectNoticeOn) markUp();
  }, 500) : null;

  openFeed();

  offTick = deps.onTick(function (t) {
    if (ended || t.symbol !== cfg.symbol || manuallyPaused) return;
    const arrivedAt = now();
    const digit = Number(Number(t.quote).toFixed(cfg.pipDecimals).slice(-1));
    if (lastTickAt !== null) {
      const gap = arrivedAt - lastTickAt;
      if (gap > 50 && gap < 10000) tickInterval = tickInterval === null ? gap : tickInterval * 0.7 + gap * 0.3;
    }
    lastTickAt = arrivedAt;
    if (current) current.ticks.push({ digit: digit, at: arrivedAt });

    const tickItem = {
      seq: ++tickSequence,
      epoch: Number(t.epoch),
      tickId: t.tickId,
      digit: digit,
      symbol: t.symbol,
      receivedAt: arrivedAt
    };
    if (Number.isFinite(tickItem.epoch)) {
      tickBuffer.push(tickItem);
      if (tickBuffer.length > 300) tickBuffer.shift();
      if (current) processTradeTick(current, tickItem);
    }
    if (autoPaused && immediateRecovery()) {
      if (st.contract && !digitLoses(digit, st.contract)) {
        autoPaused = false;
        consecutiveRecoveryLosses = 0;
        status("Recovery resumed");
        log("Auto-pause ended: a winning digit confirmed. Recovery resumes on this tick.");
        if (busy) resumeTickAt = arrivedAt;
        else if (running) cycle(arrivedAt);
      } else status("Auto-paused");
      return;
    }
    st.window.push(digit);
    if (st.window.length > cfg.nDigits) st.window.shift();
    if (hooks.tickDigit) hooks.tickDigit(digit);
    if (autoPaused && !immediateRecovery()) {
      if (shadowTrade) {
        shadowTrade.remaining--;
        if (shadowTrade.remaining <= 0) {
          const lost = digitLoses(digit, shadowTrade.contract);
          shadowTrade = null;
          st.window.length = 0;
          disarm();
          if (!lost) {
            autoPaused = false;
            consecutiveRecoveryLosses = 0;
            status("Waiting for pattern");
            log("Shadow recovery trade won. Auto-pause ended; waiting for a fresh entry pattern.");
          } else {
            status("Auto-paused");
            log("Shadow recovery trade lost. Auto-pause continues.");
          }
        }
        return;
      }
      const shadowContract = cfg.confirmDigits > 0 ? confirmedEntry(digit) : patternContract();
      if (shadowContract) {
        shadowTrade = { contract: shadowContract, remaining: cfg.duration };
        status("Auto-paused");
        log("Shadow recovery trade started (" + (shadowContract === "DIGITEVEN" ? "EVEN" : "ODD") + ", " + cfg.duration + " ticks).");
      }
      return;
    }
    if (autoPaused) return;
    if (running && !busy) {
      const c = cfg.confirmDigits > 0 ? confirmedEntry(digit) : patternContract();
      if (c) { st.contract = c; cycle(arrivedAt); }
    }
  });

  setQuotes(patternQuotes(st.stake));
  status("Waiting for pattern");
  stats({ trades: 0, wins: 0, profit: 0, stake: st.stake });
  log("Started: " + (cfg.mode === "odd" ? "" : "after " + cfg.nDigits + " odd digits in a row -> EVEN") +
      (cfg.mode === "both" ? "; " : "") + (cfg.mode === "even" ? "" : "after " + cfg.nDigits + " even digits in a row -> ODD") + "." + (immediateRecovery() ? "" : " Immediate recovery is OFF: every recovery trade waits for the entry pattern too."));

  return {
    done: done,
    isPaused: function () { return manuallyPaused; },
    pause: function () {
      if (!running || manuallyPaused) return;
      manuallyPaused = true;
      status("Paused");
      log("Bot paused. Strategy ticks and automatic-pause monitoring are frozen.");
    },
    resume: function (nextCfg) {
      if (!running || !manuallyPaused) return;
      const oldSymbol = cfg.symbol;
      if (nextCfg) Object.keys(nextCfg).forEach((k) => { cfg[k] = nextCfg[k]; });
      const changedMarket = oldSymbol !== cfg.symbol;
      manuallyPaused = false;
      if (changedMarket) {
        autoPaused = false; shadowTrade = null; consecutiveRecoveryLosses = 0;
        current = null; resumeTickAt = null;
        if (busy) {
          marketResetPending = true; // let an already-purchased contract settle, then reset its strategy state
        } else {
          st.window.length = 0; disarm(); st.contract = null;
          st.recovery = false; st.recCount = 0; st.recoveryLocked = false;
          st.stake = cfg.stake;
          fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 3;
        }
        quotes.clear(); setQuotes(patternQuotes(busy ? st.stake : cfg.stake));
        log("Market changed while paused. Automatic monitoring cancelled; any open contract will settle before the bot returns to initial entry conditions.");
      } else {
        // Keep pattern confirmation and shadow-trade progress intact across manual pause/resume.
        quotes.clear(); setQuotes(patternQuotes(st.stake));
      }
      status(autoPaused ? "Auto-paused" : "Waiting for pattern");
      log("Bot resumed with the updated settings.");
    },
    stop: function () {
      if (!running) return;
      running = false;
      if (!busy) end();
      else { status("Stopping…"); log("Stop requested - waiting for the open contract to settle."); }
    },
  };
}

if (typeof module !== "undefined") module.exports = { startEvenOddEngine };
