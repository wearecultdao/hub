// Hub-only controls. These do not change Ethereum governance rules.
export const HUB_PROPOSAL_SUBMISSIONS_ENABLED = false;
export const HUB_LAST_VOTABLE_PROPOSAL_ID = 202;

export function isHubVoteEnabled(proposalId) {
    const id = Number(proposalId);
    return Number.isSafeInteger(id) && id > 0 && id <= HUB_LAST_VOTABLE_PROPOSAL_ID;
}
