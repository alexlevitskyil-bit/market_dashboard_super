const WATCHLIST = ['AAPL', 'MSFT', 'NVDA', 'AMD'];
const REFRESH_MS = 5 * 60 * 1000;
const QUOTE_ENDPOINT = 'https://stooq.com/q/l/?f=sd2t2ohlcv&h&e=csv&s=';
const HISTORY_ENDPOINT = 'https://stooq.com/q/d/l/?i=d&s=';
const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const progress = new Map();

const cards = document.querySelector('#cards');
const statusBox = document.querySelector('#status');
const watchlist = document.querySelector('#watchlist');
document.querySelector('#refresh-now').addEventListener('click', () => refreshAll('manual refresh'));
watchlist.textContent = WATCHLIST.join(' • ');
document.addEventListener('DOMContentLoaded', () => refreshAll('initial load'));
setInterval(() => refreshAll('scheduled refresh'), REFRESH_MS);

async function refreshAll(reason) {
  setStatus(`Refreshing ${WATCHLIST.length} symbols from Stooq (${reason})...`);
  const snapshots = await Promise.all(WATCHLIST.map(loadMarketSnapshot));
  cards.innerHTML = '';
  snapshots.forEach(renderCard);
  setStatus(`Last refresh ${new Date().toLocaleTimeString()} • next automatic refresh in ${Math.round(REFRESH_MS / 60000)} minutes.`);
}

async function loadMarketSnapshot(symbol) {
  try {
    const [quoteRows, historyRows] = await Promise.all([fetchCsv(`${QUOTE_ENDPOINT}${encodeURIComponent(`${symbol.toLowerCase()}.us`)}`), fetchCsv(`${HISTORY_ENDPOINT}${encodeURIComponent(`${symbol.toLowerCase()}.us`)}`)]);
    const quote = normalizeQuote(quoteRows[0], symbol);
    const history = normalizeHistory(historyRows).slice(-260);
    verifySnapshot(quote, history);
    return { symbol, quote, history, report: analyzeTechnicals(symbol, quote, history) };
  } catch (error) {
    return { symbol, error: error.message };
  }
}

async function fetchCsv(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`market data request failed: HTTP ${response.status}`);
  const text = await response.text();
  const [headerLine, ...lines] = text.trim().split(/\r?\n/);
  const headers = headerLine.split(',');
  return lines.filter(Boolean).map((line) => Object.fromEntries(splitCsvLine(line).map((value, index) => [headers[index], value])));
}

function splitCsvLine(line) {
  return line.split(',').map((value) => value.trim());
}

function normalizeQuote(row, symbol) {
  if (!row || row.Close === 'N/D') throw new Error(`${symbol}: quote was not returned with a numeric close`);
  const quote = {
    symbol,
    date: row.Date,
    time: row.Time,
    open: Number(row.Open),
    high: Number(row.High),
    low: Number(row.Low),
    close: Number(row.Close),
    volume: Number(row.Volume),
  };
  if ([quote.open, quote.high, quote.low, quote.close].some((value) => !Number.isFinite(value))) throw new Error(`${symbol}: quote contains invalid OHLC values`);
  return quote;
}

function normalizeHistory(rows) {
  return rows.map((row) => ({
    date: row.Date,
    open: Number(row.Open),
    high: Number(row.High),
    low: Number(row.Low),
    close: Number(row.Close),
    volume: Number(row.Volume),
  })).filter((bar) => Number.isFinite(bar.close) && Number.isFinite(bar.volume));
}

function verifySnapshot(quote, history) {
  if (history.length < 210) throw new Error(`${quote.symbol}: not enough daily history for 50/150/200 MA analysis`);
  const latest = history.at(-1);
  const ageDays = (Date.now() - new Date(`${quote.date}T16:00:00Z`).getTime()) / 86400000;
  if (ageDays > 7) throw new Error(`${quote.symbol}: quote is stale (${quote.date})`);
  const mismatch = Math.abs(latest.close - quote.close) / quote.close;
  if (mismatch > 0.03) throw new Error(`${quote.symbol}: quote/history mismatch exceeds 3%`);
}

