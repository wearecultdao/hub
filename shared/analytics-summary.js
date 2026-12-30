import { HUB_PROPOSAL_SUMMARY_KEY, isHubProposalVisible } from './proposal-action-policy.js?v=scope-214-1';

(() => {
  'use strict';

  const save = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      window.dispatchEvent(new CustomEvent('cult-section-summary'));
    } catch { /* Analytics remains usable without summary storage. */ }
  };

  const read = (key) => {
    try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
  };

  const publish = () => {
    const states = [...document.querySelectorAll('#proposal-list .proposal-state')]
      .filter(node => isHubProposalVisible(node.closest('[data-proposal-id]')?.dataset.proposalId))
      .map((node) => node.textContent.trim().toLowerCase())
      .filter(Boolean);
    const countText = document.getElementById('proposal-count')?.textContent?.trim() || '';
    const renderedCount = Number(countText.replace(/[^0-9]/g, '')) || states.length;

    if (renderedCount > 0) {
      save('cultHubAnalyticsSummary:v1', { proposalCount: renderedCount, updatedAt: Date.now() });
    }
    if (states.length) {
      const activeCount = states.filter((state) => state === 'active' || state === 'pending').length;
      save(HUB_PROPOSAL_SUMMARY_KEY, { ...read(HUB_PROPOSAL_SUMMARY_KEY), activeCount, updatedAt: Date.now() });
    }
  };

  const targets = [document.getElementById('proposal-list'), document.getElementById('proposal-count')].filter(Boolean);
  const observer = new MutationObserver(publish);
  targets.forEach((target) => observer.observe(target, { childList: true, characterData: true, subtree: true }));
  publish();
})();
