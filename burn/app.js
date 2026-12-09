import {
    CULT_TOKEN_ADDRESS, BURN_ADDRESSES, BURN_INDEX_VERSION,
    burnLogFilters, catchUpBurnIndex, compactBurnIndex, selectBurnIndex, verifyBurnCheckpoint,
} from './burn-index.js?v=1';

const CHECKPOINT_URL = new URL('./burn-checkpoint.json', import.meta.url);

const ERC20_ABI = Object.freeze([
    'function totalSupply() view returns (uint256)',
    'function balanceOf(address account) view returns (uint256)',
]);

const READ_RPCS = Object.freeze([
    { label: 'MevBlocker', url: 'https://rpc.mevblocker.io' },
    { label: 'PublicNode', url: 'https://ethereum.publicnode.com' },
    { label: 'Tenderly', url: 'https://mainnet.gateway.tenderly.co' },
    { label: '1RPC', url: 'https://1rpc.io/eth' },
    { label: 'dRPC', url: 'https://eth.drpc.org' },
]);

const CACHE_KEY = `cultBurnTracker:v${BURN_INDEX_VERSION}`;
const THEME_STORAGE_KEY = 'cultBurnTrackerTheme';
const THEME_SEQUENCE = Object.freeze(['fire', 'default', 'publish']);
const LEADERBOARD_LIMIT = 10;
const RECENT_COLLAPSED_LIMIT = 1;

let preferredRpc = READ_RPCS[0];
let checkpoint = null;
let scanState = null;
let scanInFlight = false;
let latestBurnsExpanded = false;

const el = {
    statusLine: document.getElementById('status-line'),
    totalBurned: document.getElementById('total-burned'),
    totalContributed: document.getElementById('total-contributed'),
    burnPercent: document.getElementById('burn-percent'),
    burnPercentBar: document.getElementById('burn-percent-bar'),
    totalSupply: document.getElementById('total-supply'),
    recentBurns: document.getElementById('recent-burns'),
    leaderboard: document.getElementById('leaderboard'),
    returnsLeaderboard: document.getElementById('returns-leaderboard'),
    refreshBtn: document.getElementById('refresh-btn'),
    resetCacheBtn: document.getElementById('reset-cache-btn'),
    shuffleTheme: document.getElementById('shuffle-theme-btn'),
    themeToggle: document.getElementById('theme-toggle'),
    latestToggle: document.getElementById('latest-toggle'),
    latestToggleLabel: document.getElementById('latest-toggle-label'),
    menuToggle: document.getElementById('menu-toggle'),
    utilityMenu: document.getElementById('utility-menu'),
};

document.addEventListener('DOMContentLoaded', () => {
    applySavedTheme();
    el.refreshBtn.addEventListener('click', () => initialize());
    el.resetCacheBtn.addEventListener('click', () => {
        closeUtilityMenu();
        initialize({ rebuildIndex: true });
    });
    el.shuffleTheme.addEventListener('click', shuffleTheme);
    el.themeToggle.addEventListener('click', toggleTheme);
    el.latestToggle?.addEventListener('click', toggleLatestBurns);
    el.menuToggle.addEventListener('click', toggleUtilityMenu);
    document.addEventListener('click', handleCopyAddressClick);
    document.addEventListener('click', closeUtilityMenuOnOutsideClick);
    document.addEventListener('keydown', closeUtilityMenuOnEscape);
    initialize();
});

