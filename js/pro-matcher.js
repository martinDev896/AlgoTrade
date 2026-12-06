// Pro Matcher UI. Follows the Sniper Trader layout and reuses the app's one shared tick feed.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const tab = $('tab-pro-matcher');
  if (!tab) return;

  const el = {
    marketLine: $('pm-market-line'), banner: $('pm-banner'), hint: $('pm-hint'),
    contract: $('pm-contract'), digit: $('pm-digit'), pattern: $('pm-pattern'), duration: $('pm-duration'),
    stake: $('pm-stake'), mult: $('pm-mult'), maxRecovery: $('pm-max-recovery'), maxStake: $('pm-max-stake'),
    tp: $('pm-tp'), sl: $('pm-sl'), immediate: $('pm-immediate'),
    run: $('pm-run'), stop: $('pm-stop'), pause: $('pm-pause'), status: $('pm-status'), message: $('pm-message'),
    profit: $('pm-profit'), last: $('pm-last'), nextStake: $('pm-next-stake'), recovery: $('pm-recovery-step'),
    trades: $('pm-trades'), wins: $('pm-wins'), losses: $('pm-losses'), patternProgress: $('pm-pattern-progress'), speed: $('pm-speed'),
    log: $('pm-log'), histBody: $('pm-hist-body'), histEmpty: $('pm-hist-empty'),
    digitsRow: $('pm-digits-row'), digitsLabel: $('pm-digits-label'), digitsNote: $('pm-digits-note'),
    marketSelect: $('pm-market-select'), windowSelect: $('pm-window')
  };

  let session = null, sessionSymbol = null, historySymbol = null, history = [], cellRefs = [], historySeq = 0;
  let previousProfit = 0, previousTrades = 0, digitRenderScheduled = false;
  const WINDOW_CHOICES = [1000, 500, 250, 100, 50, 25];
  const WINDOW_KEY = 'algotrade.digitWindow';
  let digitWindow = (() => { try { const n = Number(localStorage.getItem(WINDOW_KEY)); return WINDOW_CHOICES.includes(n) ? n : 1000; } catch (_) { return 1000; } })();
  const GREEN = '#2ECC8F', RED = '#FF5C5C', BLUE = '#4DA3FF', YELLOW = '#F4C430', GREY = '#BFC5CE';

  const symbolMeta = symbol => (AppState.allSymbols || []).find(s => s.symbol === symbol) || null;
  const isSynthetic = meta => !!meta && meta.marketCode === 'synthetic_index';
  const decimalPlaces = meta => { const p = meta ? String(meta.pipSize) : '0.01'; const i = p.indexOf('.'); return i < 0 ? 0 : p.length - i - 1; };
  const tabVisible = () => !tab.classList.contains('hidden');
  function showMessage(text) { el.message.textContent = text || ''; el.message.classList.toggle('hidden', !text); }
  function log(text) { console.debug('[Pro Matcher] ' + text); if (/^(timing:|speed:)/i.test(text)) return; el.log.textContent = new Date().toLocaleTimeString() + '  ' + text + '\n' + el.log.textContent; }
  function setStatus(text) {
    el.status.textContent = text;
    el.status.classList.toggle('running', !/^(Idle|Stopped|Paused|Auto-paused|Reconnecting)/.test(text));
    el.status.classList.toggle('warn', /^Reconnecting|error/i.test(text));
    el.status.classList.toggle('auto-paused', /^Auto-paused/.test(text));
  }
  const signed = n => (n > 0 ? '+' : '') + Number(n).toFixed(2);
  function tone(node, value) { node.classList.toggle('sniper-pos', value > 0); node.classList.toggle('sniper-neg', value < 0); }
  function resetStats(stake) {
    previousProfit = 0; previousTrades = 0;
    el.profit.textContent = '0.00'; tone(el.profit, 0); el.last.textContent = ''; tone(el.last, 0);
    el.nextStake.textContent = Number(stake).toFixed(2); el.recovery.textContent = '0';
    el.trades.textContent = '0'; el.wins.textContent = '0'; el.losses.textContent = '0';
    historySeq = 0; el.histBody.innerHTML = ''; el.histEmpty.classList.remove('hidden');
  }
  function renderStats(s) {
    el.profit.textContent = signed(s.profit); tone(el.profit, s.profit);
    if (s.trades > previousTrades) { const delta = Math.round((s.profit - previousProfit) * 100) / 100; el.last.textContent = 'last trade ' + signed(delta); tone(el.last, delta); }
    previousProfit = s.profit; previousTrades = s.trades;
    el.nextStake.textContent = Number(s.stake).toFixed(2); el.recovery.textContent = String(s.recovery);
    el.trades.textContent = String(s.trades); el.wins.textContent = String(s.wins); el.losses.textContent = String(s.losses);
    if (!el.patternProgress.textContent) el.patternProgress.textContent = 'Scanning 25 ticks…';
  }
  function addTrade(r) {
    if (!r || !r.id) return;
    let tr = el.histBody.querySelector('tr[data-row-id="' + String(r.id).replace(/"/g, '') + '"]');
    if (!tr) { tr = document.createElement('tr'); tr.dataset.rowId = r.id; historySeq++; el.histBody.insertBefore(tr, el.histBody.firstChild); el.histEmpty.classList.add('hidden'); }
    const status = r.status === 'won' ? 'won' : r.status === 'lost' ? 'lost' : 'open';
    const contractName = (r.contract === 'DIGITMATCH' ? 'Matches ' : 'Differs ') + r.prediction;
    tr.innerHTML = '<td>' + historySeq + '</td><td class="txt">' + (r.recovery ? 'Recovery' : 'Entry') + '</td><td class="txt">' + contractName + '</td><td class="r">' + Number(r.stake).toFixed(2) + '</td><td class="' + (status === 'won' ? 'ph-won' : status === 'lost' ? 'ph-lost' : 'ph-open') + '">' + (status === 'open' ? 'Open' : status === 'won' ? 'Won' : 'Lost') + '</td><td class="r">' + (r.profit === null ? '—' : signed(r.profit) + (r.confirmed === false ? '*' : '')) + '</td>';
  }

  // The digit widget deliberately uses the same markup, colour ranking and window choices as Sniper Trader.
  function buildDigitCells() {
    el.digitsRow.innerHTML = ''; cellRefs = [];
    for (let d = 0; d <= 9; d++) {
      const cell = document.createElement('div'); cell.className = 'digit-cell';
      cell.innerHTML = '<svg viewBox="0 0 44 44" class="digit-ring"><circle cx="22" cy="22" r="18" class="digit-ring-bg" /><circle cx="22" cy="22" r="14" class="digit-fill" fill="none" /><circle cx="22" cy="22" r="18" class="digit-ring-fg" transform="rotate(-90 22 22)" /><text x="22" y="27" class="digit-ring-text">' + d + '</text></svg><span class="digit-pct">0.0%</span><span class="digit-cursor hidden"></span>';
      el.digitsRow.appendChild(cell);
      cellRefs.push({ root: cell, ring: cell.querySelector('.digit-ring-fg'), fill: cell.querySelector('.digit-fill'), text: cell.querySelector('.digit-ring-text'), pct: cell.querySelector('.digit-pct'), cursor: cell.querySelector('.digit-cursor') });
    }
  }
  function renderDigits() {
    if (cellRefs.length !== 10) buildDigitCells();
    const shown = history.length > digitWindow ? history.slice(-digitWindow) : history;
    const counts = new Array(10).fill(0); shown.forEach(d => { if (Number.isInteger(d) && d >= 0 && d <= 9) counts[d]++; });
    const ranks = Array.from(new Set(counts)).sort((a, b) => b - a);
    const most = ranks[0], least = ranks[ranks.length - 1], secondMost = ranks.length > 1 ? ranks[1] : null, secondLeast = ranks.length > 1 ? ranks[ranks.length - 2] : null;
    const last = history.length ? history[history.length - 1] : null, circumference = 2 * Math.PI * 18, total = shown.length || 1;
    for (let d = 0; d < 10; d++) {
      const r = cellRefs[d], pct = counts[d] / total * 100;
      let color = ranks.length < 2 ? GREY : counts[d] === most ? GREEN : counts[d] === least ? RED : counts[d] === secondMost ? BLUE : counts[d] === secondLeast ? YELLOW : GREY;
      r.ring.setAttribute('stroke', color); r.ring.setAttribute('stroke-dasharray', circumference); r.ring.setAttribute('stroke-dashoffset', circumference - pct / 100 * circumference);
      r.fill.setAttribute('fill', color === GREEN || color === RED ? color : 'none'); r.fill.setAttribute('fill-opacity', '0.9'); r.text.setAttribute('fill', '#1A1D22');
      r.pct.textContent = pct.toFixed(1) + '%'; r.root.classList.toggle('digit-cell-active', last === d); r.cursor.classList.toggle('hidden', last !== d);
    }
  }
  async function loadHistory(symbol) {
    const meta = symbolMeta(symbol); historySymbol = symbol; history = []; renderDigits();
    try {
      const res = await derivAPI.send({ ticks_history: symbol, style: 'ticks', count: 1000, end: 'latest' });
      const prices = (res.history && res.history.prices) || res.prices || [];
      if (historySymbol === symbol) { const places = decimalPlaces(meta); history = prices.map(p => Number(Number(p).toFixed(places).slice(-1))); renderDigits(); }
    } catch (e) { console.warn('Pro Matcher digit history failed:', e.message); }
  }
  function populateMarkets() {
    const list = (AppState.allSymbols || []).filter(isSynthetic); el.marketSelect.innerHTML = '';
    const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose a synthetic index…'; el.marketSelect.appendChild(placeholder);
    list.forEach(s => { const option = document.createElement('option'); option.value = s.symbol; option.textContent = s.displayName; el.marketSelect.appendChild(option); });
    syncMarket();
  }
  function syncMarket() {
    const meta = symbolMeta(AppState.selectedSymbol), ok = isSynthetic(meta);
    el.marketSelect.value = ok ? meta.symbol : ''; el.marketLine.textContent = ok ? meta.displayName : 'No synthetic index selected';
    el.digitsNote.classList.toggle('hidden', ok);
    el.digitsLabel.textContent = 'Last digit distribution — last ' + digitWindow.toLocaleString('en-US') + ' ticks' + (ok ? ' · ' + meta.displayName : '');
    if (ok && tabVisible() && historySymbol !== meta.symbol) loadHistory(meta.symbol);
    if (!ok) { history = []; historySymbol = null; renderDigits(); }
  }
  function setWindow(n) {
    if (session && n !== 25) { el.windowSelect.value = '25'; return; }
    if (!WINDOW_CHOICES.includes(n) || n === digitWindow) return;
    digitWindow = n; try { localStorage.setItem(WINDOW_KEY, String(n)); } catch (_) {}
    el.windowSelect.value = String(n); syncMarket(); renderDigits();
  }
  el.windowSelect.value = String(digitWindow);
  el.windowSelect.addEventListener('change', () => setWindow(Number(el.windowSelect.value)));
  el.marketSelect.addEventListener('change', () => {
    const symbol = el.marketSelect.value; if (!symbol) return;
    if (session && !session.isPaused()) { showMessage('Pause Pro Matcher before changing its market.'); el.marketSelect.value = sessionSymbol || ''; return; }
    const meta = symbolMeta(symbol); if (!meta) return;
    if (session) {
      const next = readConfig(symbol);
      if (!session.updateConfig(next)) { el.marketSelect.value = sessionSymbol || ''; showMessage('The market cannot be changed while a purchase or contract is in progress. Wait for it to settle, then try again.'); return; }
      sessionSymbol = symbol;
    }
    if (typeof selectSymbol === 'function') selectSymbol(symbol, meta.displayName);
    syncMarket(); showMessage('');
  });
  function scheduleDigitRender() {
    if (!tabVisible() || digitRenderScheduled) return;
    digitRenderScheduled = true;
    requestAnimationFrame(() => {
      digitRenderScheduled = false;
      if (tabVisible()) renderDigits();
    });
  }
  document.addEventListener('algotrade:tick', e => {
    const t = e.detail; if (!t || t.symbol !== historySymbol) return;
    const meta = symbolMeta(historySymbol); history.push(Number(Number(t.quote).toFixed(decimalPlaces(meta)).slice(-1)));
    if (history.length > 1000) history.shift();
    scheduleDigitRender();
  });

  for (let d = 0; d <= 9; d++) { const o = document.createElement('option'); o.value = String(d); o.textContent = String(d); el.digit.appendChild(o); }
  function readConfig(symbolOverride) {
    const symbol = symbolOverride || AppState.selectedSymbol, meta = symbolMeta(symbol), account = (AppState.accounts || []).find(a => a.account_id === AppState.activeAccountId);
    return { symbol, pipDecimals: decimalPlaces(meta), currency: account ? account.currency : 'USD', contract: 'DIGITMATCH', prediction: 0, patternCount: 1, initialDigits: history.slice(-25), duration: Number(el.duration.value), stake: Number(el.stake.value), mult: Number(el.mult.value), maxRecovery: Number(el.maxRecovery.value), maxStake: Number(el.maxStake.value), tp: Number(el.tp.value), sl: Number(el.sl.value), immediate: true, hardStop: true };
  }
  function validate(c) {
    if (!isSynthetic(symbolMeta(c.symbol))) return 'Choose a synthetic index using the digit widget market selector.';
    if (!Number.isInteger(c.duration) || c.duration < 1 || c.duration > 10) return 'Contract duration must be between 1 and 10 ticks.';
    if (!(c.stake >= 0.35) || !(c.mult >= 1)) return 'Stake must be at least 0.35 and multiplier at least 1.';
    if (!Number.isInteger(c.maxRecovery) || c.maxRecovery < 0) return 'Maximum recovery must be zero or greater.';
    if (!(c.maxStake >= c.stake) || !(c.tp > 0) || !(c.sl > 0)) return 'Check maximum stake, take profit and stop loss.';
    return '';
  }
  function lockInputs(lock) { [el.duration, el.stake, el.mult, el.maxRecovery, el.maxStake, el.tp, el.sl].forEach(n => n.disabled = lock); }
  function controls(active) {
    el.run.disabled = active; el.stop.disabled = !active; el.pause.disabled = !active;
    el.pause.textContent = session && session.isPaused() ? '▶ Resume' : 'Ⅱ Pause';
    lockInputs(active && !(session && session.isPaused()));
    el.marketSelect.disabled = active && !(session && session.isPaused());
  }
  function sendWithDiagnosis(req) {
    return new Promise((resolve, reject) => {
      const ws = derivAPI.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) { const e = new Error('WebSocket is not open'); e.notSent = true; reject(e); return; }
      let done = false, watch = null, timer = null;
      const finish = (fn, value) => { if (done) return; done = true; clearInterval(watch); clearTimeout(timer); fn(value); };
      watch = setInterval(() => { if (derivAPI.ws !== ws || ws.readyState !== WebSocket.OPEN) { const e = new Error('Connection lost while waiting for Deriv'); e.connectionLost = true; finish(reject, e); } }, 100);
      timer = setTimeout(() => { const e = new Error('Deriv request timed out'); e.timeout = true; finish(reject, e); }, 20000);
      derivAPI.send(req).then(r => finish(resolve, r), e => finish(reject, e));
    });
  }
  function buildDeps() {
    return {
      send: sendWithDiagnosis, subscribe: (req, cb) => derivAPI.subscribe(req, cb),
      onTick: fn => { const h = e => fn(e.detail); document.addEventListener('algotrade:tick', h, true); return () => document.removeEventListener('algotrade:tick', h, true); },
      onReconnect: fn => { const h = () => fn(); document.addEventListener('algotrade:reconnected', h); return () => document.removeEventListener('algotrade:reconnected', h); },
      isOpen: () => !!derivAPI.ws && derivAPI.ws.readyState === WebSocket.OPEN,
      socketId: () => derivAPI.ws || null
    };
  }

  el.run.addEventListener('click', async () => {
    if (session || el.run.disabled) return;
    const c = readConfig(), err = validate(c); if (err) { showMessage(err); return; }
    if (!derivAPI.ws || derivAPI.ws.readyState !== WebSocket.OPEN) { showMessage('Connect to Deriv before starting Pro Matcher.'); return; }
    if (AppState.selectedSymbol !== c.symbol) { const m = symbolMeta(c.symbol); if (typeof selectSymbol === 'function') selectSymbol(c.symbol, m.displayName); }
    el.run.disabled = true;
    setWindow(25);
    if (historySymbol !== c.symbol || history.length < 25) await loadHistory(c.symbol);
    c.initialDigits = history.slice(-25);
    showMessage(''); resetStats(c.stake); el.log.textContent = 'Started. Scanning the latest 25 ticks for a Matches digit with rising momentum and at least 18% appearance.';
    el.speed.textContent = '—'; sessionSymbol = c.symbol;
    session = startProMatcherEngine(buildDeps(), c, {
      log, status: setStatus, stats: renderStats, trade: addTrade,
      tick: d => { /* the shared digit widget owns visual tick history */ },
      pattern: () => {},
      selection: (candidate, digit, paused) => { el.patternProgress.textContent = candidate ? ('Matches ' + digit + ' · ' + candidate.appearance.toFixed(1) + '%') : (paused ? 'Auto-paused · rescanning' : 'Scanning 25 ticks…'); },
      speed: ms => { el.speed.textContent = 'buy ' + ms + ' ms'; },
      recoveryDispatch: info => { if (info && Number.isFinite(info.detectedToDispatchMs)) el.speed.textContent = 'sent ' + info.detectedToDispatchMs + ' ms'; },
      recoveryLatency: ms => { el.speed.textContent = 'confirmed ' + ms + ' ms'; }
    });
    controls(true);
    session.done.finally(() => { session = null; controls(false); setStatus('Stopped'); });
  });
  el.pause.addEventListener('click', () => {
    if (!session) return;
    if (session.isPaused()) {
      const c = readConfig(), err = validate(c); if (err) { showMessage(err); return; }
      const oldSymbol = sessionSymbol;
      if (!session.updateConfig(c)) { el.marketSelect.value = sessionSymbol || ''; showMessage('A purchase or contract is still in progress, so the selected settings cannot yet be applied. Wait for it to settle, then resume.'); return; }
      if (oldSymbol !== c.symbol) { sessionSymbol = c.symbol; const m = symbolMeta(c.symbol); if (m && typeof selectSymbol === 'function') selectSymbol(m.symbol, m.displayName); }
      showMessage(''); session.resume();
    } else session.pause();
    controls(true);
  });
  el.stop.addEventListener('click', () => { if (session) session.stop(); });
  document.addEventListener('algotrade:account-ready', () => { if (session) { showMessage('Account changed. Pro Matcher is stopping to protect account separation.'); session.stop(); } setTimeout(populateMarkets, 500); });
  document.addEventListener('algotrade:tab-shown', e => { if (e.detail && e.detail.tab === 'pro-matcher') { populateMarkets(); if (historySymbol !== AppState.selectedSymbol && AppState.selectedSymbol) loadHistory(AppState.selectedSymbol); } });
  document.addEventListener('algotrade:symbol-selected', e => {
    if (session && e.detail && e.detail.symbol !== sessionSymbol && !session.isPaused()) { showMessage('The shared market changed. Pro Matcher is stopping.'); session.stop(); }
    if (!session || session.isPaused()) syncMarket();
  });
  if (AppState.allSymbols && AppState.allSymbols.length) populateMarkets();
  renderDigits();
})();
