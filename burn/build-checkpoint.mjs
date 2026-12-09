// Regenerate a finalized checkpoint with:
// node burn/build-checkpoint.mjs /path/to/burn-checkpoint.json [finalizedBlock]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
    CULT_TOKEN_ADDRESS, CULT_CREATION_TX, CULT_CREATION_BLOCK, BURN_ADDRESSES, BURN_INDEX_VERSION,
    burnLogFilters, createBurnIndex, applyBurnLogChunk, compactBurnIndex, verifyBurnCheckpoint, sumAmounts,
} from './burn-index.js';

const [output, requestedBlock] = process.argv.slice(2);
if (!output) throw new Error('An output path is required');
const rpcUrl = 'https://mainnet.gateway.tenderly.co';
const readUrl = 'https://ethereum-rpc.publicnode.com';
const scanUrl = 'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api';
const hex = n => '0x' + n.toString(16);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let id = 0;
let explorerNext = 0;

async function json(url, options = {}) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(24_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
}

async function rpc(url, method, params) {
    const data = await json(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (data.error || data.result == null) throw new Error(data.error?.message || 'Missing RPC result');
    return data.result;
}

function splitByRecipient(filter) {
    if (!Array.isArray(filter.topics[2])) return [filter];
    return filter.topics[2].map(topic => ({ ...filter, topics: [filter.topics[0], null, topic] }));
}

function canonical(log) {
    const logs = log.topics.filter(Boolean);
    return [
        Number(log.blockNumber), Number(log.logIndex === '0x' ? '0x0' : log.logIndex), log.transactionHash.toLowerCase(),
        log.address.toLowerCase(), logs.map(x => x.toLowerCase()), log.data.toLowerCase(),
    ];
}

const order = (a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
const hashLogs = logs => createHash('sha256').update(JSON.stringify(logs.map(canonical))).digest('hex');

async function rpcLogs(filter) {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const result = await rpc(rpcUrl, 'eth_getLogs', [filter]);
            if (!Array.isArray(result)) throw new Error('Missing historical logs');
            if (result.length >= 10_000) throw new Error('Historical log response may be truncated');
            return result;
        } catch (error) {
            last = error;
            if (/range|timed out|truncated|maximum|exceeds/i.test(error.message)) break;
            await pause(600 * (attempt + 1));
        }
    }
    const from = Number(filter.fromBlock), to = Number(filter.toBlock);
    if (from >= to || !/range|timed out|aborted|truncated|maximum|exceeds|HTTP 5/i.test(last.message)) throw last;
    const mid = Math.floor((from + to) / 2);
    return (await rpcLogs({ ...filter, toBlock: hex(mid) }))
        .concat(await rpcLogs({ ...filter, fromBlock: hex(mid + 1) }));
}

async function explorerPage(filter, from, endpoint) {
    const query = new URLSearchParams({
        module: 'logs', action: 'getLogs', fromBlock: from, toBlock: Number(filter.toBlock),
        address: filter.address, topic0: filter.topics[0], topic2: filter.topics[2],
        topic0_2_opr: 'and', page: 1, offset: 1000,
    });
    for (let attempt = 0; ; attempt++) {
        const next = Math.max(Date.now(), explorerNext);
        explorerNext = next + 150;
        if (next > Date.now()) await pause(next - Date.now());
        try {
            const response = await json(endpoint + '?' + query);
            if (!Array.isArray(response.result)) {
                if (/no (?:logs|records) found/i.test(response.message + ' ' + response.result)) return [];
                throw new Error(response.result || response.message || 'Missing explorer logs');
            }
            return response.result;
        } catch (error) {
            if (attempt >= 4) throw error;
            await pause(800 * (attempt + 1));
        }
    }
}

async function explorerLogs(filter, endpoint) {
    const rows = [];
    for (let from = Number(filter.fromBlock); from <= Number(filter.toBlock);) {
        const page = await explorerPage(filter, from, endpoint);
        if (page.length < 1000) return rows.concat(page);
        // Discard the last (possibly partial) block and start there next.
        const next = Number(page.at(-1).blockNumber);
        if (!Number.isSafeInteger(next) || next <= from) throw new Error('Explorer pagination stalled');
        rows.push(...page.filter(log => Number(log.blockNumber) < next));
        from = next;
    }
    return rows;
}

const finalized = await rpc(readUrl, 'eth_getBlockByNumber', ['finalized', false]);
const to = requestedBlock == null ? Number(finalized.number) : Number(requestedBlock);
if (!Number.isSafeInteger(to) || to > Number(finalized.number) || to < CULT_CREATION_BLOCK) throw new Error('Checkpoint must be finalized');
const block = await rpc(readUrl, 'eth_getBlockByNumber', [hex(to), false]);
const otherBlock = await rpc(rpcUrl, 'eth_getBlockByNumber', [hex(to), false]);
if (block.hash !== otherBlock.hash) throw new Error('Archive sources disagree on the checkpoint block');

const jobs = [];
for (let from = CULT_CREATION_BLOCK; from <= to; from += 400_000) {
    jobs.push({ from, to: Math.min(to, from + 399_999) });
}
console.error(`Comparing Ethereum RPC and Routescan events through finalized block ${to}`);
const rows = [];
let nextJob = 0, complete = 0;
const receiptChecks = [];
const cachePath = output + '.work/' + block.hash;
await mkdir(cachePath, { recursive: true });
function normalizedExplorer(logs) {
    return logs.map(log => ({ ...log, logIndex: log.logIndex === '0x' ? '0x0' : log.logIndex })).sort(order);
}