function analyzeTechnicals(symbol, quote, history) {
  const closes = history.map((bar) => bar.close);
  const volumes = history.map((bar) => bar.volume);
  const sma50 = average(closes.slice(-50));
  const sma150 = average(closes.slice(-150));
  const sma200 = average(closes.slice(-200));
  const sma200Prev = average(closes.slice(-220, -20));
  const avgVol20 = average(volumes.slice(-20));
  const pivots = findPivots(history.slice(-90));
  const levels = keyLevels(history.slice(-80));
  const range20 = history.slice(-20);
  const rangeHigh = Math.max(...range20.map((bar) => bar.high));
  const rangeLow = Math.min(...range20.map((bar) => bar.low));
  const atr = averageTrueRange(history.slice(-15));
  const structure = classifyStructure(pivots);
  const maScore = scoreMovingAverages(quote.close, sma50, sma150, sma200, sma200Prev);
  const volumeSignal = quote.volume >= avgVol20 * 1.2 ? 'expansion confirming interest' : quote.volume <= avgVol20 * 0.75 ? 'quiet / insufficient confirmation' : 'normal participation';
  const pattern = detectPattern(quote, history, rangeHigh, rangeLow, atr);
  const momentum = closes.at(-1) > closes.at(-6) && quote.close > sma50 ? 'continuation improving' : closes.at(-1) < closes.at(-6) && quote.close < sma50 ? 'weakening trend' : 'mixed / consolidating';
  const biasScore = structure.score + maScore.score + (volumeSignal.startsWith('expansion') ? 1 : 0) + (momentum.startsWith('continuation') ? 1 : momentum.startsWith('weakening') ? -1 : 0) + pattern.score;
  const bias = biasScore >= 3 ? 'Bullish' : biasScore <= -2 ? 'Bearish' : 'Neutral';
  const entryBreakout = round(rangeHigh + atr * 0.1);
  const aggressiveEntry = round(Math.max(levels.support, quote.close - atr * 0.35));
  const stop = round(Math.min(levels.support, rangeLow) - atr * 0.25);
  const target1 = round(entryBreakout + (entryBreakout - stop));
  const target2 = round(entryBreakout + 2 * (entryBreakout - stop));
  const breakdown = round(rangeLow - atr * 0.1);
  const bearTarget = round(breakdown - (rangeHigh - rangeLow));
  const avoidLow = round(entryBreakout * 0.985);
  const avoidHigh = round(target1 * 0.99);
  return {
    bias,
    metrics: { sma50, sma150, sma200, avgVol20, atr, rangeHigh, rangeLow },
    summary: `${structure.label}; latest pivot read is ${structure.detail}. Quote verified against daily history dated ${quote.date}.`,
    levels: [`Support zone: ${fmt.format(levels.support)}–${fmt.format(levels.support + atr * 0.35)}`, `Resistance / liquidity: ${fmt.format(levels.resistance - atr * 0.25)}–${fmt.format(levels.resistance)}`, `20-day range: ${fmt.format(rangeLow)}–${fmt.format(rangeHigh)}`, `Likely stops: below ${fmt.format(rangeLow)} and above ${fmt.format(rangeHigh)}`],
    alignment: [`Market structure: ${structure.label}`, `Moving averages: ${maScore.text}`, `Volume / flow: ${volumeSignal}`, `Pattern: ${pattern.text}`, `Momentum: ${momentum}`],
    scenarios: {
      bull: `Trigger ${fmt.format(entryBreakout)}; targets ${fmt.format(target1)} then ${fmt.format(target2)}. Needs close above range resistance and no immediate failed breakout.`,
      bear: `Breakdown below ${fmt.format(breakdown)}; target ${fmt.format(bearTarget)}. Long thesis invalid if support fails with rising volume.`,
      base: bias === 'Bullish' ? `Base case: wait for breakout confirmation, then manage risk at ${fmt.format(stop)}.` : `Base case: patience. Do not force a long until price reclaims ${fmt.format(entryBreakout)} or retests support constructively.`,
    },
    strategy: {
      verdict: `${bias} bias: ${bias === 'Bullish' ? 'long setup is actionable only at trigger confirmation' : 'long setup is watchlist-only until confluence improves'}.`,
      bullets: [`Conservative entry: confirmed break / close above ${fmt.format(entryBreakout)}.`, `Aggressive entry: support retest near ${fmt.format(aggressiveEntry)} only if rejection appears and volume does not expand downward.`, `Invalidation: hard stop below ${fmt.format(stop)}; do not average down after invalidation.`, `Add zone: add only after reclaiming ${fmt.format(entryBreakout)} or holding ${fmt.format(aggressiveEntry)} with higher low.`, `Avoid zone: do not buy in the chase area ${fmt.format(avoidLow)}–${fmt.format(avoidHigh)} unless already positioned.`, `Trap watch: bull trap above ${fmt.format(rangeHigh)} if price closes back inside range; bear trap below ${fmt.format(rangeLow)} if price quickly reclaims support.`],
    },
    workflow: buildWorkflow(symbol, quote.close, entryBreakout, aggressiveEntry, stop, target1, target2),
  };
}

