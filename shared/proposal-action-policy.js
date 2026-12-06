// Hub-only controls. These do not change Ethereum governance rules.
export const HUB_PROPOSAL_SUBMISSIONS_ENABLED = false;
// null means there is no Hub-specific cutoff for otherwise eligible votes.
export const HUB_LAST_VOTABLE_PROPOSAL_ID = null;

export function isHubVoteEnabled(proposalId) {
    const id = Number(proposalId);
    return Number.isSafeInteger(id) && id > 0
        && (HUB_LAST_VOTABLE_PROPOSAL_ID === null || id <= HUB_LAST_VOTABLE_PROPOSAL_ID);
}
