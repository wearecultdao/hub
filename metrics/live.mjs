import { read } from './read.mjs';
import { format } from './format.mjs';

const el = id => document.getElementById(id);
const refresh = el('refresh');
const status = el('progress');
const storageKey = 'cult-dao-metrics:read-only';
let lastBlock = Number(el('block').dataset.block);
let timestamp = Date.parse(el('date').dateTime);

function show(data) {
  const row = format(data);
  if (row.block < lastBlock) throw Error('Older snapshot');
  const date = new Date(data.timestamp * 1000);
  for (const [key, val] of Object.entries(row.values)) el('metric-' + key).textContent = val;
  for (const [key, val] of Object.entries(row.bars)) el('bar-' + key).style.width = val + '%';
  el('block').href = 'https://etherscan.io/block/' + row.block;
  el('block').textContent = row.blockLabel;
  el('block').dataset.block = row.block;
  el('date').textContent = row.date;
  el('date').dateTime = date.toISOString();
  el('price-source').textContent = row.priceSource;
  el('legacy-note').textContent = row.legacyNote;
  lastBlock = row.block;
  timestamp = date.getTime();
}

async function verifiedRead(provider, tag) {
  const data = await read(provider, tag);
  format(data);
  if (data.block < lastBlock) throw Error('Older snapshot');
  return data;
}

async function update() {
  if (refresh.disabled) return;
  refresh.disabled = true;
  status.textContent = 'Checking Ethereum…';
  try {
    const requests = [0, 1].map(i => verifiedRead(i, 'latest'));
    const responses = await Promise.allSettled(requests);
    const first = responses[0].value;
    const second = responses[1].value;
    if (!first && !second) throw Error('No response');
    let data = first || second;
    let other = second && first ? second : null;
    if (other && first.block !== second.block) {
      // A new block may have arrived while the two requests were in flight.
      // Ask the provider that is ahead for the other provider's exact block.
      const ahead = first.block > second.block ? 0 : 1;
      data = ahead === 0 ? second : first;
      other = await verifiedRead(ahead, '0x' + data.block.toString(16)).catch(() => null);
      if (!other) data = ahead === 0 ? first : second;
    }
    if (other && JSON.stringify(data) !== JSON.stringify(other)) {
      status.textContent = 'Providers disagree. Showing the previous block.';
      return;
    }
    show(data);
    status.textContent = other ? 'Two providers agree' : 'One provider responded';
    try { localStorage.setItem(storageKey, JSON.stringify(data)); } catch {}
  } catch {
    status.textContent = 'Refresh unavailable. Showing the previous block.';
  } finally {
    refresh.disabled = false;
  }
}

try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved?.block > lastBlock) show(saved);
} catch {}
refresh.onclick = update;
refresh.disabled = false;
refresh.hidden = false;
if (Date.now() - timestamp > 60_000 && navigator.onLine !== false) void update();
