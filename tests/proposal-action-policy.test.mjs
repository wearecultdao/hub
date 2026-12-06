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

    test(`${name}: only active proposals through #202 get vote controls`, () => {
        const proposer = '0xabc';
        const state = { PENDING: 0, ACTIVE: active, SUCCEEDED: 4, QUEUED: 5 };
        const render = runInNewContext(`${functions(source, ['getProposalActionsHtml'])}\ngetProposalActionsHtml`, {
            ...policy, PROPOSAL_STATES: state, liveProposalIds: new Set([201, 202, 203, 212, 300]),
            userDCultBalance: { gt: () => true }, isBatchApiAvailable: () => true,
            isUserGuardian: true, userAddress: proposer,
        });
        for (const id of [201, 202]) {
            const markup = render({ id, proposer, state: active });
            assert.match(markup, /vote-for-btn/);
            assert.match(markup, /vote-against-btn/);
            assert.match(markup, /push-votes-btn/);
        }
        for (const id of ['203', 212, 300, 301]) {
            const markup = render({ id, proposer, state: active });
            assert.match(markup, /Voting on this proposal is disabled in the Hub/);
            assert.doesNotMatch(markup, /vote-(for|against)-|push-votes-btn/);
        }
        assert.match(render({ id: 203, proposer, state: active }), /cancel-btn/);
        assert.match(render({ id: 203, proposer, state: state.SUCCEEDED }), /queue-btn/);
        assert.match(render({ id: 203, proposer, state: state.QUEUED }), /execute-btn/);
    });

    test(`${name}: paused actions exit before any wallet or network request`, async () => {
        const messages = [];
        const handlers = ['castVote', 'signVote', 'pushAllVotesForProposal', 'updateVoteCounterForProposal', 'submitProposal'];
        const api = runInNewContext(`${functions(source, handlers)}\n({ ${handlers.join(', ')} })`, {
            ...policy,
            showCustomAlert: message => messages.push(message),
            requireEthereumMainnet: () => assert.fail('no wallet request during pause'),
            document: { querySelector: () => assert.fail('no vote-counter lookup during pause') },
        });
        assert.equal(policy.HUB_PROPOSAL_SUBMISSIONS_ENABLED, false);
        for (const id of ['203', 212, 300]) {
            await api.castVote(id, 0);
            await api.castVote(id, 1);
            await api.signVote(id, 0);
            await api.signVote(id, 1);
            await api.pushAllVotesForProposal(id);
            await api.updateVoteCounterForProposal(id);
        }
        assert.deepEqual(messages, Array(15).fill(policy.HUB_VOTING_PAUSED_MESSAGE));
        await api.submitProposal();
        assert.equal(messages.at(-1), policy.HUB_SUBMISSION_PAUSED_MESSAGE);
        assert.match(html, /id="proposal-submission-controls" hidden disabled/);
        assert.match(html, /New proposal submissions are disabled in the Hub/);
        assert.match(html, /app\.js\?v=governance-pause-2/);
    });
}
