import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createProposalVoteIndex } from '../shared/proposal-vote-index.js';
import { createVoteChecker, formatCountdown, formatWeight, loadHubProposals, summarizeVotes, summarizeVotingPower } from '../vote-check/governance.js';
import { DCULT_TOKEN_ADDRESS, GOVERNOR_BRAVO_ADDRESS } from '../contracts.js';

class Interface {
    encodeFunctionData(name, args) { return { name, args }; }
    decodeFunctionResult(_name, value) { return value; }
    getEventTopic(name) { return name; }
    parseLog(log) { return log; }
}
const ethers = { utils: { Interface } };
const account = digit => '0x' + digit.repeat(40);
const self = account('1'), holder = account('2'), delegate = account('3'), guardian = account('4');
const zero = account('0');
const checkpoint = {
    token: DCULT_TOKEN_ADDRESS, checkpointBlock: 100, throughBlock: 145,
    balances: [[self, '50'], [holder, '80'], [guardian, '90']], delegates: [[self, self], [holder, delegate], [guardian, guardian]],
    events: [[120, holder, self]],
};

function chain({
    missingReceipt = false, wrongWeight = false, noOpen = false, guardianVote = null, index,
    states = [null, 7, 1, 2, 0, 1, 3], stateReads = [],
} = {}) {
    const checkpoints = new Map([[self, ['50', '130']], [delegate, ['80', '0']], [guardian, ['90', '90']]]);
    const start = id => id === 2 ? 100 : 120;
    index ??= createProposalVoteIndex({ ethers, readCheckpoint: async () => checkpoint });
    const rpc = async (method, params) => {
        if (method === 'eth_blockNumber') return '0x91';
        if (method === 'eth_getBlockByNumber') {
            const [height, fullTransactions] = params;
            assert.equal(fullTransactions, false);
            if (height === 'finalized') return { number: '0x8c' };
            const timestamp = { '0x91': 10000, '0x2d': 8776 }[height];
            assert.ok(timestamp, 'sample the current block and the block 100 heights earlier');
            return { number: height, timestamp: '0x' + timestamp.toString(16) };
        }
        assert.equal(method, 'eth_call');
        assert.equal(params[1], '0x91', 'every live fact comes from the same head');
        return [params[0].data.args[0].map(({ callData: { name, args } }) => {
            let value;
            switch (name) {
                case 'proposalCount': value = [states.length - 1]; break;
                case 'votingDelay': value = [1]; break;
                case 'state':
                    stateReads.push(args[0]);
                    value = [noOpen ? 3 : states[args[0]]];
                    break;
                case 'proposals':
                    value = {
                        id: args[0], startBlock: start(args[0]), endBlock: 150, forVotes: guardianVote === 1 ? 90 : 0,
                        againstVotes: args[0] === 2 ? 50 : 0, abstainVotes: guardianVote === 2 ? 90 : 0,
                    };
                    break;
                case 'getPastTotalSupply': value = [220]; break;
                case 'getPastVotes':
                    value = [(wrongWeight ? ['1', '1'] : checkpoints.get(args[0]))?.[args[1] === 100 ? 0 : 1] || '0'];
                    break;
                case 'getReceipt': {
                    assert.equal(args.length, 2);
                    if (missingReceipt) return { success: false, returnData: null };
                    value = guardianVote != null && args[1] === guardian
                        ? [{ hasVoted: true, support: guardianVote, votes: 90 }]
                        : [{ hasVoted: args[1] === self && args[0] === 2, support: 0, votes: args[1] === self && args[0] === 2 ? 50 : 0 }];
                    break;
                }
                case 'checkHighestStaker': assert.equal(args[0], 0); value = [args[1] === guardian]; break;
                default: assert.fail('Unexpected contract method ' + name);
            }
            return { success: true, returnData: value };
        })];
    };
    return createVoteChecker(ethers, rpc, index);
}