function findPivots(bars) {
  const pivots = [];
  for (let i = 2; i < bars.length - 2; i += 1) {
    if (bars[i].high > bars[i - 1].high && bars[i].high > bars[i - 2].high && bars[i].high > bars[i + 1].high && bars[i].high > bars[i + 2].high) pivots.push({ type: 'H', value: bars[i].high });
    if (bars[i].low < bars[i - 1].low && bars[i].low < bars[i - 2].low && bars[i].low < bars[i + 1].low && bars[i].low < bars[i + 2].low) pivots.push({ type: 'L', value: bars[i].low });
  }
  return pivots.slice(-6);
}

function classifyStructure(pivots) {
  const highs = pivots.filter((pivot) => pivot.type === 'H').slice(-2);
  const lows = pivots.filter((pivot) => pivot.type === 'L').slice(-2);
  if (highs.length < 2 || lows.length < 2) return { label: 'Range / insufficient pivots', detail: 'structure needs more pivots', score: 0 };
  const hh = highs[1].value > highs[0].value;
  const hl = lows[1].value > lows[0].value;
  const lh = highs[1].value < highs[0].value;
  const ll = lows[1].value < lows[0].value;
  if (hh && hl) return { label: 'Uptrend', detail: 'HH/HL sequence intact; BOS higher', score: 2 };
  if (lh && ll) return { label: 'Downtrend', detail: 'LH/LL sequence intact; bearish BOS', score: -2 };
  return { label: 'Range / CHOCH risk', detail: 'pivots conflict; possible change of character', score: 0 };
}

function keyLevels(bars) {
  return { support: round(Math.min(...bars.slice(-30).map((bar) => bar.low))), resistance: round(Math.max(...bars.slice(-30).map((bar) => bar.high))) };
}

function scoreMovingAverages(price, sma50, sma150, sma200, sma200Prev) {
  const stacked = price > sma50 && sma50 > sma150 && sma150 > sma200;
  const bearish = price < sma50 && sma50 < sma150 && sma150 < sma200;
  const slope = sma200 > sma200Prev ? 'rising' : 'flat/down';
  if (stacked && slope === 'rising') return { score: 2, text: `price above rising 50/150/200 stack (${fmt.format(sma50)}, ${fmt.format(sma150)}, ${fmt.format(sma200)})` };
  if (bearish) return { score: -2, text: `price below bearish MA stack (${fmt.format(sma50)}, ${fmt.format(sma150)}, ${fmt.format(sma200)})` };
  return { score: 0, text: `mixed MA position; 200-day slope is ${slope}` };
}

function detectPattern(quote, history, rangeHigh, rangeLow, atr) {
  const width = (rangeHigh - rangeLow) / quote.close;
  const lastFiveHigh = Math.max(...history.slice(-5).map((bar) => bar.high));
  if (width < 0.08 && quote.close > rangeHigh - atr) return { score: 1, text: 'tight consolidation / VCP candidate near resistance' };
  if (quote.close < rangeLow + atr && lastFiveHigh < rangeHigh - atr) return { score: -1, text: 'weak consolidation near support; distribution risk' };
  return { score: 0, text: 'no clean pattern; treat as ordinary range development' };
}

function buildWorkflow(symbol, price, breakout, pullback, stop, target1, target2) {
  return [
    { id: 'start', title: 'Start long plan', trigger: 'User accepts the suggested plan after reviewing verified data.', action: 'Add to broker watchlist and prepare position size.', live: true },
    { id: 'aggressive', title: 'Aggressive support entry', trigger: `Price is near ${fmt.format(pullback)} and rejects lower prices.`, action: 'Initiate only if your broker chart confirms support rejection.', live: price <= pullback * 1.01 && price >= stop },
    { id: 'breakout', title: 'Conservative breakout entry', trigger: `Price reaches ${fmt.format(breakout)} or closes above it.`, action: 'Initiate or add long after the trigger, not before.', live: price >= breakout * 0.995 },
    { id: 'risk', title: 'Risk control', trigger: `After entry, stop must be working near ${fmt.format(stop)}.`, action: 'Place/verify stop; exit if invalidated.', live: price <= stop * 1.02 },
    { id: 'target1', title: 'First target management', trigger: `Price reaches ${fmt.format(target1)}.`, action: 'Trim or move risk toward breakeven.', live: price >= target1 * 0.995 },
    { id: 'target2', title: 'Final target / trail', trigger: `Price reaches ${fmt.format(target2)} or shows exhaustion.`, action: 'Close remainder or trail tightly.', live: price >= target2 * 0.995 },
  ].map((step) => ({ ...step, symbol }));
}

