/* Pro Matcher engine — isolated from the other AlgoTrade bots.
 * Immediate recovery uses a live cached proposal for the anticipated next stake.
 * It can act on the deterministic exit digit when Deriv reports an expired contract,
 * then reconciles the provisional result against the final sold update.
 */
function startProMatcherEngine(deps, cfg, hooks) {
  hooks = hooks || {};
  const log = hooks.log || (() => {}), status = hooks.status || (() => {}), stats = hooks.stats || (() => {}), tradeHook = hooks.trade || (() => {});
  const now = () => performance.now();
  const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const st = { stake: cfg.stake, recovery: 0, profit: 0, trades: 0, wins: 0, losses: 0, pattern: 0 };
  let running = true, manualPaused = false, ended = false, buying = false, current = null, quote = null, pendingImmediate = false;
  let offTick = null, offReconnect = null, watchdog = null, lastBuyConfirmedAt = null, pendingLossAt = null;
  const tickBuffer = []; let tickSequence = 0; let fastReadDisabled = false;
  const rows = new Map();
  const trackedContracts = new Set();
  const contractWatchers = new Map();
  let sharedContractFeed = null;
  const isOpen = () => deps.isOpen ? deps.isOpen() : true;
  async function waitForConnection() { const started = Date.now(); while (!isOpen()) { if (!running || Date.now() - started > 180000) throw new Error('Deriv connection is unavailable.'); await pause(200); } }
  const qKey = stake => round2(stake).toFixed(2);
  const contractType = () => cfg.contract;
  const proposalReq = stake => ({ proposal: 1, amount: round2(stake), basis: 'stake', contract_type: contractType(), currency: cfg.currency, underlying_symbol: cfg.symbol, duration: cfg.duration, duration_unit: 't', barrier: String(cfg.prediction) });
  function closeQuote() { if (quote && quote.unsub) { try { quote.unsub(); } catch (_) {} } quote = null; }
  function openQuote(stake) {
    closeQuote();
    const q = { stake: round2(stake), proposal: null, updatedAt: 0, error: null, unsub: null };
    try { q.unsub = deps.subscribe(proposalReq(q.stake), data => { if (data.error) { q.error = data.error.message; q.proposal = null; } else if (data.proposal) { q.proposal = data.proposal; q.updatedAt = now(); q.error = null; } }); }
    catch (e) { q.error = e.message; }
    quote = q;
    return q;
  }
  function ensureQuote(stake) { if (!quote || qKey(quote.stake) !== qKey(stake)) openQuote(stake); }
  function pushStats() { stats({ profit: st.profit, trades: st.trades, wins: st.wins, losses: st.losses, stake: st.stake, recovery: st.recovery, pattern: st.pattern }); }
  function makeRow(id, stake, recovery) { const r = { id, stake, recovery, contract: cfg.contract, prediction: cfg.prediction, status: 'open', profit: null, confirmed: false }; rows.set(id, r); tradeHook({ ...r }); return r; }
  function updateRow(r, won, profit, confirmed) { r.status = won ? 'won' : 'lost'; r.profit = round2(profit); r.confirmed = !!confirmed; tradeHook({ ...r }); }
  function digitFromQuote(q, placesOverride) { const places = Math.max(0, Number(placesOverride === undefined ? cfg.pipDecimals : placesOverride) || 0); return Number(Number(q).toFixed(places).slice(-1)); }
  function isWinDigit(d, trade) { const type = trade ? trade.contract : cfg.contract; const prediction = trade ? trade.prediction : cfg.prediction; return type === 'DIGITMATCH' ? d === Number(prediction) : d !== Number(prediction); }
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
  async function getProposal(stake, forceFresh) {
    const q = quote;
    if (!forceFresh && q && qKey(q.stake) === qKey(stake) && q.proposal) return q.proposal;
    let lastError;
    for (let i=0;i<5;i++) { try { await waitForConnection(); const res = await deps.send(proposalReq(stake)); if (!res.proposal) throw new Error(res.error?.message || 'No proposal returned by Deriv.'); return res.proposal; } catch(e) { lastError=e; if (!(e && (e.notSent || e.connectionLost || /rate limit/i.test(e.message||''))) || i===4) throw e; await pause(e.notSent||e.connectionLost?150:500); } }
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
    if (manualPaused) { if (recovery && cfg.immediate) pendingImmediate = true; return false; }
    const stop = shouldStopBeforeBuy(stake); if (stop) { end(stop); return false; }
    buying = true;
    // Keep the critical recovery path free of synchronous dashboard work.
    if (recovery && cause === 'early-loss') setTimeout(() => { if (buying && running) status('Recovery purchase'); }, 0);
    else status(recovery ? 'Recovery purchase' : 'Purchasing');
    const startAt = now();
    const buyStartSeq = tickSequence;
    try {
      let result = null, lastBuyError = null;
      const sentEpoch = Math.floor(Date.now()/1000);
      let forceFreshProposal = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!running) return false;
        if (manualPaused) { if (recovery && cfg.immediate) pendingImmediate = true; return false; }
        const proposal = await getProposal(stake, forceFreshProposal);
        forceFreshProposal = false;
        if (!running) return false;
        if (manualPaused) { if (recovery && cfg.immediate) pendingImmediate = true; return false; }
        try {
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
          if (quoteProblem) { closeQuote(); openQuote(stake); forceFreshProposal = true; }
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
      const row = makeRow(id, stake, recovery);
      const startEpoch = Number(result.buy.start_time || result.buy.purchase_time || Math.floor(Date.now() / 1000));
      let resolveFinal;
      const finalPromise = new Promise(resolve => { resolveFinal = resolve; });
      current = { id, row, stake, recovery, contract: cfg.contract, prediction: cfg.prediction, duration: cfg.duration, pipDecimals: cfg.pipDecimals, symbol: cfg.symbol, earlyRead: false, earlyLoss: false, earlyWon: null, earlyDigit: null, startEpoch, exitTicks: 0, lastExitEpoch: null, seenTickIds: new Set(), startedAt: now(), buyLatency: now() - startAt, buyStartSeq, watchUnsub: null, finalized: false, finalPromise, resolveFinal };
      lastBuyConfirmedAt = now();
      if (hooks.speed) hooks.speed(Math.round(now() - startAt));
      if (recovery && pendingLossAt !== null) { if (hooks.recoveryLatency) hooks.recoveryLatency(Math.round(now() - pendingLossAt)); pendingLossAt = null; }
      log((recovery ? 'Recovery' : 'Pattern') + ' contract purchased. Stake ' + stake.toFixed(2) + ', contract #' + id + '. Buy response ' + Math.round(current.buyLatency) + ' ms.');
      // Prime the next expected stake while this contract is running.
      const next = round2(stake * cfg.mult);
      ensureQuote(next);
      const activeTrade = current;
      watchContract(activeTrade);
      // Replay ticks that arrived while the buy response was in flight. This closes the timing gap
      // between Deriv accepting the purchase and the browser receiving its confirmation.
      if (!fastReadDisabled) {
        const missed = tickBuffer.filter(x => x.seq > activeTrade.buyStartSeq && x.epoch >= activeTrade.startEpoch);
        setTimeout(() => { if (!activeTrade.finalized) missed.forEach(x => processExitTick(activeTrade, x)); }, 0);
      }
      status(recovery ? 'Recovery trade open' : 'Trade open');
      return true;
    } finally { buying = false; if (ended && !current) completeStoppedRun(); }
  }
  function handleEarlyDigit(trade, d, source) {
    if (!trade || trade.finalized || trade.earlyRead || fastReadDisabled) return;
    const won = isWinDigit(d, trade);
    trade.earlyRead = true; trade.earlyWon = won; trade.earlyDigit = d;
    if (won) return;
    trade.earlyLoss = true; pendingLossAt = now();
    st.stake = round2(trade.stake * cfg.mult); st.recovery += 1; st.pattern = 0;
    const maxReached = cfg.maxRecovery > 0 && st.recovery > cfg.maxRecovery;
    const nextStop = shouldStopBeforeBuy(st.stake);

    // Launch the recovery request immediately from the exit-tick callback. Do this
    // before dashboard updates, logging, or other non-critical work. The next-stake
    // proposal is already being streamed while the current contract is open.
    let recoveryTask = null;
    if (cfg.immediate && !maxReached && !nextStop && running && !manualPaused) {
      if (current && current.id === trade.id) current = null;
      pendingImmediate = false;
      recoveryTask = buy(st.stake, st.recovery, 'early-loss', trade).catch(e => {
        pendingImmediate = true;
        log('Immediate recovery error: ' + e.message);
        if (running) status('Recovery error');
      });
    } else if (cfg.immediate && !maxReached && !nextStop) {
      pendingImmediate = true;
    } else if (maxReached) {
      st.recovery = 0; st.pattern = 0;
    }

    // Non-critical UI work happens only after the recovery request has been started.
    pushStats();
    if (recoveryTask) log('Losing exit digit ' + d + ' identified by ' + source + '. Immediate recovery request dispatched.');
    else if (maxReached) {
      status('Waiting for pattern');
      log('Maximum recovery steps reached; waiting for a fresh entry pattern with martingale stake retained.');
    } else if (nextStop) end(nextStop);
  }
  function processExitTick(trade, item) {
    if (!trade || trade.finalized || trade.earlyRead || fastReadDisabled || !Number.isFinite(item.epoch)) return;
    if (item.seq !== undefined && item.seq <= trade.buyStartSeq) return;
    if (item.epoch < trade.startEpoch) return;
    if (item.tickId !== undefined && item.tickId !== null) {
      const key = String(item.tickId); if (trade.seenTickIds.has(key)) return; trade.seenTickIds.add(key);
    } else { if (item.epoch === trade.lastExitEpoch) return; }
    trade.lastExitEpoch = item.epoch; trade.exitTicks++;
    if (trade.exitTicks >= trade.duration) handleEarlyDigit(trade, item.digit, 'live exit tick');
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
      const exitVal = p.exit_tick_display_value ?? p.exit_tick;
      if (!trade.earlyRead && (p.is_expired || p.is_sold) && exitVal !== undefined && exitVal !== null) {
        const d = digitFromQuote(exitVal, trade.pipDecimals);
        handleEarlyDigit(trade, d, fromShared ? 'shared contract stream' : 'contract update');
      }
      if (p.is_sold || (p.is_expired && p.status === 'sold')) finalize(trade, p);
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
    st.profit = round2(st.profit + profit); st.trades++;
    if (won) { st.wins++; st.stake = cfg.stake; st.recovery = 0; st.pattern = 0; }
    else {
      st.losses++;
      if (!trade.earlyLoss) {
        st.stake = round2(trade.stake * cfg.mult); st.recovery = trade.recovery + 1; st.pattern = 0;
        if (cfg.maxRecovery > 0 && st.recovery > cfg.maxRecovery) { st.recovery = 0; log('Maximum recovery steps reached; waiting for a fresh entry pattern with martingale stake retained.'); }
        else if (cfg.immediate) pendingImmediate = true;
      }
    }
    updateRow(trade.row, won, profit, true);
    const elapsed = Math.round(now() - trade.startedAt);
    log((won ? 'WON ' : 'LOST ') + profit.toFixed(2) + ' | exit ' + (p.exit_tick_display_value ?? p.exit_tick ?? '—') + ' | settlement observed ' + elapsed + ' ms after purchase.');
    if (earlyMismatch) { fastReadDisabled = true; log('WARNING: early exit reading disagreed with Deriv settlement. Fast tick reading disabled and bot stopped to protect recovery state.'); }
    if (current && current.id === trade.id) current = null;
    pushStats();
    if (ended) { completeStoppedRun(); return; }
    const stop = shouldStopBeforeBuy(st.stake);
    if (earlyMismatch) { end('Stopped after an early-result mismatch. Review the last contract before restarting.'); return; }
    if (stop) { end(stop); return; }
    if (!current && running && !manualPaused && pendingImmediate && cfg.immediate) {
      pendingImmediate = false;
      buy(st.stake, st.recovery, 'deferred-immediate', trade).catch(e => { pendingImmediate = true; log('Immediate recovery error: ' + e.message); });
      return;
    }
    if (!current && running && !manualPaused) { ensureQuote(st.stake); status('Waiting for pattern'); }
  }
  function onTick(t) {
    if (!running || manualPaused || t.symbol !== cfg.symbol) return;
    const d = digitFromQuote(t.quote, cfg.pipDecimals);
    if (hooks.tick) hooks.tick(d);
    const tickItem = { seq: ++tickSequence, epoch: Number(t.epoch), tickId: t.tickId, digit: d };
    if (Number.isFinite(tickItem.epoch)) { tickBuffer.push(tickItem); if (tickBuffer.length > 40) tickBuffer.shift(); }
    if (current && !fastReadDisabled) processExitTick(current, tickItem);
    if (current || buying) return;
    if (pendingImmediate && cfg.immediate) { pendingImmediate = false; buy(st.stake, st.recovery, 'pending-immediate', current).catch(e => { pendingImmediate = true; log('Immediate recovery retry error: ' + e.message); }); return; }
    if (d !== Number(cfg.prediction)) st.pattern++; else st.pattern = 0;
    if (hooks.pattern) hooks.pattern(st.pattern, cfg.patternCount);
    if (st.pattern >= cfg.patternCount) {
      const isRecovery = st.recovery > 0;
      st.pattern = 0;
      buy(st.stake, isRecovery, 'pattern').catch(e => { log('Purchase error: ' + e.message); status('Purchase error'); });
    }
  }
  offTick = deps.onTick(onTick);
  offReconnect = deps.onReconnect ? deps.onReconnect(() => { closeQuote(); closeSharedContractFeed(); contractWatchers.forEach(w => { w.resetOwn(); w.openOwn(); }); ensureSharedContractFeed(); if (running) { ensureQuote(current ? round2(current.stake * cfg.mult) : st.stake); st.pattern = 0; tickBuffer.length = 0; log('Connection restored; contract monitoring and cached recovery quote re-established. Entry pattern restarted using fresh ticks.'); } else if (ended) completeStoppedRun(); }) : null;
  watchdog = setInterval(() => { if (running && !deps.isOpen()) status('Reconnecting'); }, 500);
  ensureQuote(st.stake); pushStats(); status('Waiting for pattern');
  log('Started: waiting for ' + cfg.patternCount + ' consecutive digits WITHOUT barrier ' + cfg.prediction + ', then ' + (cfg.contract === 'DIGITMATCH' ? 'Matches ' : 'Differs ') + cfg.prediction + '.');
  return {
    done,
    pause() { if (!running || manualPaused) return; manualPaused = true; closeQuote(); status('Paused'); log('Manually paused. Market ticks are ignored until Resume.'); },
    resume() { if (!running || !manualPaused) return; manualPaused = false; ensureQuote(st.stake); status(current ? 'Trade open' : 'Waiting for pattern'); log('Resumed.'); if (!current && pendingImmediate && cfg.immediate) { pendingImmediate = false; buy(st.stake, st.recovery, 'resumed-immediate', current).catch(e => { pendingImmediate = true; log('Immediate recovery error: ' + e.message); }); } },
    isPaused() { return manualPaused; },
    hasOpenContract() { return !!current; },
    updateConfig(next) { if (!manualPaused || !next || buying || (next.symbol && next.symbol !== cfg.symbol && current)) return false; const changed = next.symbol && next.symbol !== cfg.symbol; const patternChanged = changed || next.prediction !== cfg.prediction || next.contract !== cfg.contract || next.patternCount !== cfg.patternCount; Object.assign(cfg,next); closeQuote(); if(patternChanged) st.pattern=0; if(changed) tickBuffer.length=0; if(!current && st.recovery===0) st.stake=cfg.stake; ensureQuote(current ? round2(current.stake * cfg.mult) : st.stake); return true; },
    stop() { if (running) end('Stopped by user. Any purchased contract remains open on Deriv and will settle normally.'); },
  };
}
if (typeof module !== 'undefined') module.exports = { startProMatcherEngine };