async function initialize(options = {}) {
    if (scanInFlight) return;

    const { rebuildIndex = false } = options;
    scanInFlight = true;
    setBusy(true);
    setStatus('Loading the published burn index…');

    try {
        if (!checkpoint) {
            const response = await fetch(CHECKPOINT_URL, { cache: 'no-cache', signal: AbortSignal.timeout(10_000) });
            if (!response.ok) throw new Error(`Burn checkpoint HTTP ${response.status}`);
            checkpoint = verifyBurnCheckpoint(await response.json());
        }
        if (!scanState || rebuildIndex) scanState = selectBurnIndex(checkpoint, rebuildIndex ? null : loadScanCache());
        if (rebuildIndex) saveScanCache(scanState);
        renderIndexedSupply(checkpoint.supply);
        setStatus(`Indexed through block ${formatInteger(scanState.scannedToBlock)}. Checking for new events…`);

        const { block, supply, burnedByWallet } = await getFinalizedSupply();
        if (block < scanState.scannedToBlock) throw new Error('The RPC is behind the index');
        if (block === scanState.scannedToBlock) verifyBurnBalances(scanState, burnedByWallet);

        await catchUpBurnIndex(scanState, block, {
            fetchLogs: async (from, to) => {
                setStatus(`Indexed through block ${formatInteger(scanState.scannedToBlock)}. Checking newer events…`);
                return Object.fromEntries(await Promise.all(Object.entries(burnLogFilters(from, to))
                    .map(async ([name, filter]) => [name, await getLogsWithSplit(filter)])));
            },
            onChunk: async next => {
                const verified = next.scannedToBlock === block ? { burnedByWallet } : await readSupplyAt(next.scannedToBlock);
                verifyBurnBalances(next, verified.burnedByWallet);
                scanState = next;
                saveScanCache(next);
                renderIndexedSupply(supply);
            },
        });
        renderIndexedSupply(supply);
        setStatus(`Indexed through finalized block ${formatInteger(scanState.scannedToBlock)}.`);
    } catch (error) {
        console.error('Unable to update the burn index:', error);
        setStatus(scanState
            ? `Showing data through block ${formatInteger(scanState.scannedToBlock)}. Could not check for newer events; use Refresh data to retry.`
            : 'The burn index could not be loaded. Use Refresh data to retry.', true);
    } finally {
        scanInFlight = false;
        setBusy(false);
    }
}

