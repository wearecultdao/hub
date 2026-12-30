import { HUB_PROPOSAL_RANGE } from '../shared/proposal-action-policy.js?v=scope-214-1';
import { createVoteChecker, formatCountdown, formatWeight, loadHubProposals } from './governance.js?v=scope-214-1';

const byId = id => document.getElementById(id);
const input = byId('wallet-address');
const list = byId('proposal-list');
const status = byId('list-status');
const fieldMessage = byId('field-message');
const walletButton = byId('use-wallet');
const refreshButton = byId('refresh');
const cards = new Map();
const rosters = new Map();
const MAX_POWER_READS = 2;
const number = value => value.toLocaleString('en-US');
const shortAddress = value => value.slice(0, 8) + '…' + value.slice(-6);

let checker, catalog, view, listRequest, listFailed = false, readAt = 0;
let address = '', results, walletFailed = false, checkVersion = 0, debounce;
let usingWallet = false, walletAttempt = 0;
let powerReads = 0;
let blockClock;

function updateRefreshButton() {
    const busy = !!listRequest || powerReads > 0 || [...rosters.values()].some(record => record.rosterPending);
    refreshButton.disabled = busy;
    refreshButton.textContent = busy ? 'Refreshing…' : 'Refresh';
}

function renderWeight(element, raw, placeholder = '') {
    if (raw == null) {
        element.textContent = placeholder;
        element.removeAttribute('title');
        return;
    }
    element.textContent = formatWeight(raw, { compact: true });
    element.title = formatWeight(raw) + ' dCULT';
}

function renderTally({ forVotes, againstVotes, castWeight, toLead }, card) {
    renderWeight(card.querySelector('.approve'), forVotes);
    renderWeight(card.querySelector('.reject'), againstVotes);
    const gap = card.querySelector('.vote-gap');
    if (!castWeight) gap.textContent = 'No votes cast yet.';
    else if (!forVotes && !againstVotes) gap.textContent = 'Only abstentions so far.';
    else if (!toLead) gap.textContent = 'Tied';
    else {
        const amount = document.createElement('strong');
        renderWeight(amount, toLead.weight);
        gap.replaceChildren(toLead.side + ' needs ', amount, ' more to lead');
    }
}

function renderRoster(proposal, card) {
    if (!card.querySelector('details').open) return;
    const record = rosters.get(proposal.id);
    const table = card.querySelector('.roster-scroll');
    const note = card.querySelector('.roster-status');
    table.hidden = true;
    if (listFailed || !record || record.block !== view.block || !record.wallets) {
        note.textContent = listFailed || record?.failed || record?.rosterFailed
            ? 'Couldn’t verify the ready wallets. Use Refresh to retry.'
            : 'Checking snapshot weights and vote receipts…';
        return;
    }
    const query = input.value.trim().toLowerCase();
    const matches = record.wallets.filter(row => row.address.includes(query));
    note.textContent = query
        ? `${number(matches.length)} of ${number(record.wallets.length)} ready wallets match.`
        : `${number(matches.length)} ready wallet${matches.length === 1 ? '' : 's'}`;
    const body = table.querySelector('tbody');
    body.replaceChildren();
    for (const row of matches) {
        const tr = body.insertRow();
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'roster-address';
        button.textContent = shortAddress(row.address);
        button.title = row.address;
        button.setAttribute('aria-label', 'Check ' + row.address);
        button.dataset.address = row.address;
        tr.insertCell().append(button);
        renderWeight(tr.insertCell(), row.weight);
    }
    table.hidden = !matches.length;
}

