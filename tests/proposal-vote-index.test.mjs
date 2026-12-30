import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
    classifyProposalDelegateDuty, createProposalVoteIndex,
    hasCompleteProposalVoteIndex, matchesProposalVoteTally, mergeProposalVoteEvents,
} from '../shared/proposal-vote-index.js';
import { DCULT_TOKEN_ADDRESS, GOVERNOR_BRAVO_ADDRESS } from '../contracts.js';
import { visibleGovernanceProposals } from '../shared/proposal-action-policy.js';

const delegatee = '0x5f80eD9A4C275085F3d7b2e9A6c524EC44691662';
const delegator = '0x85F71c656850DE7e7161fC0a418c3Ee79A5E283e';
const proposer = '0x41A20927b58A9190b9eB4eCF6beb8313E53F654B';
const zero = '0x' + '0'.repeat(40);
const vote = {
    voter: delegatee, proposalId: '198', support: 0, votes: '9983', reason: '',
    transactionHash: '0xnew', blockNumber: 110, transactionIndex: 4, logIndex: 7,
};
const proposal = { id: 198, proposer, startBlock: '100', endBlock: '150', state: 3 };
const duty = { absentDelegatedPower: '9983', absentDelegates: [{
    delegatee, delegatedPower: '9983', delegatorCount: 1, delegators: [{ delegator, balance: '9983' }],
}] };
const seed = {
    id: 198, proposal, snapshotHolderCount: 1, scannedToBlock: 105, voteEvents: [],
    holderMetricsIndexed: true, delegateDutyIndexed: true, delegateDuty: duty,
};

class Interface {
    encodeFunctionData(name, args) { return { name, args }; }
    decodeFunctionResult(_name, result) { return result; }
    getEventTopic(name) { return name; }
    parseLog(log) { return { args: log.args }; }
}

function fakeChain({ dropLogs = false, failLogs = false, duplicate = false } = {}) {
    const calls = [];
    let writes = 0, stored, finalized = 155;
    const makeIndexer = () => createProposalVoteIndex({
        ethers: { utils: { Interface } },
        storage: {
            async get() { return stored; },
            async put(_id, row) { writes++; stored = row; },
        },
        readCheckpoint: async () => ({
            token: DCULT_TOKEN_ADDRESS, checkpointBlock: 100, throughBlock: 100, events: [],
            balances: [[delegator.toLowerCase(), '9983']], delegates: [[delegator.toLowerCase(), delegatee.toLowerCase()]],
        }),
        async rpc(method, params) {
            calls.push([method, params]);
            switch (method) {
                case 'eth_getBlockByNumber':
                    assert.deepEqual(params, ['finalized', false]);
                    return { number: '0x' + finalized.toString(16) };
                case 'eth_getLogs': {
                    if (failLogs) throw new Error('RPC unavailable');
                    const filter = params[0];
                    const log = {
                        address: GOVERNOR_BRAVO_ADDRESS, blockNumber: '0x6e', logIndex: '0x7',
                        transactionIndex: '0x4', transactionHash: vote.transactionHash,
                        args: vote,
                    };
                    return !dropLogs && filter.address === GOVERNOR_BRAVO_ADDRESS && Number(filter.fromBlock) <= 110 && Number(filter.toBlock) >= 110
                        ? (duplicate ? [log, log] : [log]) : [];
                }
                case 'eth_call':
                    return [params[0].data.args[0].map(({ callData }) => {
                        const results = {
                            proposals: {
                                ...proposal, eta: '0', forVotes: '0', againstVotes: '9983', abstainVotes: '0',
                                canceled: false, executed: false,
                            },
                            state: [3],
                            totalSupply: ['9983'],
                            highestStakerInPool: [{ addr: zero }],
                        };
                        return { success: true, returnData: results[callData.name] };
                    })];
                default:
                    throw new Error('Unexpected method: ' + method);
            }
        },
    });
    return {
        makeIndexer, calls, get writes() { return writes; }, set finalized(value) { finalized = value; },
        get ranges() { return calls.filter(([method]) => method === 'eth_getLogs').map(([, [filter]]) => [Number(filter.fromBlock), Number(filter.toBlock)]); },
    };
}

test('catch-up resumes at the published cursor and replaces false absence with the counted vote', async () => {
    const chain = fakeChain({ duplicate: true });
    const index = chain.makeIndexer();
    assert.equal(hasCompleteProposalVoteIndex(seed), false);
    const p1 = index.catchUp(proposal, seed);
    assert.equal(p1, index.catchUp(proposal, seed), 'concurrent requests share the same scan');
    const updated = await p1;
    assert.deepEqual(chain.ranges, [[106, 150]]);
    assert.equal(chain.writes, 1);
    assert.equal(hasCompleteProposalVoteIndex(updated), true);
    assert.deepEqual(updated.voteEvents, [vote]);
    assert.equal(updated.delegateDuty.absentDelegates.length, 0);
    assert.equal(updated.delegateDuty.votedDelegates[0].delegatee, delegatee);
    assert.equal(updated.delegateDuty.votedDelegates[0].support, 0);
    assert.equal(updated.delegateDuty.votedDelegatedPower, '9983');
    assert.equal(updated.proposal.againstVotes, '9983');

    const reread = await chain.makeIndexer().catchUp(proposal, seed);
    assert.equal(hasCompleteProposalVoteIndex(reread), true);
    assert.deepEqual(chain.ranges, [[106, 150]], 'a new page reuses the verified browser cursor');
});