async function getFinalizedSupply() {
    let lastError = null;
    for (const rpc of preferredFirst()) {
        try {
            const head = await rpcFetch(rpc.url, 'eth_getBlockByNumber', ['finalized', false]);
            const block = Number(head?.number);
            if (!Number.isSafeInteger(block) || block < scanState.scannedToBlock) throw new Error('Invalid finalized head');
            const supply = await readSupplyAt(block, [rpc]);
            preferredRpc = rpc;
            return { block, ...supply };
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError || new Error('No finalized Ethereum head available');
}

function preferredFirst() {
    return [preferredRpc, ...READ_RPCS.filter(rpc => rpc !== preferredRpc)];
}

async function readSupplyAt(block, rpcs = preferredFirst()) {
    const abi = new ethers.utils.Interface(ERC20_ABI);
    const calls = [
        abi.encodeFunctionData('totalSupply'),
        ...BURN_ADDRESSES.map(address => abi.encodeFunctionData('balanceOf', [address])),
    ];
    let lastError;
    for (const rpc of rpcs) {
        try {
            const values = await Promise.all(calls.map(data => rpcFetch(rpc.url, 'eth_call', [
                { to: CULT_TOKEN_ADDRESS, data }, ethers.utils.hexValue(block),
            ])));
            if (values.some(value => !ethers.utils.isHexString(value, 32))) throw new Error('Invalid CULT balance response');
            const [supply, ...burnedByWallet] = values.map(value => ethers.BigNumber.from(value).toString());
            return { supply, burnedByWallet };
        } catch (error) { lastError = error; }
    }
    throw lastError;
}

function verifyBurnBalances(state, balances) {
    if (state.burnedByWallet.some((amount, i) => amount !== balances[i])) {
        throw new Error('Burn events do not match the on-chain burn balances');
    }
}

function renderIndexedSupply(totalSupply) {
    const totalBurned = scanState.burnedByWallet.reduce((sum, value) => sum.add(value), ethers.BigNumber.from(0));
    const percent = getPercent(totalBurned, totalSupply);
    el.totalBurned.textContent = `${formatTokenAmount(totalBurned, 0)} CULT`;
    el.totalSupply.textContent = `${formatTokenAmount(totalSupply, 0)} CULT`;
    el.burnPercent.textContent = `${formatPercentValue(percent.value, 2)}%`;
    el.burnPercentBar.style.width = `${Math.min(percent.value, 100)}%`;
    renderContributedTotal();
    renderRecent();
    renderLeaderboard(totalBurned);
    renderReturnLeaderboard();
}

function renderRecent() {
    if (!scanState.recent.length) {
        el.recentBurns.innerHTML = '<p class="empty-state">No indexed burns yet.</p>';
        updateLatestToggle();
        return;
    }

    const visibleLimit = latestBurnsExpanded ? 10 : RECENT_COLLAPSED_LIMIT;
    el.recentBurns.innerHTML = scanState.recent.slice(0, visibleLimit).map((event) => {
        const dateLabel = event.timestamp ? formatDate(event.timestamp) : `Block ${formatInteger(event.blockNumber)}`;

        return `
            <article class="event-row">
                <div class="event-amount">${formatTokenAmount(event.amount, 0)} CULT</div>
                <div class="event-meta event-date">${dateLabel}</div>
                <div class="event-meta event-from">
                    From ${renderAddressLink(event.from)}
                </div>
                <div class="event-meta event-tx-cell">
                    <a class="tx-icon-link" href="${txUrl(event.transactionHash)}" target="_blank" rel="noopener noreferrer" title="View transaction on Etherscan" aria-label="View transaction on Etherscan">
                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
                            <path d="M224,104a8,8,0,0,1-16,0V59.31l-82.34,82.35a8,8,0,0,1-11.32-11.32L196.69,48H152a8,8,0,0,1,0-16h64a8,8,0,0,1,8,8Zm-40,24a8,8,0,0,0-8,8v72H48V80h72a8,8,0,0,0,0-16H48A16,16,0,0,0,32,80V208a16,16,0,0,0,16,16H176a16,16,0,0,0,16-16V136A8,8,0,0,0,184,128Z"/>
                        </svg>
                    </a>
                </div>
            </article>
        `;
    }).join('');
    updateLatestToggle();
}

function renderReturnLeaderboard() {
    if (!el.returnsLeaderboard) return;

    const entries = Object.entries(scanState.returnLeaderboard)
        .map(([address, amount]) => ({ address, amount: ethers.BigNumber.from(amount) }))
        .sort((a, b) => compareBigNumbersDesc(a.amount, b.amount))
        .slice(0, LEADERBOARD_LIMIT);

    if (!entries.length) {
        el.returnsLeaderboard.innerHTML = '<p class="empty-state">No indexed return contributors yet.</p>';
        return;
    }

    const totalReturns = Object.values(scanState.returnLeaderboard)
        .reduce((sum, amount) => sum.add(ethers.BigNumber.from(amount)), ethers.BigNumber.from(0));

    el.returnsLeaderboard.innerHTML = entries.map((entry, index) => {
        const share = getPercent(entry.amount, totalReturns);
        const latestEvent = scanState.latestReturnByAddress[entry.address.toLowerCase()];
        return `
            <article class="leaderboard-row">
                <span class="rank">${index + 1}</span>
                <div>
                    <div class="leaderboard-amount">${formatTokenAmount(entry.amount, 0)} CULT</div>
                    <div class="leaderboard-meta">
                        ${renderAddressLink(entry.address)}
                        · ${formatPercentValue(share.value, 2)}% of returned CULT
                    </div>
                </div>
                ${renderTxIconLink(latestEvent, 'View latest contribution transaction on Etherscan')}
            </article>
        `;
    }).join('');
}

function renderContributedTotal() {
    if (!el.totalContributed) return;
    el.totalContributed.textContent = `${formatTokenAmount(getTotalReturnContributions(), 0)} CULT`;
}

function getTotalReturnContributions() {
    return Object.values(scanState.returnLeaderboard)
        .reduce((sum, amount) => sum.add(ethers.BigNumber.from(amount)), ethers.BigNumber.from(0));
}

function renderTxIconLink(event, label) {
    if (!event?.transactionHash) {
        return '<span class="tx-icon-link tx-icon-link-placeholder" aria-hidden="true"></span>';
    }

    return `
        <a class="tx-icon-link" href="${txUrl(event.transactionHash)}" target="_blank" rel="noopener noreferrer" title="${label}" aria-label="${label}">
            ${renderExternalLinkIcon()}
        </a>
    `;
}

function renderExternalLinkIcon() {
    return `
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
            <path d="M224,104a8,8,0,0,1-16,0V59.31l-82.34,82.35a8,8,0,0,1-11.32-11.32L196.69,48H152a8,8,0,0,1,0-16h64a8,8,0,0,1,8,8Zm-40,24a8,8,0,0,0-8,8v72H48V80h72a8,8,0,0,0,0-16H48A16,16,0,0,0,32,80V208a16,16,0,0,0,16,16H176a16,16,0,0,0,16-16V136A8,8,0,0,0,184,128Z"/>
        </svg>
    `;
}

function toggleLatestBurns() {
    latestBurnsExpanded = !latestBurnsExpanded;
    renderRecent();
}

function updateLatestToggle() {
    if (!el.latestToggle || !el.latestToggleLabel) return;
    const canExpand = (scanState?.recent.length || 0) > RECENT_COLLAPSED_LIMIT;
    el.latestToggle.disabled = !canExpand;
    el.latestToggle.setAttribute('aria-expanded', String(latestBurnsExpanded && canExpand));
    el.latestToggleLabel.textContent = latestBurnsExpanded && canExpand ? 'Show latest' : 'Show all 10';
}

function renderLeaderboard(totalBurned) {
    const entries = Object.entries(scanState.leaderboard)
        .map(([address, amount]) => ({ address, amount: ethers.BigNumber.from(amount) }))
        .sort((a, b) => compareBigNumbersDesc(a.amount, b.amount))
        .slice(0, LEADERBOARD_LIMIT);

    if (!entries.length) {
        el.leaderboard.innerHTML = '<p class="empty-state">No indexed burners yet.</p>';
        return;
    }

    el.leaderboard.innerHTML = entries.map((entry, index) => {
        const share = getPercent(entry.amount, totalBurned);
        const latestEvent = scanState.latestBurnByAddress[entry.address.toLowerCase()];
        return `
            <article class="leaderboard-row">
                <span class="rank">${index + 1}</span>
                <div>
                    <div class="leaderboard-amount">${formatTokenAmount(entry.amount, 0)} CULT</div>
                    <div class="leaderboard-meta">
                        ${renderAddressLink(entry.address)}
                        · ${formatPercentValue(share.value, 2)}% of burned CULT
                    </div>
                </div>
                ${renderTxIconLink(latestEvent, 'View latest burn transaction on Etherscan')}
            </article>
        `;
    }).join('');
}

async function rpcFetch(url, method, params) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8_000);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
            signal: controller.signal,
        });

        const payload = await response.json().catch(() => null);
        if (!response.ok || payload?.result == null || payload.error) {
            throw new Error(payload?.error?.message || `${method} failed with HTTP ${response.status}`);
        }
        return payload.result;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function getLogsWithSplit(filter, depth = 0) {
    let lastError = null;
    let resultLimit = false;

    for (const rpc of preferredFirst()) {
        try {
            const logs = await rpcFetch(rpc.url, 'eth_getLogs', [filter]);
            if (!Array.isArray(logs)) throw new Error('Invalid Ethereum log response');
            if (logs.length >= 1000) {
                resultLimit = true;
                throw new Error('The event log response may be truncated');
            }
            preferredRpc = rpc;
            return logs;
        } catch (error) {
            lastError = error;
            if (/query returned more than|response size exceeded|too many results/i.test(error.message)) resultLimit = true;
        }
    }

    const from = Number(filter.fromBlock), to = Number(filter.toBlock);
    if (!resultLimit || from >= to || depth >= 4) throw lastError || new Error('Unable to fetch event logs');
    const midpoint = Math.floor((from + to) / 2);
    const left = await getLogsWithSplit({ ...filter, toBlock: ethers.utils.hexValue(midpoint) }, depth + 1);
    const right = await getLogsWithSplit({ ...filter, fromBlock: ethers.utils.hexValue(midpoint + 1) }, depth + 1);
    return left.concat(right);
}

