import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createAnalyticsRpc, readAnalyticsLogs } from '../governance/public-rpc.js';
import { hubProposalCount, isHubProposalVisible, visibleGovernanceProposals } from '../shared/proposal-action-policy.js';

const source = readFileSync(new URL('../governance/app.js', import.meta.url), 'utf8');
const address = '0x' + 'a'.repeat(40);
const range = filter => [Number(filter.fromBlock), Number(filter.toBlock)];

function loadFunction(name, context) {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(match, `missing ${name}`);
    return runInNewContext(`${match[0]}\n${name}`, context);
}

test('Analytics paints cache and automatically refreshes without asking for a wallet', async () => {
    const events = [];
    for (const window of [{}, {
        ethereum: { request() { assert.fail('must not prompt a disconnected visitor'); } },
        CultWalletSession: { read: () => ({ connected: false }) },
    }]) {
        await loadFunction('autoUseAuthorizedWallet', {
            window, renderDisconnectedState: () => events.push('cache'),
            initializePublicRpc: async () => events.push('public'),
        })();
    }
    assert.deepEqual(events, ['cache', 'public', 'cache', 'public']);
});

test('Analytics scopes cached charts, totals and Guardian submissions without rewriting newer records', () => {
    const entries = [213, 214, 215, 216].map(id => [id, { id, proposal: { id, proposer: address, state: id === 213 ? 1 : 7 } }]);
    const cache = { proposals: Object.fromEntries(entries) };
    const original = structuredClone(cache);
    const context = { cache, isHubProposalVisible, visibleGovernanceProposals, cachedProposalToRow: record => record };
    for (const name of ['visibleCachedProposals', 'isStrictDecidedCachedProposal', 'getCachedProposalRowsForScope',
        'getIndexedProposalCount', 'getSubmittedProposalsByAddress', 'getDecidedSubmittedProposalIds']) {
        context[name] = loadFunction(name, context);
    }
    const rows = context.getCachedProposalRowsForScope(216, 216);
    assert.deepEqual(Array.from(rows, row => row.id), [214, 213]);
    assert.equal(context.getIndexedProposalCount(rows.slice(0, 1)), 2);
    assert.deepEqual([...context.getSubmittedProposalsByAddress().get(address)], [214]);
    assert.deepEqual([...context.getDecidedSubmittedProposalIds(['215', '214', '213'])], [214]);
    assert.deepEqual(cache, original);
});

test('Analytics indexes through #214 even when the Governor reports newer proposals', async () => {
    const ids = [];
    const context = {
        hubProposalCount, latestSafeBlock: 500, el: { proposalScope: { value: 'all' } },
        governorContract: {
            proposalCount: async () => ({ toNumber: () => 221 }),
            votingDelay: async () => ({ toNumber: () => 0 }),
        },
        getCachedProposalRowsForScope: () => [], currentRows: [],
        analyzeProposal: async id => { ids.push(id); return { id, proposal: { startBlock: 400 } }; },
        sortAndLimitRows: loadFunction('sortAndLimitRows', {}),
        hasCachedDelegateDutyMetrics: () => true, hasCachedHolderSnapshotMetrics: () => true,
        hasCachedDelegateOwnPower: () => true, attachDelegateDutyMetrics() {}, attachHolderSnapshotMetrics() {},
        sleep() {}, cache: {}, saveCache() {}, setIndexStatus() {}, setStatus() {},
        formatInteger: String, getProviderStatusText: () => '', renderDashboard() {},
    };
    await loadFunction('loadAndRenderProposalWindow', context)();
    assert.deepEqual(ids, Array.from({ length: 214 }, (_, i) => 214 - i));
    assert.equal(context.currentRows[0].id, 214);
});

test('public refresh caps log ranges and only splits genuine size errors', async () => {
    const calls = [];
    const logs = await readAnalyticsLogs({ address, fromBlock: '0xa', toBlock: 20 }, 100, async (method, [filter]) => {
        assert.equal(method, 'eth_getLogs');
        const [a, b] = range(filter);
        calls.push([a, b]);
        if (b - a > 2) throw new Error('query returned more than 1000 results');
        return [{ address, blockNumber: filter.toBlock, logIndex: '0x0' }];
    }, 6);
    assert.deepEqual(calls, [[10, 15], [10, 12], [13, 15], [16, 20], [16, 18], [19, 20]]);
    assert.deepEqual(logs.map(log => Number(log.blockNumber)), [12, 15, 18, 20]);
    let retries = 0;
    await assert.rejects(readAnalyticsLogs({ address, fromBlock: 10, toBlock: 20 }, 100, async () => {
        retries++;
        throw new Error('HTTP 429');
    }), /HTTP 429/);
    assert.equal(retries, 1);
});

test('invalid log results cannot count as a completed scan', async () => {
    const log = { address, blockNumber: '0xa', logIndex: '0x0' };
    for (const logs of [[log, log], [{ ...log, blockNumber: '0x9' }], [{ ...log, removed: true }]]) {
        await assert.rejects(readAnalyticsLogs({ address, fromBlock: 10, toBlock: 20 }, 10, async () => logs), /inconsistent/);
    }
});

test('the public RPC queue keeps running when one request fails', async () => {
    let active = 0, peak = 0;
    const request = createAnalyticsRpc(async (method) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (method === 'bad') throw new Error('unavailable');
        return method;
    }, 2);
    const results = await Promise.allSettled(['a', 'bad', 'b', 'c'].map(m => request(m, [])));
    assert.equal(peak, 2);
    assert.deepEqual(results.map(r => r.value ?? r.reason.message), ['a', 'unavailable', 'b', 'c']);
});

test('the supply chart replaces the previous live sample and keeps weekly history', async () => {
    const cache = { cultSupply: { samples: { 100: { block: 100 } }, liveSample: { block: 108 } } };
    const fetched = [];
    const refresh = loadFunction('ensureCultSupplyTimeline', {
        cache, latestSafeBlock: 112, getCultSupplySampleBlocks: () => [], renderCultSupplyChart() {},
        fetchCultSupplySample: async (block) => { fetched.push(block); return { block }; },
        saveCache: async value => assert.equal(value, cache), chunkArray: () => [], CULT_SUPPLY_SAMPLE_CONCURRENCY: 2,
    });
    await refresh();
    await refresh();
    assert.deepEqual(fetched, [112]);
    assert.deepEqual(cache.cultSupply.samples, { 100: { block: 100 } });
    assert.equal(cache.cultSupply.liveSample.block, 112);
});