function renderPower(proposal, card) {
    const record = rosters.get(proposal.id);
    const totals = !listFailed && !record?.failed && record?.snapshot === proposal.startBlock && record.totals;
    card.querySelector('.pool-power tfoot').hidden = listFailed;
    const asOf = card.querySelector('.power-asof');
    asOf.hidden = !totals || record.totalBlock === view.block;
    if (!asOf.hidden) asOf.textContent = ' · Block ' + number(record.totalBlock);
    card.querySelector('.power-values').hidden = !totals;
    card.querySelector('.power-status').hidden = !!totals;
    if (!totals) {
        card.querySelector('.power-status td').textContent = listFailed || record?.failed
            ? 'Voting power unavailable. Use Refresh to retry.' : 'Checking snapshot…';
        return;
    }
    renderWeight(card.querySelector('.ready-power'), totals.ready);
    renderWeight(card.querySelector('.ready-majority'), totals.readyMajority, '—');
    renderWeight(card.querySelector('.total-power'), totals.total);
    renderWeight(card.querySelector('.total-majority'), totals.totalMajority, '—');
}

async function openRoster(proposal, card) {
    const record = rosters.get(proposal.id);
    renderRoster(proposal, card);
    if (listFailed || record?.block !== view.block || record.snapshot !== proposal.startBlock || !record.totals || record.loading || record.failed
        || record.wallets || record.rosterPending || record.rosterFailed) return;
    record.rosterPending = true;
    updateRefreshButton();
    try {
        const wallets = await checker.readyWallets(proposal, record.block);
        const sum = wallets.reduce((power, wallet) => power + BigInt(wallet.weight), 0n);
        if (sum !== record.totals.ready) {
            record.failed = true;
            throw new Error('The wallet list does not match the verified total');
        }
        record.wallets = wallets;
    } catch {
        record.rosterFailed = true;
    } finally {
        record.rosterPending = false;
        updateRefreshButton();
        if (rosters.get(proposal.id) === record) {
            renderPower(proposal, card);
            renderRoster(proposal, card);
        }
    }
}

async function loadPower(proposal, record) {
    try {
        record.totals = await checker.proposalPower(proposal, record.block);
        record.totalBlock = record.block;
    } catch {
        record.failed = true;
    } finally {
        record.loading = false;
        powerReads--;
        if (rosters.get(proposal.id) === record) {
            const card = cards.get(proposal.id);
            renderPower(proposal, card);
            if (card.querySelector('details').open) void openRoster(proposal, card);
        }
        schedulePower();
        updateRefreshButton();
    }
}

function schedulePower() {
    if (listFailed || !view || powerReads >= MAX_POWER_READS) return;
    // First cover cards that have never been checked, then refresh older reads.
    const queued = view.proposals.filter(({ id, startBlock }) => {
        const record = rosters.get(id);
        return !record?.loading && (record?.block !== view.block || record?.snapshot !== startBlock);
    }).sort((a, b) => (rosters.get(a.id)?.block || 0) - (rosters.get(b.id)?.block || 0));
    for (const proposal of queued.slice(0, MAX_POWER_READS - powerReads)) {
        const previous = rosters.get(proposal.id);
        const record = { block: view.block, snapshot: proposal.startBlock, loading: true };
        if (previous?.snapshot === proposal.startBlock && !previous.failed) {
            record.totals = previous.totals;
            record.totalBlock = previous.totalBlock;
        }
        rosters.set(proposal.id, record);
        powerReads++;
        void loadPower(proposal, record);
    }
}

function renderTitle(card, proposal) {
    card.querySelector('.proposal-number').textContent = '#' + proposal.id;
    const title = card.querySelector('.proposal-title');
    title.textContent = proposal.title;
    title.hidden = !proposal.title;
}

function renderCountdowns() {
    if (!view || !blockClock || document.hidden) return;
    const elapsed = (Date.now() - blockClock.timestamp) / 1000;
    for (const { id, endBlock } of view.proposals) {
        const remaining = (endBlock - view.block) * blockClock.secondsPerBlock - elapsed;
        cards.get(id).querySelector('.proposal-timer').textContent = listFailed ? 'Unavailable' : formatCountdown(remaining);
    }
}