function loadScanCache() {
    try {
        return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    } catch {
        return null;
    }
}

function saveScanCache(state) {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ baseHash: checkpoint.blockHash, state: compactBurnIndex(state) }));
    } catch (error) {
        console.warn('Unable to persist burn index cache:', error);
    }
}

function applySavedTheme() {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (!savedTheme) {
        applyTheme('fire');
        return;
    }

    try {
        const parsed = JSON.parse(savedTheme);
        if (parsed?.type === 'random' && parsed.colors) {
            applyRandomTheme(parsed.colors);
            return;
        }
        if (parsed?.type === 'standard') {
            applyTheme(parsed.name);
            return;
        }
    } catch {
        applyTheme(savedTheme);
        return;
    }

    applyTheme('fire');
}

function toggleTheme() {
    const current = document.documentElement.dataset.theme || 'fire';
    const currentIndex = THEME_SEQUENCE.indexOf(current);
    const next = THEME_SEQUENCE[(currentIndex + 1) % THEME_SEQUENCE.length] || 'fire';
    applyTheme(next);
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ type: 'standard', name: next }));
}

function shuffleTheme() {
    const colors = {
        color1: getRandomColor(),
        color2: getRandomColor(),
        btnColor: getRandomColor(),
    };
    applyRandomTheme(colors);
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify({ type: 'random', colors }));
}

