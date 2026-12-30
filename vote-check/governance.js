import { DCULT_ABI, DCULT_TOKEN_ADDRESS, GOVERNOR_BRAVO_ABI, GOVERNOR_BRAVO_ADDRESS } from '../contracts.js';
import { createGovernanceReader, publicRpc } from '../shared/governance-reader.js';
import { hubProposalCount, isHubProposalVisible } from '../shared/proposal-action-policy.js?v=scope-214-1';
import { createProposalVoteIndex } from '../shared/proposal-vote-index.js';

const ACTIVE = 1;
const BATCH_SIZE = 50;
const SNAPSHOT_URL = new URL('../governance/proposal-data-snapshot.json', import.meta.url);

function proposalTitle(description) {
    const text = String(description || '').trim();
    if (!text || /^Description (not found|temporarily unavailable)\.?$/i.test(text)) return '';
    try {
        const data = JSON.parse(text);
        return String(data?.projectName || data?.title || '').trim().slice(0, 160);
    } catch {
        return text.split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 160);
    }
}

export async function loadHubProposals() {
    const catalog = new Map();
    function add(record, published = false) {
        if (record?.chainId !== 1 || record.governor?.toLowerCase() !== GOVERNOR_BRAVO_ADDRESS
            || !Array.isArray(record.proposals)) return;
        for (const row of record.proposals) {
            if (!isHubProposalVisible(row?.id)) continue;
            const id = Number(row.id), endBlock = Number(row.endBlock);
            if (!Number.isSafeInteger(endBlock) || endBlock < 1) continue;
            const known = catalog.get(id);
            catalog.set(id, {
                endBlock: published ? endBlock : known?.endBlock,
                title: proposalTitle(row.description) || known?.title || '',
            });
        }
    }
    try {
        const response = await fetch(SNAPSHOT_URL);
        if (response.ok) add(await response.json(), true);
    } catch { /* The Governor can supply the proposal list on its own. */ }
    try { add(JSON.parse(localStorage.getItem('cultHubProposalData:v1'))); } catch { /* Optional Hub cache. */ }
    return catalog;
}

export function voteReadiness(weight, receipt, guardian) {
    if (receipt?.hasVoted) {
        const side = ['Against', 'For', 'Abstain'][receipt.support];
        return { status: 'Not ready', reason: side ? `Already voted · ${side}` : 'Already voted' };
    }
    if (guardian === true) return { status: 'Not ready', reason: 'Guardians cannot vote directly.' };
    if (weight === '0') return { status: 'Not ready', reason: 'No voting power at this snapshot.' };
    if (weight == null || !receipt || guardian == null) {
        return { status: 'Unverified', reason: 'A contract read failed. Check again to retry.' };
    }
    return { status: 'Ready', reason: '' };
}

const compactWeightFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

export function formatWeight(raw, { compact = false } = {}) {
    const amount = BigInt(raw);
    const digits = amount.toString().padStart(19, '0');
    const whole = digits.slice(0, -18);
    const decimals = ('.' + digits.slice(-18)).replace(/\.?0+$/, '');
    if (compact) {
        if (amount > 0n && amount < 10n ** 16n) return '<0.01';
        return compactWeightFormat.format(whole + decimals);
    }
    return BigInt(whole).toLocaleString('en-US') + decimals;
}

export function summarizeVotes(row) {
    const forVotes = BigInt(row.forVotes);
    const againstVotes = BigInt(row.againstVotes);
    const abstainVotes = BigInt(row.abstainVotes);
    const castWeight = forVotes + againstVotes + abstainVotes;
    // Only the two opposing sides determine the lead. One raw unit breaks a tie.
    const difference = forVotes - againstVotes;
    const toLead = difference === 0n ? null : {
        side: difference < 0n ? 'Approve' : 'Reject',
        weight: (difference < 0n ? -difference : difference) + 1n,
    };
    return { forVotes, againstVotes, abstainVotes, castWeight, toLead };
}

export function summarizeVotingPower(ready, castWeight) {
    if (ready < 0n) throw new Error('Counted votes exceed the verified voting pool');
    const total = ready + BigInt(castWeight);
    // One raw unit is 10^-18 dCULT. An empty pool has no achievable majority.
    const majority = power => power === 0n ? null : power / 2n + 1n;
    return { ready, readyMajority: majority(ready), total, totalMajority: majority(total) };
}

export function formatCountdown(seconds) {
    let remaining = Math.ceil(seconds);
    if (remaining <= 0) return 'Closing…';
    const parts = [];
    for (const [suffix, duration] of [['d', 86400], ['h', 3600], ['m', 60]]) {
        const count = Math.floor(remaining / duration);
        if (count) parts.push(count + suffix);
        remaining %= duration;
    }
    return [...parts, remaining + 's'].join(' ');
}

