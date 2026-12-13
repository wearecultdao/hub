import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as policy from '../shared/proposal-action-policy.js';

const root = new URL('../', import.meta.url);
const active = 1;
const functions = (source, names) => names.map(name => {
    const body = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
    assert.ok(body, `missing ${name}`);
    return body;
}).join('\n');

for (const path of ['', 'legacy/v1/']) {
    const entry = new URL(path + 'app.js', root);
    if (!existsSync(entry)) continue; // The desktop workspace omits the published legacy archive.
    const name = path || 'main Hub';
    const source = readFileSync(entry, 'utf8');
    const html = readFileSync(new URL(path + 'index.html', root), 'utf8');

    test(`${name}: eligible wallets see vote controls on active proposals regardless of ID`, () => {
        const proposer = '0xabc';
        const state = { PENDING: 0, ACTIVE: active, SUCCEEDED: 4, QUEUED: 5 };
        let eligible = true;
        const helpers = path ? [] : ['getDirectVoteButtonsHtml', 'wrapProposalActionButtons'];
        const render = runInNewContext(`${functions(source, [...helpers, 'getProposalActionsHtml'])}\ngetProposalActionsHtml`, {
            ...policy, PROPOSAL_STATES: state, liveProposalIds: new Set([201, 202, 203, 212, 300]),
            userDCultBalance: { gt: () => eligible }, isBatchApiAvailable: () => false,
            getBatchApiNoticeHtml: () => '', isUserGuardian: true, userAddress: proposer,
        });
        for (const id of [201, 202, '203', 212, 300]) {
            const markup = render({ id, proposer, state: active });
            assert.match(markup, /vote-for-btn/);
            assert.match(markup, /vote-against-btn/);
        }
        for (const status of [state.PENDING, state.SUCCEEDED, state.QUEUED, 3, 7]) {
            assert.doesNotMatch(render({ id: 203, proposer, state: status }), /vote-(for|against)-btn/);
        }
        for (const status of [state.PENDING, active, state.SUCCEEDED, state.QUEUED]) {
            const markup = render({ id: 203, proposer, state: status });
            assert.match(markup, /cancel-btn/);
            assert.doesNotMatch(markup, /queue-btn|execute-btn/);
            assert.doesNotMatch(render({ id: 203, proposer: '0xdef', state: status }), /cancel-btn|queue-btn|execute-btn/);
        }
        for (const status of [2, 3, 6, 7]) {
            assert.doesNotMatch(render({ id: 203, proposer, state: status }), /cancel-btn|queue-btn|execute-btn/);
        }
        eligible = false;
        assert.doesNotMatch(render({ id: 203, proposer, state: active }), /vote-(for|against)-btn/);
    });

    test(`${name}: direct voting forwards the selected side for restored proposals`, async () => {
        const calls = [];
        const castVote = runInNewContext(`${functions(source, ['castVote'])}\ncastVote`, {
            ...policy,
            requireEthereumMainnet: async () => true,
            ethers: { Contract: class {} }, GOVERNOR_BRAVO_ADDRESS: '0xgovernor', GOVERNOR_BRAVO_ABI: [], signer: {},
            document: { querySelectorAll: () => [] }, openProposalsState: null,
            sendTransaction: (_, method, args) => { calls.push([method, ...args]); },
        });
        await castVote('203', 0);
        await castVote('212', 1);
        assert.deepEqual(calls, [['castVote', '203', 0], ['castVote', '212', 1]]);
    });

    test(`${name}: submissions stay disabled and invalid votes are never sent`, async () => {
        const messages = [];
        const handlers = ['castVote', 'signVote', 'pushAllVotesForProposal', 'updateVoteCounterForProposal', 'submitProposal'];
        const api = runInNewContext(`${functions(source, handlers)}\n({ ${handlers.join(', ')} })`, {
            ...policy,
            showCustomAlert: message => messages.push(message),
            requireEthereumMainnet: () => assert.fail('no wallet request during pause'),
            document: { querySelector: () => assert.fail('no vote-counter lookup during pause') },
        });
        assert.equal(policy.HUB_PROPOSAL_SUBMISSIONS_ENABLED, false);
        for (const id of ['', 0, -1, 2.5, 'invalid']) {
            await api.castVote(id, 0);
            await api.castVote(id, 1);
            await api.signVote(id, 0);
            await api.signVote(id, 1);
            await api.pushAllVotesForProposal(id);
            await api.updateVoteCounterForProposal(id);
        }
        await api.submitProposal();
        assert.deepEqual(messages, []);
        assert.match(html, /id="details-submit-proposal" hidden/);
        assert.match(html, /id="proposal-submission-controls" hidden disabled/);
        assert.doesNotMatch(html, /proposal-submission-pause|disabled in the Hub/);
        assert.match(html, /app\.js\?v=cancel-only-1/);
    });

    test(`${name}: Queue and Execute have no Hub transaction path`, () => {
        assert.doesNotMatch(source, /queue-btn|execute-btn|queueProposal\(|executeProposal\(/);
        assert.match(functions(source, ['cancelProposal']), /canHubCancelProposal/);
        assert.match(functions(source, ['renderProposals']), /if \(isActiveList \|\| .*canHubCancelProposal/);
    });
}

const hubSource = readFileSync(new URL('app.js', root), 'utf8');
const hydrateSource = functions(hubSource, ['getDirectVoteButtonsHtml', 'wrapProposalActionButtons', 'hydrateDelegatedVoteButtons']);
const liveProposal = { id: 213, state: active, startBlock: 26590230 };

function delegatedVoteHarness({
    readVotes = async () => ({ gt: () => true }),
    group = null,
    address = '0x0Fe4',
    ownStake = false,
    live = true,
    votingEnabled = true,
} = {}) {
    const reads = [], warnings = [];
    const context = {
        userAddress: address,
        provider: {},
        userDCultBalance: { isZero: () => !ownStake },
        PROPOSAL_STATES: { ACTIVE: active },
        isHubVoteEnabled: () => votingEnabled,
        liveProposalIds: new Set(live ? [213, 214] : []),
        walletRefreshSequence: 1,
        ethers: { Contract: class {
            getPastVotes(...args) {
                reads.push(args);
                return readVotes(...args);
            }
        } },
        DCULT_TOKEN_ADDRESS: '0xdcult',
        DCULT_ABI: [],
        DOMPurify: { sanitize: html => html },
        console: { warn: (...args) => warnings.push(args) },
    };
    const container = { isConnected: true, innerHTML: '', querySelector: () => group };
    const hydrate = runInNewContext(`${hydrateSource}\nhydrateDelegatedVoteButtons`, context);
    return { hydrate, container, context, reads, warnings };
}

test('main Hub: a zero-balance wallet gets direct voting buttons only where it has snapshot voting power', async () => {
    const { hydrate, container, reads } = delegatedVoteHarness({
        readVotes: async (_, block) => ({ gt: () => block === liveProposal.startBlock }),
    });
    const newer = { id: 214, state: active, startBlock: 26600000 };
    const newerContainer = { ...container };
    await Promise.all([hydrate(liveProposal, container), hydrate(newer, newerContainer)]);
    assert.deepEqual(reads, [['0x0Fe4', liveProposal.startBlock], ['0x0Fe4', newer.startBlock]]);
    assert.match(container.innerHTML, /vote-for-btn/);
    assert.match(container.innerHTML, /vote-against-btn/);
    assert.equal((container.innerHTML.match(/data-delegated-vote-only/g) || []).length, 2);
    assert.doesNotMatch(container.innerHTML, /sig-btn|push-votes-btn/);
    assert.equal(newerContainer.innerHTML, '');
});

test('main Hub: delegated voting preserves any existing proposal actions', async () => {
    const inserted = [];
    const group = { insertAdjacentHTML: (...args) => inserted.push(args) };
    const { hydrate, container } = delegatedVoteHarness({ group });
    container.innerHTML = 'existing actions';
    await hydrate(liveProposal, container);
    assert.equal(container.innerHTML, 'existing actions');
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0][0], 'afterbegin');
    assert.match(inserted[0][1], /vote-for-btn/);
    assert.match(inserted[0][1], /vote-against-btn/);
});

test('main Hub: no extra snapshot reads for stakers, disconnected wallets, or proposals that are not votable', async () => {
    for (const [options, proposal] of [
        [{ ownStake: true }, liveProposal],
        [{ address: null }, liveProposal],
        [{ live: false }, liveProposal],
        [{ votingEnabled: false }, liveProposal],
        [{}, { ...liveProposal, state: 0 }],
        [{}, { ...liveProposal, state: 3 }],
    ]) {
        const { hydrate, container, reads } = delegatedVoteHarness(options);
        await hydrate(proposal, container);
        assert.deepEqual(reads, []);
        assert.equal(container.innerHTML, '');
    }
});

test('main Hub: does not show delegated vote buttons after a failed or stale read', async () => {
    const failed = delegatedVoteHarness({ readVotes: async () => { throw new Error('RPC unavailable'); } });
    await failed.hydrate(liveProposal, failed.container);
    assert.equal(failed.container.innerHTML, '');
    assert.equal(failed.warnings.length, 1);

    for (const invalidate of [
        ({ context }) => { context.userAddress = '0xOther'; },
        ({ context }) => { context.walletRefreshSequence += 1; },
        ({ container }) => { container.isConnected = false; },
    ]) {
        let finish;
        const stale = delegatedVoteHarness({ readVotes: () => new Promise(resolve => { finish = resolve; }) });
        const pending = stale.hydrate(liveProposal, stale.container);
        invalidate(stale);
        finish({ gt: () => true });
        await pending;
        assert.equal(stale.container.innerHTML, '');
    }
});
