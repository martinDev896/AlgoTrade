/* Pro Matcher engine — isolated from the other AlgoTrade bots.
 * Immediate recovery uses a live cached proposal for the anticipated next stake.
 * It can act on the deterministic exit digit when Deriv reports an expired contract,
 * then reconciles the provisional result against the final sold update.
 */
function startProMatcherEngine(deps, cfg, hooks) {
  hooks = hooks || {};
  cfg.contract = 'DIGITMATCH'; cfg.immediate = true;
  const log = hooks.log || (() => {}), status = hooks.status || (() => {}), stats = hooks.stats || (() => {}), tradeHook = hooks.trade || (() => {});
  const now = () => performance.now();
  const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const st = { stake: cfg.stake, recovery: 0, profit: 0, trades: 0, wins: 0, losses: 0, pattern: 0 };
  let running = true, manualPaused = false, autoPaused = false, ended = false, buying = false, current = null, quotePool = null, pendingImmediate = false, selectedBarrier = null;
  let offTick = null, offReconnect = null, watchdog = null, pendingLossAt = null;
  const tickBuffer = []; let tickSequence = 0; let fastReadDisabled = false;
  const momentumTicks = (Array.isArray(cfg.initialDigits) ? cfg.initialDigits.slice(-25) : []).map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 9); let momentumBarrier = null;
  // Learn the exact exit-tick offset from Deriv's authoritative entry_spot_time /
  // exit_spot_time fields. Never guess the exit tick from the time the BUY request began.
  const fast = { enabled: false, k: null, streak: 0, need: 3 };
  const rows = new Map();
  const trackedContracts = new Set();
  const contractWatchers = new Map();
  let sharedContractFeed = null;
  const isOpen = () => deps.isOpen ? deps.isOpen() : true;
  async function waitForConnection() { const started = Date.now(); while (!isOpen()) { if (!running || Date.now() - started > 180000) throw new Error('Deriv connection is unavailable.'); await pause(200); } }
  const qKey = stake => round2(stake).toFixed(2);
  const contractType = () => 'DIGITMATCH';
  const proposalReq = (stake, barrier) => ({ proposal: 1, amount: round2(stake), basis: 'stake', contract_type: contractType(), currency: cfg.currency, underlying_symbol: cfg.symbol, duration: cfg.duration, duration_unit: 't', barrier: String(barrier) });
  function closeQuote() {
    if (quotePool) quotePool.forEach(q => { if (q.unsub) { try { q.unsub(); } catch (_) {} } });
    quotePool = null;
  }
  function openQuote(stake) {
    closeQuote();
    const pool = new Map();
    for (let barrier = 0; barrier <= 9; barrier++) {
      const q = { stake: round2(stake), barrier, proposal: null, updatedAt: 0, error: null, unsub: null };
      try { q.unsub = deps.subscribe(proposalReq(q.stake, barrier), data => { if (data.error) { q.error = data.error.message; q.proposal = null; } else if (data.proposal) { q.proposal = data.proposal; q.updatedAt = now(); q.error = null; } }); }
      catch (e) { q.error = e.message; }
      pool.set(barrier, q);
    }
    quotePool = pool;
    return pool;
  }
  function ensureQuote(stake) {
    const first = quotePool && quotePool.get(0);
    if (!first || qKey(first.stake) !== qKey(stake)) openQuote(stake);
  }
  function momentumLeader() {
    if (momentumTicks.length < 25) return null;
    const older = momentumTicks.slice(0, 12), recent = momentumTicks.slice(12);
    const oldCounts = new Array(10).fill(0), recentCounts = new Array(10).fill(0), totalCounts = new Array(10).fill(0);
    older.forEach(d => { oldCounts[d]++; totalCounts[d]++; });
    recent.forEach(d => { recentCounts[d]++; totalCounts[d]++; });
    let best = null;
    for (let d = 0; d <= 9; d++) {
      const scoreNumerator = recentCounts[d] * 12 - oldCounts[d] * 13; // exact comparison over denominator 156
      const score = scoreNumerator / 156;
      const appearance = totalCounts[d] / 25 * 100;
      // Require positive recent momentum and at least 18% appearance (5/25 = 20%).
      if (scoreNumerator <= 0 || totalCounts[d] < 5) continue;
      const candidate = { digit: d, score, scoreNumerator, appearance, recentCount: recentCounts[d], totalCount: totalCounts[d] };
      if (!best || candidate.scoreNumerator > best.scoreNumerator ||
          (candidate.scoreNumerator === best.scoreNumerator && candidate.recentCount > best.recentCount) ||
          (candidate.scoreNumerator === best.scoreNumerator && candidate.recentCount === best.recentCount && candidate.digit === selectedBarrier)) best = candidate;
    }
    return best;
  }
  function refreshSelection() {
    const candidate = momentumLeader();
    if (!candidate) {
      selectedBarrier = null; momentumBarrier = null;
      if (!autoPaused) log('No digit currently meets both conditions: positive rising momentum and at least 18% appearance in the latest 25 ticks. Auto-pausing and rescanning.');
      autoPaused = true;
      if (!manualPaused && running) status('Auto-paused — scanning');
      return null;
    }
    const changed = selectedBarrier !== candidate.digit;
    selectedBarrier = candidate.digit; momentumBarrier = candidate.digit;
    if (autoPaused) {
      autoPaused = false;
      if (!manualPaused && running) status(current ? 'Trade open' : 'Monitoring selected digit');
      log('Eligible digit found. Automatically resuming with Matches ' + selectedBarrier + ' (' + candidate.appearance.toFixed(1) + '% appearance; rising momentum).');
    } else if (changed) {
      log('Automatic Matches barrier changed to ' + selectedBarrier + ' (' + candidate.appearance.toFixed(1) + '% appearance; rising momentum).');
    }
    return candidate;
  }
  function addMomentumTick(d) {
    if (!Number.isInteger(d) || d < 0 || d > 9) return;
    momentumTicks.push(d);
    if (momentumTicks.length > 25) momentumTicks.shift();
    return refreshSelection();
  }
  function pushStats() { stats({ profit: st.profit, trades: st.trades, wins: st.wins, losses: st.losses, stake: st.stake, recovery: st.recovery, pattern: st.pattern }); }
  function makeRow(id, stake, recovery, prediction) { const r = { id, stake, recovery, contract: 'DIGITMATCH', prediction, status: 'open', profit: null, confirmed: false }; rows.set(id, r); tradeHook({ ...r }); return r; }
  function updateRow(r, won, profit, confirmed) { r.status = won ? 'won' : 'lost'; r.profit = round2(profit); r.confirmed = !!confirmed; tradeHook({ ...r }); }
  function digitFromQuote(q, placesOverride) { const places = Math.max(0, Number(placesOverride === undefined ? cfg.pipDecimals : placesOverride) || 0); return Number(Number(q).toFixed(places).slice(-1)); }
  function digitFromSpot(q, placesOverride) { if (q === undefined || q === null || q === '') return null; return digitFromQuote(q, placesOverride); }
  function isWinDigit(d, trade) { const prediction = trade ? trade.prediction : selectedBarrier; return d === Number(prediction); }
  function completeStoppedRun() { if (!ended || current || buying || contractWatchers.size) return; closeSharedContractFeed(); if (offReconnect) { offReconnect(); offReconnect = null; } if (watchdog) { clearInterval(watchdog); watchdog = null; } status('Stopped'); resolveDone(); }
  function end(reason) { if (ended) return; ended = true; running = false; closeQuote(); if (offTick) { offTick(); offTick = null; } status(current || buying ? 'Stopping…' : 'Stopped'); log(reason || 'Bot stopped.'); completeStoppedRun(); }
  let resolveDone; const done = new Promise(r => resolveDone = r);
  function shouldStopBeforeBuy(stake) {
    if (st.profit >= cfg.tp) return 'Take profit reached.';
    if (st.profit <= -cfg.sl) return 'Stop loss reached.';
    if (stake > cfg.maxStake) return 'Next stake exceeds the maximum stake.';
    if (cfg.hardStop && st.profit - stake < -cfg.sl) return 'Next stake could exceed the stop loss.';
    return null;
  }
  async function getProposal(stake, barrier, forceFresh) {
    const q = quotePool && quotePool.get(Number(barrier));
    if (!forceFresh && q && qKey(q.stake) === qKey(stake) && q.proposal) return q.proposal;
    let lastError;
    for (let i=0;i<5;i++) { try { await waitForConnection(); const res = await deps.send(proposalReq(stake, barrier)); if (!res.proposal) throw new Error(res.error?.message || 'No proposal returned by Deriv.'); return res.proposal; } catch(e) { lastError=e; if (!(e && (e.notSent || e.connectionLost || /rate limit/i.test(e.message||''))) || i===4) throw e; await pause(e.notSent||e.connectionLost?150:500); } }
    throw lastError || new Error('Could not obtain a proposal.');
  }
  async function findPurchasedContract(stake, contract, sentEpoch) {
    await waitForConnection(); await pause(1200);
    const recent = t => Number(t) >= sentEpoch - 30;
    const sameStake = p => Math.abs(Number(p) - stake) < 0.005;
    const untracked = id => !trackedContracts.has(String(id));
    let checked = 0;
    try { const pf = await deps.send({ portfolio: 1 }); const list = pf.portfolio && pf.portfolio.contracts; if (Array.isArray(list)) { checked++; const hit = list.find(c => c.contract_type===contract && sameStake(c.buy_price) && recent(c.purchase_time) && untracked(c.contract_id)); if (hit) return hit.contract_id; } } catch (_) {}
    try { const pt = await deps.send({ profit_table: 1, description: 1, limit: 15, sort: 'DESC' }); const list = pt.profit_table && pt.profit_table.transactions; if (Array.isArray(list)) { checked++; const hit = list.find(t => String(t.shortcode||'').indexOf(contract)===0 && sameStake(t.buy_price) && recent(t.purchase_time) && untracked(t.contract_id)); if (hit) return hit.contract_id; } } catch (_) {}
    if (checked < 2) throw new Error('The buy response was lost and Deriv records could not be fully checked. Check your open positions before restarting.');
    return null;
  }
  async function buy(stake, recovery, cause, previousTrade) {
    if (!running || buying || current) return false;
    if (manualPaused || autoPaused || selectedBarrier === null) { return false; }
    const stop = shouldStopBeforeBuy(stake); if (stop) { end(stop); return false; }
    buying = true;
    // Keep the critical recovery path free of synchronous dashboard work.
    if (recovery && cause === 'early-loss') setTimeout(() => { if (buying && running) status('Recovery purchase'); }, 0);
    else status(recovery ? 'Recovery purchase' : 'Purchasing');
    const startAt = now();
    let tradeBarrier = selectedBarrier;
    try {
      let result = null, lastBuyError = null;
      const sentEpoch = Math.floor(Date.now()/1000);
      let forceFreshProposal = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!running) return false;
        if (manualPaused || autoPaused || selectedBarrier === null) { return false; }
        tradeBarrier = selectedBarrier;
        const proposal = await getProposal(stake, tradeBarrier, forceFreshProposal);
        forceFreshProposal = false;
        if (!running) return false;
        if (manualPaused || autoPaused || selectedBarrier === null) { return false; }
        if (selectedBarrier !== tradeBarrier) continue;
        try {
          const buyRequestAt = now();
          if (recovery && hooks.recoveryDispatch) hooks.recoveryDispatch({ detectedToDispatchMs: pendingLossAt === null ? null : Math.round(buyRequestAt - pendingLossAt), cause });
          result = await deps.send({ buy: proposal.id, price: proposal.ask_price });
          if (result && result.buy && result.buy.contract_id) break;
          throw new Error(result?.error?.message || 'Deriv did not confirm the purchase.');
        } catch (e) {
          lastBuyError = e;
          if (e && (e.connectionLost || e.timeout)) {
            const found = await findPurchasedContract(stake, cfg.contract, sentEpoch);
            if (found) { result = { buy: { contract_id: found, start_time: sentEpoch } }; break; }
            if (attempt === 4) throw e;
            continue;
          }
          const msg = String(e && e.message || e);
          const notReady = /wait|clos|settle|still open|pending|already open|not yet expired/i.test(msg);
          const quoteProblem = /proposal|price|expired|invalid|not found/i.test(msg);
          const rateLimited = /rate limit/i.test(msg);
          const safeRetry = !!(e && (e.notSent || e.connectionLost || e.timeout)) || notReady || quoteProblem || rateLimited;
          if (!safeRetry || attempt === 4) throw e;
          if (quoteProblem) { openQuote(stake); forceFreshProposal = true; }
          // If Deriv has not yet closed the previous contract, wait for its settlement event
          // rather than waiting for another market tick. The cached proposal remains preferred.
          if (notReady && previousTrade && previousTrade.finalPromise) {
            // Wait for the previous contract's final update, not for another market tick.
            await Promise.race([previousTrade.finalPromise, pause(1200)]);
            // Retry immediately after Deriv confirms the previous contract is settled.
          } else if (rateLimited) {
            await pause(500);
            forceFreshProposal = true;
          } else if (e && (e.connectionLost || e.notSent)) {
            await waitForConnection();
          } else {
            await pause(25);
          }
        }
      }
      if (!result || !result.buy || !result.buy.contract_id) throw lastBuyError || new Error('Deriv did not confirm the purchase.');
      const id = result.buy.contract_id;
      trackedContracts.add(String(id));
      const row = makeRow(id, stake, recovery, tradeBarrier);
      const startEpoch = Number(result.buy.start_time || result.buy.purchase_time || Math.floor(Date.now() / 1000));
      let resolveFinal;
      const finalPromise = new Promise(resolve => { resolveFinal = resolve; });
      current = { id, row, stake, recovery, contract: 'DIGITMATCH', prediction: tradeBarrier, duration: cfg.duration, pipDecimals: cfg.pipDecimals, symbol: cfg.symbol, earlyRead: false, earlyLoss: false, earlyWon: null, earlyDigit: null, startEpoch, entryEpoch: null, ticksAfterEntry: 0, tickHistory: [], seenTickIds: new Set(), startedAt: now(), buyLatency: now() - startAt, watchUnsub: null, finalized: false, finalPromise, resolveFinal, exitTickAt: null, lossDetectedAt: null };
      if (hooks.speed) hooks.speed(Math.round(now() - startAt));
      if (recovery && pendingLossAt !== null) { const totalMs = Math.round(now() - pendingLossAt); if (hooks.recoveryLatency) hooks.recoveryLatency(totalMs); log('Recovery timing: loss detection -> Deriv buy confirmation ' + totalMs + ' ms.'); pendingLossAt = null; }
      log((recovery ? 'Recovery' : 'Entry') + ' Matches contract purchased. Stake ' + stake.toFixed(2) + ', contract #' + id + '. Buy response ' + Math.round(current.buyLatency) + ' ms.');
      // Prime the next expected stake while this contract is running.
      const next = round2(stake * cfg.mult);
      ensureQuote(next);
      const activeTrade = current;
      watchContract(activeTrade);
      // Replay buffered ticks only after Deriv's entry_spot_time identifies the actual entry tick.
      // Ticks received while the BUY request was in flight are retained, but are not guessed to be
      // contract ticks until the authoritative entry timestamp is known.
      status(recovery ? 'Recovery trade open' : 'Trade open');
      return true;
    } finally { buying = false; if (ended && !current) completeStoppedRun(); }
  }
  function handleEarlyDigit(trade, d, source) {
    if (!trade || trade.finalized || trade.earlyRead || fastReadDisabled) return;
    const won = isWinDigit(d, trade);
    trade.earlyRead = true; trade.earlyWon = won; trade.earlyDigit = d; trade.lossDetectedAt = now();
    if (won) return;
    trade.earlyLoss = true; pendingLossAt = cfg.immediate ? now() : null;
    if (hooks.lossDetected) hooks.lossDetected({ source, digit: d, tickToDetectionMs: trade.exitTickAt ? Math.round(trade.lossDetectedAt - trade.exitTickAt) : null });
    st.stake = round2(trade.stake * cfg.mult); st.recovery += 1; st.pattern = 0;
    const maxReached = cfg.maxRecovery > 0 && st.recovery > cfg.maxRecovery;
    const nextStop = shouldStopBeforeBuy(st.stake);

    // Launch the recovery request immediately from the exit-tick callback. Do this
    // before dashboard updates, logging, or other non-critical work. The next-stake
    // proposal is already being streamed while the current contract is open.
    let recoveryTask = null;
    if (cfg.immediate && !maxReached && !nextStop && running && !manualPaused && !autoPaused && selectedBarrier !== null) {
      if (current && current.id === trade.id) current = null;
      pendingImmediate = false;
      recoveryTask = buy(st.stake, st.recovery, 'early-loss', trade).catch(e => {
        pendingImmediate = true;
        log('Immediate recovery error: ' + e.message);
        if (running) status('Recovery error');
      });
    } else if (cfg.immediate && !maxReached && !nextStop && (manualPaused || autoPaused || selectedBarrier === null)) {
      pendingImmediate = false;
    } else if (maxReached) {
      st.recovery = 0; st.pattern = 0;
    }
    if (!recoveryTask && !pendingImmediate) pendingLossAt = null;

    // Non-critical UI work happens only after the recovery request has been started.
    pushStats();
    if (recoveryTask) log('Losing exit digit ' + d + ' identified by ' + source + '. Momentum-selected recovery barrier: ' + selectedBarrier + '. Immediate recovery path started' + (trade.exitTickAt ? ' (' + Math.max(0, Math.round(trade.lossDetectedAt - trade.exitTickAt)) + ' ms after tick received)' : '') + '.');
    else if (maxReached) {
      status(autoPaused ? 'Auto-paused — scanning' : 'Monitoring selected digit');
      log('Maximum recovery steps reached; waiting for the next eligible momentum signal with martingale stake retained.');
    } else if (nextStop) end(nextStop);
  }
  function setEntryEpoch(trade, epoch) {
    const value = Number(epoch);
    if (!Number.isFinite(value) || value <= 0 || trade.entryEpoch === value) return;
    trade.entryEpoch = value;
    trade.ticksAfterEntry = 0;
    trade.tickHistory = [];
    // Process already-arrived ticks in timestamp order. Only ticks strictly after the
    // Deriv-reported entry tick can count toward the calibrated exit offset.
    const buffered = tickBuffer.filter(x => x.symbol === trade.symbol && x.epoch > value).sort((a,b) => a.seq-b.seq);
    for (const item of buffered) processTradeTick(trade, item);
  }
  function processTradeTick(trade, item) {
    if (!trade || trade.finalized || trade.earlyRead || fastReadDisabled || !fast.enabled || trade.entryEpoch === null) return;
    if (!Number.isFinite(item.epoch) || item.epoch <= trade.entryEpoch) return;
    if (item.tickId !== undefined && item.tickId !== null) {
      const key = String(item.tickId);
      if (trade.seenTickIds.has(key)) return;
      trade.seenTickIds.add(key);
    } else if (trade.tickHistory.some(x => x.epoch === item.epoch)) return;
    trade.ticksAfterEntry++;
    trade.tickHistory.push(item);
    if (trade.tickHistory.length > 30) trade.tickHistory.shift();
    if (trade.ticksAfterEntry === fast.k) {
      trade.exitTickAt = item.receivedAt || now();
      handleEarlyDigit(trade, item.digit, 'calibrated live exit tick');
    }
  }
  function learnExitOffset(trade, p, actualWon) {
    if (!trade || fastReadDisabled) return;
    const entryEpoch = Number(p.entry_spot_time ?? p.entry_tick_time ?? trade.entryEpoch);
    const exitEpoch = Number(p.exit_spot_time ?? p.exit_tick_time);
    if (!Number.isFinite(entryEpoch) || !Number.isFinite(exitEpoch) || exitEpoch <= entryEpoch) return;
    const relevant = tickBuffer.filter(x => x.symbol === trade.symbol && x.epoch > entryEpoch && x.epoch <= exitEpoch).sort((a,b) => a.seq-b.seq);
    const exitTick = relevant.find(x => x.epoch === exitEpoch);
    if (!exitTick || !relevant.length) return; // no exact market-feed match: do not train on a guess
    const k = relevant.length;
    const predictedWon = isWinDigit(exitTick.digit, trade);
    if (predictedWon !== actualWon) {
      fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 10;
      log('Fast exit-tick calibration rejected: the market-feed digit did not match Deriv settlement. Re-learning required.');
      return;
    }
    if (fast.enabled) {
      if (k !== fast.k) {
        fast.enabled = false; fast.k = k; fast.streak = 1; fast.need = 6;
        log('Fast exit-tick offset changed; recalibrating before using early recovery.');
      }
      return;
    }
    if (fast.k === k) fast.streak++;
    else { fast.k = k; fast.streak = 1; }
    if (fast.streak >= fast.need) {
      fast.enabled = true;
      log('Ultra-fast exit reading enabled: Deriv entry/exit timestamps confirmed tick offset ' + fast.k + ' across ' + fast.streak + ' contracts.');
    }
  }
  function closeSharedContractFeed() {
    if (sharedContractFeed) { try { sharedContractFeed(); } catch (_) {} }
    sharedContractFeed = null;
  }
  function ensureSharedContractFeed() {
    if (sharedContractFeed || !running) return;
    try {
      sharedContractFeed = deps.subscribe({ proposal_open_contract: 1 }, data => {
        if (!data) return;
        if (data.error) {
          closeSharedContractFeed();
          // The shared stream is an optimization. Fall back to per-contract subscriptions.
          contractWatchers.forEach(w => w.openOwn());
          return;
        }
        const p = data.proposal_open_contract;
        if (!p) return;
        const watcher = contractWatchers.get(String(p.contract_id));
        if (watcher) watcher.handle({ proposal_open_contract: p }, true);
      });
    } catch (_) {
      closeSharedContractFeed();
      contractWatchers.forEach(w => w.openOwn());
    }
  }
  function watchContract(trade) {
    let ownUnsub = null, gotSharedUpdate = false, fallbackTimer = null, done = false;
    const handle = (data, fromShared) => {
      if (!data || !data.proposal_open_contract || trade.finalized || done) return;
      const p = data.proposal_open_contract;
      if (Number(p.contract_id) !== Number(trade.id)) return;
      if (fromShared) gotSharedUpdate = true;
      if (p.entry_spot_time !== undefined || p.entry_tick_time !== undefined) {
        setEntryEpoch(trade, p.entry_spot_time ?? p.entry_tick_time);
      }
      // New Deriv API uses exit_spot / exit_spot_time (legacy exit_tick fields are removed).
      const exitVal = p.exit_spot ?? p.exit_tick_display_value ?? p.exit_tick;
      if (!trade.earlyRead && (p.is_expired || p.is_sold || p.status === 'won' || p.status === 'lost' || p.status === 'sold') && exitVal !== undefined && exitVal !== null) {
        const d = digitFromSpot(exitVal, trade.pipDecimals);
        if (d !== null) handleEarlyDigit(trade, d, fromShared ? 'Deriv contract stream exit spot' : 'Deriv contract update exit spot');
      }
      if (p.is_sold || p.status === 'won' || p.status === 'lost' || (p.is_expired && p.status === 'sold')) finalize(trade, p);
    };
    const openOwn = () => {
      if (done || ownUnsub || trade.finalized) return;
      try {
        ownUnsub = deps.subscribe({ proposal_open_contract: 1, contract_id: trade.id }, data => {
          if (data && data.error) { if (/rate limit/i.test(data.error.message || '')) return; return; }
          handle(data, false);
        });
      } catch (_) { /* reconnect handler will retry */ }
    };
    const resetOwn = () => { if (ownUnsub) { try { ownUnsub(); } catch (_) {} ownUnsub = null; } };
    const cleanup = () => {
      if (done) return; done = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (ownUnsub) { try { ownUnsub(); } catch (_) {} ownUnsub = null; }
      contractWatchers.delete(String(trade.id));
    };
    contractWatchers.set(String(trade.id), { handle, openOwn, resetOwn });
    trade.watchUnsub = cleanup;
    ensureSharedContractFeed();
    // If the shared stream does not deliver promptly, open a dedicated fallback stream.
    fallbackTimer = setTimeout(() => { if (!done && !gotSharedUpdate && !trade.finalized) openOwn(); }, 1800);
  }
  function finalize(trade, p) {
    if (trade.finalized) return; trade.finalized = true;
    if (trade.watchUnsub) { try { trade.watchUnsub(); } catch (_) {} }
    if (trade.resolveFinal) { try { trade.resolveFinal(p); } catch (_) {} }
    const won = Number(p.profit) > 0;
    const profit = Number(p.profit) || 0;
    const earlyMismatch = trade.earlyRead && (trade.earlyWon !== won);
    learnExitOffset(trade, p, won);
    st.profit = round2(st.profit + profit); st.trades++;
    if (won) { st.wins++; st.stake = cfg.stake; st.recovery = 0; st.pattern = 0; }
    else {
      st.losses++;
      if (!trade.earlyLoss) {
        st.stake = round2(trade.stake * cfg.mult); st.recovery = trade.recovery + 1; st.pattern = 0;
        if (cfg.maxRecovery > 0 && st.recovery > cfg.maxRecovery) { st.recovery = 0; log('Maximum recovery steps reached; martingale stake retained while waiting for the next eligible momentum signal.'); }
        else if (cfg.immediate) pendingImmediate = true;
      }
    }
    updateRow(trade.row, won, profit, true);
    const elapsed = Math.round(now() - trade.startedAt);
    const exitDisplay = p.exit_spot ?? p.exit_tick_display_value ?? p.exit_tick ?? '—';
    const resultLag = trade.lossDetectedAt ? Math.round(now() - trade.lossDetectedAt) : null;
    log((won ? 'WON ' : 'LOST ') + profit.toFixed(2) + ' | exit ' + exitDisplay + ' | settlement observed ' + elapsed + ' ms after purchase' + (resultLag !== null ? ' (' + resultLag + ' ms after early result)' : '') + '.');
    if (earlyMismatch) { fastReadDisabled = true; log('WARNING: early exit reading disagreed with Deriv settlement. Fast tick reading disabled and bot stopped to protect recovery state.'); }
    if (current && current.id === trade.id) current = null;
    pushStats();
    if (ended) { completeStoppedRun(); return; }
    const stop = shouldStopBeforeBuy(st.stake);
    if (earlyMismatch) { end('Stopped after an early-result mismatch. Review the last contract before restarting.'); return; }
    if (stop) { end(stop); return; }
    if (!current && running && !manualPaused && !autoPaused && selectedBarrier !== null && pendingImmediate && cfg.immediate) {
      pendingImmediate = false;
      buy(st.stake, st.recovery, 'deferred-immediate', trade).catch(e => { pendingImmediate = true; log('Immediate recovery error: ' + e.message); });
      return;
    }
    if (!current && running && !manualPaused) { ensureQuote(st.stake); status(autoPaused ? 'Auto-paused — scanning' : 'Monitoring selected digit'); }
  }
  function onTick(t) {
    if (!running || manualPaused || t.symbol !== cfg.symbol) return;
    const d = digitFromQuote(t.quote, cfg.pipDecimals);
    const candidate = addMomentumTick(d);
    if (hooks.selection) hooks.selection(candidate, selectedBarrier, autoPaused);
    if (hooks.tick) hooks.tick(d);
    const arrivedAt = now();
    const tickItem = { seq: ++tickSequence, epoch: Number(t.epoch), tickId: t.tickId, digit: d, symbol: t.symbol, receivedAt: arrivedAt };
    if (Number.isFinite(tickItem.epoch)) { tickBuffer.push(tickItem); if (tickBuffer.length > 300) tickBuffer.shift(); }
    if (current && !fastReadDisabled) processTradeTick(current, tickItem);
    if (current || buying || autoPaused || selectedBarrier === null) return;
    if (pendingImmediate && cfg.immediate) { pendingImmediate = false; buy(st.stake, st.recovery, 'pending-immediate', current).catch(e => { pendingImmediate = true; log('Immediate recovery retry error: ' + e.message); }); return; }
    const isRecovery = st.recovery > 0;
    buy(st.stake, isRecovery, isRecovery ? 'eligible-recovery' : 'eligible-entry').catch(e => { log('Purchase error: ' + e.message); status('Purchase error'); });
  }
  offTick = deps.onTick(onTick);
  offReconnect = deps.onReconnect ? deps.onReconnect(() => { closeQuote(); closeSharedContractFeed(); contractWatchers.forEach(w => { w.resetOwn(); w.openOwn(); }); ensureSharedContractFeed(); if (running) { ensureQuote(current ? round2(current.stake * cfg.mult) : st.stake); st.pattern = 0; tickBuffer.length = 0; momentumTicks.length = 0; momentumBarrier = null; selectedBarrier = null; autoPaused = true; fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 3; log('Connection restored; contract monitoring and cached recovery quote re-established. Entry pattern restarted using fresh ticks.'); } else if (ended) completeStoppedRun(); }) : null;
  watchdog = setInterval(() => { if (running && !deps.isOpen()) status('Reconnecting'); }, 500);
  ensureQuote(st.stake); pushStats();
  const initialCandidate = refreshSelection();
  if (hooks.selection) hooks.selection(initialCandidate, selectedBarrier, autoPaused);
  status(autoPaused ? 'Auto-paused — scanning' : 'Monitoring selected digit');
  log('Started: Matches-only strategy. The bot selects the digit with the strongest positive frequency-rate momentum between the older 12 and latest 13 ticks, provided its appearance is at least 18% in the rolling 25-tick window. If no digit qualifies, it auto-pauses and keeps rescanning.');
  if (initialCandidate) buy(st.stake, false, 'initial-signal').catch(e => { log('Initial purchase error: ' + e.message); status('Purchase error'); });
  return {
    done,
    pause() { if (!running || manualPaused) return; manualPaused = true; closeQuote(); status('Paused'); log('Manually paused. Market ticks are ignored until Resume.'); },
    resume() { if (!running || !manualPaused) return; manualPaused = false; ensureQuote(st.stake); status(current ? 'Trade open' : (autoPaused ? 'Auto-paused — scanning' : 'Monitoring selected digit')); log('Resumed. Monitoring will refresh the 25-tick signal before the next purchase.'); },
    isPaused() { return manualPaused; },
    hasOpenContract() { return !!current; },
    updateConfig(next) {
      if (!manualPaused || !next || buying || (next.symbol && next.symbol !== cfg.symbol && current)) return false;
      const changed = !!(next.symbol && next.symbol !== cfg.symbol);
      const exitTimingChanged = changed || next.duration !== cfg.duration || next.prediction !== cfg.prediction || next.contract !== cfg.contract || next.pipDecimals !== cfg.pipDecimals;
      const patternChanged = exitTimingChanged || next.patternCount !== cfg.patternCount;
      Object.assign(cfg, next);
      closeQuote();
      if (patternChanged) st.pattern = 0;
      if (changed) { tickBuffer.length = 0; momentumTicks.length = 0; momentumBarrier = null; selectedBarrier = null; autoPaused = true; }
      if (exitTimingChanged) { fast.enabled = false; fast.k = null; fast.streak = 0; fast.need = 3; }
      if (!current && st.recovery === 0) st.stake = cfg.stake;
      ensureQuote(current ? round2(current.stake * cfg.mult) : st.stake);
      return true;
    },
    stop() { if (running) end('Stopped by user. Any purchased contract remains open on Deriv and will settle normally.'); },
  };
}
if (typeof module !== 'undefined') module.exports = { startProMatcherEngine };