export function createVoteChecker(ethers, rpc = publicRpc, index = createProposalVoteIndex({ ethers, rpc })) {
    // The deployed Governor's receipt takes both the proposal ID and the voter.
    const governor = new ethers.utils.Interface([
        ...GOVERNOR_BRAVO_ABI.filter(entry => entry.name !== 'getReceipt'),
        'function getReceipt(uint256 proposalId,address voter) view returns (tuple(bool hasVoted,uint8 support,uint256 votes))',
    ]);
    const token = new ethers.utils.Interface(DCULT_ABI);
    const g = (name, args = []) => ({ target: GOVERNOR_BRAVO_ADDRESS, abi: governor, name, args });
    const d = (name, args) => ({ target: DCULT_TOKEN_ADDRESS, abi: token, name, args });
    const readMany = createGovernanceReader(ethers, rpc);
    const snapshotCache = new Map();
    let guardianCache, finalityRead;

    async function listActive(catalog) {
        const block = Number(await rpc('eth_blockNumber', []));
        const observedAt = Date.now();
        if (!Number.isSafeInteger(block) || block < 1) throw new Error('Invalid Ethereum block');
        const [[count], [delay]] = await readMany([g('proposalCount'), g('votingDelay')], block);
        const total = Number(count);
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid proposal count');
        const ids = [];
        for (let id = hubProposalCount(total); id > 0; id--) {
            // Voting windows are immutable. Every new or still-possible ID needs a live state read.
            if ((catalog.get(id)?.endBlock ?? Infinity) >= block) ids.push(id);
        }
        const proposals = [];
        for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
            const batch = ids.slice(offset, offset + BATCH_SIZE);
            const states = await readMany(batch.map(id => g('state', [id])), block);
            const active = batch.filter((_, i) => Number(states[i][0]) === ACTIVE);
            const rows = await readMany(active.map(id => g('proposals', [id])), block);
            for (const [index, row] of rows.entries()) {
                const id = Number(row.id), startBlock = Number(row.startBlock), endBlock = Number(row.endBlock);
                if (id !== active[index] || !(startBlock < block && block <= endBlock)) throw new Error('Inconsistent proposal window');
                const proposal = { id, startBlock, endBlock, ...summarizeVotes(row), title: catalog.get(id)?.title || '' };
                catalog.set(id, proposal);
                proposals.push(proposal);
            }
        }
        const activeStarts = new Set(proposals.map(proposal => proposal.startBlock));
        for (const start of snapshotCache.keys()) if (!activeStarts.has(start)) snapshotCache.delete(start);
        return { block, proposals, votingDelay: Number(delay), observedAt };
    }

    async function readBlockTiming(block) {
        const span = Math.min(100, block);
        const [head, past] = await Promise.all([block, block - span].map(height =>
            rpc('eth_getBlockByNumber', ['0x' + height.toString(16), false])));
        const timestamp = Number(head.timestamp), earlier = Number(past.timestamp);
        if (Number(head.number) !== block || Number(past.number) !== block - span
            || !Number.isSafeInteger(timestamp) || !Number.isSafeInteger(earlier) || earlier <= 0 || timestamp <= earlier) {
            throw new Error('Invalid block timestamps');
        }
        return { timestamp: timestamp * 1000, secondsPerBlock: (timestamp - earlier) / span };
    }

    async function readTitles({ proposals, votingDelay }) {
        const ranges = new Map();
        for (const proposal of proposals.filter(row => isHubProposalVisible(row.id) && !row.title)) {
            const created = proposal.startBlock - votingDelay;
            const key = Math.floor(created / 4096);
            const range = ranges.get(key) || { from: created, to: created };
            range.from = Math.min(range.from, created);
            range.to = Math.max(range.to, created);
            ranges.set(key, range);
        }
        const titles = new Map();
        for (const { from, to } of ranges.values()) {
            try {
                const logs = await rpc('eth_getLogs', [{
                    address: GOVERNOR_BRAVO_ADDRESS, topics: [governor.getEventTopic('ProposalCreated')],
                    fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
                }]);
                for (const log of logs) {
                    const { args } = governor.parseLog(log);
                    const id = Number(args.id);
                    if (isHubProposalVisible(id)) titles.set(id, proposalTitle(args.description));
                }
            } catch { /* Cards can still use their proposal IDs. */ }
        }
        return titles;
    }

    async function checkWallet({ block, proposals: rows }, address) {
        const proposals = rows.filter(row => isHubProposalVisible(row.id));
        const results = new Map();
        for (let offset = 0; offset < proposals.length; offset += BATCH_SIZE) {
            const batch = proposals.slice(offset, offset + BATCH_SIZE);
            const calls = [d('checkHighestStaker', [0, address])];
            for (const { id, startBlock } of batch) {
                calls.push(d('getPastVotes', [address, startBlock]), g('getReceipt', [id, address]));
            }
            const [guardian, ...reads] = await readMany(calls, block, { allowFailure: true });
            batch.forEach(({ id }, index) => {
                const weight = reads[2 * index]?.[0].toString() ?? null;
                const receipt = reads[2 * index + 1]?.[0];
                results.set(id, { weight, ...voteReadiness(weight, receipt, guardian?.[0]) });
            });
        }
        return results;
    }

    async function verifySnapshot(startBlock, block) {
        const { voters, supply } = await index.snapshotVotingPower(startBlock);
        const calls = [d('getPastTotalSupply', [startBlock]), ...Array.from(voters.keys(), address => d('getPastVotes', [address, startBlock]))];
        const expected = [supply, ...voters.values()];
        for (let offset = 0; offset < calls.length; offset += 100) {
            const reads = await readMany(calls.slice(offset, offset + 100), block);
            if (reads.some(([value], i) => BigInt(value) !== expected[offset + i])) {
                index.invalidateSnapshot();
                throw new Error('Voting power differs from the snapshot ledger');
            }
        }
        return voters;
    }

    async function verifiedVoters(startBlock, block) {
        const existing = snapshotCache.get(startBlock);
        if (existing?.key === 'finalized') return existing.promise;
        if (finalityRead?.block !== block) {
            const promise = rpc('eth_getBlockByNumber', ['finalized', false]).then(head => Number(head.number)).catch(() => 0);
            finalityRead = { block, promise };
        }
        // Unfinalized snapshots are checked again when the head changes.
        const key = startBlock <= await finalityRead.promise ? 'finalized' : block;
        let cached = snapshotCache.get(startBlock);
        if (cached?.key !== key) {
            const promise = verifySnapshot(startBlock, block).catch(error => {
                if (snapshotCache.get(startBlock)?.promise === promise) snapshotCache.delete(startBlock);
                throw error;
            });
            cached = { key, promise };
            snapshotCache.set(startBlock, cached);
        }
        return cached.promise;
    }

    async function electorate(startBlock, block) {
        if (guardianCache?.block !== block) guardianCache = { block, flags: new Map(), pending: Promise.resolve() };
        const cache = guardianCache;
        const voters = await verifiedVoters(startBlock, block);
        // Reuse current Guardian checks across overlapping proposal snapshots.
        const read = cache.pending.then(async () => {
            const missing = [...voters.keys()].filter(address => !cache.flags.has(address));
            for (let offset = 0; offset < missing.length; offset += BATCH_SIZE) {
                const batch = missing.slice(offset, offset + BATCH_SIZE);
                const flags = await readMany(batch.map(address => d('checkHighestStaker', [0, address])), block);
                batch.forEach((address, i) => cache.flags.set(address, flags[i][0]));
            }
        });
        cache.pending = read.catch(() => {});
        await read;
        return { voters, guardians: cache.flags };
    }

    async function proposalPower({ id, startBlock, castWeight }, block) {
        if (!isHubProposalVisible(id)) throw new RangeError('Proposal outside the Hub range');
        const { voters, guardians } = await electorate(startBlock, block);
        let total = 0n;
        const blocked = [];
        for (const [address, weight] of voters) {
            if (guardians.get(address)) blocked.push(address);
            else total += weight;
        }
        // A counted vote still belongs to the pool if its voter is now a Guardian.
        if (castWeight > 0n && blocked.length) {
            const receipts = await readMany(blocked.map(address => g('getReceipt', [id, address])), block);
            for (const [receipt] of receipts) if (receipt.hasVoted) total += BigInt(receipt.votes);
        }
        return summarizeVotingPower(total - castWeight, castWeight);
    }

    async function readyWallets({ id, startBlock }, block) {
        if (!isHubProposalVisible(id)) throw new RangeError('Proposal outside the Hub range');
        const { voters, guardians } = await electorate(startBlock, block);
        const eligible = [...voters.keys()].filter(address => !guardians.get(address));
        const ready = [];
        for (let offset = 0; offset < eligible.length; offset += BATCH_SIZE) {
            const batch = eligible.slice(offset, offset + BATCH_SIZE);
            const receipts = await readMany(batch.map(address => g('getReceipt', [id, address])), block);
            batch.forEach((address, i) => {
                if (!receipts[i][0].hasVoted) ready.push({ address, weight: voters.get(address).toString() });
            });
        }
        return ready.sort((a, b) => {
            const difference = BigInt(b.weight) - BigInt(a.weight);
            return difference > 0n ? 1 : difference < 0n ? -1 : a.address.localeCompare(b.address);
        });
    }

    return { listActive, readBlockTiming, readTitles, checkWallet, readyWallets, proposalPower };
}
