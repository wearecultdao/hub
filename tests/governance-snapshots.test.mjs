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

const ZERO = '0x' + '0'.repeat(40);
const GUARDIAN_COUNT = 50;
const MISSING_FROM_HOLDER_FEED = '0x5d886f9b0f5eb2d8717f08f74112a7c86a21fcf0';
const NEW_HOLDER = '0x' + '1'.repeat(40);
const MINT = 20_000_000_000n * 10n ** 18n;

function guardianFixture({ error, incremental = false } = {}) {
    const historical = history.guardianOverview;
    const target = historical.blockNumber + (incremental ? 1 : 0);
    const supply = 489488953231308424367213002658n + (incremental ? MINT : 0n);
    const events = checkpoint.events.filter(([at]) => at <= historical.blockNumber);
    if (incremental) events.push([target, ZERO, NEW_HOLDER, String(MINT)]);
    const indexedBlocks = [];
    const blockTags = [];
    const chainBalances = new Map(historical.rows.map(row => [row.wallet.toLowerCase(), BigInt(row.dcultBalance)]));
    if (incremental) chainBalances.set(NEW_HOLDER, MINT);
    const slotSnapshot = {
        rows: historical.rows.filter(row => row.contractSeatRank).map(row => ({
            address: row.wallet, seatRank: row.contractSeatRank, slotIndex: row.contractSlotIndex, amount: row.contractDeposited,
        })),
        slotsChecked: GUARDIAN_COUNT, emptySlots: historical.summary.contractEmptySlots,
        failedSlots: error === 'seats' ? [3] : [], thresholdAmount: '0',
    };
    const app = load([
        'buildGuardianOverview', 'fetchVerifiedGuardianSeats', 'verifyGuardianHolderLedger', 'getTrueTopDcultRows', 'getGuardianOverviewStatus',
        'getGuardianLedgerDelegate', 'getGuardianDelegationStatus', 'sortGuardianOverviewRows', 'getValidGuardianDelegate',
        'createHolderSnapshotLedger', 'applyHolderSnapshotEvent', 'holderSnapshotHasDelegate', 'buildHolderLedgerFromIndex',
        'moveHolderSnapshotBalance', 'updateHolderSnapshotDelegate', 'decodeSnapshotEvent',
    ], {
        ZERO_ADDRESS: ZERO, DCULT_START_BLOCK: 14093760, FALLBACK_GUARDIAN_COUNT: GUARDIAN_COUNT,
        GUARDIAN_OVERVIEW_SCHEMA: historical.schema, GUARDIAN_RANKING_SOURCE: 'on-chain-dcult-ledger-v1',
        DCULT_ADDRESS: checkpoint.token, CULT_ADDRESS: historical.cult, MULTICALL_READ_BATCH_SIZE: 50,
        cache: {}, normalizeGuardianOverviewCache: () => ({ rows: [] }),
        getHolderSnapshotIndex: async at => {
            indexedBlocks.push(at);
            return { checkpoint: { ...checkpoint, throughBlock: error === 'coverage' ? at - 1 : at }, events: events.map(app.decodeSnapshotEvent) };
        },
        fetchContractGuardianSeats: async at => {
            assert.equal(at, target);
            return slotSnapshot;
        },
        fetchCultBalances: async () => new Map(),
        getSubmittedProposalsByAddress: () => new Map(),
        ethers: { utils: { getAddress: address => address.toLowerCase(), isAddress: () => true } },
        dcultInterface: { encodeFunctionData: (method, args) => [method, args], decodeFunctionResult: (_, result) => [result] },
        withGuardianBatchReader: read => read({ callStatic: { aggregate3: async (calls, { blockTag }) => {
            blockTags.push(blockTag);
            return calls.map(({ callData: [method, [address]] }) => ({
                success: true,
                returnData: method === 'totalSupply'
                    ? supply + (error === 'supply' ? 1n : 0n)
                    : (chainBalances.get(address) || 0n) + (error === 'balance' && address === MISSING_FROM_HOLDER_FEED ? 1n : 0n),
            }));
        } } }),
        chunkArray: (arr, size) => [arr.slice(0, size), arr.slice(size)].filter(chunk => chunk.length),
        withTimeout: result => result, shortAddress: String, formatInteger: String,
    });
    return { target, indexedBlocks, blockTags, refresh: () => app.buildGuardianOverview(target) };
}

