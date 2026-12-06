// Hub-only controls. These do not change Ethereum governance rules.
export const HUB_PROPOSAL_SUBMISSIONS_ENABLED = false;
export const HUB_LAST_VOTABLE_PROPOSAL_ID = 202;
export const HUB_SUBMISSION_PAUSED_MESSAGE = 'New proposal submissions are disabled in the Hub.';
export const HUB_VOTING_PAUSED_MESSAGE = 'Voting on this proposal is disabled in the Hub.';

export function isHubVoteEnabled(proposalId) {
    const id = Number(proposalId);
    return Number.isSafeInteger(id) && id > 0 && id <= HUB_LAST_VOTABLE_PROPOSAL_ID;
}
