import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../governance/app.js');
const checkpoint = JSON.parse(read('../governance/dcult-snapshot-checkpoint.json'));
const history = JSON.parse(read('../governance/historical-cult-governance-data.json'));

function load(names, context = {}) {
    const statements = names.map(name => {
        const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
        assert.ok(match, `missing ${name}`);
        return match[0];
    });
    return runInNewContext(`${statements.join('\n')}\n({ ${names.join(', ')} })`, context);
}

const indexFunctions = [
    'getHolderSnapshotIndex', 'extendSnapshotIndex', 'isSnapshotCheckpoint', 'encodeSnapshotEvent', 'decodeSnapshotEvent',
];
const block = checkpoint.throughBlock;
function makeBrowser({ seed = checkpoint, stored = null, fail = false } = {}) {
    const readRanges = [];
    let networkSeedReads = 0;
    let cacheWrites = 0;
    let failed = false;
    const api = load(indexFunctions, {
        SNAPSHOT_CHECKPOINT_BLOCK: checkpoint.checkpointBlock,
        SNAPSHOT_INDEX_KEY: 'snapshot-test',
        SNAPSHOT_INDEX_URL: 'checkpoint.json',
        DCULT_ADDRESS: checkpoint.token,
        snapshotIndexPromise: null,
        snapshotIndexToBlock: 0,
        console,
        fetch: async () => {
            networkSeedReads += 1;
            return { ok: true, json: async () => seed };
        },
        readCacheFromIndexedDb: async () => stored,
        writeCacheToIndexedDb: async (_, data) => { stored = data; cacheWrites += 1; },
        readSnapshotEvents: async (from, to) => {
            readRanges.push([from, to]);
            if (fail && !failed) { failed = true; throw new Error('RPC interrupted'); }
            return [{ type: 'transfer', blockNumber: from, from: 'A', to: 'B', value: 5n }];
        },
    });
    return { api, readRanges, get stored() { return stored; }, get networkSeedReads() { return networkSeedReads; }, get cacheWrites() { return cacheWrites; } };
}

test('cold start uses the checkpoint; refresh and reload only fetch blocks after the cursor', async () => {
    const first = makeBrowser();
    await first.api.getHolderSnapshotIndex(block);
    assert.equal(first.networkSeedReads, 1);
    assert.deepEqual(first.readRanges, []);
    let update = await first.api.getHolderSnapshotIndex(block + 10);
    await first.api.getHolderSnapshotIndex(block + 5);
    assert.equal(update.checkpoint.throughBlock, block + 10);
    assert.equal(update.events.at(-1).value, 5n);
    assert.deepEqual(first.readRanges, [[block + 1, block + 10]]);

    const reload = makeBrowser({ stored: first.stored });
    update = await reload.api.getHolderSnapshotIndex(block + 20);
    assert.equal(reload.networkSeedReads, 0);
    assert.deepEqual(reload.readRanges, [[block + 11, block + 20]]);
    assert.equal(update.checkpoint.throughBlock, block + 20);
});

test('an interrupted RPC read does not advance the persistent cursor', async () => {
    const browser = makeBrowser({ stored: checkpoint, fail: true });
    await assert.rejects(browser.api.getHolderSnapshotIndex(block + 10), /RPC interrupted/);
    assert.equal(browser.stored.throughBlock, block);
    assert.equal(browser.cacheWrites, 0);
    await browser.api.getHolderSnapshotIndex(block + 10);
    assert.deepEqual(browser.readRanges, [[block + 1, block + 10], [block + 1, block + 10]]);
});

function bn(initial) {
    const value = BigInt(initial.toString());
    return { toString: () => value.toString(), add: x => bn(value + BigInt(x.toString())), div: x => bn(value / BigInt(x)) };
}

test('missing chart values stay gaps, including in smoothing; an indexed zero stays a zero', () => {
    const ui = load([
        'isParticipationTrendWalletMode', 'isParticipationTrendSmoothMode', 'getParticipationTrendPointValue',
        'getParticipationTrendValueNumber', 'formatParticipationTrendValue', 'renderParticipationTrendSvg', 'addParticipationSmoothing',
    ], {
        ethers: { BigNumber: { from: bn } },
        PARTICIPATION_SMOOTHING_WINDOW: 10,
        tokenNumber: Number, formatInteger: String, formatDcultBillions: String,
        escapeHtml: String, roundSvg: Math.round, formatParticipationTrendAxisValue: String,
        makeParticipationHoverBands: () => '', isParticipationTrendSeriesVisible: () => true,
        avgBigNumber: (sum, count) => sum.div(count),
    });
    const series = [{ key: 'ready', className: 'ready' }];
    const points = [12, null, 0].map((ready, index) => ({ id: String(index), wallet: { ready }, token: { ready } }));
    const smooth = ui.addParticipationSmoothing(points);
    assert.equal(ui.formatParticipationTrendValue(ui.getParticipationTrendPointValue(points[1], 'ready', 'wallet'), 'wallet'), 'Not indexed');
    assert.equal(ui.formatParticipationTrendValue(ui.getParticipationTrendPointValue(points[2], 'ready', 'wallet'), 'wallet'), '0 wallets');
    assert.equal(ui.getParticipationTrendPointValue(smooth[1], 'ready', 'smooth'), null);
    assert.equal(ui.getParticipationTrendPointValue(smooth[2], 'ready', 'smooth').toString(), '6');
    assert.match(ui.renderParticipationTrendSvg(points, series, 'wallet'), /class="trend-line source-ready" d="M \d+ \d+ M \d+ \d+"/);
    points[1].wallet.ready = 0;
    assert.match(ui.renderParticipationTrendSvg(points, series, 'wallet'), /class="trend-line source-ready" d="M \d+ \d+ L \d+ \d+ L \d+ \d+"/);
});

test('the published checkpoint replays the actual #201 snapshot', () => {
    const model = load([
        'createHolderSnapshotLedger', 'applyHolderSnapshotEvent', 'holderSnapshotHasDelegate',
        'moveHolderSnapshotBalance', 'updateHolderSnapshotDelegate', 'decodeSnapshotEvent',
    ], { ZERO_ADDRESS: '0x' + '0'.repeat(40) });
    const ledger = model.createHolderSnapshotLedger(checkpoint);
    const record = history.proposals['201'];
    const at = Number(record.proposal.startBlock);
    for (const encoded of checkpoint.events) {
        const event = model.decodeSnapshotEvent(encoded);
        if (event.blockNumber > at) break;
        model.applyHolderSnapshotEvent(ledger, event);
    }
    assert.ok(checkpoint.throughBlock >= at);
    assert.equal(ledger.holderCount, record.snapshotHolderCount);
    assert.equal(ledger.readyHolderCount, record.snapshotReadyHolderCount);
    assert.equal(ledger.readyDcultSupply.toString(), record.snapshotReadyDcultSupply);
    assert.equal([...ledger.balances.values()].reduce((sum, value) => sum + value, 0n).toString(), record.snapshotTotalSupply);
    assert.equal((ledger.readyDcultSupply - BigInt(record.snapshotGuardianReadyDcultSupply)).toString(), '96875074142961050430349996373');
    for (let id = 194; id <= 201; id += 1) {
        assert.equal(history.proposals[id].holderMetricsIndexed, true);
        assert.equal(history.proposals[id].delegateDutyIndexed, true);
    }
});
