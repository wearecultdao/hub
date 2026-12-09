import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
    CULT_CREATION_BLOCK, CULT_CREATION_TX, BURN_INDEX_VERSION, BURN_ADDRESSES,
    burnLogFilters, createBurnIndex, applyBurnLogChunk, catchUpBurnIndex, compactBurnIndex,
    verifyBurnCheckpoint, selectBurnIndex, sumAmounts,
} from '../burn/burn-index.js';

const block = CULT_CREATION_BLOCK;
const wallet = '0x' + '12'.repeat(20);
const other = '0x' + '34'.repeat(20);
const hash = '0x' + 'ab'.repeat(32);
const empty = () => ({ burns: [], transfers: [], deposits: [] });
const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const topicAddress = a => '0x' + a.slice(2).padStart(64, '0');

function log(type, at, index, amount, { sender = wallet, tx = hash, burnWallet = 0 } = {}) {
    const { address, topics } = burnLogFilters(at, at)[type];
    return {
        address,
        topics: [topics[0], topicAddress(sender), type === 'burns' ? topics[2][burnWallet] : topics[2]],
        transactionHash: tx,
        data: word(amount),
        blockNumber: '0x' + at.toString(16),
        logIndex: '0x' + index.toString(16),
        removed: false,
    };
}

function seed() {
    const state = applyBurnLogChunk(createBurnIndex(), block, block, {
        burns: [log('burns', block, 1, 20)],
        transfers: [log('transfers', block, 0, 5)],
        deposits: [],
    });
    return {
        version: BURN_INDEX_VERSION, chainId: 1, creationTx: CULT_CREATION_TX,
        blockHash: hash, timestamp: 1643949215, supply: '1000', state,
        verification: {
            sources: ['rpc', 'explorer'], burned: '20', contributed: '5',
            eventDigests: Object.fromEntries(['burns', 'transfers', 'deposits'].map(key => [key, hash.slice(2)])),
        },
    };
}

test('cold start shows the published data, refresh fetches only later windows, reload resumes the saved cursor', async () => {
    const checkpoint = seed();
    let cached;
    const requested = [];
    const options = {
        chunkSize: 2,
        fetchLogs: async (from, to) => {
            requested.push([from, to]);
            return { ...empty(), burns: [log('burns', to, 3, 1, { burnWallet: 1 })] };
        },
        onChunk: state => { cached = { baseHash: checkpoint.blockHash, state: compactBurnIndex(state) }; },
    };
    const initial = selectBurnIndex(checkpoint, null);
    assert.deepEqual(initial.burnedByWallet, ['20', '0']);
    assert.equal(initial.returnLeaderboard[wallet], '5');
    await catchUpBurnIndex(initial, block + 3, options);
    const afterReload = selectBurnIndex(checkpoint, cached);
    assert.deepEqual(afterReload.burnedByWallet, ['20', '2']);
    assert.equal(afterReload.recent[0].blockNumber, block + 3);
    await catchUpBurnIndex(afterReload, block + 3, options);
    await catchUpBurnIndex(afterReload, block + 4, options);
    assert.deepEqual(requested, [[block + 1, block + 2], [block + 3, block + 3], [block + 4, block + 4]]);
    assert.equal(selectBurnIndex(checkpoint, null).scannedToBlock, block);
});

test('classifies only exact same-transaction stake deposits, including repeated amounts', () => {
    const next = applyBurnLogChunk(seed().state, block + 1, block + 1, {
        burns: [],
        deposits: [log('deposits', block + 1, 0, 20), log('deposits', block + 1, 1, 20)],
        transfers: [
            log('transfers', block + 1, 2, 20), log('transfers', block + 1, 3, 20),
            log('transfers', block + 1, 4, 20),
            log('transfers', block + 1, 5, 20, { sender: other }),
            log('transfers', block + 1, 6, 20, { tx: '0x' + 'cd'.repeat(32) }),
        ],
    });
    assert.equal(next.matchedDepositCount, 2);
    assert.equal(next.returnEventCount, 4);
    assert.equal(next.returnLeaderboard[wallet], '45');
    assert.equal(next.returnLeaderboard[other], '20');
});

test('interrupted or malformed ranges do not advance the last complete cursor', async () => {
    const initial = seed().state;
    const committed = [];
    const duplicated = log('burns', block + 2, 1, 3);
    await assert.rejects(catchUpBurnIndex(initial, block + 2, {
        chunkSize: 1,
        fetchLogs: async from => from === block + 1 ? empty() : { ...empty(), burns: [duplicated, duplicated] },
        onChunk: next => committed.push(next.scannedToBlock),
    }), /Duplicate Ethereum event/);
    assert.deepEqual(committed, [block + 1]);
    assert.equal(initial.scannedToBlock, block);
    await assert.rejects(catchUpBurnIndex(initial, block + 1, {
        fetchLogs: async () => { throw new Error('RPC offline'); },
        onChunk: () => assert.fail('incomplete range was saved'),
    }), /RPC offline/);
    assert.throws(() => applyBurnLogChunk(initial, block + 1, block + 1, {
        ...empty(), burns: [log('burns', block + 2, 0, 1)],
    }), /did not match/);
});

test('only a valid cache derived from the exact published checkpoint can advance it', () => {
    const published = seed();
    const advanced = applyBurnLogChunk(published.state, block + 1, block + 1, empty());
    assert.equal(selectBurnIndex(published, { baseHash: hash, state: advanced }), advanced);
    assert.equal(selectBurnIndex(published, { baseHash: 'old', state: advanced }), published.state);
    assert.equal(selectBurnIndex(published, { baseHash: hash, state: { ...advanced, burnedByWallet: ['1', '0'] } }), published.state);
    assert.throws(() => verifyBurnCheckpoint({ ...published, verification: { ...published.verification, contributed: '0' } }), /Invalid published/);
});

test('the published index contains reconciled balances and populated burn and return histories', () => {
    const data = JSON.parse(readFileSync(new URL('../burn/burn-checkpoint.json', import.meta.url)));
    const { state, verification } = verifyBurnCheckpoint(data);
    assert.ok(state.scannedToBlock > 26_000_000);
    assert.equal(state.burnedByWallet.length, BURN_ADDRESSES.length);
    assert.equal(sumAmounts(state.burnedByWallet).toString(), verification.burned);
    assert.equal(sumAmounts(Object.values(state.returnLeaderboard)).toString(), verification.contributed);
    assert.ok(state.eventCount > 100);
    assert.ok(state.returnEventCount > 10);
    assert.equal(state.recent.length, 10);
    assert.equal(Object.keys(state.latestBurnByAddress).length, 10);
    assert.equal(Object.keys(state.latestReturnByAddress).length, 10);
});