test('partial finality stays pending and later resumes only the remaining blocks', async () => {
    const chain = fakeChain();
    chain.finalized = 120;
    const partial = await chain.makeIndexer().catchUp(proposal, seed);
    assert.equal(hasCompleteProposalVoteIndex(partial), false);
    assert.equal(partial.scannedToBlock, 120);
    chain.finalized = 155;
    const complete = await chain.makeIndexer().catchUp(proposal, seed);
    assert.equal(hasCompleteProposalVoteIndex(complete), true);
    assert.deepEqual(chain.ranges, [[106, 120], [121, 150]]);
});

test('a failed or silently incomplete log read does not save an advanced cursor', async () => {
    const truncated = fakeChain({ dropLogs: true });
    await assert.rejects(truncated.makeIndexer().catchUp(proposal, seed), /does not match/);
    assert.deepEqual(truncated.ranges, [[106, 150], [100, 150]]);
    assert.equal(truncated.writes, 0);
    const offline = fakeChain({ failLogs: true });
    await assert.rejects(offline.makeIndexer().catchUp(proposal, seed), /unavailable/);
    assert.equal(offline.writes, 0);
});

test('new past proposals can reconstruct the delegatee snapshot without a published entry', async () => {
    const chain = fakeChain();
    const result = await chain.makeIndexer().catchUp(proposal);
    assert.equal(hasCompleteProposalVoteIndex(result), true);
    assert.equal(result.snapshotTotalSupply, '9983');
    assert.equal(result.snapshotReadyHolderCount, 1);
    assert.equal(result.delegateDuty.votedDelegates[0].delegatee, delegatee.toLowerCase());
    assert.equal(result.delegateDuty.votedDelegatorCount, 1);
});

test('zero-weight attempts are not fulfilled duty, and Against is a real vote', () => {
    const zeroVote = { ...vote, votes: '0', logIndex: 2 };
    assert.deepEqual(mergeProposalVoteEvents([zeroVote], [vote, vote]), [zeroVote, vote]);
    assert.equal(classifyProposalDelegateDuty(duty, [zeroVote]).absentDelegateCount, 1);
    assert.equal(classifyProposalDelegateDuty(duty, [zeroVote, vote]).votedDelegateCount, 1);
    assert.equal(matchesProposalVoteTally([vote], { againstVotes: '9983', forVotes: '0', abstainVotes: '0' }), true);
});

test('the published seed includes the counted Against votes on #198–200', () => {
    const data = JSON.parse(readFileSync(new URL('../governance/historical-cult-governance-data.json', import.meta.url), 'utf8'));
    for (const id of [198, 199, 200]) {
        const row = data.proposals[id];
        assert.equal(hasCompleteProposalVoteIndex(row), true);
        const matchesDelegatee = entry => entry.delegatee.toLowerCase() === delegatee.toLowerCase();
        const entry = row.delegateDuty.votedDelegates.find(matchesDelegatee);
        assert.equal(entry?.support, 0);
        assert.equal(entry?.votes, '9983020226455546956994171004');
        assert.equal(row.delegateDuty.absentDelegates.some(matchesDelegatee), false);
        assert.equal(matchesProposalVoteTally(row.voteEvents, row.proposal), true);
    }
});

test('the card shows pending evidence first and renders the new data without a page reload', async () => {
    const source = readFileSync(new URL('../shared/proposal-governance-insights.js', import.meta.url), 'utf8')
        .replace(/^import .*;\n/gm, '').replace('export function hydrateProposalGovernanceCards', 'function hydrateProposalGovernanceCards');
    const contents = new Map();
    const card = {
        dataset: { proposalId: '198' }, matches: () => true, getClientRects: () => [1],
        querySelector(selector) {
            if (selector === '.proposal-title') return null;
            if (!contents.has(selector)) contents.set(selector, { innerHTML: '', hidden: false });
            return contents.get(selector);
        },
        querySelectorAll: () => [],
    };
    const timers = new Map(); let nextTimer = 0;
    const chain = fakeChain();
    const bigNumber = value => ({ value: BigInt(value), add: other => bigNumber(BigInt(value) + other.value) });
    const ctx = {
        ethers: { BigNumber: { from: bigNumber } }, console, hasCompleteProposalVoteIndex, visibleGovernanceProposals,
        createProposalVoteIndex: () => chain.makeIndexer(),
        document: { hidden: false, addEventListener() {}, querySelectorAll: () => [card] },
        fetch: async () => ({ ok: true, json: async () => ({ proposals: { 198: seed } }) }),
        setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
        clearTimeout(id) { timers.delete(id); },
    };
    const hydrate = runInNewContext(source + `
        summarizeCachedProposal = record => ({ id: record.id, proposal: record.proposal, zeroWallets: [], delegateDuty: record.delegateDuty });
        renderImpactIcons = renderDonutDashboard = () => '';
        renderGovernanceMetrics = () => 'Verified metrics';
        renderEvidence = row => row.delegateDuty.votedDelegates[0]?.support === 0 ? 'Voted Against' : 'Did not vote';
        hydrateProposalGovernanceCards;
    `, ctx);
    await hydrate(card, [proposal]);
    const evidence = contents.get('.proposal-governance-evidence-content');
    assert.match(evidence.innerHTML, /Not yet indexed/);
    assert.doesNotMatch(evidence.innerHTML, /Did not vote/);
    const [timer, refresh] = [...timers][0];
    timers.delete(timer);
    await refresh();
    assert.equal(evidence.innerHTML, 'Voted Against');
});