function applyTheme(themeName) {
    const root = document.documentElement;
    if (themeName === 'fire') {
        root.style.setProperty('--background-image', 'radial-gradient(circle, #050505, black)');
        root.style.setProperty('--btn-bg', '#333333');
        root.style.setProperty('--wallet-dropdown-bg', '#050505');
        root.style.setProperty('--ui-section-blur', 'blur(0px)');
        root.dataset.theme = 'fire';
        return;
    }

    if (themeName === 'publish') {
        root.style.setProperty('--background-image', 'radial-gradient(circle, #ff5252, black)');
        root.style.setProperty('--btn-bg', '#333333');
        root.style.setProperty('--wallet-dropdown-bg', '#050505');
        root.style.setProperty('--ui-section-blur', 'blur(0px)');
        root.dataset.theme = 'publish';
        return;
    }

    root.style.setProperty('--background-image', 'radial-gradient(circle, #222222, black)');
    root.style.setProperty('--btn-bg', '#ff5252');
    root.style.setProperty('--wallet-dropdown-bg', '#ff5252');
    root.style.setProperty('--ui-section-blur', 'blur(0px)');
    root.dataset.theme = 'default';
}

function applyRandomTheme(colors) {
    const root = document.documentElement;
    root.style.setProperty('--background-image', `radial-gradient(circle, ${colors.color1}, ${colors.color2})`);
    root.style.setProperty('--btn-bg', colors.btnColor);
    root.style.setProperty('--wallet-dropdown-bg', 'var(--color-details)');
    root.style.setProperty('--ui-section-blur', 'blur(0px)');
    root.dataset.theme = 'random';
}

function getRandomColor() {
    const letters = '0123456789ABCDEF';
    let color = '#';
    for (let i = 0; i < 6; i += 1) {
        color += letters[Math.floor(Math.random() * 16)];
    }
    return color;
}

function setBusy(isBusy) {
    el.refreshBtn.disabled = isBusy;
    el.resetCacheBtn.disabled = isBusy;
}

function toggleUtilityMenu(event) {
    event.stopPropagation();
    const isOpen = el.utilityMenu.classList.toggle('show');
    el.menuToggle.setAttribute('aria-expanded', String(isOpen));
}

function closeUtilityMenu() {
    el.utilityMenu.classList.remove('show');
    el.menuToggle.setAttribute('aria-expanded', 'false');
}