async function syncCountdowns(next) {
    if (!next.proposals.length) return;
    if (blockClock?.block !== next.block) {
        const clock = { block: next.block, timestamp: next.observedAt, secondsPerBlock: blockClock?.secondsPerBlock ?? 12 };
        blockClock = clock;
        renderCountdowns();
        try { Object.assign(clock, await checker.readBlockTiming(next.block)); }
        catch { return; }
    }
    renderCountdowns();
}

function showProposals(next) {
    view = next;
    const active = new Set(view.proposals.map(proposal => proposal.id));
    for (const [id, card] of cards) {
        if (active.has(id)) continue;
        card.remove();
        cards.delete(id);
        rosters.delete(id);
    }
    view.proposals.forEach((proposal, index) => {
        let card = cards.get(proposal.id);
        if (!card) {
            card = byId('proposal-template').content.firstElementChild.cloneNode(true);
            cards.set(proposal.id, card);
            card.querySelector('details').addEventListener('toggle', event => {
                const current = view.proposals.find(row => row.id === proposal.id);
                if (event.target.open && current) void openRoster(current, card);
            });
        }
        if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
        renderTitle(card, proposal);
        renderTally(proposal, card);
        if (card.querySelector('details').open) void openRoster(proposal, card);
    });
    byId('power-help').hidden = !view.proposals.length;
    byId('as-of').textContent = 'Ethereum block ' + number(view.block);
    void syncCountdowns(next);
    renderChecks();
    schedulePower();
}

function renderChecks() {
    let ready = 0;
    for (const proposal of view?.proposals || []) {
        const card = cards.get(proposal.id);
        const result = results?.get(proposal.id);
        if (result?.status === 'Ready') ready++;
        const state = card.querySelector('.proposal-status');
        state.classList.toggle('status-active', !listFailed);
        state.textContent = listFailed ? 'Last seen active' : 'Active';
        const weight = card.querySelector('.weight');
        const verdict = result?.status || (listFailed || walletFailed ? 'Unverified' : 'Checking…');
        weight.hidden = !address;
        weight.dataset.status = verdict;
        card.querySelector('.verdict').textContent = verdict === 'Ready' ? 'Ready to vote' : verdict;
        renderWeight(card.querySelector('.amount'), result?.weight, result || walletFailed || listFailed ? 'Unavailable' : '…');
        const reason = card.querySelector('.reason');
        reason.textContent = result?.reason || '';
        reason.hidden = !reason.textContent;
        renderPower(proposal, card);
        renderRoster(proposal, card);
    }
    const total = view?.proposals.length;
    byId('proposal-count').textContent = [total, HUB_PROPOSAL_RANGE].filter(value => value != null && value !== '').join(' · ');
    if (listFailed) status.textContent = view
        ? 'Ethereum is unavailable. Showing the last proposal list. Refresh to check again.'
        : 'Couldn’t load open proposals from Ethereum. Refresh to try again.';
    else if (!view) status.textContent = 'Loading open proposals…';
    else if (!total) status.textContent = HUB_PROPOSAL_RANGE ? 'No active proposals in this range.' : 'There are no active proposals at this block.';
    else if (walletFailed) status.textContent = 'Couldn’t read this wallet’s voting data. Check again to retry.';
    else if (results) {
        const unverified = [...results.values()].filter(row => row.status === 'Unverified').length;
        status.textContent = `Ready on ${ready} of ${total} open proposal${total === 1 ? '' : 's'}.`
            + (unverified ? ` ${unverified} unverified.` : '');
    } else status.textContent = address ? 'Checking this address against the listed proposals…' : '';
}

async function fillTitles(next) {
    const titles = await checker.readTitles(next);
    if (view !== next) return;
    for (const proposal of next.proposals) {
        if (!titles.get(proposal.id)) continue;
        proposal.title = titles.get(proposal.id);
        renderTitle(cards.get(proposal.id), proposal);
    }
}