test('vote checker reads through #214 even when newer proposals are active', async () => {
    const states = Array(217).fill(3);
    states.fill(1, 214);
    const stateReads = [];
    const checker = chain({ states, stateReads });
    const catalog = new Map(Array.from({ length: 213 }, (_, i) => [i + 1, { endBlock: 95 }]));
    const view = await checker.listActive(catalog);
    assert.deepEqual(stateReads, [214]);
    assert.deepEqual(view.proposals.map(row => row.id), [214]);
    const newer = { ...view.proposals[0], id: 215 };
    const results = await checker.checkWallet({ ...view, proposals: [...view.proposals, newer] }, self);
    assert.deepEqual([...results.keys()], [214]);
    await assert.rejects(checker.readyWallets(newer, view.block), RangeError);
    await assert.rejects(checker.proposalPower(newer, view.block), RangeError);
    states[214] = 3;
    assert.deepEqual((await checker.listActive(catalog)).proposals, []);
    assert.deepEqual(stateReads, [214, 214]);
});

test('vote checker excludes newer proposals from both catalogs and overlapping creation logs', async t => {
    const record = (...ids) => ({
        chainId: 1, governor: GOVERNOR_BRAVO_ADDRESS,
        proposals: ids.map(id => ({ id, endBlock: 150, description: 'Project ' + id })),
    });
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => record(213, 215) }));
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true, value: { getItem: () => JSON.stringify(record(214, 216)) },
    });
    t.after(() => {
        if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
        else delete globalThis.localStorage;
    });
    assert.deepEqual([...(await loadHubProposals()).keys()], [213, 214]);
    const checker = createVoteChecker(ethers, async () => record(214, 215).proposals.map(args => ({ args })));
    const titles = await checker.readTitles({ proposals: [{ id: 214, startBlock: 120 }], votingDelay: 1 });
    assert.deepEqual([...titles], [[214, 'Project 214']]);
});

test('every active proposal has its own eligibility and exact voting weight', async () => {
    const checker = chain();
    const view = await checker.listActive(new Map([[1, { endBlock: 95 }]]));
    assert.deepEqual(view.proposals.map(row => row.id), [5, 2]);
    const desc = await checker.checkWallet(view, delegate);
    assert.deepEqual(desc.get(2), { weight: '80', status: 'Ready', reason: '' });
    assert.deepEqual(desc.get(5), { weight: '0', status: 'Not ready', reason: 'No voting power at this snapshot.' });
    const own = await checker.checkWallet(view, self);
    assert.equal(own.get(2).reason, 'Already voted · Against');
    assert.equal(own.get(5).weight, '130');
    assert.equal(own.get(5).status, 'Ready');
    assert.equal((await checker.checkWallet(view, guardian)).get(5).status, 'Not ready');
    assert.equal((await checker.checkWallet(view, zero)).get(2).weight, '0');
    assert.deepEqual((await chain({ noOpen: true }).listActive(new Map())).proposals, []);
    assert.equal(formatWeight('1'), '0.000000000000000001');
    assert.equal(formatWeight('123456789012345678901234567890'), '123,456,789,012.34567890123456789');
});

test('compact weights use at most two decimals and distinguish small positive weights from zero', () => {
    const compact = raw => formatWeight(raw, { compact: true });
    const unit = 10n ** 18n;
    assert.equal(compact(0n), '0');
    assert.equal(compact(1n), '<0.01');
    assert.equal(compact(unit / 100n), '0.01');
    assert.equal(compact(1500n * unit), '1.5K');
    assert.equal(compact(999995n * unit), '1M');
    assert.equal(compact(1250000n * unit), '1.25M');
    assert.equal(compact('11475038826934569516887678050'), '11.48B');
    assert.equal(compact(10n ** 12n * unit), '1T');
});