function closeUtilityMenuOnOutsideClick(event) {
    if (!el.utilityMenu.classList.contains('show')) return;
    if (event.target.closest('.menu-widget')) return;
    closeUtilityMenu();
}

function closeUtilityMenuOnEscape(event) {
    if (event.key === 'Escape') closeUtilityMenu();
}

function setStatus(message, danger = false) {
    if (!el.statusLine) return;
    el.statusLine.textContent = message;
    el.statusLine.classList.toggle('danger-text', danger);
}

function getPercent(part, total) {
    const bnPart = ethers.BigNumber.from(part || 0);
    const bnTotal = ethers.BigNumber.from(total || 0);
    if (bnTotal.isZero()) return { text: '0.0000', value: 0 };

    const scaled = bnPart.mul(1_000_000).div(bnTotal);
    const value = Number(scaled.toString()) / 10_000;
    return {
        text: value.toLocaleString('en-US', {
            minimumFractionDigits: 4,
            maximumFractionDigits: 4,
        }),
        value,
    };
}

function formatPercentValue(value, fractionDigits) {
    return Number(value || 0).toLocaleString('en-US', {
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits,
    });
}

function formatTokenAmount(value, fractionDigits = 0) {
    const raw = ethers.utils.formatUnits(value, 18);
    const [wholePart, fractionalPart = ''] = raw.split('.');
    const groupedWhole = formatIntegerString(wholePart);

    if (fractionDigits <= 0) return groupedWhole;

    const fractional = fractionalPart.padEnd(fractionDigits, '0').slice(0, fractionDigits);
    return `${groupedWhole}.${fractional}`;
}

function formatInteger(value) {
    return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function formatIntegerString(value) {
    return String(value || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatDate(timestamp) {
    return new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).format(new Date(timestamp * 1000));
}

function shortAddress(address) {
    return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

function shortHash(hash) {
    return `${hash.slice(0, 10)}...${hash.slice(-6)}`;
}

function addressUrl(address) {
    return `https://etherscan.io/address/${address}`;
}

function txUrl(txHash) {
    return `https://etherscan.io/tx/${txHash}`;
}

function renderAddressLink(address, linkClass = '') {
    const safeAddress = escapeHtml(address);
    const classAttribute = linkClass ? ` class="${linkClass}"` : '';
    return `
        <span class="copyable-address">
            <a${classAttribute} href="${addressUrl(address)}" target="_blank" rel="noopener noreferrer" title="${safeAddress}">${shortAddress(address)}</a>
            <button class="copy-action" type="button" data-copy-address="${safeAddress}" title="Copy address" aria-label="Copy address">
                ${renderCopyIcon()}
            </button>
        </span>
    `;
}

function renderCopyIcon() {
    return `
        <svg class="copy-icon" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
            <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
        </svg>
    `;
}

async function handleCopyAddressClick(event) {
    const copyAction = event.target.closest('.copy-action[data-copy-address]');
    if (!copyAction) return;
    event.preventDefault();
    event.stopPropagation();

    try {
        await copyTextToClipboard(copyAction.dataset.copyAddress);
        copyAction.classList.add('is-copied');
        copyAction.title = 'Copied';
        copyAction.setAttribute('aria-label', 'Address copied');
        window.setTimeout(() => {
            copyAction.classList.remove('is-copied');
            copyAction.title = 'Copy address';
            copyAction.setAttribute('aria-label', 'Copy address');
        }, 900);
    } catch {
        setStatus('Could not copy address from this browser.', true);
    }
}

async function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return;
        } catch {
            // Fall through for browsers that expose the API without granting clipboard permission.
        }
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    Object.assign(textarea.style, {
        position: 'fixed',
        inset: '0 auto auto -9999px',
        opacity: '0',
        pointerEvents: 'none',
    });
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) throw new Error('Clipboard copy was rejected');
}

function compareBigNumbersDesc(a, b) {
    if (a.eq(b)) return 0;
    return a.gt(b) ? -1 : 1;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[char]));
}
