// Hub-only controls. These do not change Ethereum governance rules.
export const HUB_PROPOSAL_SUBMISSIONS_ENABLED = false;
// Set to null to show the full proposal range again.
export const HUB_LAST_VISIBLE_PROPOSAL_ID = 214;
export const HUB_PROPOSAL_RANGE = HUB_LAST_VISIBLE_PROPOSAL_ID === null ? '' : `Through #${HUB_LAST_VISIBLE_PROPOSAL_ID}`;
export const HUB_PROPOSAL_SUMMARY_KEY = `cultHubProposalSummary:v2:${HUB_LAST_VISIBLE_PROPOSAL_ID ?? 'all'}`;

export function hubProposalCount(total) {
    return Math.min(Number(total), HUB_LAST_VISIBLE_PROPOSAL_ID ?? Infinity);
}

export function isHubProposalVisible(proposalId) {
    const id = Number(proposalId);
    return Number.isSafeInteger(id) && id > 0
        && id <= (HUB_LAST_VISIBLE_PROPOSAL_ID ?? Infinity);
}

export const isHubVoteEnabled = isHubProposalVisible;

// Analytics, proposal evidence and delegation history share this keyed cache.
export function visibleGovernanceProposals(cache) {
    return Object.entries(cache?.proposals || {})
        .filter(([key, row]) => isHubProposalVisible(key)
            && Number(row?.id ?? row?.proposal?.id) === Number(key)
            && Number(row?.proposal?.id ?? key) === Number(key))
        .map(([, row]) => row);
}

export function isHubVoteBatch(proposalId, signatures) {
    return isHubVoteEnabled(proposalId) && Array.isArray(signatures)
        && signatures.every(signature => Number(Array.isArray(signature) ? signature[0] : signature?.proposalId) === Number(proposalId));
}

// Pending, Active, Succeeded and Queued are the nonterminal Governor states.
const CANCELABLE_PROPOSAL_STATES = new Set([0, 1, 4, 5]);

export function canHubCancelProposal(proposal, wallet) {
    return Boolean(wallet && proposal?.proposer && isHubProposalVisible(proposal.id)
        && CANCELABLE_PROPOSAL_STATES.has(proposal.state)
        && proposal.proposer.toLowerCase() === wallet.toLowerCase());
}