test('proposal countdowns use recent block timing and cross time-unit boundaries', async () => {
    assert.deepEqual(await chain().readBlockTiming(145), { timestamp: 10_000_000, secondsPerBlock: 12.24 });
    assert.equal(formatCountdown(90061), '1d 1h 1m 1s');
    assert.equal(formatCountdown(3600), '1h 0s');
    assert.equal(formatCountdown(60), '1m 0s');
    assert.equal(formatCountdown(0.1), '1s');
    assert.equal(formatCountdown(0), 'Closing…');
    assert.equal(formatCountdown(-2), 'Closing…');
});

test('snapshot lists include self-voters and incoming-only delegates once each and exclude blocked or spent votes', async () => {
    const checker = chain();
    const { block, proposals } = await checker.listActive(new Map());
    assert.deepEqual(await checker.readyWallets(proposals[0], block), [{ address: self, weight: '130' }]);
    assert.deepEqual(await checker.readyWallets(proposals[1], block), [{ address: delegate, weight: '80' }]);
    const unavailable = chain({ missingReceipt: true });
    const partial = await unavailable.checkWallet({ block, proposals }, delegate);
    assert.equal(partial.get(2).status, 'Unverified');
    assert.equal(partial.get(2).weight, '80');
    await assert.rejects(unavailable.readyWallets(proposals[0], block), /Incomplete chain read/);
    await assert.rejects(chain({ wrongWeight: true }).readyWallets(proposals[0], block), /differs from the snapshot/);
});

test('the amount to overtake the current leader comes from exact votes, before display rounding', () => {
    const forVotes = 1_000_000_000n * 10n ** 18n;
    const againstVotes = 145_797_505_110_071_560_740_350_635_106n;
    const tally = summarizeVotes({ forVotes, againstVotes, abstainVotes: 0n });
    assert.equal(tally.castWeight, forVotes + againstVotes);
    assert.equal(tally.toLead.side, 'Approve');
    assert.equal(forVotes + tally.toLead.weight, againstVotes + 1n);
    assert.equal(formatWeight(tally.toLead.weight, { compact: true }), '144.8B');
    const close = summarizeVotes({ forVotes, againstVotes: forVotes - 1n, abstainVotes: 7n });
    assert.deepEqual(close.toLead, { side: 'Reject', weight: 2n });
    assert.equal(close.castWeight, forVotes * 2n + 6n);
});

test('each proposal keeps its own vote split, including ties and abstentions', async () => {
    const { proposals: [empty, opposed] } = await chain().listActive(new Map());
    assert.equal(empty.castWeight, 0n);
    assert.equal(empty.toLead, null);
    assert.equal(opposed.againstVotes, 50n);
    assert.deepEqual(opposed.toLead, { side: 'Approve', weight: 51n });
    const { proposals: [abstained, mixed] } = await chain({ guardianVote: 2 }).listActive(new Map());
    assert.equal(abstained.abstainVotes, 90n);
    assert.equal(abstained.toLead, null);
    assert.equal(mixed.castWeight, 140n);
    assert.deepEqual(mixed.toLead, opposed.toLead);
    const tie = summarizeVotes({ forVotes: '5', againstVotes: '5', abstainVotes: '1' });
    assert.equal(tie.toLead, null);
    assert.equal(tie.castWeight, 11n);
});

test('each voting majority uses the verified full roster and changes by one base unit at an exact tie', async () => {
    const checker = chain();
    const { block, proposals } = await checker.listActive(new Map());
    const summaries = await Promise.all(proposals.map(proposal => checker.proposalPower(proposal, block)));
    assert.deepEqual(summaries, [
        { ready: 130n, readyMajority: 66n, total: 130n, totalMajority: 66n },
        { ready: 80n, readyMajority: 41n, total: 130n, totalMajority: 66n },
    ]);
    assert.deepEqual(summarizeVotingPower(0n, 0n), { ready: 0n, readyMajority: null, total: 0n, totalMajority: null });
    assert.deepEqual(summarizeVotingPower(0n, 7n), { ready: 0n, readyMajority: null, total: 7n, totalMajority: 4n });
    const raw = 119_903_710_084_075_287_168_430_767_539n;
    const pool = summarizeVotingPower(raw, 101n * 10n ** 18n);
    assert.equal(pool.totalMajority, 59_951_855_092_537_643_584_215_383_770n);
});