function renderCard(snapshot) {
  const node = document.querySelector('#card-template').content.firstElementChild.cloneNode(true);
  node.querySelector('h2').textContent = snapshot.symbol;
  if (snapshot.error) {
    node.classList.add('error');
    node.querySelector('.bias').textContent = 'Data blocked';
    node.querySelector('.source').textContent = snapshot.error;
    cards.append(node);
    return;
  }
  const { quote, report } = snapshot;
  progress.set(snapshot.symbol, progress.get(snapshot.symbol) || { active: false, done: new Set() });
  node.querySelector('.bias').textContent = report.bias;
  node.querySelector('.source').textContent = `Stooq delayed quote + OHLCV history • quote ${quote.date} ${quote.time} • auto-refresh ${REFRESH_MS / 60000}m`;
  node.querySelector('.metrics').innerHTML = [
    `Close ${fmt.format(quote.close)}`, `Open ${fmt.format(quote.open)}`, `High ${fmt.format(quote.high)}`, `Low ${fmt.format(quote.low)}`, `Volume ${quote.volume.toLocaleString()}`, `ATR ${fmt.format(report.metrics.atr)}`,
  ].map((metric) => `<span>${metric}</span>`).join('');
  node.querySelector('.analysis').innerHTML = sectionHtml('Market Structure Summary', [report.summary]) + sectionHtml('Key Levels', report.levels) + sectionHtml('Signal Alignment', report.alignment);
  node.querySelector('.scenarios').innerHTML = sectionHtml('Scenarios', [`Bull case: ${report.scenarios.bull}`, `Bear case: ${report.scenarios.bear}`, `Most likely: ${report.scenarios.base}`]);
  node.querySelector('.long-strategy').innerHTML = sectionHtml('Long Strategy', report.strategy.bullets) + `<p class="verdict"><strong>Final Verdict:</strong> ${report.strategy.verdict}</p>`;
  renderWorkflow(node, snapshot.symbol, report.workflow);
  cards.append(node);
}

function renderWorkflow(card, symbol, workflow) {
  const area = card.querySelector('.workflow');
  area.innerHTML = '<h3>Guided confirmation workflow</h3>';
  workflow.forEach((step) => {
    const row = document.createElement('div');
    const symbolProgress = progress.get(symbol);
    const allowed = step.id === 'start' ? !symbolProgress.active : symbolProgress.active && step.live;
    row.className = `phase ${step.live ? 'live' : ''} ${symbolProgress.done.has(step.id) ? 'done' : ''}`;
    row.innerHTML = `<div><strong>${step.title}</strong><p><b>Trigger:</b> ${step.trigger}</p><p><b>Action:</b> ${step.action}</p></div>`;
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = !allowed || symbolProgress.done.has(step.id);
    button.textContent = step.id === 'start' ? 'Start long plan' : 'I initiated this move';
    button.addEventListener('click', () => {
      if (step.id === 'start') symbolProgress.active = true;
      symbolProgress.done.add(step.id);
      addJournal(card, `${step.title} confirmed.`);
      renderWorkflow(card, symbol, workflow);
    });
    row.append(button);
    area.append(row);
  });
}

function sectionHtml(title, items) {
  return `<h3>${title}</h3><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`;
}

function average(values) { return values.reduce((sum, value) => sum + value, 0) / values.length; }
function averageTrueRange(bars) {
  const ranges = bars.slice(1).map((bar, index) => Math.max(bar.high - bar.low, Math.abs(bar.high - bars[index].close), Math.abs(bar.low - bars[index].close)));
  return round(average(ranges));
}
function round(value) { return Math.round(value * 100) / 100; }
function setStatus(message) { statusBox.textContent = message; }
function addJournal(card, message) {
  const entry = document.createElement('p');
  entry.textContent = `${new Date().toLocaleTimeString()} — ${message}`;
  card.querySelector('.journal').prepend(entry);
}
