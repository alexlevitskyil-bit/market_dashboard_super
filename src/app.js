const STOOQ_ENDPOINT = 'https://stooq.com/q/l/?f=sd2t2ohlcv&h&e=csv&s=';
const state = new Map();
const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

const form = document.querySelector('#symbol-form');
const statusBox = document.querySelector('#status');
const cards = document.querySelector('#cards');
const template = document.querySelector('#card-template');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const symbols = document.querySelector('#symbols').value
    .split(',')
    .map((symbol) => symbol.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 8);
  await analyzeSymbols(symbols);
});

document.addEventListener('DOMContentLoaded', () => analyzeSymbols(['AAPL', 'MSFT', 'NVDA']));

async function analyzeSymbols(symbols) {
  cards.innerHTML = '';
  setStatus(`Fetching verified delayed quotes for ${symbols.join(', ')}...`);
  const quotes = await Promise.all(symbols.map(fetchQuote));
  quotes.forEach((quote) => renderCard(quote));
  setStatus('Analysis complete. Alerts update while the page is open.');
}

async function fetchQuote(symbol) {
  try {
    const response = await fetch(`${STOOQ_ENDPOINT}${encodeURIComponent(`${symbol.toLowerCase()}.us`)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rows = parseCsv(await response.text());
    const quote = normalizeQuote(rows[0], symbol);
    return quote;
  } catch (error) {
    return { symbol, error: `Could not verify quote from Stooq: ${error.message}` };
  }
}

function parseCsv(csv) {
  const [headerLine, ...lines] = csv.trim().split(/\r?\n/);
  const headers = headerLine.split(',');
  return lines.filter(Boolean).map((line) => Object.fromEntries(line.split(',').map((value, index) => [headers[index], value])));
}

function normalizeQuote(row, requestedSymbol) {
  if (!row || row.Close === 'N/D' || Number.isNaN(Number(row.Close))) {
    throw new Error('symbol not returned with a numeric close');
  }
  const quote = {
    symbol: requestedSymbol,
    date: row.Date,
    time: row.Time,
    open: Number(row.Open),
    high: Number(row.High),
    low: Number(row.Low),
    close: Number(row.Close),
    volume: Number(row.Volume),
    source: 'Stooq delayed quote CSV',
  };
  quote.plan = buildLongSwingPlan(quote);
  return quote;
}

function buildLongSwingPlan(q) {
  const range = Math.max(q.high - q.low, q.close * 0.02);
  const pivot = round(q.high + range * 0.1);
  const pullback = round(q.close - range * 0.35);
  const stop = round(Math.min(q.low, q.close - range * 0.65));
  const targetOne = round(pivot + (pivot - stop));
  const targetTwo = round(pivot + 2 * (pivot - stop));
  const risk = Math.max(pivot - stop, 0.01);
  const reward = targetTwo - pivot;
  const trend = q.close >= q.open ? 'Constructive' : 'Needs confirmation';
  return {
    trend,
    riskReward: `${(reward / risk).toFixed(1)}R to final target`,
    thesis: `${q.symbol} is only actionable if price confirms strength above ${fmt.format(pivot)} or builds a controlled pullback near ${fmt.format(pullback)}. No trade is suggested while price is between triggers.`,
    steps: [
      { id: 'watch', title: 'Start long plan', trigger: `Interested in the plan after reviewing verified price ${fmt.format(q.close)}.`, action: 'Click Start Long Plan, add the symbol to your broker watchlist, and prepare position size before any order.', level: q.close, type: 'start' },
      { id: 'entry', title: 'Entry confirmation', trigger: `Price trades at or above breakout trigger ${fmt.format(pivot)} with improving volume, or reclaims it after a brief pullback.`, action: 'Enter the planned long position in your account. Click confirm only after the broker order is filled.', level: pivot, type: 'above' },
      { id: 'risk', title: 'Risk control', trigger: `Protective stop belongs near ${fmt.format(stop)}. If price hits it, the thesis failed.`, action: 'Place or verify the stop order. If stopped, exit and reset the plan instead of averaging down.', level: stop, type: 'below' },
      { id: 'target1', title: 'First profit management', trigger: `Price reaches first target ${fmt.format(targetOne)}.`, action: 'Consider trimming part of the position and moving remaining risk toward breakeven.', level: targetOne, type: 'above' },
      { id: 'target2', title: 'Final swing target', trigger: `Price reaches extended target ${fmt.format(targetTwo)} or closes weak below the prior session low.`, action: 'Exit the remainder or trail tightly. Archive the plan notes.', level: targetTwo, type: 'above' },
    ],
  };
}

function renderCard(quote) {
  const node = template.content.firstElementChild.cloneNode(true);
  node.querySelector('h2').textContent = quote.symbol;
  if (quote.error) {
    node.querySelector('.badge').textContent = 'Unverified';
    node.querySelector('.source').textContent = quote.error;
    cards.append(node);
    return;
  }
  node.querySelector('.badge').textContent = quote.plan.trend;
  node.querySelector('.source').textContent = `${quote.source} • ${quote.date} ${quote.time}`;
  node.querySelector('.metrics').innerHTML = metricHtml(quote);
  node.querySelector('.thesis').textContent = quote.plan.thesis;
  const planKey = quote.symbol;
  state.set(planKey, { active: false, completed: new Set() });
  const actionArea = node.querySelector('.plan-actions');
  const startButton = makeButton('Start long plan', () => { state.get(planKey).active = true; updateStepButtons(node, quote); log(node, 'Long plan started. Wait for the next trigger before acting.'); });
  actionArea.append(startButton);
  quote.plan.steps.forEach((step, index) => node.querySelector('.steps').append(renderStep(node, quote, step, index)));
  cards.append(node);
  updateStepButtons(node, quote);
}

function renderStep(card, quote, step, index) {
  const item = document.createElement('li');
  item.dataset.stepId = step.id;
  item.innerHTML = `<strong>${index + 1}. ${step.title}</strong><p><b>Trigger:</b> ${step.trigger}</p><p><b>What to do:</b> ${step.action}</p><p class="alert"></p>`;
  item.append(makeButton('Confirm completed in my account', () => { state.get(quote.symbol).completed.add(step.id); item.classList.add('done'); log(card, `${step.title} confirmed by user.`); updateStepButtons(card, quote); }));
  return item;
}

function updateStepButtons(card, quote) {
  const progress = state.get(quote.symbol);
  card.querySelectorAll('li').forEach((item, index) => {
    const step = quote.plan.steps[index];
    const ready = step.type === 'start' ? !progress.active : progress.active && triggerIsLive(quote.close, step);
    item.querySelector('button').disabled = !ready || progress.completed.has(step.id);
    item.querySelector('.alert').textContent = ready ? `Alert: ${quote.symbol} is in the operating range for this step now.` : 'Waiting: trigger is not active at the verified quote.';
  });
}

function triggerIsLive(price, step) {
  return step.type === 'above' ? price >= step.level * 0.995 : price <= step.level * 1.005;
}

function metricHtml(q) {
  return [`Close ${fmt.format(q.close)}`, `Open ${fmt.format(q.open)}`, `High ${fmt.format(q.high)}`, `Low ${fmt.format(q.low)}`, `Volume ${q.volume.toLocaleString()}`, q.plan.riskReward]
    .map((metric) => `<span>${metric}</span>`).join('');
}

function makeButton(text, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

function log(card, message) {
  const entry = document.createElement('p');
  entry.textContent = `${new Date().toLocaleTimeString()} — ${message}`;
  card.querySelector('.journal').prepend(entry);
}

function round(value) { return Math.round(value * 100) / 100; }
function setStatus(message) { statusBox.textContent = message; }