test('counted For and Abstain votes still belong to the total after the voter becomes a Guardian', async () => {
    for (const guardianVote of [1, 2]) {
        const checker = chain({ guardianVote });
        const { block, proposals } = await checker.listActive(new Map());
        const proposal = proposals.find(row => row.id === 2);
        const pool = await checker.proposalPower(proposal, block);
        const wallets = await checker.readyWallets(proposal, block);
        assert.equal(wallets.reduce((n, row) => n + BigInt(row.weight), 0n), pool.ready);
        assert.equal(pool.ready, 80n);
        assert.equal(pool.total, 220n);
        assert.equal(pool.totalMajority, 111n);
    }
});

test('snapshot replay combines events in bounded windows and splits smaller provider limits', async () => {
    let cursor = 101;
    const index = createProposalVoteIndex({
        ethers, readCheckpoint: async () => ({ ...checkpoint, throughBlock: 100, events: [] }),
        async rpc(method, [filter]) {
            assert.equal(method, 'eth_getLogs');
            assert.deepEqual(filter.topics, [['Transfer', 'DelegateChanged']]);
            const from = Number(filter.fromBlock), to = Number(filter.toBlock);
            assert.equal(from, cursor);
            assert.ok(to - from < 1500);
            if (to - from >= 500) throw new Error('Block range too large');
            cursor = to + 1;
            if (from > 1500 || to < 1500) return [];
            return [{
                address: DCULT_TOKEN_ADDRESS, blockNumber: 1500, logIndex: 0,
                name: 'Transfer', args: { from: zero, to: self, value: '7' },
            }];
        },
    });
    const { voters, supply } = await index.snapshotVotingPower(4521);
    assert.equal(cursor, 4522);
    assert.equal(supply, 227n);
    assert.equal(voters.get(self), 57n);
});

test('retry rebuilds a truncated delegation history at the same block without a page reload', async () => {
    let attempts = 0;
    const index = createProposalVoteIndex({
        ethers, readCheckpoint: async () => ({ ...checkpoint, throughBlock: 100, events: [] }),
        async rpc() {
            if (++attempts === 1) return [];
            return [{
                address: DCULT_TOKEN_ADDRESS, blockNumber: 120, logIndex: 0,
                name: 'DelegateChanged', args: { delegator: holder, toDelegate: self },
            }];
        },
    });
    const checker = chain({ index });
    const { block, proposals } = await checker.listActive(new Map());
    await assert.rejects(checker.proposalPower(proposals[0], block), /differs from the snapshot/);
    assert.equal((await checker.proposalPower(proposals[0], block)).ready, 130n);
    assert.deepEqual(await checker.readyWallets(proposals[0], block), [{ address: self, weight: '130' }]);
    assert.equal(attempts, 2);
});

test('the published checkpoint covers proposal 214 without fetching older staking events', async () => {
    const index = createProposalVoteIndex({
        ethers,
        readCheckpoint: async () => JSON.parse(readFileSync(new URL('../governance/dcult-snapshot-checkpoint.json', import.meta.url))),
        rpc: async () => assert.fail('unexpected historical RPC read'),
    });
    const { voters, supply } = await index.snapshotVotingPower(26_724_487);
    assert.equal(voters.size, 189);
    assert.equal(supply, 818_412_889_017_361_145_773_392_862_544n);
});

test('the Hub holder checkpoint reproduces the voting population of proposal 194', async () => {
    const index = createProposalVoteIndex({
        ethers,
        readCheckpoint: async () => JSON.parse(readFileSync(new URL('../governance/dcult-snapshot-checkpoint.json', import.meta.url))),
    });
    const { voters } = await index.snapshotVotingPower(26506762);
    assert.equal(voters.size, 193);
    assert.equal(voters.get('0x7144716bbaa7d366411ea4d876fc90829b0f23da'), 11_545_240_535_256_685_155_073_953_529n);
});
