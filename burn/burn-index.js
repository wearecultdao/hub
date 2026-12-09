export const CULT_TOKEN_ADDRESS = '0xf0f9d895aca5c8678f706fb8216fa22957685a13';
export const DCULT_TOKEN_ADDRESS = '0x2d77b594b9bbaed03221f7c63af8c4307432daf1';
export const CULT_CREATION_TX = '0x9b6bc8e16ea2575c54a0abdc96604f50cf4e75c9dd463bef9ce92cc04381d3c9';
export const CULT_CREATION_BLOCK = 14093760;
export const BURN_ADDRESSES = Object.freeze([
    '0x000000000000000000000000000000000000dead',
    '0xdead000000000000000042069420694206942069',
]);
export const BURN_INDEX_VERSION = 4;
export const LIVE_LOG_CHUNK_SIZE = 5_000;

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEPOSIT = '0x90890809c654f11d6e72a28fa60149770a0d11ec6c92319d6ceb2bb0a4ea1a15';
const padded = address => '0x' + address.slice(2).padStart(64, '0');
const number = n => Number(n);
const hex = n => '0x' + n.toString(16);
const addr = str => str.toLowerCase();
const hashPattern = /^0x[0-9a-f]{64}$/i;
const addressPattern = /^0x[0-9a-f]{40}$/i;
const amountPattern = /^(0|[1-9]\d*)$/;

export function burnLogFilters(from, to) {
    const blocks = { fromBlock: hex(from), toBlock: hex(to) };
    return {
        burns: { ...blocks, address: CULT_TOKEN_ADDRESS, topics: [TRANSFER, null, BURN_ADDRESSES.map(padded)] },
        transfers: { ...blocks, address: CULT_TOKEN_ADDRESS, topics: [TRANSFER, null, padded(DCULT_TOKEN_ADDRESS)] },
        deposits: { ...blocks, address: DCULT_TOKEN_ADDRESS, topics: [DEPOSIT, null, '0x' + '0'.repeat(64)] },
    };
}

export function createBurnIndex() {
    return {
        scannedToBlock: CULT_CREATION_BLOCK - 1,
        eventCount: 0,
        returnEventCount: 0,
        transferCount: 0,
        depositCount: 0,
        matchedDepositCount: 0,
        burnedByWallet: BURN_ADDRESSES.map(() => '0'),
        leaderboard: {},
        returnLeaderboard: {},
        latestBurnByAddress: {},
        latestReturnByAddress: {},
        recent: [],
    };
}

export function sortEventsDesc(a, b) {
    return (b.blockNumber - a.blockNumber) || (b.logIndex - a.logIndex);
}

function validateLogs(logs, filter) {
    if (!Array.isArray(logs)) throw new Error('Missing event log result');
    const seen = new Set();
    for (const log of logs) {
        const block = number(log?.blockNumber);
        const logIndex = number(log?.logIndex);
        const expectedTopics = filter.topics;
        if (!log || log.removed || !Number.isSafeInteger(block) || block < number(filter.fromBlock) || block > number(filter.toBlock)
            || log.logIndex == null || !Number.isSafeInteger(logIndex) || logIndex < 0
            || !hashPattern.test(log.transactionHash) || !hashPattern.test(log.data)
            || log.address?.toLowerCase() !== filter.address || log.topics?.length !== expectedTopics.length
            || !log.topics.every((topic, i) => hashPattern.test(topic) && (!expectedTopics[i]
                || (Array.isArray(expectedTopics[i]) ? expectedTopics[i].includes(addr(topic)) : addr(topic) === expectedTopics[i])))) {
            throw new Error('An Ethereum event did not match its requested range or filter');
        }
        const id = block + ':' + logIndex;
        if (seen.has(id)) throw new Error('Duplicate Ethereum event');
        seen.add(id);
    }
    return logs;
}

function eventFrom(log) {
    return {
        amount: BigInt(log.data).toString(),
        from: addr('0x' + log.topics[1].slice(-40)),
        transactionHash: addr(log.transactionHash),
        blockNumber: number(log.blockNumber),
        logIndex: number(log.logIndex),
        timestamp: log.blockTimestamp ? number(log.blockTimestamp) : null,
    };
}

function addTotal(map, key, value) {
    map[key] = (BigInt(map[key] || '0') + BigInt(value)).toString();
}

function updateLatest(map, key, event) {
    if (!map[key] || sortEventsDesc(event, map[key]) < 0) map[key] = event;
}

const transferKey = e => [e.transactionHash, e.from, e.amount].join(':');

// Keep the original match rule: exclude a transfer into dCULT only when a
// pool-zero Deposit in the same transaction matches its sender and amount.
export function applyBurnLogChunk(state, from, to, logs) {
    if (from !== state.scannedToBlock + 1 || to < from) throw new Error('Non-contiguous burn index');
    const filters = burnLogFilters(from, to);
    for (const key of Object.keys(filters)) validateLogs(logs[key], filters[key]);

    const next = {
        ...state,
        scannedToBlock: to,
        burnedByWallet: [...state.burnedByWallet],
        leaderboard: { ...state.leaderboard },
        returnLeaderboard: { ...state.returnLeaderboard },
        latestBurnByAddress: { ...state.latestBurnByAddress },
        latestReturnByAddress: { ...state.latestReturnByAddress },
        recent: [...state.recent],
    };
    for (const log of logs.burns) {
        const event = eventFrom(log);
        const to = addr('0x' + log.topics[2].slice(-40));
        const i = BURN_ADDRESSES.indexOf(to);
        next.burnedByWallet[i] = (BigInt(next.burnedByWallet[i]) + BigInt(event.amount)).toString();
        next.eventCount++;
        addTotal(next.leaderboard, event.from, event.amount);
        updateLatest(next.latestBurnByAddress, event.from, event);
        next.recent.push(event);
    }
    next.recent = next.recent.sort(sortEventsDesc).slice(0, 10);

    const deposits = new Map();
    for (const log of logs.deposits) {
        const key = transferKey(eventFrom(log));
        deposits.set(key, (deposits.get(key) || 0) + 1);
    }
    next.depositCount += logs.deposits.length;
    next.transferCount += logs.transfers.length;
    for (const log of logs.transfers) {
        const event = eventFrom(log);
        const key = transferKey(event);
        const matched = deposits.get(key) || 0;
        if (matched) {
            deposits.set(key, matched - 1);
            next.matchedDepositCount++;
            continue;
        }
        next.returnEventCount++;
        addTotal(next.returnLeaderboard, event.from, event.amount);
        updateLatest(next.latestReturnByAddress, event.from, event);
    }
    return next;
}