async function verifyAgainstReceipts(primary, explorer, name, range) {
    const a = new Map(primary.map(log => [JSON.stringify(canonical(log)), log]));
    const b = new Map(explorer.map(log => [JSON.stringify(canonical(log)), log]));
    const differing = [...a.keys()].filter(key => !b.has(key)).concat([...b.keys()].filter(key => !a.has(key)));
    const receipts = new Map();
    let orphaned = 0;
    for (const key of differing) {
        const log = a.get(key) || b.get(key);
        const hash = log.transactionHash;
        if (!receipts.has(hash)) {
            let receipt;
            try { receipt = await rpc(readUrl, 'eth_getTransactionReceipt', [hash]); }
            catch { receipt = await rpc('https://rpc.mevblocker.io', 'eth_getTransactionReceipt', [hash]); }
            receipts.set(hash, receipt);
        }
        const receipt = receipts.get(hash);
        const receiptLogs = receipt.logs;
        const match = receiptLogs.find(item => JSON.stringify(canonical(item)) === key)
            // An explorer occasionally omits data for an otherwise complete log.
            || (b.has(key) && ['', '0x'].includes(log.data)
                ? receiptLogs.find(item => JSON.stringify(canonical(item).slice(0, -1))
                    === JSON.stringify(canonical(log).slice(0, -1))) : null);
        if (!match) {
            // Stale explorer rows can survive a reorg, even when the same
            // transaction was included at the same height with different indices.
            if (!a.has(key)) {
                const second = await rpc(rpcUrl, 'eth_getTransactionReceipt', [hash]);
                if (second.blockHash === receipt.blockHash
                    && hashLogs(second.logs.sort(order)) === hashLogs(receiptLogs.sort(order))) {
                    orphaned++;
                    continue;
                }
            }
            throw new Error(`Unverified event for ${name} at ${range.from}–${range.to}: ${key}`);
        }
        a.set(JSON.stringify(canonical(match)), match);
    }
    receiptChecks.push({ name, ...range, events: differing.length, orphaned });
    return [...a.values()].sort(order);
}
const failedRanges = [];
await Promise.all(Array.from({ length: 5 }, async () => {
    while (nextJob < jobs.length) {
        const i = nextJob++;
        const range = jobs[i];
        const cacheFile = `${cachePath}/${range.from}-${range.to}.json`;
        try {
            const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
            rows[i] = cached.verified;
            receiptChecks.push(...cached.checked);
            console.error(`Reused verified ${++complete}/${jobs.length}: ${range.from}–${range.to}`);
            continue;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        try {
            const verified = {};
            for (const [name, filter] of Object.entries(burnLogFilters(range.from, range.to))) {
                const [fromRpc, fromExplorer] = await Promise.all([
                    rpcLogs(filter),
                    Promise.all(splitByRecipient(filter).map(part => explorerLogs(part, scanUrl))).then(logs => logs.flat()),
                ]);
                const orderedExplorer = normalizedExplorer(fromExplorer);
                verified[name] = hashLogs(fromRpc.sort(order)) === hashLogs(orderedExplorer)
                    ? fromRpc : await verifyAgainstReceipts(fromRpc, orderedExplorer, name, range);
            }
            rows[i] = verified;
            await writeFile(cacheFile, JSON.stringify({ verified, checked: receiptChecks.filter(item => item.from === range.from) }));
            console.error(`Verified ${++complete}/${jobs.length}: ${range.from}–${range.to}`);
        } catch (error) {
            failedRanges.push(range);
            console.error(`Could not verify ${range.from}–${range.to}: ${error.message}`);
        }
    }
}));
if (failedRanges.length) throw new Error(`${failedRanges.length} ranges were not verified; no checkpoint was written`);

let state = createBurnIndex();
for (let i = 0; i < jobs.length; i++) state = applyBurnLogChunk(state, jobs[i].from, jobs[i].to, rows[i]);
state = compactBurnIndex(state);
await Promise.all(state.recent.map(async event => {
    if (event.timestamp == null) {
        event.timestamp = Number((await rpc(readUrl, 'eth_getBlockByNumber', [hex(event.blockNumber), false])).timestamp);
    }
}));
const readCult = data => rpc(rpcUrl, 'eth_call', [{ to: CULT_TOKEN_ADDRESS, data }, hex(to)]).then(value => BigInt(value).toString());
const [supply, ...balances] = await Promise.all([
    readCult('0x18160ddd'),
    ...BURN_ADDRESSES.map(address => readCult('0x70a08231' + address.slice(2).padStart(64, '0'))),
]);
if (balances.some((amount, i) => amount !== state.burnedByWallet[i])) {
    throw new Error(`Burn event totals do not reconcile with contract balances: ${state.burnedByWallet} vs ${balances}`);
}
const verification = {
    sources: ['Tenderly Ethereum mainnet RPC', 'Routescan Ethereum mainnet event index'],
    eventDigests: Object.fromEntries(['burns', 'transfers', 'deposits'].map(name => [name, hashLogs(rows.flatMap(chunks => chunks[name]))])),
    burned: sumAmounts(balances).toString(),
    contributed: sumAmounts(Object.values(state.returnLeaderboard)).toString(),
};
if (receiptChecks.length) {
    verification.sources.push('Independent Ethereum transaction receipts for events missing from either source');
    verification.receiptChecks = receiptChecks.sort((a, b) => a.from - b.from || a.name.localeCompare(b.name));
}
const checkpoint = verifyBurnCheckpoint({
    version: BURN_INDEX_VERSION, chainId: 1, creationTx: CULT_CREATION_TX,
    blockHash: block.hash, timestamp: Number(block.timestamp), supply, verification, state,
});
await writeFile(output, JSON.stringify(checkpoint, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ to, blockHash: block.hash, burns: state.eventCount, returns: state.returnEventCount, ...verification }));