test('Guardian ranking includes a holder missed by the external feed even with an empty browser cache', async () => {
    const fixture = guardianFixture();
    const result = await fixture.refresh();
    assert.equal(result.rankingSource, 'on-chain-dcult-ledger-v1');
    assert.equal(result.rows.find(row => row.wallet === MISSING_FROM_HOLDER_FEED).trueRank, 28);
    assert.equal(result.rows.find(row => row.trueRank === 50).dcultBalance, '1500000000000000000000000000');
    assert.equal(result.summary.overlap, 13);
    assert.equal(result.summary.trueTopOnly, 37);
    assert.equal(result.summary.contractGuardianCount, 21);
    assert.equal(result.summary.contractOnly, 8);
    assert.equal(result.summary.contractEmptySlotCount, 29);
    assert.deepEqual(fixture.indexedBlocks, [fixture.target]);
    assert.deepEqual(fixture.blockTags, [fixture.target, fixture.target]);
});

test('a new holder from the incremental logs can enter the verified Guardian ranking', async () => {
    const fixture = guardianFixture({ incremental: true });
    const result = await fixture.refresh();
    assert.equal(result.rows[0].wallet, NEW_HOLDER);
    assert.equal(result.rows[0].trueRank, 1);
    assert.equal(result.rows[0].status, 'true_top_only');
    assert.equal(result.rows.find(row => row.trueRank === 50).dcultBalance, '1514051380556945134695159155');
});

test('Guardian refresh cannot publish a ranking with mismatched balances, missing coverage or unread seats', async () => {
    for (const [error, message] of [
        ['supply', /does not match on-chain total supply/],
        ['balance', /does not match on-chain balance of/],
        ['coverage', /does not cover block/],
        ['seats', /Unable to verify 1 Guardian slots/],
    ]) {
        await assert.rejects(guardianFixture({ error }).refresh(), message);
    }
});

test('Guardian summary separates ranking and seat coverage and explains the empty threshold', () => {
    const app = load([
        'renderGuardianSummaryDonut', 'getGuardianWalletSegmentTitle', 'formatGuardianThresholdGap', 'getLowestTopFiftyDcultBalance',
    ], {
        FALLBACK_GUARDIAN_COUNT: GUARDIAN_COUNT,
        escapeHtml: String, formatInteger: String,
        formatCountPercent: (part, total) => `${Math.round(part / total * 100)}%`,
        formatTokenAmount: value => (BigInt(value) / 10n ** 18n).toLocaleString('en-US'),
        renderProposalMiniDonut: (segments, center) => {
            assert.deepEqual(Array.from(segments, x => x.value), [13, 37]);
            return `<svg>${center}</svg>`;
        },
    });
    const { summary, rows } = history.guardianOverview;
    const html = app.renderGuardianSummaryDonut(summary, rows);
    assert.match(html, /<svg>13 \/ 50<\/svg>/);
    assert.match(html, /13 with a Guardian seat · 37 without/);
    assert.match(html, /21 \/ 50 filled · 29 empty/);
    assert.match(html, /Seat holders outside top 50<\/span>\s*<strong>8<\/strong>/);
    assert.match(html, /1,500,000,000 dCULT/);
    assert.match(html, /<strong>Empty threshold slot<\/strong>/);
    assert.match(html, /<strong>Not applicable<\/strong>/);
    assert.doesNotMatch(html, /not indexed/i);
});
