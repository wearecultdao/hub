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
        const render = runInNewContext(`${functions(source, ['getProposalActionsHtml'])}\ngetProposalActionsHtml`, {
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
        assert.match(render({ id: 203, proposer, state: active }), /cancel-btn/);
        assert.match(render({ id: 203, proposer, state: state.SUCCEEDED }), /queue-btn/);
        assert.match(render({ id: 203, proposer, state: state.QUEUED }), /execute-btn/);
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
        assert.match(html, /app\.js\?v=governance-actions-4/);
    });
}