export const sumAmounts = values => values.reduce((sum, value) => sum + BigInt(value), 0n);

export function compactBurnIndex(state) {
    const latestTop = (totals, latest) => Object.fromEntries(Object.keys(totals)
        .sort((a, b) => BigInt(totals[a]) === BigInt(totals[b]) ? 0 : BigInt(totals[a]) > BigInt(totals[b]) ? -1 : 1)
        .slice(0, 10).filter(address => latest[address]).map(address => [address, latest[address]]));
    return {
        ...state,
        latestBurnByAddress: latestTop(state.leaderboard, state.latestBurnByAddress),
        latestReturnByAddress: latestTop(state.returnLeaderboard, state.latestReturnByAddress),
    };
}

function validState(state) {
    const validMap = map => map && typeof map === 'object' && !Array.isArray(map);
    const totals = map => validMap(map) && Object.entries(map)
        .every(([key, amount]) => addressPattern.test(key) && typeof amount === 'string' && amountPattern.test(amount));
    const validLatest = map => validMap(map) && Object.entries(map)
        .every(([key, event]) => key === event?.from && validEvent(event));
    const validEvent = event => event && addressPattern.test(event.from) && hashPattern.test(event.transactionHash)
        && typeof event.amount === 'string' && amountPattern.test(event.amount)
        && Number.isSafeInteger(event.blockNumber) && event.blockNumber >= CULT_CREATION_BLOCK && event.blockNumber <= state.scannedToBlock
        && Number.isSafeInteger(event.logIndex) && event.logIndex >= 0
        && (event.timestamp === null || Number.isSafeInteger(event.timestamp));
    return state && Number.isSafeInteger(state.scannedToBlock) && state.scannedToBlock >= CULT_CREATION_BLOCK
        && ['eventCount', 'returnEventCount', 'transferCount', 'depositCount', 'matchedDepositCount']
            .every(key => Number.isSafeInteger(state[key]) && state[key] >= 0)
        && state.returnEventCount + state.matchedDepositCount === state.transferCount
        && state.matchedDepositCount <= state.depositCount
        && Array.isArray(state.burnedByWallet) && state.burnedByWallet.length === BURN_ADDRESSES.length
        && state.burnedByWallet.every(value => typeof value === 'string' && amountPattern.test(value))
        && totals(state.leaderboard) && totals(state.returnLeaderboard)
        && sumAmounts(Object.values(state.leaderboard)) === sumAmounts(state.burnedByWallet)
        && Array.isArray(state.recent) && state.recent.length <= 10 && state.recent.every(validEvent)
        && validLatest(state.latestBurnByAddress) && validLatest(state.latestReturnByAddress);
}

export function verifyBurnCheckpoint(checkpoint) {
    const { state, supply, blockHash, verification } = checkpoint || {};
    if (checkpoint?.version !== BURN_INDEX_VERSION || checkpoint.chainId !== 1 || checkpoint.creationTx !== CULT_CREATION_TX
        || !hashPattern.test(blockHash) || !Number.isSafeInteger(checkpoint.timestamp) || !validState(state)
        || typeof supply !== 'string' || !amountPattern.test(supply) || BigInt(supply) <= 0n
        || sumAmounts(state.burnedByWallet) > BigInt(supply)
        || !Array.isArray(verification?.sources) || verification.sources.length < 2
        || !['burns', 'transfers', 'deposits'].every(key => /^[0-9a-f]{64}$/.test(verification.eventDigests?.[key]))
        || verification.burned !== sumAmounts(state.burnedByWallet).toString()
        || verification.contributed !== sumAmounts(Object.values(state.returnLeaderboard)).toString()) {
        throw new Error('Invalid published burn checkpoint');
    }
    return checkpoint;
}

export function selectBurnIndex(checkpoint, cache) {
    const { state, blockHash } = verifyBurnCheckpoint(checkpoint);
    return cache?.baseHash === blockHash && validState(cache.state)
        && cache.state.scannedToBlock >= state.scannedToBlock ? cache.state : state;
}

export async function catchUpBurnIndex(state, end, { fetchLogs, onChunk = () => {}, chunkSize = LIVE_LOG_CHUNK_SIZE }) {
    if (!Number.isSafeInteger(end) || !Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new Error('Invalid burn scan range');
    for (let from = state.scannedToBlock + 1; from <= end; from = state.scannedToBlock + 1) {
        const to = Math.min(end, from + chunkSize - 1);
        const logs = await fetchLogs(from, to);
        state = applyBurnLogChunk(state, from, to, logs);
        await onChunk(state);
    }
    return state;
}
