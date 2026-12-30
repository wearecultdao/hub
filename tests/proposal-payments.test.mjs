import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { verifiedProposalPayments } from '../governance/verified-proposal-payments.js';
import { isHubProposalVisible } from '../shared/proposal-action-policy.js';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const snapshot = JSON.parse(readFileSync(new URL('../governance/proposal-data-snapshot.json', import.meta.url), 'utf8'));
const oldPayment = '0xc36342bc68dba1878099401834cd9ff95c6d83509439d39b50e10aeccd1c4121';
const sameRecipient = '0x2d77b594b9bbaed03221f7c63af8c4307432daf1';

function loadPaymentLookup() {
    const functions = ['getVerifiedFundingTxHash', 'applyProposalAuxiliaryData'].map(name => {
        const fn = source.match(new RegExp(`^function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
        assert.ok(fn, `missing ${name}`);
        return fn;
    });
    return runInNewContext(`${functions.join('\n')}\n({ getVerifiedFundingTxHash, applyProposalAuxiliaryData });`, {
        PROPOSAL_STATES: { EXECUTED: 7 },
        executionTxMap: new Map(),
        isHubProposalVisible,
        verifiedProposalPayments,
    });
}

test('an active or unverified proposal never inherits a payment for the same recipient', () => {
    const { getVerifiedFundingTxHash, applyProposalAuxiliaryData } = loadPaymentLookup();
    applyProposalAuxiliaryData({
        fundingTxByProposal: { 201: oldPayment },
        fallbackFundingTxByRecipient: { [sameRecipient]: [oldPayment] },
    });
    const proposal = { id: 201, description: JSON.stringify({ wallet: sameRecipient }), state: 1, executed: false };
    assert.equal(getVerifiedFundingTxHash(proposal), undefined);
    assert.equal(getVerifiedFundingTxHash({ ...proposal, state: 7, executed: true }), undefined);
    assert.equal(getVerifiedFundingTxHash({ ...proposal, id: 13 }), undefined);
    assert.equal(getVerifiedFundingTxHash({ ...proposal, id: 13, state: 7, executed: true, canceled: true }), undefined);
});

test('funding index 9 is attached to executed proposal #13, not proposal #9', () => {
    const { getVerifiedFundingTxHash, applyProposalAuxiliaryData } = loadPaymentLookup();
    applyProposalAuxiliaryData(snapshot);
    const proposal = id => snapshot.proposals.find(p => p.id === id);
    assert.equal(verifiedProposalPayments[13].investeeId, 9);
    assert.equal(getVerifiedFundingTxHash(proposal(13)), oldPayment);
    assert.equal(verifiedProposalPayments[9].investeeId, 7);
    assert.equal(getVerifiedFundingTxHash(proposal(9)), '0xe351c64d324706c2c2c41d94463f012600151f1e5f8c0bb06fce108b70895280');
    assert.equal(getVerifiedFundingTxHash(proposal(154)), undefined, 'executing a contract upgrade is not a payment');
});

test('each verified funding entry belongs to an executed funding proposal', () => {
    const slots = new Set();
    for (const [id, { investeeId, transactionHash }] of Object.entries(verifiedProposalPayments)) {
        const proposal = snapshot.proposals.find(p => p.id === Number(id));
        assert.ok(proposal?.executed && !proposal.canceled, `unexecuted proposal #${id}`);
        assert.ok(proposal.actions.signatures.includes('_setInvesteeDetails(address)'), `non-funding proposal #${id}`);
        assert.match(transactionHash, /^0x[0-9a-f]{64}$/i);
        assert.ok(!slots.has(investeeId), `duplicate investee index ${investeeId}`);
        slots.add(investeeId);
    }
    assert.match(source, /const fundingTxHash = getVerifiedFundingTxHash\(proposal\);/);
});