function currentProposals(force) {
    if (listRequest) return listRequest;
    if (!force && !listFailed && view && Date.now() - readAt < 12_000) return Promise.resolve(view);
    listRequest = catalog.then(checker.listActive).then(next => {
        listFailed = false;
        readAt = Date.now();
        showProposals(next);
        void fillTitles(next);
        return next;
    }).catch(error => {
        listFailed = true;
        renderChecks();
        throw error;
    }).finally(() => {
        listRequest = null;
        updateRefreshButton();
    });
    updateRefreshButton();
    return listRequest;
}

async function check(force = false) {
    clearTimeout(debounce);
    const version = ++checkVersion;
    results = null;
    walletFailed = false;
    renderChecks();
    try {
        const next = await currentProposals(force);
        if (version !== checkVersion || !address || !next.proposals.length) return;
        const checked = await checker.checkWallet(next, address);
        if (version === checkVersion) results = checked;
    } catch {
        if (version === checkVersion && !listFailed) walletFailed = true;
    } finally {
        if (version === checkVersion) renderChecks();
    }
}

function readInput(immediate = false) {
    clearTimeout(debounce);
    ++checkVersion;
    const value = input.value.trim();
    address = '';
    results = null;
    walletFailed = false;
    if (/^0x[0-9a-f]{40}$/i.test(value) && window.ethers.utils.isAddress(value)) {
        address = window.ethers.utils.getAddress(value);
    }
    const invalid = !address && (immediate || value.length >= 42);
    input.setAttribute('aria-invalid', String(invalid));
    fieldMessage.textContent = invalid ? 'Enter a valid Ethereum address starting with 0x.' : '';
    renderChecks();
    if (!address) return;
    if (immediate) void check();
    else debounce = setTimeout(check, 250);
}

function selectWallet(accounts) {
    usingWallet = !!accounts?.[0];
    input.value = accounts?.[0] || '';
    readInput(usingWallet);
}

function start() {
    checker = createVoteChecker(window.ethers);
    catalog = loadHubProposals();
    input.addEventListener('input', () => {
        usingWallet = false;
        ++walletAttempt;
        readInput();
    });
    byId('checker-form').addEventListener('submit', event => {
        event.preventDefault();
        readInput(true);
        if (!address) input.focus();
    });
    byId('checker-form').addEventListener('reset', event => {
        event.preventDefault();
        usingWallet = false;
        ++walletAttempt;
        input.value = '';
        readInput();
        input.focus();
    });
    refreshButton.addEventListener('click', () => {
        // Re-read open lists and receipts even when the chain head hasn't moved.
        rosters.clear();
        void check(true);
    });
    list.addEventListener('click', event => {
        const button = event.target.closest('.roster-address');
        if (!button) return;
        usingWallet = false;
        ++walletAttempt;
        input.value = button.dataset.address;
        readInput(true);
        input.focus();
    });
    if (window.ethereum?.request) {
        walletButton.hidden = false;
        walletButton.addEventListener('click', async () => {
            const attempt = ++walletAttempt;
            walletButton.disabled = true;
            try {
                const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
                if (attempt === walletAttempt) selectWallet(accounts);
            } catch {
                if (attempt === walletAttempt) fieldMessage.textContent = 'Wallet connection was declined or unavailable. You can paste an address.';
            } finally {
                walletButton.disabled = false;
            }
        });
        window.ethereum.on?.('accountsChanged', accounts => { if (usingWallet) selectWallet(accounts); });
        window.ethereum.on?.('disconnect', () => { if (usingWallet) selectWallet([]); });
    }
    const refreshVisible = () => {
        if (!document.hidden && !listRequest && Date.now() - readAt >= 60_000) void check(true);
    };
    document.addEventListener('visibilitychange', refreshVisible);
    setInterval(renderCountdowns, 1000);
    setInterval(refreshVisible, 60_000);
    void check(true);
}

if (window.ethers) start();
else {
    status.textContent = 'The Ethereum library could not load. Reload the page to retry.';
    byId('checker-form').addEventListener('submit', event => event.preventDefault());
    byId('refresh').addEventListener('click', () => location.reload());
}
