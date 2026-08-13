// ============================================================
// CULT DAO Hub — v2.0.0 — 2026-07-13
// Developed by fl0ri0 (github.com/fl0ri0)
// Gifted to the CULT DAO community — published under github.com/wearecultdao/hub
// Licensed under MIT
// ============================================================

import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3.0.5/+esm';
import { hydrateProposalGovernanceCards } from './shared/proposal-governance-insights.js';

// === Imports ===
import {
  CULT_TOKEN_ADDRESS, DCULT_TOKEN_ADDRESS, GOVERNOR_BRAVO_ADDRESS,
  GOVERNOR_BRAVO_2_ADDRESS, GOVERNOR_BRAVO_ABI, GOVERNOR_BRAVO_2_ABI,
  DCULT_ABI, CULT_TOKEN_ABI, UNISWAP_PAIR_ADDRESS, UNISWAP_PAIR_ABI,
  TREASURY_ADDRESS, TREASURY_ABI, DEAD_WALLET_1, DEAD_WALLET_2
} from './contracts.js';

// --- Constants & Config ---
const ETH_TO_BURN_PER_PROPOSAL = 2.5;
const ETH_TO_FUND_PER_PROPOSAL = 13;
const API_BASE_URL = "https://api.cultdao.io/";
const BATCH_API_HEALTHCHECK_TIMEOUT_MS = 4500;
const BATCH_API_UNAVAILABLE_MESSAGE = "Gasless signatures are currently unavailable from this origin. Direct on-chain delegation and CULT Governor voting still work.";
const NOTICE_AUTOHIDE_MS = 180000;
const NOTICE_FADE_MS = 3500;
const INITIAL_PAST_PROPOSAL_COUNT = 10;
const LOAD_MORE_BATCH_SIZE = 50;
const PROPOSAL_STATES = { PENDING: 0, ACTIVE: 1, CANCELED: 2, DEFEATED: 3, SUCCEEDED: 4, QUEUED: 5, EXPIRED: 6, EXECUTED: 7 };
const PROPOSAL_STATE_NAMES = ['Pending', 'Active', 'Canceled', 'Defeated', 'Succeeded', 'Queued', 'Expired', 'Executed'];
const SUPPORTED_CURRENCIES = {
    usd: 'USD', eur: 'EUR', gbp: 'GBP', jpy: 'JPY', aud: 'AUD',
    cad: 'CAD', chf: 'CHF', btc: 'BTC', eth: 'ETH', xau: 'Gold', xag: 'Silver'
};
const DOMPURIFY_CONFIG = { ADD_ATTR: ['target', 'rel'] };
const REMINDER_BANNER_DISMISSED_KEY = 'reminderBannerDismissedTimestamp';
const FOURTEEN_DAYS_MS =  14 * 24 * 60 * 60 * 1000; //
const PROPOSAL_SNAPSHOT_URL = 'governance/proposal-data-snapshot.json?v=2026-08-12';
const PROPOSAL_CACHE_KEY = 'cultHubProposalData:v1';
const PROPOSAL_FETCH_CONCURRENCY = 6;


// --- Global State ---
let provider, signer, userAddress;
let userCultBalanceRaw, userPendingRewardsRaw, userDcultBalanceRaw;
let allProposals = [];
let userDCultBalance = ethers.BigNumber.from(0);
let canceledSet = new Set();
let displayedPastProposalsCount = INITIAL_PAST_PROPOSAL_COUNT;
let executionTxMap = new Map();
let fundingTxMap = new Map();
let fallbackFundingTxByRecipient = new Map();
let proposalMetadataById = new Map();
let proposalVotingDelay = ethers.BigNumber.from(0);
let liveProposalIds = new Set();
let proposalLoadSequence = 0;
let activeTimers = {};
let averageBlockTime = 12;
let trackedWallets = [];
let trackedWalletsData = new Map();
let preferredCurrency = 'usd';
let priceData = { ethInFiat: 0, cultInEth: 0, baseEthInUsd: 0 };
let onChainDataCache = null;
let alertQueue = [];
let isAlertShowing = false;
let isUserGuardian = false;
let noticeTimeout;
let batchApiNoticeTimeouts = new WeakMap();
let openProposalsState = new Set(); 
let batchApiAvailable = null;
let batchApiUnavailableReason = '';
let batchApiHealthCheckPromise = null;
let walletRefreshSequence = 0;
let walletProviderListenersAttached = false;

// --- DOM Elements ---
const connectBtn = document.getElementById('connect-wallet-btn');
const dappContent = document.getElementById('dapp-content');
const walletDropdown = document.getElementById('wallet-dropdown');
const currencyWidget = document.getElementById('currency-widget');
const currencySelectorBtn = document.getElementById('currency-selector-btn');
const currencyDropdown = document.getElementById('currency-dropdown');

// --- Helper Functions ---
function createAddressLink(address) {
    if (!address) return 'N/A';
    const isTx = address.length > 42;
    const shortAddress = `${address.substring(0, 6)}...${address.substring(address.length - 4)}`;
    const etherscanUrl = `https://etherscan.io/${isTx ? 'tx' : 'address'}/${address}`;
    const copyIconSvg = `<svg class="copy-icon" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>`;
    return `<span class="address-link" title="${address}"><a href="${etherscanUrl}" target="_blank" rel="noopener noreferrer">${shortAddress}</a><span class="copy-action" data-copy-address="${address}">${copyIconSvg}</span></span>`;
}
window.copyTextToClipboard = (text) => { navigator.clipboard.writeText(text).then(() => showCustomAlert("Copied to clipboard!")).catch(err => console.error('Failed to copy text: ', err)); }
function processAlertQueue() {
    if (isAlertShowing || alertQueue.length === 0) return;
    isAlertShowing = true;
    const message = alertQueue.shift();
    const overlay = document.getElementById('custom-alert-overlay');
    const messageEl = document.getElementById('custom-alert-message');
    messageEl.innerHTML = DOMPurify.sanitize(message, { ...DOMPURIFY_CONFIG, ADD_ATTR: ['target', 'rel'] });
    overlay.style.display = 'flex';
}
function showCustomAlert(message) { alertQueue.push(message); processAlertQueue(); }
function setMetric(id, value) { const el = document.getElementById(id); if (el) el.textContent = value; }
function setVotingReadinessMetric(id, readiness) {
    const el = document.getElementById(id);
    if (!el || !readiness) return;
    el.textContent = readiness.label;
    el.classList.remove('readiness-ready', 'readiness-needs-delegation', 'readiness-delegated-elsewhere', 'readiness-not-eligible', 'readiness-guardian');
    el.classList.add('voting-readiness', `readiness-${readiness.key}`);
    const details = [readiness.currentState, readiness.nextStep && `Needed: ${readiness.nextStep}`];
    if (readiness.key === 'delegated-elsewhere' && ethers.utils.isAddress(readiness.delegatee || '')) details.splice(1, 0, `Delegatee: ${ethers.utils.getAddress(readiness.delegatee)}`);
    el.title = details.filter(Boolean).join('\n');
}
function publishConnectedDelegationReadiness(readiness, delegatee, isGuardian) {
    if (!readiness || !userAddress) return;
    window.CultGovernanceLiveState?.prime?.(userAddress, {
        balance: userDcultBalanceRaw?.toString?.() || '0',
        delegatee,
        isGuardian: Boolean(isGuardian),
    });
    try {
        localStorage.setItem('cultHubDelegationSummary:v1', JSON.stringify({
            source: 'connected-wallet',
            address: userAddress,
            key: readiness.key,
            label: readiness.compactLabel || readiness.label,
            status: readiness.label,
            currentState: readiness.currentState,
            nextStep: readiness.nextStep,
            balance: userDcultBalanceRaw?.toString?.() || '0',
            delegatee,
            isGuardian: Boolean(isGuardian),
            updatedAt: Date.now(),
        }));
        window.dispatchEvent(new CustomEvent('cult-section-summary'));
    } catch {
        // The live Hub remains usable if browser storage is unavailable.
    }
}
function isBatchApiAvailable() { return batchApiAvailable === true; }
function getBatchApiNoticeContent() {
    return `<span>${BATCH_API_UNAVAILABLE_MESSAGE}</span><button type="button" class="batch-api-close-btn notice-close-btn" aria-label="Dismiss notice">×</button>`;
}
function getBatchApiNoticeHtml() {
    return `<div class="batch-api-notice proposal-batch-api-notice is-visible">${getBatchApiNoticeContent()}</div>`;
}
function hideBatchApiNotice(notice, fade = false) {
    if (!notice) return;
    const timeoutId = batchApiNoticeTimeouts.get(notice);
    if (timeoutId) {
        clearTimeout(timeoutId);
        batchApiNoticeTimeouts.delete(notice);
    }

    if (fade) {
        notice.style.transition = `opacity ${NOTICE_FADE_MS / 1000}s ease-out`;
        notice.style.opacity = '0';
        setTimeout(() => {
            if (notice.style.opacity === '0') {
                notice.classList.remove('is-visible');
                notice.style.display = 'none';
                notice.style.transition = '';
            }
        }, NOTICE_FADE_MS + 1500);
        return;
    }

    notice.classList.remove('is-visible');
    notice.style.display = 'none';
    notice.style.transition = '';
    notice.style.opacity = '1';
}
function showBatchApiNotice(notice) {
    if (!notice) return;
    const existingTimeout = batchApiNoticeTimeouts.get(notice);
    if (existingTimeout) clearTimeout(existingTimeout);

    notice.innerHTML = getBatchApiNoticeContent();
    notice.style.transition = '';
    notice.style.opacity = '1';
    notice.style.display = 'flex';
    notice.classList.add('is-visible');

    if (notice.id !== 'delegation-batch-api-notice') {
        const timeoutId = setTimeout(() => hideBatchApiNotice(notice, true), NOTICE_AUTOHIDE_MS);
        batchApiNoticeTimeouts.set(notice, timeoutId);
    }
}
function showVisibleBatchApiNotices() {
    document.querySelectorAll('.batch-api-notice').forEach(showBatchApiNotice);
}
function getBatchApiErrorReason(error) {
    if (error?.name === 'AbortError') return 'Timed out';
    return error?.message || 'Fetch failed';
}
function isBatchApiTransportError(error) {
    const message = error?.message || '';
    return error?.name === 'AbortError' || message === 'Failed to fetch' || message.includes('NetworkError');
}
async function parseApiJson(response) {
    try {
        const payload = await response.json();
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Bad API response');
        return payload;
    } catch (error) {
        throw new Error('Bad API response');
    }
}
function getCounterFromPayload(payload) {
    if (payload?.code !== undefined && Number(payload.code) !== 200) return null;
    if (payload?.data === undefined || payload?.data === null || payload?.data === '') return 0;
    const count = Number(payload?.data);
    return Number.isFinite(count) && count >= 0 ? count : null;
}
function setDelegationCounter(count) {
    const pushButton = document.getElementById('push-delegates-btn');
    const safeCount = Number.isFinite(Number(count)) ? Number(count) : 0;
    setMetric('delegate-counter', safeCount);
    if (pushButton) {
        pushButton.disabled = false;
        pushButton.style.display = isBatchApiAvailable() && safeCount > 0 ? 'inline-block' : 'none';
    }
}
function applyBatchApiAvailabilityToUi() {
    const available = isBatchApiAvailable();
    const delegationNotice = document.getElementById('delegation-batch-api-notice');

    if (!available) {
        showBatchApiNotice(delegationNotice);
        const signDelegationBtn = document.getElementById('sign-delegation-btn');
        const pushDelegatesBtn = document.getElementById('push-delegates-btn');
        if (signDelegationBtn) signDelegationBtn.style.display = 'none';
        if (pushDelegatesBtn) {
            pushDelegatesBtn.disabled = true;
            pushDelegatesBtn.style.display = 'none';
        }
        setMetric('delegate-counter', 'N/A');
        document.querySelectorAll('.vote-for-sig-btn, .vote-against-sig-btn, .push-votes-btn').forEach(button => {
            button.disabled = true;
            button.style.display = 'none';
        });
    } else {
        document.querySelectorAll('.batch-api-notice').forEach(notice => hideBatchApiNotice(notice));
        document.querySelectorAll('.vote-for-sig-btn, .vote-against-sig-btn, .push-votes-btn').forEach(button => {
            button.disabled = false;
        });
    }
}
function markBatchApiUnavailable(reason = '') {
    batchApiAvailable = false;
    batchApiUnavailableReason = reason;
    applyBatchApiAvailabilityToUi();
}
async function checkBatchApiHealth() {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), BATCH_API_HEALTHCHECK_TIMEOUT_MS);

    try {
        const response = await fetch(`${API_BASE_URL}delegate/counter`, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) return { available: false, reason: `HTTP ${response.status}` };

        const payload = await parseApiJson(response);
        const delegateCounter = getCounterFromPayload(payload);
        if (delegateCounter === null) return { available: false, reason: 'Bad API response' };

        return { available: true, reason: '', delegateCounter };
    } catch (error) {
        return { available: false, reason: getBatchApiErrorReason(error) };
    } finally {
        clearTimeout(timeoutId);
    }
}
async function refreshBatchApiAvailability({ force = false } = {}) {
    if (batchApiHealthCheckPromise && !force) return batchApiHealthCheckPromise;

    batchApiHealthCheckPromise = checkBatchApiHealth()
        .then(status => {
            batchApiAvailable = status.available;
            batchApiUnavailableReason = status.available ? '' : status.reason;
            applyBatchApiAvailabilityToUi();
            if (status.available && typeof status.delegateCounter === 'number') {
                setDelegationCounter(status.delegateCounter);
            }
            return status;
        })
        .finally(() => {
            batchApiHealthCheckPromise = null;
        });

    return batchApiHealthCheckPromise;
}
async function ensureBatchApiAvailable() {
    if (isBatchApiAvailable()) return true;
    if (batchApiAvailable === null) await refreshBatchApiAvailability();
    if (isBatchApiAvailable()) return true;

    applyBatchApiAvailabilityToUi();
    showCustomAlert(BATCH_API_UNAVAILABLE_MESSAGE);
    return false;
}
function formatCurrency(value, currencyCode = 'usd') { return new Intl.NumberFormat(undefined, { style: 'currency', currency: currencyCode.toUpperCase(), minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value); }
function formatNumber(num, digits = 2) { return Number(num).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }); }
function formatBigNumber(numberBN) { return parseFloat(ethers.utils.formatUnits(numberBN, 18)).toLocaleString(undefined, { maximumFractionDigits: 0 }); }
async function calculateAverageBlockTime() { try { const latestBlock = await provider.getBlock('latest'); const pastBlock = await provider.getBlock(latestBlock.number - 100); if (!latestBlock || !pastBlock) return 12; return (latestBlock.timestamp - pastBlock.timestamp) / 100; } catch (error) { console.error("Error calculating average block time:", error); return 12; } }
async function fetchAndDisplayRepoUpdate() { try { const response = await fetch('https://api.github.com/repos/wearecultdao/hub'); const data = await response.json(); setMetric('repo-update-date', new Date(data.pushed_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })); } catch (error) { console.error("Failed to fetch GitHub repo update date:", error); setMetric('repo-update-date', 'N/A'); } }

// --- Wallet Tracking Functions ---
function loadTrackedWallets() { const savedWallets = localStorage.getItem('trackedWallets'); if (savedWallets) { try { trackedWallets = JSON.parse(savedWallets); } catch (e) { console.error("Failed to parse tracked wallets:", e); trackedWallets = []; } } }
function saveTrackedWallets() { localStorage.setItem('trackedWallets', JSON.stringify(trackedWallets)); }
async function fetchTrackedWalletData(address) {
    const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider);
    const cultContract = new ethers.Contract(CULT_TOKEN_ADDRESS, CULT_TOKEN_ABI, provider);
    try {
        const [cultBalanceRaw, dcultBalanceRaw, delegatee, isGuardian, pendingRewardsRaw] = await Promise.all([
            cultContract.balanceOf(address), dCultContract.balanceOf(address),
            dCultContract.delegates(address), dCultContract.checkHighestStaker(0, address),
            dCultContract.pendingCULT(0, address)
        ]);
        const cultFormatted = parseFloat(ethers.utils.formatUnits(cultBalanceRaw, 18));
        const dcultFormatted = parseFloat(ethers.utils.formatUnits(dcultBalanceRaw, 18));
        const pendingCult = parseFloat(ethers.utils.formatUnits(pendingRewardsRaw, 18));
        const delegationStatus = (delegatee.toLowerCase() === address.toLowerCase()) ? "Self-Delegated (Active)" : (delegatee === ethers.constants.AddressZero) ? "Not Delegated (Inactive)" : `Delegated to ${createAddressLink(delegatee)}`;
        const votingReadiness = CultDelegationStatus.classify({ address, balance: dcultBalanceRaw.toString(), delegatee, isGuardian });
        const votingRights = isGuardian ? `<span class="value the-many">Guardian</span>` : dcultBalanceRaw.gt(0) ? `<span class="value the-many">The Many</span>` : "None (No dCULT)";
        const totalHoldings = cultFormatted + dcultFormatted + pendingCult;
        return { address, cultBalance: cultFormatted, dcultBalance: dcultFormatted, totalHoldings, delegationStatus, votingReadiness, votingRights };
    } catch (error) {
        console.error(`Error fetching data for ${address}:`, error);
        return { address, cultBalance: "Error", dcultBalance: "Error", totalHoldings: "Error", delegationStatus: "Error", votingRights: "Error" };
    }
}
async function renderTrackedWallets() {
    const listContainer = document.getElementById('tracked-wallets-list');
    const clearBtn = document.getElementById('clear-tracked-wallets-btn');
    if (clearBtn) {
        clearBtn.style.display = trackedWallets.length > 0 ? 'inline-block' : 'none';
    }
    listContainer.innerHTML = '';
    if (trackedWallets.length === 0) {
        listContainer.innerHTML = '<p style="text-align: center; opacity: 0.6; padding: 20px;">No wallets being tracked yet.</p>';
        setMetric('combined-tracked-cult', "0.00");
        setMetric('combined-tracked-dcult', "0.00");
        setMetric('combined-tracked-total', "0.00");
        setMetric('combined-tracked-value', formatCurrency(0, preferredCurrency));
        return;
    }
    let totalCult = 0, totalDcult = 0, totalCombinedHoldings = 0;
    for (const address of trackedWallets) {
        const walletData = trackedWalletsData.get(address);
        if (!walletData) continue;
        if (typeof walletData.cultBalance === 'number') totalCult += walletData.cultBalance;
        if (typeof walletData.dcultBalance === 'number') totalDcult += walletData.dcultBalance;
        if (typeof walletData.totalHoldings === 'number') totalCombinedHoldings += walletData.totalHoldings;
        const cultInFiat = priceData.cultInEth * priceData.ethInFiat;
        const totalValueFiat = walletData.totalHoldings * cultInFiat;
        const walletEl = document.createElement('div');
        walletEl.className = 'info-grid';
        walletEl.style.cssText = `display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 20px; margin-bottom: 16px; padding: 15px; border-radius: 8px; background-color: var(--color-bg-tracked);`;
        walletEl.innerHTML = DOMPurify.sanitize(`
            <div class="info-item"><h3>Wallet</h3><span class="value">${createAddressLink(walletData.address)}</span></div>
            <div class="info-item"><h3>Delegation Status</h3><span class="value">${walletData.delegationStatus}</span></div>
            <div class="info-item"><h3>Voting Readiness</h3><span class="value voting-readiness readiness-${walletData.votingReadiness?.key || 'not-eligible'}">${walletData.votingReadiness?.label || 'Unavailable'}</span></div>
            <div class="info-item"><h3>Voting Rights</h3>${walletData.votingRights}</div>
            <div class="info-item"><h3>CULT Balance</h3><span class="value">${formatNumber(walletData.cultBalance)}</span></div>
            <div class="info-item"><h3>dCULT Balance</h3><span class="value">${formatNumber(walletData.dcultBalance)}</span></div>
            <div class="info-item"><h3>Total Holdings</h3><span class="value">${formatNumber(walletData.totalHoldings)}</span></div>
            <div class="info-item"><h3>Value (${preferredCurrency.toUpperCase()})</h3><span class="value">${priceData.ethInFiat > 0 ? formatCurrency(totalValueFiat, preferredCurrency) : 'API Error'}</span></div>
            <div class="info-item"></div><div class="info-item"></div>
            <div class="info-item" style="text-align: right;">
            <button class="btn3 remove-tracked-wallet-btn" data-wallet-address="${walletData.address}">Remove</button>
            </div>`, { ...DOMPURIFY_CONFIG, ADD_ATTR: ['data-wallet-address'] });
        listContainer.appendChild(walletEl);
    }
    setMetric('combined-tracked-cult', formatNumber(totalCult));
    setMetric('combined-tracked-dcult', formatNumber(totalDcult));
    setMetric('combined-tracked-total', formatNumber(totalCombinedHoldings));
    const combinedValueFiat = totalCombinedHoldings * priceData.cultInEth * priceData.ethInFiat;
    setMetric('combined-tracked-value', priceData.ethInFiat > 0 ? formatCurrency(combinedValueFiat, preferredCurrency) : 'API Error');
}

// --- Core Application Logic ---
async function connectWallet({ requestAccounts = true } = {}) {
    if (typeof window.ethereum === 'undefined') return alert('Please install MetaMask or another Ethereum wallet.');
    setupWalletProviderListeners();
    const refreshSequence = ++walletRefreshSequence;
    try {
        const walletProvider = new ethers.providers.Web3Provider(window.ethereum, 'any');
        const accounts = await walletProvider.send(requestAccounts ? 'eth_requestAccounts' : 'eth_accounts', []);
        if (!Array.isArray(accounts) || !accounts.length) {
            window.CultWalletSession?.disconnect();
            return;
        }

        const walletSigner = walletProvider.getSigner();
        const address = await walletSigner.getAddress();
        if (refreshSequence !== walletRefreshSequence) return;

        provider = walletProvider;
        signer = walletSigner;
        userAddress = address;
        window.CultWalletSession?.connect(userAddress);
        onChainDataCache = null;
        connectBtn.textContent = `${userAddress.substring(0, 6)}...`;
        connectBtn.disabled = false;
        dappContent.style.display = 'block';
        document.getElementById('etherscan-link').href = `https://etherscan.io/address/${userAddress}`;
        document.getElementById('p-proposerWallet').innerHTML = createAddressLink(userAddress);

        if (!(await requireEthereumMainnet())) return;
        if (refreshSequence !== walletRefreshSequence) return;
        await initializeApp();
    } catch (error) {
        console.error('Failed to connect wallet:', error);
    }
}

function setupWalletProviderListeners() {
    if (walletProviderListenersAttached || !window.ethereum?.on) return;
    walletProviderListenersAttached = true;
    window.ethereum.on('accountsChanged', (accounts) => {
        if (!Array.isArray(accounts) || !accounts.length) {
            window.CultWalletSession?.disconnect();
            location.reload();
            return;
        }
        if (window.CultWalletSession?.read().connected) connectWallet({ requestAccounts: false });
    });
    window.ethereum.on('chainChanged', () => {
        onChainDataCache = null;
        if (window.CultWalletSession?.read().connected) connectWallet({ requestAccounts: false });
    });
}

function disconnectWallet() { window.CultWalletSession?.disconnect(); location.reload(); }
function copyUserAddressToClipboard() { if (userAddress) { copyTextToClipboard(userAddress); walletDropdown.classList.remove('show'); } }

async function initializeApp() { 
    if (!signer) return; 
    const batchApiStatus = await refreshBatchApiAvailability({ force: true });
    const savedCurrency = localStorage.getItem('cultHubCurrency:v1') || localStorage.getItem('fundsCurrency') || localStorage.getItem('preferredCurrency');
    const browserCurrency = (Intl.NumberFormat().resolvedOptions().currency || 'usd').toLowerCase();
    preferredCurrency = savedCurrency || (Object.keys(SUPPORTED_CURRENCIES).includes(browserCurrency) ? browserCurrency : 'usd');
    
    currencySelectorBtn.textContent = SUPPORTED_CURRENCIES[preferredCurrency];

    averageBlockTime = await calculateAverageBlockTime();
    loadTrackedWallets();
    await updateBalances();
    await Promise.all([updateDelegationStatus(), updateClaimableRewards()]);
    if (batchApiStatus.available) {
        setDelegationCounter(batchApiStatus.delegateCounter);
    } else {
        applyBatchApiAvailabilityToUi();
    }
    await initialLoad(); 
    await Promise.all([ updateGuardianThreshold(), checkUserRights() ]);
    await refreshAllTrackedWalletData();
}
async function handleAddWalletInput() {
  const inputField = document.getElementById('track-wallet-input');
  const potentialWallets = inputField.value
    .split(';')
    .map(w => w.trim())
    .filter(w => isValidInput(w)); 

  if (potentialWallets.length === 0)
    return showCustomAlert("Please enter valid wallet addresses or ENS names only.");

  await Promise.all(potentialWallets.map(addTrackedWallet));
  inputField.value = '';
}
function isValidInput(input) {
  return /^0x[a-fA-F0-9]{40}$/.test(input) || /^[a-zA-Z0-9\-]+\.eth$/.test(input);
}
async function addTrackedWallet(addressOrEns) { if (!provider) return; let resolvedAddress = addressOrEns; try { if (addressOrEns.endsWith('.eth')) { showCustomAlert(`Resolving ENS: ${addressOrEns}...`); resolvedAddress = await provider.resolveName(addressOrEns); if (!resolvedAddress) throw new Error("Could not resolve ENS name."); } if (!ethers.utils.isAddress(resolvedAddress)) throw new Error("Invalid address or ENS name."); const lowerCaseAddress = resolvedAddress.toLowerCase(); if (trackedWallets.includes(lowerCaseAddress)) { showCustomAlert(`${resolvedAddress.substring(0,6)}... is already tracked.`); return; } showCustomAlert(`Adding ${resolvedAddress.substring(0, 6)}...`); trackedWallets.push(lowerCaseAddress); saveTrackedWallets(); const data = await fetchTrackedWalletData(resolvedAddress); trackedWalletsData.set(lowerCaseAddress, data); await renderTrackedWallets(); document.getElementById('custom-alert-overlay').style.display = 'none'; isAlertShowing = false; processAlertQueue(); } catch(error) { showCustomAlert(`Failed to add wallet "${addressOrEns}": ${error.message}`); } }
function removeTrackedWallet(addressToRemove) { trackedWallets = trackedWallets.filter(addr => addr !== addressToRemove.toLowerCase()); trackedWalletsData.delete(addressToRemove.toLowerCase()); saveTrackedWallets(); renderTrackedWallets(); showCustomAlert(`Removed wallet from tracked list.`); }
function clearAllTrackedWallets() { if (confirm("Are you sure you want to clear all tracked wallets?")) { trackedWallets = []; trackedWalletsData.clear(); saveTrackedWallets(); renderTrackedWallets(); showCustomAlert("All tracked wallets cleared."); } }
async function refreshAllTrackedWalletData() { await Promise.all(trackedWallets.map(address => fetchTrackedWalletData(address).then(data => trackedWalletsData.set(address, data)))); await renderTrackedWallets(); }
async function updateGuardianThreshold() { try { const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider); const stakerData = await dCultContract.highestStakerInPool(0, 0); const thresholdAmount = ethers.utils.formatUnits(stakerData.deposited, 18); setMetric('top50staker', formatNumber(parseFloat(thresholdAmount))); } catch (error) { console.error("Error fetching guardian threshold:", error); setMetric('top50staker', "Error"); } }
async function updateBalances() { try { const cultContract = new ethers.Contract(CULT_TOKEN_ADDRESS, CULT_TOKEN_ABI, provider); const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider); [userCultBalanceRaw, userDcultBalanceRaw] = await Promise.all([cultContract.balanceOf(userAddress), dCultContract.balanceOf(userAddress)]); userDCultBalance = userDcultBalanceRaw; const cultFormatted = ethers.utils.formatUnits(userCultBalanceRaw, 18); setMetric('cult-balance', formatNumber(parseFloat(cultFormatted))); setMetric('available-cult', `Available: ${cultFormatted}`); const dcultFormatted = ethers.utils.formatUnits(userDcultBalanceRaw, 18); setMetric('dcult-balance', formatNumber(parseFloat(dcultFormatted))); setMetric('available-dcult', `Available: ${dcultFormatted}`); document.getElementById('wallet-address').innerHTML = createAddressLink(userAddress); } catch (error) { console.error("Error updating balances:", error); } }

function showAndFadeNotice(message, extraClass = '') {
  const noticeContainer = document.getElementById('top50-notice-container');
  const noticeText = document.getElementById('top50-notice');
  if (!noticeContainer || !noticeText) return;

  if (noticeTimeout) clearTimeout(noticeTimeout);

  noticeContainer.classList.add('eligibility-notice');
  noticeContainer.classList.remove('limeNotice');
  if (extraClass) noticeContainer.classList.add(extraClass);

  noticeContainer.style.transition = '';
  noticeText.innerHTML = DOMPurify.sanitize(message, { ADD_ATTR: ['target', 'rel'] });
  noticeContainer.style.opacity = '1';
  noticeContainer.style.display = 'flex';
  noticeContainer.classList.add('is-visible');

}

async function updateDelegationStatus() {
    try {
        const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider);
        const [delegatee, isGuardian] = await Promise.all([
            dCultContract.delegates(userAddress),
            dCultContract.checkHighestStaker(0, userAddress)
        ]);
        
        isUserGuardian = isGuardian; 

        const isSelfDelegated = delegatee.toLowerCase() === userAddress.toLowerCase();
        const readiness = CultDelegationStatus.classify({ address: userAddress, balance: userDcultBalanceRaw.toString(), delegatee, isGuardian });
        setMetric('delegation-status', isSelfDelegated ? "Self-Delegated (Active)" : "Not Delegated (Inactive)");
        setVotingReadinessMetric('voting-readiness', readiness);
        publishConnectedDelegationReadiness(readiness, delegatee, isGuardian);

        const delegateBtn = document.getElementById('delegate-btn');
        const signDelegationBtn = document.getElementById('sign-delegation-btn');
        const delegateSection = document.getElementById('delegate-section');
        const noticeContainer = document.getElementById('top50-notice-container');
        
        delegateSection.style.display = 'flex';
        noticeContainer.style.display = 'none';
        noticeContainer.classList.remove('is-visible');

        const toBN = (x) => (x && ethers.BigNumber.isBigNumber(x)) ? x : ethers.BigNumber.from(x || 0);
        const walletCultBN = toBN(userCultBalanceRaw);
        const hasCultInWallet = !walletCultBN.isZero();
        const hasStakedCult  = !userDCultBalance.isZero();

        if (!hasCultInWallet && !hasStakedCult) {
            showAndFadeNotice(
              "No CULT yet? Join the revolution — <a href='https://app.uniswap.org/#/swap?outputCurrency=0xF0f9d895ACA5c8678f706FB8216fa22957685A13' target='_blank' rel='noopener noreferrer'>Get CULT on Uniswap</a> to get started.",
              'limeNotice'
            );
            document.getElementById('reminder-banner').classList.add('limeNotice');
        }

        if (isUserGuardian) {
            showAndFadeNotice("As a Guardian, your proposal rights are automatically active. No delegation is needed.");
            delegateBtn.style.display = 'none';
            signDelegationBtn.style.display = 'none';
        } else {
            if (userDCultBalance.gt(0) && !isSelfDelegated) {
                showAndFadeNotice("You're one step away! Delegate your staked CULT to enable your voting power.");
            } else if (isSelfDelegated && userDCultBalance.isZero()) {
                showAndFadeNotice("You're so close! Stake CULT now to activate your voting rights and start earning DAO returns.");
            } else if (hasCultInWallet && userDCultBalance.isZero()) {
                showAndFadeNotice("The next step is to stake your CULT. This makes you eligible for DAO returns and enables voting after you delegate.");
            }
            
            delegateBtn.style.display = (!isSelfDelegated && userDCultBalance.gt(0)) ? 'inline-block' : 'none';
            signDelegationBtn.style.display = (!isSelfDelegated && userDCultBalance.gt(0) && isBatchApiAvailable()) ? 'inline-block' : 'none';
        }
        applyBatchApiAvailabilityToUi();
    } catch (error) {
        console.error("Error fetching delegation status:", error);
        setMetric('delegation-status', "Error");
    }
}

async function checkUserRights() {
    const proposalSection = document.getElementById('submit-proposal-section');
    const notice = document.getElementById('proposal-eligibility-notice');
    try {
        isUserGuardian = await new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider).checkHighestStaker(0, userAddress);
        
        proposalSection.classList.remove('dimmed-section');
        notice.style.display = 'none';
        setMetric('rights-label', isUserGuardian ? "Proposal Rights" : "Voting Rights");
        const rightsValueEl = document.getElementById('proposal-rights');
        rightsValueEl.classList.remove('the-many');

        if (isUserGuardian) {
            rightsValueEl.textContent = "Guardian";
            rightsValueEl.classList.add('the-many');
        } else {
            if (userDCultBalance.gt(0)) {
                rightsValueEl.textContent = "The Many";
                rightsValueEl.classList.add('the-many');
            } else {
                rightsValueEl.textContent = "None (No dCULT)";
            }
            proposalSection.classList.add('dimmed-section');
            const communityLink = "https://discord.gg/cultdao";
            const message = `Only Guardians (Top 50 Stakers) can submit proposals, but in CULT, ideas can come from anyone. Find a Guardian in the <a href="${communityLink}" target="_blank" rel="noopener noreferrer">community</a> to get started. Your vision - our future.`;
            notice.innerHTML = DOMPurify.sanitize(message, { ADD_ATTR: ['target', 'rel'] });
            notice.style.display = 'block';
        }
    } catch (error) {
        console.error("Error checking user rights:", error);
        proposalSection.classList.add('dimmed-section');
        notice.textContent = 'Error checking eligibility.';
        notice.style.display = 'block';
        setMetric('proposal-rights', "Error");
    }
}
async function updateClaimableRewards() { try { const claimBtn = document.getElementById('claim-rewards-btn'); const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider); if (userDCultBalance.isZero()) { setMetric('claimable-rewards', "0.00"); claimBtn.style.display = 'none'; return; } const pendingRewardsRaw = await dCultContract.pendingCULT(0, userAddress); userPendingRewardsRaw = pendingRewardsRaw; setMetric('claimable-rewards', formatNumber(parseFloat(ethers.utils.formatUnits(pendingRewardsRaw, 18)))); claimBtn.style.display = pendingRewardsRaw.gt(0) ? 'inline-block' : 'none'; } catch (error) { console.error("Error fetching claimable rewards:", error); setMetric('claimable-rewards', "Error"); } }
async function updateDelegationCounter() {
    if (!isBatchApiAvailable()) {
        applyBatchApiAvailabilityToUi();
        return;
    }

    try {
        const response = await fetch(`${API_BASE_URL}delegate/counter`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = await parseApiJson(response);
        const count = getCounterFromPayload(payload);
        if (count === null) throw new Error('Bad API response');
        setDelegationCounter(count);
    } catch (error) {
        markBatchApiUnavailable(getBatchApiErrorReason(error));
    }
}

function getInvesteeWalletFromProposal(proposal) {
    try {
        const data = JSON.parse(proposal.description);
        const investeeWallet = data.wallet || data.investeeWallet;
        return investeeWallet && ethers.utils.isAddress(investeeWallet) ? investeeWallet.toLowerCase() : null;
    } catch (error) {
        return null;
    }
}

function getFallbackFundingTxHash(proposal, investeeWallet) {
    if (!investeeWallet || !ethers.utils.isAddress(investeeWallet)) return undefined;
    const recipient = investeeWallet.toLowerCase();
    const fundingHashes = fallbackFundingTxByRecipient.get(recipient) || [];
    if (fundingHashes.length === 0) return undefined;

    const proposalIdsForRecipient = allProposals
        .filter(p => getInvesteeWalletFromProposal(p) === recipient)
        .map(p => Number(p.id))
        .sort((a, b) => b - a);
    const proposalIndex = proposalIdsForRecipient.indexOf(Number(proposal.id));
    return proposalIndex >= 0 ? fundingHashes[proposalIndex] : undefined;
}

// --- CURRENCY & METRICS ---
async function fetchUniswapPoolData(provider) { const pair = new ethers.Contract(UNISWAP_PAIR_ADDRESS, UNISWAP_PAIR_ABI, provider); const token0 = await pair.token0(); const [reserve0, reserve1] = await pair.getReserves(); const isCultToken0 = token0.toLowerCase() === CULT_TOKEN_ADDRESS.toLowerCase(); const cultReserve = isCultToken0 ? reserve0 : reserve1; const ethReserve = isCultToken0 ? reserve1 : reserve0; const cultFormatted = parseFloat(ethers.utils.formatUnits(cultReserve, 18)); const ethFormatted = parseFloat(ethers.utils.formatUnits(ethReserve, 18)); const price = ethFormatted > 0 ? ethFormatted / cultFormatted : 0; return { cultInLP: cultFormatted, ethInLP: ethFormatted, price }; }
async function handleCurrencyChange(newCurrency) {
    if (!newCurrency || !SUPPORTED_CURRENCIES[newCurrency]) return;
    preferredCurrency = newCurrency;
    localStorage.setItem('preferredCurrency', preferredCurrency);
    localStorage.setItem('fundsCurrency', preferredCurrency);
    localStorage.setItem('cultHubCurrency:v1', preferredCurrency);
    currencySelectorBtn.textContent = SUPPORTED_CURRENCIES[newCurrency];
    showCustomAlert(`Fetching prices in ${SUPPORTED_CURRENCIES[newCurrency]}...`);
    try {
        const response = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=${preferredCurrency}`);
        priceData.ethInFiat = response.ok ? (await response.json())?.ethereum?.[preferredCurrency] || 0 : 0;
        recalculateAndRenderAllFiatValues();
        await refreshAllTrackedWalletData();
        document.getElementById('custom-alert-overlay').style.display = 'none';
        isAlertShowing = false;
        processAlertQueue();
    } catch (e) {
        console.error("Failed to update currency:", e);
        showCustomAlert(`Could not fetch price for ${SUPPORTED_CURRENCIES[newCurrency]}.`);
    }
}
function recalculateAndRenderAllFiatValues() {
    if (!onChainDataCache) return;
    const isApiError = priceData.baseEthInUsd === 0;
    const currency = preferredCurrency.toUpperCase();
    const errorMsg = 'API Error';


    const elements = [
        { id: 'total-cult-value', labelId: 'total-cult-value-label', label: 'Total Value', value: onChainDataCache.userTotalHoldingsValueUsd },
        { id: 'metric-staked-value', labelId: 'metric-staked-value-label', label: 'Staked Value', value: onChainDataCache.stakedValueUsd },
        { id: 'metric-treasury-value', labelId: 'metric-treasury-value-label', label: 'Treasury Value', value: onChainDataCache.treasuryValueUsd },
        { id: 'metric-liquidity', labelId: 'metric-liquidity-label', label: 'Liquidity', value: onChainDataCache.liquidityUsd },
        { id: 'metric-mcap', labelId: 'metric-mcap-label', label: 'Market Cap', value: onChainDataCache.marketCapUsd },
        { id: 'metric-cult-price', labelId: 'metric-cult-price-label', label: 'CULT Price', value: onChainDataCache.cultInUsd },
    ];

    elements.forEach(({ id, labelId, label, value }) => {
        const labelEl = document.getElementById(labelId);
        if (labelEl) labelEl.textContent = `${label} (${currency})`;
        
        const valueEl = document.getElementById(id);
        if (valueEl) {
            if (isApiError) {
                valueEl.textContent = errorMsg;
                return;
            }

            const fiatValue = value / priceData.baseEthInUsd * priceData.ethInFiat;

            if (id === 'metric-cult-price') {
                valueEl.textContent = new Intl.NumberFormat(undefined, { 
                    style: 'currency', 
                    currency: preferredCurrency.toUpperCase(), 
                    minimumFractionDigits: 10, 
                    maximumFractionDigits: 10 
                }).format(fiatValue);
            } else {
                valueEl.textContent = formatCurrency(fiatValue, preferredCurrency);
            }
        }
    });
}
async function fetchOnChainAndPriceData() {
    document.querySelectorAll('#dao-metrics-section .value, #combined-tracked-value, #total-cult-value').forEach(el => el.textContent = '...');
    try {
        const poolData = await fetchUniswapPoolData(provider);
        const cult = new ethers.Contract(CULT_TOKEN_ADDRESS, CULT_TOKEN_ABI, provider);
        const dcult = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider);
        const allCurrencies = Object.keys(SUPPORTED_CURRENCIES).join(',');
        const [cultSupply, dcultSupply, burned1, burned2, treasuryCultRaw, ethPriceResUsd] = await Promise.all([
            cult.totalSupply(), dcult.totalSupply(), cult.balanceOf(DEAD_WALLET_1),
            cult.balanceOf(DEAD_WALLET_2), cult.balanceOf(TREASURY_ADDRESS),
            fetch(`https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=${allCurrencies}`)
        ]);
        
        const priceApiResponse = ethPriceResUsd.ok ? await ethPriceResUsd.json() : null;
        priceData.baseEthInUsd = priceApiResponse?.ethereum?.usd || 0;
        priceData.ethInFiat = priceApiResponse?.ethereum?.[preferredCurrency] || priceData.baseEthInUsd;
        priceData.cultInEth = poolData.price;
        
        if (priceData.baseEthInUsd === 0) throw new Error("Base USD price fetch failed.");

        const cultInUsd = priceData.cultInEth * priceData.baseEthInUsd;
        const totalBurnedBN = burned1.add(burned2);
        const circulatingSupplyBN = cultSupply.sub(totalBurnedBN);
                
        const walletCult = parseFloat(ethers.utils.formatUnits(userCultBalanceRaw || 0, 18));
        const dcultVal = parseFloat(ethers.utils.formatUnits(userDcultBalanceRaw || 0, 18));
        const pendingCult = parseFloat(ethers.utils.formatUnits(userPendingRewardsRaw || 0, 18));
        setMetric('total-cult-holdings', formatNumber(walletCult + dcultVal + pendingCult));

        onChainDataCache = {
            cultSupply, dcultSupply, totalBurnedBN, circulatingSupplyBN, cultInUsd,
            treasuryCult: parseFloat(ethers.utils.formatUnits(treasuryCultRaw, 18)),
            stakedCult: parseFloat(ethers.utils.formatUnits(dcultSupply, 18)),
            cultInLP: poolData.cultInLP, ethInLP: poolData.ethInLP,
            liquidityUsd: (poolData.ethInLP * priceData.baseEthInUsd) + (poolData.cultInLP * cultInUsd),
            marketCapUsd: parseFloat(ethers.utils.formatUnits(circulatingSupplyBN, 18)) * cultInUsd,
            treasuryValueUsd: parseFloat(ethers.utils.formatUnits(treasuryCultRaw, 18)) * cultInUsd,
            stakedValueUsd: parseFloat(ethers.utils.formatUnits(dcultSupply, 18)) * cultInUsd,
            userTotalHoldingsValueUsd: (walletCult + dcultVal + pendingCult) * cultInUsd
        };
        currencyWidget.style.display = 'block';
        return true;
    } catch (err) {
        console.error("Failed to load DAO metrics:", err);
        priceData.baseEthInUsd = 0;
        recalculateAndRenderAllFiatValues();
        currencyWidget.style.display = 'block';
        return false;
    }
}

function renderStaticMetrics() {
    const uniqueProposals = Array.from(new Map(allProposals.map(p => [p.id, p])).values());
    const skippedPassedProposals = uniqueProposals.filter(p => p.forVotes?.gt?.(p.againstVotes || 0) && canceledSet.has(p.id.toString()) && (!p.eta || p.eta.isZero?.()));
    const passedProposals = uniqueProposals.filter(p => [4, 5, 7].includes(p.state)).length;
    const executedProposals = passedProposals - skippedPassedProposals.length;
    
    const activeProposalsCount = uniqueProposals.filter(p => p.state === PROPOSAL_STATES.PENDING || p.state === PROPOSAL_STATES.ACTIVE).length;
    setMetric('metric-active-proposals', activeProposalsCount);

    setMetric('metric-total-proposals', uniqueProposals.length);
    setMetric('metric-passed-proposals', passedProposals);
    setMetric('metric-executed-proposals', executedProposals);
    setMetric('metric-defeated-proposals', uniqueProposals.filter(p => p.state === 3).length);
    setMetric('metric-cancelled-proposals', canceledSet.size);
    setMetric('metric-skipped-passed-proposals', skippedPassedProposals.length);

    setMetric('metric-eth-burned', (executedProposals * ETH_TO_BURN_PER_PROPOSAL).toFixed(2));
    setMetric('metric-eth-funded', (executedProposals * ETH_TO_FUND_PER_PROPOSAL).toFixed(2));
    setMetric('metric-eth-total-disbursed', (executedProposals * (ETH_TO_BURN_PER_PROPOSAL + ETH_TO_FUND_PER_PROPOSAL)).toFixed(2));

    // Proposal history is independent from price APIs and token metrics.
    if (!onChainDataCache) return;

    setMetric('metric-cult-supply', formatBigNumber(onChainDataCache.cultSupply));
    setMetric('metric-cult-burned', formatBigNumber(onChainDataCache.totalBurnedBN));
    setMetric('metric-cult-staked', formatBigNumber(onChainDataCache.dcultSupply));
    setMetric('metric-cult-circulating', formatBigNumber(onChainDataCache.circulatingSupplyBN));
    setMetric('metric-treasury-cult', formatNumber(onChainDataCache.treasuryCult, 0));

    setMetric('metric-treasury-value-eth', `${(onChainDataCache.treasuryValueUsd / priceData.baseEthInUsd).toFixed(2)} ETH`);
    setMetric('metric-cult-lp', formatNumber(onChainDataCache.cultInLP));
    setMetric('metric-eth-lp', formatNumber(onChainDataCache.ethInLP));
    setMetric('metric-liq-mcap', `${(onChainDataCache.liquidityUsd / onChainDataCache.marketCapUsd * 100).toFixed(2)}%`);
    setMetric('metric-cult-price-eth', `1 CULT = ${priceData.cultInEth < 1e-3 ? priceData.cultInEth.toExponential(2) : priceData.cultInEth.toFixed(18)} ETH`);
    setMetric('metric-eth-price-cult', `1 ETH = ${formatNumber(1 / priceData.cultInEth, 0)} CULT`);
    
    const stakedPercent = onChainDataCache.dcultSupply.mul(10000).div(onChainDataCache.cultSupply).toNumber() / 100;
    const circSupplyBN = onChainDataCache.circulatingSupplyBN;
    const stakedVsCircPercent = circSupplyBN.isZero() ? 0 : onChainDataCache.dcultSupply.mul(10000).div(circSupplyBN).toNumber() / 100;
    const burnPercent = onChainDataCache.totalBurnedBN.mul(10000).div(onChainDataCache.cultSupply).toNumber() / 100;
    const circSupplyPercent = circSupplyBN.mul(10000).div(onChainDataCache.cultSupply).toNumber() / 100;
    const cultLpPercentTotal = (onChainDataCache.cultInLP / parseFloat(ethers.utils.formatUnits(onChainDataCache.cultSupply, 18))) * 100;
    const cultLpPercentCirc = (onChainDataCache.cultInLP / parseFloat(ethers.utils.formatUnits(circSupplyBN, 18))) * 100;
    setMetric('metric-staked-percent', `${stakedPercent.toFixed(1)}%`);
    setMetric('metric-staked-vs-circ-percent', `${stakedVsCircPercent.toFixed(1)}%`);
    setMetric('metric-cult-burned-percent', `${burnPercent.toFixed(1)}%`);
    setMetric('metric-cult-circulating-percent', `${circSupplyPercent.toFixed(1)}%`);
    setMetric('metric-lp-percent-total', `${cultLpPercentTotal.toFixed(2)}%`);
    setMetric('metric-lp-percent-circ', `${cultLpPercentCirc.toFixed(2)}%`);
    
    setTimeout(() => { 
        const setBar = (id, percent) => { const el = document.getElementById(id); if (el) el.style.width = `${percent.toFixed(1)}%`; }; 
        setBar('bar-burned', burnPercent); setBar('bar-circulating', circSupplyPercent); setBar('bar-staked', stakedPercent); 
        setBar('bar-staked-vs-circ', stakedVsCircPercent); setBar('bar-lp-percent-total', cultLpPercentTotal); setBar('bar-lp-percent-circ', cultLpPercentCirc); 
    }, 100);

    try {
        const unicryptLockerUrl = 'https://app.uncx.network/lockers/univ2/chain/1/address/0x5281e311734869c64ca60ef047fd87759397efe6';
        document.getElementById('metric-locked-liq').innerHTML = `<a href="${unicryptLockerUrl}" target="_blank" rel="noopener noreferrer">99.82%</a>`;
        document.getElementById('metric-unlock-liq').innerHTML = `<a href="${unicryptLockerUrl}" target="_blank" rel="noopener noreferrer">Nov 20, 2286</a>`;
    } catch (e) { /* silent fail */ }
}

// --- TIMER FUNCTIONS ---
function formatTimeRemaining(seconds) { if (seconds <= 0) return "Voting Ended"; const d = Math.floor(seconds / (3600*24)); const h = Math.floor((seconds % (3600*24)) / 3600); const m = Math.floor((seconds % 3600) / 60); const s = Math.floor(seconds % 60); return `${d > 0 ? d + "d " : ""}${h > 0 ? h + "h " : ""}${m > 0 ? m + "m " : ""}${s}s`; }
async function startProposalTimer(proposalId, endBlock) { const timerEl = document.querySelector(`.proposal[data-proposal-id='${proposalId}'] .proposal-timer`); if (!timerEl || !provider) return; try { const currentBlockNumber = await provider.getBlockNumber(); const blocksRemaining = endBlock - currentBlockNumber; if (blocksRemaining <= 0) { timerEl.textContent = "Voting Ended"; return; } let secondsRemaining = blocksRemaining * averageBlockTime; if (activeTimers[proposalId]) clearInterval(activeTimers[proposalId]); const intervalId = setInterval(() => { secondsRemaining -= 1; if (secondsRemaining <= 0) { timerEl.textContent = "Voting Ended"; clearInterval(intervalId); delete activeTimers[proposalId]; } else { timerEl.textContent = formatTimeRemaining(secondsRemaining); } }, 1000); activeTimers[proposalId] = intervalId; } catch (error) { console.error(`Failed to start timer for proposal ${proposalId}:`, error); timerEl.textContent = "Error"; } }

async function publishProposalCardSummary(proposals) {
    const activeVotingProposals = proposals.filter(proposal => proposal.state === PROPOSAL_STATES.ACTIVE);
    let nearestEndsAt = 0;

    if (activeVotingProposals.length && provider && averageBlockTime > 0) {
        try {
            const currentBlock = await provider.getBlockNumber();
            const nearestEndBlock = Math.min(...activeVotingProposals.map(proposal => proposal.endBlock.toNumber()));
            const blocksRemaining = Math.max(0, nearestEndBlock - currentBlock);
            if (blocksRemaining > 0) nearestEndsAt = Date.now() + (blocksRemaining * averageBlockTime * 1000);
        } catch (error) {
            console.warn('Could not calculate the proposal card deadline:', error);
        }
    }

    let previous = {};
    try { previous = JSON.parse(localStorage.getItem('cultHubProposalSummary:v1') || '{}') || {}; } catch { /* Use a fresh summary. */ }
    const summary = {
        ...previous,
        activeCount: proposals.length,
        nearestEndsAt,
        updatedAt: Date.now()
    };
    try { localStorage.setItem('cultHubProposalSummary:v1', JSON.stringify(summary)); } catch { /* The live proposal view remains usable. */ }
    window.dispatchEvent(new CustomEvent('cult-section-summary'));
}

// --- DATA LOADING & RENDERING ---
function showProposalDataStatus(message = '', tone = 'warning') {
    const statusEl = document.getElementById('proposal-data-status');
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.classList.toggle('is-visible', Boolean(message));
    statusEl.classList.toggle('is-error', tone === 'error');
}

function getProposalRecordTimestamp(record) {
    const value = record?.updatedAt ?? record?.generatedAt ?? 0;
    if (typeof value === 'number') return value;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function formatProposalRecordDate(timestamp) {
    return timestamp ? new Date(timestamp).toLocaleString() : 'an earlier visit';
}

function normalizeProposalActions(actions) {
    const resultLike = Array.isArray(actions);
    const targets = resultLike ? actions[0] : actions?.targets;
    const values = resultLike ? actions[1] : actions?.values;
    const signatures = resultLike ? actions[2] : actions?.signatures;
    const calldatas = resultLike ? actions[3] : actions?.calldatas;
    return {
        targets: Array.from(targets || []),
        values: Array.from(values || []).map(value => ethers.BigNumber.from(value || 0)),
        signatures: Array.from(signatures || []),
        calldatas: Array.from(calldatas || [])
    };
}

function deserializeProposal(proposal) {
    if (!proposal || !Number.isInteger(Number(proposal.id))) return null;
    return {
        id: Number(proposal.id),
        proposer: proposal.proposer,
        eta: ethers.BigNumber.from(proposal.eta || 0),
        startBlock: ethers.BigNumber.from(proposal.startBlock || 0),
        endBlock: ethers.BigNumber.from(proposal.endBlock || 0),
        forVotes: ethers.BigNumber.from(proposal.forVotes || 0),
        againstVotes: ethers.BigNumber.from(proposal.againstVotes || 0),
        abstainVotes: ethers.BigNumber.from(proposal.abstainVotes || 0),
        canceled: Boolean(proposal.canceled),
        executed: Boolean(proposal.executed),
        state: Number(proposal.state),
        description: typeof proposal.description === 'string' && proposal.description.length ? proposal.description : 'Description not found.',
        actions: normalizeProposalActions(proposal.actions)
    };
}

function serializeProposal(proposal) {
    return {
        id: Number(proposal.id),
        proposer: proposal.proposer,
        eta: proposal.eta.toString(),
        startBlock: proposal.startBlock.toString(),
        endBlock: proposal.endBlock.toString(),
        forVotes: proposal.forVotes.toString(),
        againstVotes: proposal.againstVotes.toString(),
        abstainVotes: proposal.abstainVotes.toString(),
        canceled: Boolean(proposal.canceled),
        executed: Boolean(proposal.executed),
        state: Number(proposal.state),
        description: proposal.description,
        actions: {
            targets: proposal.actions.targets,
            values: proposal.actions.values.map(value => value.toString()),
            signatures: proposal.actions.signatures,
            calldatas: proposal.actions.calldatas
        }
    };
}

function parseProposalRecord(rawRecord, source) {
    if (!rawRecord || Number(rawRecord.chainId) !== 1 || !Array.isArray(rawRecord.proposals)) return null;
    if (String(rawRecord.governor || '').toLowerCase() !== GOVERNOR_BRAVO_ADDRESS.toLowerCase()) return null;
    try {
        const proposals = rawRecord.proposals.map(deserializeProposal).filter(Boolean);
        if (!proposals.length && Number(rawRecord.proposalCount || 0) > 0) return null;
        return { raw: rawRecord, proposals, source, timestamp: getProposalRecordTimestamp(rawRecord) };
    } catch (error) {
        console.warn(`Ignoring invalid ${source} proposal data:`, error);
        return null;
    }
}

function applyProposalAuxiliaryData(rawRecord) {
    Object.entries(rawRecord.executionTxByProposal || {}).forEach(([id, hash]) => {
        if (Number(id) > 0) executionTxMap.set(String(id), hash);
    });
    Object.entries(rawRecord.fundingTxByProposal || {}).forEach(([id, hash]) => {
        if (Number(id) > 0) fundingTxMap.set(String(id), hash);
    });
    Object.entries(rawRecord.fallbackFundingTxByRecipient || {}).forEach(([recipient, hashes]) => {
        fallbackFundingTxByRecipient.set(recipient.toLowerCase(), Array.from(hashes || []));
    });
}

function rebuildProposalIndexes() {
    canceledSet = new Set(
        allProposals
            .filter(proposal => proposal.canceled || proposal.state === PROPOSAL_STATES.CANCELED)
            .map(proposal => proposal.id.toString())
    );
    proposalMetadataById = new Map(allProposals.map(proposal => [proposal.id.toString(), {
        description: proposal.description,
        actions: proposal.actions
    }]));
}

async function loadProposalFallbackData() {
    executionTxMap = new Map();
    fundingTxMap = new Map();
    fallbackFundingTxByRecipient = new Map();
    proposalMetadataById = new Map();

    let cachedRecord = null;
    try { cachedRecord = JSON.parse(localStorage.getItem(PROPOSAL_CACHE_KEY) || 'null'); } catch { /* Ignore a damaged browser cache. */ }

    let bundledRecord = null;
    try {
        const response = await fetch(PROPOSAL_SNAPSHOT_URL, { cache: 'no-cache' });
        if (response.ok) bundledRecord = await response.json();
        else console.warn(`Bundled proposal data returned HTTP ${response.status}.`);
    } catch (error) {
        console.warn('Bundled proposal data is unavailable:', error);
    }

    const records = [
        parseProposalRecord(cachedRecord, 'last-known-good browser data'),
        parseProposalRecord(bundledRecord, 'bundled Hub data')
    ].filter(Boolean).sort((a, b) => a.timestamp - b.timestamp);
    if (!records.length) return null;

    const proposalMap = new Map();
    records.forEach(record => {
        applyProposalAuxiliaryData(record.raw);
        record.proposals.forEach(proposal => proposalMap.set(proposal.id, proposal));
    });
    allProposals = Array.from(proposalMap.values()).sort((a, b) => b.id - a.id);
    rebuildProposalIndexes();

    const newestRecord = records[records.length - 1];
    return {
        source: newestRecord.source,
        timestamp: newestRecord.timestamp,
        proposalCount: Math.max(...records.map(record => Number(record.raw.proposalCount || record.proposals.length)))
    };
}

function mergeProposals(proposals) {
    const proposalMap = new Map(allProposals.map(proposal => [proposal.id, proposal]));
    proposals.forEach(proposal => proposalMap.set(proposal.id, proposal));
    allProposals = Array.from(proposalMap.values()).sort((a, b) => b.id - a.id);
    rebuildProposalIndexes();
}

function hasCompleteProposalSet(total) {
    const proposalIds = new Set(allProposals.map(proposal => Number(proposal.id)));
    for (let id = 1; id <= total; id += 1) if (!proposalIds.has(id)) return false;
    return true;
}

function hasCompleteProposalData(total) {
    return hasCompleteProposalSet(total) && allProposals
        .filter(proposal => proposal.id <= total)
        .every(proposal => proposal.description && proposal.description !== 'Description temporarily unavailable.');
}

function saveProposalCache(total) {
    if (!hasCompleteProposalData(total)) return false;
    const mutableProposals = allProposals.filter(proposal => [
        PROPOSAL_STATES.PENDING,
        PROPOSAL_STATES.ACTIVE,
        PROPOSAL_STATES.SUCCEEDED,
        PROPOSAL_STATES.QUEUED
    ].includes(proposal.state));
    if (mutableProposals.some(proposal => !liveProposalIds.has(proposal.id))) return false;

    const cacheRecord = {
        version: 1,
        chainId: 1,
        governor: GOVERNOR_BRAVO_ADDRESS,
        updatedAt: Date.now(),
        proposalCount: total,
        proposals: allProposals.filter(proposal => proposal.id <= total).sort((a, b) => a.id - b.id).map(serializeProposal),
        executionTxByProposal: Object.fromEntries(executionTxMap),
        fundingTxByProposal: Object.fromEntries(fundingTxMap),
        fallbackFundingTxByRecipient: Object.fromEntries(fallbackFundingTxByRecipient)
    };
    try {
        localStorage.setItem(PROPOSAL_CACHE_KEY, JSON.stringify(cacheRecord));
        return true;
    } catch (error) {
        console.warn('Could not save last-known-good proposal data:', error);
        return false;
    }
}

async function mapWithConcurrency(items, limit, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    async function worker() {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await mapper(items[index], index);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

async function getProposalCreatedMetadata(governorContract, proposalId, proposalData) {
    const cachedMetadata = proposalMetadataById.get(proposalId.toString());
    const cachedDescriptionIsUsable = cachedMetadata?.description && ![
        'Description not found.',
        'Description temporarily unavailable.'
    ].includes(cachedMetadata.description);
    if (cachedDescriptionIsUsable && cachedMetadata?.actions) return cachedMetadata;

    try {
        const creationBlock = proposalData.startBlock.sub(proposalVotingDelay).toNumber();
        const events = await governorContract.queryFilter(
            governorContract.filters.ProposalCreated(),
            creationBlock,
            creationBlock
        );
        const event = events.find(candidate => candidate.args && Number(candidate.args[0].toString()) === proposalId);
        if (!event) return cachedMetadata || null;
        const metadata = {
            description: event.args[8] || 'Description not found.',
            actions: normalizeProposalActions({
                targets: event.args[2],
                values: event.args[3],
                signatures: event.args[4],
                calldatas: event.args[5]
            })
        };
        proposalMetadataById.set(proposalId.toString(), metadata);
        return metadata;
    } catch (error) {
        console.warn(`Could not load ProposalCreated metadata for proposal ${proposalId}:`, error);
        return cachedMetadata || null;
    }
}

async function fetchProposalById(governorContract, proposalId) {
    try {
        const [proposalData, stateResult] = await Promise.all([
            governorContract.proposals(proposalId),
            governorContract.state(proposalId)
        ]);
        if (proposalData.proposer === ethers.constants.AddressZero) return null;

        const metadata = await getProposalCreatedMetadata(governorContract, proposalId, proposalData);
        let actions = metadata?.actions;
        if (!actions) {
            try { actions = normalizeProposalActions(await governorContract.getActions(proposalId)); }
            catch (error) { console.warn(`Could not load actions for proposal ${proposalId}:`, error); }
        }

        const proposal = {
            id: proposalId,
            proposer: proposalData.proposer,
            eta: proposalData.eta,
            startBlock: proposalData.startBlock,
            endBlock: proposalData.endBlock,
            forVotes: proposalData.forVotes,
            againstVotes: proposalData.againstVotes,
            abstainVotes: proposalData.abstainVotes,
            canceled: proposalData.canceled,
            executed: proposalData.executed,
            state: Number(stateResult.toString()),
            description: metadata?.description || 'Description temporarily unavailable.',
            actions: actions || normalizeProposalActions(null)
        };
        liveProposalIds.add(proposalId);
        return proposal;
    } catch (error) {
        console.warn(`Could not refresh proposal ${proposalId}:`, error);
        return null;
    }
}

async function fetchProposalIds(proposalIds) {
    if (!proposalIds.length) return [];
    const governorContract = new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, provider);
    const results = await mapWithConcurrency(proposalIds, PROPOSAL_FETCH_CONCURRENCY, proposalId => fetchProposalById(governorContract, proposalId));
    return results.filter(Boolean);
}

async function fetchProposalBatch(startId, endId) {
    const proposalIds = [];
    for (let id = startId; id >= endId && id > 0; id -= 1) proposalIds.push(id);
    return fetchProposalIds(proposalIds);
}

async function renderCurrentProposalViews({ publishSummary = false, restartLiveDetails = false } = {}) {
    const activeAndPendingProposals = allProposals.filter(proposal => proposal.state === PROPOSAL_STATES.PENDING || proposal.state === PROPOSAL_STATES.ACTIVE);
    const pastProposals = allProposals.filter(proposal => proposal.state !== PROPOSAL_STATES.PENDING && proposal.state !== PROPOSAL_STATES.ACTIVE).sort((a, b) => b.id - a.id);
    renderProposals(activeAndPendingProposals, document.getElementById('active-proposal-list'), { isActiveList: true });
    renderProposals(pastProposals.slice(0, displayedPastProposalsCount), document.getElementById('past-proposal-list'), { isActiveList: false });
    document.getElementById('load-more-btn').style.display = pastProposals.length > displayedPastProposalsCount ? 'block' : 'none';
    renderStaticMetrics();

    if (restartLiveDetails) {
        Object.values(activeTimers).forEach(clearInterval);
        activeTimers = {};
        activeAndPendingProposals.filter(proposal => liveProposalIds.has(proposal.id)).forEach(proposal => {
            if (proposal.state === PROPOSAL_STATES.ACTIVE) startProposalTimer(proposal.id, proposal.endBlock.toNumber());
            if (isBatchApiAvailable()) void updateVoteCounterForProposal(proposal.id);
        });
    }
    if (publishSummary) await publishProposalCardSummary(activeAndPendingProposals);
}

function refreshDaoMetricsWithoutBlockingProposals() {
    const metricsRefresh = fetchOnChainAndPriceData();
    // fetchOnChainAndPriceData resets metric placeholders before its first await.
    // Restore proposal-only metrics immediately while the independent price work runs.
    renderStaticMetrics();
    void metricsRefresh.then(success => {
        renderStaticMetrics();
        if (success) recalculateAndRenderAllFiatValues();
    });
}

async function finishProposalRefresh(total, fallbackInfo) {
    await renderCurrentProposalViews({ publishSummary: true, restartLiveDetails: true });
    if (fallbackInfo) {
        showProposalDataStatus(`Live refresh is incomplete. Showing ${fallbackInfo.source} from ${formatProposalRecordDate(fallbackInfo.timestamp)}.`, 'error');
        return;
    }
    if (hasCompleteProposalData(total)) {
        saveProposalCache(total);
        showProposalDataStatus('');
    } else {
        showProposalDataStatus(`Some live proposal records are incomplete. Showing all available data; reload to retry.`, 'error');
    }
}

async function initialLoad() {
    const loadSequence = ++proposalLoadSequence;
    const governorContract = new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, provider);
    Object.values(activeTimers).forEach(clearInterval);
    activeTimers = {};
    liveProposalIds = new Set();
    allProposals = [];
    displayedPastProposalsCount = INITIAL_PAST_PROPOSAL_COUNT;
    document.getElementById('active-proposal-list').innerHTML = '<p>...</p>';
    document.getElementById('past-proposal-list').innerHTML = '<p>...</p>';
    document.getElementById('load-more-btn').style.display = 'none';
    showProposalDataStatus('Loading saved proposal data...');

    const fallbackInfo = await loadProposalFallbackData();
    if (loadSequence !== proposalLoadSequence) return;
    if (fallbackInfo) {
        await renderCurrentProposalViews({ publishSummary: false, restartLiveDetails: false });
        showProposalDataStatus(`Showing ${fallbackInfo.source} from ${formatProposalRecordDate(fallbackInfo.timestamp)} while live state refreshes.`);
    }

    try {
        const [proposalCount, votingDelay] = await Promise.all([
            governorContract.proposalCount(),
            governorContract.votingDelay()
        ]);
        if (loadSequence !== proposalLoadSequence) return;
        const total = proposalCount.toNumber();
        proposalVotingDelay = votingDelay;

        const existingProposalById = new Map(allProposals.map(proposal => [proposal.id, proposal]));
        const idsToRefresh = [];
        for (let id = total; id >= 1; id -= 1) {
            const proposal = existingProposalById.get(id);
            if (!proposal || [
                PROPOSAL_STATES.PENDING,
                PROPOSAL_STATES.ACTIVE,
                PROPOSAL_STATES.SUCCEEDED,
                PROPOSAL_STATES.QUEUED
            ].includes(proposal.state)) idsToRefresh.push(id);
        }

        refreshDaoMetricsWithoutBlockingProposals();

        if (fallbackInfo) {
            const refreshedProposals = await fetchProposalIds(idsToRefresh);
            if (loadSequence !== proposalLoadSequence) return;
            mergeProposals(refreshedProposals);
            const refreshComplete = idsToRefresh.every(id => liveProposalIds.has(id));
            await finishProposalRefresh(total, refreshComplete ? null : fallbackInfo);
            return;
        }

        const initialEndId = Math.max(1, total - INITIAL_PAST_PROPOSAL_COUNT + 1);
        const initialProposals = total > 0 ? await fetchProposalBatch(total, initialEndId) : [];
        if (loadSequence !== proposalLoadSequence) return;
        if (total > 0 && !initialProposals.length) throw new Error('The latest proposals could not be read from Ethereum.');
        mergeProposals(initialProposals);
        await renderCurrentProposalViews({ publishSummary: true, restartLiveDetails: true });

        if (initialEndId > 1) {
            showProposalDataStatus(`Showing the latest proposals while ${initialEndId - 1} older records load.`);
            void loadAllProposalsInBackground(initialEndId - 1, total, loadSequence).catch(error => {
                if (loadSequence !== proposalLoadSequence) return;
                console.error('Historical proposal refresh stopped:', error);
                showProposalDataStatus(`Historical refresh stopped. Showing ${allProposals.length} of ${total} proposals; reload to retry.`, 'error');
            });
        } else {
            await finishProposalRefresh(total, null);
        }
    } catch (error) {
        if (loadSequence !== proposalLoadSequence) return;
        console.error('Could not refresh proposals:', error);
        if (fallbackInfo && allProposals.length) {
            await renderCurrentProposalViews({ publishSummary: true, restartLiveDetails: false });
            showProposalDataStatus(`Live refresh is unavailable. Showing ${fallbackInfo.source} from ${formatProposalRecordDate(fallbackInfo.timestamp)}.`, 'error');
        } else {
            document.getElementById('active-proposal-list').innerHTML = '<p>Could not connect to Ethereum to load active proposals.</p>';
            document.getElementById('past-proposal-list').innerHTML = '<p>Could not load proposal data. Please reload and try again.</p>';
            showProposalDataStatus('No saved proposal data is available and Ethereum could not be reached.', 'error');
        }
    }
}

async function loadAllProposalsInBackground(startingId, total, loadSequence) {
    let currentId = startingId;
    while (currentId > 0) {
        if (loadSequence !== proposalLoadSequence) return;
        const batchEndId = Math.max(1, currentId - LOAD_MORE_BATCH_SIZE + 1);
        const expectedCount = currentId - batchEndId + 1;
        const newProposals = await fetchProposalBatch(currentId, batchEndId);
        if (newProposals.length !== expectedCount) throw new Error(`Only ${newProposals.length} of ${expectedCount} proposals loaded in the current batch.`);
        mergeProposals(newProposals);
        refreshPastProposalView();
        renderStaticMetrics();
        currentId = batchEndId - 1;
    }
    if (loadSequence !== proposalLoadSequence) return;
    console.log('All historical proposals loaded without unbounded log queries.');
    await finishProposalRefresh(total, null);
}
function displayMoreProposals() { 
    displayedPastProposalsCount += LOAD_MORE_BATCH_SIZE; 
    refreshPastProposalView();
}
function refreshPastProposalView() { 
    const searchTerm = document.getElementById('search-proposals').value.toLowerCase(); 
    const showExecuted = document.getElementById('filter-executed').checked; 
    const showDefeated = document.getElementById('filter-defeated').checked; 
    const hideCancelled = document.getElementById('filter-hide-cancelled').checked; 
    const loadMoreBtn = document.getElementById('load-more-btn');
    let pastProposals = allProposals.filter(p => p.state !== PROPOSAL_STATES.PENDING && p.state !== PROPOSAL_STATES.ACTIVE).sort((a, b) => b.id - a.id);
    if (hideCancelled) pastProposals = pastProposals.filter(p => p.state !== PROPOSAL_STATES.CANCELED); if (searchTerm) pastProposals = pastProposals.filter(p => p.id.toString().includes(searchTerm) || p.proposer.toLowerCase().includes(searchTerm) || p.description.toLowerCase().includes(searchTerm)); if (showExecuted) pastProposals = pastProposals.filter(p => p.state === PROPOSAL_STATES.EXECUTED); else if (showDefeated) pastProposals = pastProposals.filter(p => p.state === PROPOSAL_STATES.DEFEATED); 
    const proposalsToDisplay = pastProposals.slice(0, displayedPastProposalsCount); renderProposals(proposalsToDisplay, document.getElementById('past-proposal-list'), { isActiveList: false, searchTerm }); 
    const isFiltered = !!searchTerm || showExecuted || showDefeated || hideCancelled;
    if (loadMoreBtn) {
        loadMoreBtn.textContent = isFiltered ? 'Load More' : 'Load Older Proposals';
        loadMoreBtn.style.display = proposalsToDisplay.length < pastProposals.length ? 'block' : 'none';
    }
}
function getProposalActionsHtml(proposal) {
    if (!liveProposalIds.has(Number(proposal.id))) {
        return '<div class="proposal-live-state-notice">Live state is still being verified. Proposal actions will appear after refresh.</div>';
    }
    let buttonsHtml = '';
    const canVote = userDCultBalance.gt(0);
    const batchApiReady = isBatchApiAvailable();

    if (proposal.state === PROPOSAL_STATES.ACTIVE) {
        if (canVote) {
             buttonsHtml += `
                <button class="btn2 vote-for-btn" data-requires-ethereum>Approve</button>
                <button class="btn2 vote-against-btn" data-requires-ethereum>Reject</button>
            `;
            if (batchApiReady) {
                 buttonsHtml += `
                    <button class="btn2 vote-for-sig-btn" style="border-style:dashed;" data-requires-ethereum>Approve (Sig)</button>
                    <button class="btn2 vote-against-sig-btn" style="border-style:dashed;" data-requires-ethereum>Reject (Sig)</button>
                `;
            }
        }
        if (batchApiReady) {
            buttonsHtml += `<button class="btn2 push-votes-btn" style="border-color: var(--color-blue); display: none;" data-requires-ethereum>Push <span class="vote-counter">0</span> Votes</button>`;
        } else {
            buttonsHtml += getBatchApiNoticeHtml();
        }
    }

    if ((proposal.state === PROPOSAL_STATES.PENDING || proposal.state === PROPOSAL_STATES.ACTIVE) && isUserGuardian && proposal.proposer.toLowerCase() === userAddress.toLowerCase()) {
        buttonsHtml += `<button class="btn2 cancel-btn" data-requires-ethereum>Cancel</button>`;
    } else if (proposal.state === PROPOSAL_STATES.SUCCEEDED) {
        buttonsHtml += `<button class="btn2 queue-btn" data-requires-ethereum>Queue</button>`;
    } else if (proposal.state === PROPOSAL_STATES.QUEUED) {
        buttonsHtml += `<button class="btn2 execute-btn" data-requires-ethereum>Execute</button>`;
    }

    return `<div class="button-group" style="margin-top:20px;padding-top:20px;">${buttonsHtml}</div>`;
}
function renderProposals(proposals, targetElement, { isActiveList = false, searchTerm = '' } = {}) {
    targetElement.innerHTML = '';
    if (proposals.length === 0) {
        targetElement.innerHTML = `<p>No ${isActiveList ? 'current' : 'matching'} proposals found.</p>`;
        return;
    }
    const template = document.getElementById('proposal-template');
    const escapeRegExp = (string) => string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const highlight = (text, term) => term ? text.replace(new RegExp(escapeRegExp(term), 'gi'), `<mark>$&</mark>`) : text;
    proposals.forEach(proposal => {
        const proposalEl = template.content.cloneNode(true);
        const stateStr = PROPOSAL_STATE_NAMES[proposal.state] || 'Unknown';
        const totalVotes = proposal.forVotes.add(proposal.againstVotes);
        let proposalTitle = `Proposal #${proposal.id}`, descriptionHtml = '', technicalDetailsHtml = '', fundingTxHash;
        try {
            const data = JSON.parse(proposal.description);
            if (data.projectName) proposalTitle += `: ${data.projectName}`;
            const investeeWallet = data.wallet || data.investeeWallet;
            fundingTxHash = fundingTxMap.get(proposal.id.toString());
            if (!fundingTxHash && investeeWallet && ethers.utils.isAddress(investeeWallet)) {
                fundingTxHash = getFallbackFundingTxHash(proposal, investeeWallet);
            }
            const technicalKeys = new Set(['range', 'rate', 'time', 'checkbox1', 'checkbox2']);
            const mainDetailsParts = [];
            const techDetailsParts = [];
            Object.entries(data).forEach(([key, value]) => {
                if (value === null || value === undefined || value === '') return;
                const prettyKey = key.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase());
                let prettyValue = value.toString().replace(/\n/g, '<br>');
                if (ethers.utils.isAddress(value.toString()) && value.toString().length === 42) {
                    prettyValue = createAddressLink(value.toString());
                } else if (value.toString().startsWith('http')) {
                    prettyValue = `<a href="${value}" target="_blank" rel="noopener noreferrer">${value}</a>`;
                }
                prettyValue = highlight(prettyValue, searchTerm);
                const itemHtml = `<div class="description-item"><strong>${prettyKey}:</strong><br>${prettyValue}</div>`;
                if (proposal.id <= 162 && technicalKeys.has(key.toLowerCase())) {
                    techDetailsParts.push(itemHtml);
                } else {
                    mainDetailsParts.push(itemHtml);
                }
            });
            descriptionHtml = mainDetailsParts.join('');
            technicalDetailsHtml = techDetailsParts.join('');
        } catch (e) {
            descriptionHtml = `<div class="description-item">${highlight(proposal.description, searchTerm)}</div>`;
        }
        const onChainTechnicalDetails = (proposal.actions && proposal.actions.targets.length > 0) ? proposal.actions.targets.map((target, i) => { const value = ethers.utils.formatEther(proposal.actions.values[i] || '0'); return `<div class="action-item"><p><strong>Target:</strong> ${createAddressLink(target)}</p><p><strong>Value:</strong> ${value} ETH</p><p><strong>Signature:</strong> ${proposal.actions.signatures[i] || 'N/A'}</p><p><strong>Calldata:</strong> ${proposal.actions.calldatas[i]}</p></div>` }).join('') : `<h4>No Actions (Text-only Proposal)</h4>`;
        const propDiv = proposalEl.querySelector('.proposal');
        propDiv.dataset.proposalId = proposal.id;
        propDiv.classList.toggle('has-governance-insights', !isActiveList);
        propDiv.querySelector('.proposal-name-title').innerHTML = highlight(proposalTitle, searchTerm);
        const statusEl = propDiv.querySelector('.proposal-status');
        statusEl.textContent = stateStr;
        statusEl.className = `proposal-status status-${stateStr.toLowerCase()}`;
        propDiv.querySelector('.prop-for-votes').textContent = formatNumber(parseFloat(ethers.utils.formatUnits(proposal.forVotes, 18)), 0);
        propDiv.querySelector('.prop-against-votes').textContent = formatNumber(parseFloat(ethers.utils.formatUnits(proposal.againstVotes, 18)), 0);
        propDiv.querySelector('.prop-total-votes').textContent = formatNumber(parseFloat(ethers.utils.formatUnits(totalVotes, 18)), 0);
        propDiv.querySelector('.prop-proposer').innerHTML = createAddressLink(proposal.proposer);
        propDiv.querySelector('.prop-start-block').textContent = proposal.startBlock.toString();
        propDiv.querySelector('.prop-end-block').textContent = proposal.endBlock.toString();
        propDiv.querySelector('.prop-eta').textContent = proposal.eta.isZero() ? 'Not Queued' : new Date(proposal.eta.toNumber() * 1000).toLocaleString();
        const executionTxHash = executionTxMap.get(proposal.id.toString());
        const execTxEl = propDiv.querySelector('.prop-execution-tx');
        if (executionTxHash) {
            execTxEl.style.display = 'block';
            execTxEl.querySelector('.prop-execution-tx-link').innerHTML = createAddressLink(executionTxHash);
        }
        const fundTxEl = propDiv.querySelector('.prop-funding-tx');
        if (fundingTxHash) {
            fundTxEl.style.display = 'block';
            fundTxEl.querySelector('.prop-funding-tx-link').innerHTML = createAddressLink(fundingTxHash);
        }

        propDiv.querySelector('.prop-description-container').innerHTML = DOMPurify.sanitize(descriptionHtml, DOMPURIFY_CONFIG);
        propDiv.querySelector('.prop-technical-data').innerHTML = DOMPurify.sanitize(onChainTechnicalDetails + technicalDetailsHtml, DOMPURIFY_CONFIG);

        const coreDisclosure = propDiv.querySelector('.proposal-core-disclosure');
        const coreDetails = propDiv.querySelector('.proposal-details');
        if (coreDisclosure && coreDetails) {
            coreDisclosure.addEventListener('toggle', () => {
                coreDetails.style.display = coreDisclosure.open ? 'block' : 'none';
                if (coreDisclosure.open) openProposalsState.add(String(proposal.id));
                else openProposalsState.delete(String(proposal.id));
            });
        }

        if (isActiveList) {
            propDiv.querySelector('.proposal-card-sections').hidden = false;
            propDiv.querySelector('.proposal-governance-donuts').hidden = true;
            propDiv.querySelector('.proposal-governance-metrics-disclosure').hidden = true;
            propDiv.querySelector('.proposal-governance-evidence-disclosure').hidden = true;
            if (proposal.state === PROPOSAL_STATES.ACTIVE) {
                propDiv.querySelector('.proposal-timer-container').style.display = 'flex';
                propDiv.querySelector('.proposal-timer').id = `timer-${proposal.id}`;
            }
            const actionButtonsHtml = getProposalActionsHtml(proposal);
            const actionsContainer = propDiv.querySelector('.proposal-actions-container');
            actionsContainer.innerHTML = DOMPurify.sanitize(actionButtonsHtml, { ADD_ATTR: ['style'] });
        }
        targetElement.appendChild(proposalEl);
    });

    openProposalsState.forEach(id => {
        const proposalEl = targetElement.querySelector(`.proposal[data-proposal-id='${id}']`);
        if (proposalEl) {
            const detailsEl = proposalEl.querySelector('.proposal-details');
            if (detailsEl) {
                detailsEl.style.display = 'block';
                const disclosure = proposalEl.querySelector('.proposal-core-disclosure');
                if (disclosure) disclosure.open = true;
            }
        }
    });

    if (!isActiveList) hydrateProposalGovernanceCards(targetElement);
    if (!isBatchApiAvailable()) showVisibleBatchApiNotices();
}

// --- Transaction & Signature Functions ---
async function requireEthereumMainnet() {
    if (window.CultEthereumNetwork?.requireMainnet) {
        return window.CultEthereumNetwork.requireMainnet({ connected: true });
    }
    try {
        return Number((await provider.getNetwork()).chainId) === 1;
    } catch {
        return false;
    }
}

async function sendTransaction(contract, methodName, args) {
    if (!(await requireEthereumMainnet())) return null;
    try {
        const tx = await contract[methodName](...args);
        showCustomAlert(`Transaction sent... <a href="https://etherscan.io/tx/${tx.hash}" target="_blank">View on Etherscan</a>`);
        return tx; 
    } catch (error) {
        document.getElementById('custom-alert-overlay').style.display = 'none';
        isAlertShowing = false;
        processAlertQueue();
        const reason = error.reason || error.data?.message || error.message || "Transaction rejected.";
        showCustomAlert(`Transaction failed: ${reason}`);
        return null;
    }
}
async function delegateToSelf() { 
    if (!(await requireEthereumMainnet())) return;
    openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
    const tx = await sendTransaction(new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, signer), 'delegate', [userAddress]);
    if (tx) { 
        await tx.wait();
        showCustomAlert('Delegation successful!'); 
        setTimeout(initializeApp, 4000); 
    } 
}
async function stake() {
    if (!(await requireEthereumMainnet())) return;
    openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
    const amountInput = document.getElementById('stake-amount');
    const amount = amountInput.value;
    if (!amount || isNaN(amount) || parseFloat(amount) <= 0) return showCustomAlert('Please enter a valid amount.');
    const cultContract = new ethers.Contract(CULT_TOKEN_ADDRESS, CULT_TOKEN_ABI, signer);
    const amountInWei = ethers.utils.parseUnits(amount, 18);
    const allowance = await cultContract.allowance(userAddress, DCULT_TOKEN_ADDRESS);
    if (allowance.lt(amountInWei)) {
        showCustomAlert("Approval transaction required first.");
        const approveTx = await sendTransaction(cultContract, 'approve', [DCULT_TOKEN_ADDRESS, ethers.constants.MaxUint256]);
        if (!approveTx) return;
        await approveTx.wait();
        showCustomAlert('Approval successful! You can now stake.');
    }
    const stakeTx = await sendTransaction(new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, signer), 'deposit', [0, amountInWei]);
    if (stakeTx) {
        await stakeTx.wait();
        showCustomAlert('Stake successful!');
        amountInput.value = '';
        setTimeout(initializeApp, 4000);
    }
}
async function unstake() {
    if (!(await requireEthereumMainnet())) return;
    openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
    const amountInput = document.getElementById('unstake-amount');
    const amount = amountInput.value;
    if (!amount || isNaN(amount) || parseFloat(amount) <= 0) return showCustomAlert('Please enter a valid amount.');
    const unstakeTx = await sendTransaction(new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, signer), 'withdraw', [0, ethers.utils.parseUnits(amount, 18)]);
    if(unstakeTx) {
        await unstakeTx.wait();
        showCustomAlert('Unstake successful!');
        amountInput.value = '';
        setTimeout(initializeApp, 4000);
    }
}
async function castVote(proposalId, support) { 
    if (!(await requireEthereumMainnet())) return;
    openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
    const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, signer), 'castVote', [proposalId, support]);
    if (tx) {
        await tx.wait();
        showCustomAlert(`Vote for Proposal #${proposalId} successful!`); 
        setTimeout(initialLoad, 4000); 
    } 
}

async function signVote(proposalId, support) {
    try {
        if (!(await requireEthereumMainnet())) return;
        if (!(await ensureBatchApiAvailable())) return;

        if ((await new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, provider).getVotes(userAddress)).isZero()) {
            return showCustomAlert("You must delegate voting power to yourself first.");
        }
        
        const { chainId } = await provider.getNetwork();

        const msgParams = {
            domain: {
                name: "Cult Governor Bravo",
                chainId,
                verifyingContract: GOVERNOR_BRAVO_ADDRESS,
            },
            message: {
                proposalId: proposalId.toString(), 
                support: support,
            },
            primaryType: "Ballot",
            types: {
                EIP712Domain: [
                    { name: "name", type: "string" },
                    { name: "chainId", type: "uint256" },
                    { name: "verifyingContract", type: "address" },
                ],
                Ballot: [
                    { name: "proposalId", type: "uint256" },
                    { name: "support", type: "uint8" },
                ],
            },
        };

        const signature = await provider.send('eth_signTypedData_v4', [userAddress, JSON.stringify(msgParams)]);
        const reqData = { proposalId: Number(proposalId), support, walletAddress: userAddress, signature: { ...ethers.utils.splitSignature(signature), proposalId: Number(proposalId), support } };
        
        if (!(await ensureBatchApiAvailable())) return;
        showCustomAlert("Submitting vote signature...");
        const response = await fetch(`${API_BASE_URL}proposal/signature`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqData) });
        
        document.getElementById('custom-alert-overlay').style.display = 'none';
        isAlertShowing = false;
        processAlertQueue();

        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`API returned status ${response.status}: ${errorText || 'Unknown API Error'}`);
        }
        
        showCustomAlert(`Vote Signature for Proposal #${proposalId} Submitted!`);
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        setTimeout(initialLoad, 4000);

    } catch (error) {
        if (document.getElementById('custom-alert-overlay').style.display === 'flex') {
            document.getElementById('custom-alert-overlay').style.display = 'none';
            isAlertShowing = false;
            processAlertQueue();
        }
        if (isBatchApiTransportError(error)) {
            markBatchApiUnavailable(getBatchApiErrorReason(error));
            showCustomAlert(BATCH_API_UNAVAILABLE_MESSAGE);
            return;
        }
        showCustomAlert("Vote signature failed: " + (error.message || "User denied. Check console for details."));
        console.error("signVote error:", error);
    }
}

async function pushAllVotesForProposal(proposalId) {
    try {
        if (!(await requireEthereumMainnet())) return;
        if (!(await ensureBatchApiAvailable())) return;

        const response = await fetch(`${API_BASE_URL}proposal/signatures/${proposalId}`);
        if (!response.ok) throw new Error("API fetch failed to get signatures.");
        const { data: signatures } = await parseApiJson(response);
        if (!Array.isArray(signatures)) throw new Error("Bad API response");

        if (!signatures || signatures.length === 0) {
            return showCustomAlert("No pending vote signatures to submit.");
        }
        
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        const contractWithSigner = new ethers.Contract(GOVERNOR_BRAVO_2_ADDRESS, GOVERNOR_BRAVO_2_ABI, signer);
        const tx = await sendTransaction(contractWithSigner, 'castVoteBySigs', [signatures]);
        
        if (tx) {
            const proposalDiv = document.querySelector(`.proposal[data-proposal-id='${proposalId}']`);
            if (proposalDiv) {
                const pushBtn = proposalDiv.querySelector('.push-votes-btn');
                if (pushBtn) pushBtn.style.display = 'none';
            }
            await tx.wait();
            showCustomAlert(`Successfully submitted a batch of ${signatures.length} unique signatures! The app will now update.`);
            setTimeout(initialLoad, 4000);
        }

    } catch (e) {
        if (document.getElementById('custom-alert-overlay').style.display === 'flex') {
            document.getElementById('custom-alert-overlay').style.display = 'none';
            isAlertShowing = false;
            processAlertQueue();
        }
        if (isBatchApiTransportError(e)) {
            markBatchApiUnavailable(getBatchApiErrorReason(e));
            showCustomAlert(BATCH_API_UNAVAILABLE_MESSAGE);
            return;
        }
        const reason = e.reason || e.data?.message || e.message;
        if (reason && reason.includes("voter already voted")) {
             showCustomAlert("Transaction failed: The batch contained a signature from a wallet that has already voted on-chain. The API's signature list may be out of sync.");
        } else {
            showCustomAlert("Failed to push votes: " + reason);
        }
        console.error("Push votes error:", e);
    }
}

async function updateVoteCounterForProposal(proposalId) {
    const proposalDiv = document.querySelector(`.proposal[data-proposal-id='${proposalId}']`);
    if (!proposalDiv) return;
    const pushButton = proposalDiv.querySelector('.push-votes-btn');
    const counterEl = proposalDiv.querySelector('.vote-counter');
    if (!pushButton || !counterEl) return;

    if (!isBatchApiAvailable()) {
        pushButton.style.display = 'none';
        counterEl.textContent = "N/A";
        return;
    }

    try {
        const response = await fetch(`${API_BASE_URL}proposal/signatures/${proposalId}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { data: signatures = [] } = await parseApiJson(response);
        if (!Array.isArray(signatures)) throw new Error("Bad API response");
        counterEl.textContent = signatures.length;
        pushButton.style.display = (signatures.length > 0) ? 'inline-block' : 'none';
    } catch(e) {
        counterEl.textContent = "N/A";
        pushButton.style.display = 'none';
        markBatchApiUnavailable(getBatchApiErrorReason(e));
    }
}
async function submitProposal() {
    if (!(await requireEthereumMainnet())) return;
    openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
    const investeeWallet = document.getElementById('p-investeeWallet').value.trim();
    if (!ethers.utils.isAddress(investeeWallet)) return showCustomAlert('A valid Investee Wallet address is mandatory.');
    const proposalData = { projectName: document.getElementById('p-projectName').value.trim(), wallet: investeeWallet, shortDescription: document.getElementById('p-shortDescription').value.trim(), socialChannel: document.getElementById('p-socialChannel').value.trim() || "N/A", links: document.getElementById('p-links').value.trim() || "N/A", manifestoOutlinedFit: document.getElementById('p-manifestoOutlinedFit').value.trim() || "N/A", returnModel: document.getElementById('p-returnModel').value.trim() || "N/A", proposedTimeline: document.getElementById('p-proposedTimeline').value.trim() || "N/A", fundsStoredHeldUtilised: document.getElementById('p-fundsStoredHeldUtilised').value.trim() || "N/A", guardianAddress: userAddress };
    const descriptionString = JSON.stringify(proposalData, null, 2);
    const iface = new ethers.utils.Interface(["function _setInvesteeDetails(address)"]);
    const calldatas = [iface.encodeFunctionData("_setInvesteeDetails", [investeeWallet])];
    const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, signer), 'propose', [[GOVERNOR_BRAVO_ADDRESS], [0], ["_setInvesteeDetails(address)"], calldatas, descriptionString]);
    if (tx) {
        await tx.wait();
        showCustomAlert('Proposal submitted successfully!');
        document.getElementById('proposal-form-fields').querySelectorAll('input, textarea').forEach(el => el.value = '');
        setTimeout(initialLoad, 4000);
    }
}
async function cancelProposal(proposalId) { 
    if (!(await requireEthereumMainnet())) return;
    if (window.confirm(`Cancel proposal #${proposalId}?`)) {
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, signer), 'cancel', [proposalId]);
        if (tx) {
            await tx.wait();
            showCustomAlert('Proposal canceled!');
            setTimeout(initialLoad, 4000);
        }
    }
}
async function queueProposal(proposalId) { 
    if (!(await requireEthereumMainnet())) return;
    if (window.confirm(`Queue proposal #${proposalId}?`)) {
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, signer), 'queue', [proposalId]);
        if (tx) {
            await tx.wait();
            showCustomAlert('Proposal queued!');
            setTimeout(initialLoad, 4000);
        }
    }
}
async function executeProposal(proposalId) { 
    if (!(await requireEthereumMainnet())) return;
    if (window.confirm(`Execute proposal #${proposalId}?`)) {
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_ADDRESS, GOVERNOR_BRAVO_ABI, signer), 'execute', [proposalId]);
        if (tx) {
            await tx.wait();
            showCustomAlert('Proposal executed!');
            setTimeout(initialLoad, 4000);
        }
    }
}
async function claimRewards() { 
    if (!(await requireEthereumMainnet())) return;
    const tx = await sendTransaction(new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, signer), 'claimCULT', [0]);
    if (tx) {
        await tx.wait();
        showCustomAlert('Rewards claimed!');
        setTimeout(initializeApp, 4000);
    }
}

async function signDelegation() {
    try {
        if (!(await requireEthereumMainnet())) return;
        if (!(await ensureBatchApiAvailable())) return;

        const dCultContract = new ethers.Contract(DCULT_TOKEN_ADDRESS, DCULT_ABI, signer);
        const nonce = await dCultContract.nonces(userAddress);
        const { chainId } = await provider.getNetwork();
        const expiry = Math.floor(Date.now() / 1000) + 604800;
        const domain = { name: "dCULT", version: "1", chainId, verifyingContract: DCULT_TOKEN_ADDRESS };
        const types = { Delegation: [{ name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
        const value = { delegatee: userAddress, nonce: nonce.toNumber(), expiry };

        const signature = await signer._signTypedData(domain, types, value);
        const reqData = { walletAddress: userAddress, signature: { ...value, ...ethers.utils.splitSignature(signature) } };
        
        if (!(await ensureBatchApiAvailable())) return;
        showCustomAlert("Submitting signature to community pool...");
        const response = await fetch(`${API_BASE_URL}delegate/signature`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reqData) });
        
        document.getElementById('custom-alert-overlay').style.display = 'none';
        isAlertShowing = false;
        processAlertQueue();

        if (!response.ok) {
            throw new Error((await response.json()).message || "API request failed");
        }
        
        showCustomAlert("Delegate Signature Submitted!");
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        setTimeout(initialLoad, 4000);
    } catch (error) {
        if (document.getElementById('custom-alert-overlay').style.display === 'flex') {
            document.getElementById('custom-alert-overlay').style.display = 'none';
            isAlertShowing = false;
            processAlertQueue();
        }
        if (isBatchApiTransportError(error)) {
            markBatchApiUnavailable(getBatchApiErrorReason(error));
            showCustomAlert(BATCH_API_UNAVAILABLE_MESSAGE);
            return;
        }
        showCustomAlert("Signing failed: " + (error.message || "User denied."));
    }
}
async function pushAllDelegations() {
    try {
        if (!(await requireEthereumMainnet())) return;
        if (!(await ensureBatchApiAvailable())) return;

        const response = await fetch(`${API_BASE_URL}delegate/signatures`);
        if (!response.ok) throw new Error("API fetch failed.");
        const { data: signatures } = await parseApiJson(response);
        if (!Array.isArray(signatures)) throw new Error("Bad API response");
        
        if (!signatures || signatures.length === 0) {
            return showCustomAlert("No pending delegation signatures to submit.");
        }
        
        openProposalsState = new Set([...document.querySelectorAll('.proposal .proposal-details[style*="block"]')].map(d => d.closest('.proposal').dataset.proposalId));
        const tx = await sendTransaction(new ethers.Contract(GOVERNOR_BRAVO_2_ADDRESS, GOVERNOR_BRAVO_2_ABI, signer), 'delegateBySigs', [signatures]);
        if (tx) {
            const pushButton = document.getElementById('push-delegates-btn');
            if (pushButton) pushButton.style.display = 'none';
            await tx.wait();
            showCustomAlert('Delegation batch submitted successfully!');
            setTimeout(initialLoad, 4000);
        }
    } catch(e) {
        if (isBatchApiTransportError(e)) {
            markBatchApiUnavailable(getBatchApiErrorReason(e));
            showCustomAlert(BATCH_API_UNAVAILABLE_MESSAGE);
            return;
        }
        showCustomAlert("Failed to push delegations: " + e.message);
    }
}

// --- Event Listeners ---
function safeAddEventListener(id, event, handler) {
    const element = document.getElementById(id);
    if (element) {
        element.addEventListener(event, handler);
    } else {
        console.warn(`Element with ID '${id}' not found. Cannot add event listener.`);
    }
}

window.addEventListener('DOMContentLoaded', () => {
    fetchAndDisplayRepoUpdate();
    setupWalletProviderListeners();
    
    for (const [code, label] of Object.entries(SUPPORTED_CURRENCIES)) {
        const item = document.createElement('button');
        item.className = 'dropdown-item';
        item.dataset.currency = code;
        item.textContent = label;
        currencyDropdown.appendChild(item);
    }

    safeAddEventListener('custom-alert-close', 'click', () => { 
        document.getElementById('custom-alert-overlay').style.display = 'none';
        isAlertShowing = false;
        processAlertQueue();
    });

    window.addEventListener('keydown', (e) => { 
        if (document.getElementById('custom-alert-overlay').style.display === 'flex' && e.key === 'Enter') { 
            e.preventDefault(); 
            document.getElementById('custom-alert-close').click();
        }
    });
    
    safeAddEventListener('add-tracked-wallet-btn', 'click', handleAddWalletInput);
    safeAddEventListener('track-wallet-input', 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddWalletInput(); } });
    safeAddEventListener('clear-tracked-wallets-btn', 'click', clearAllTrackedWallets);
    safeAddEventListener('tracked-wallets-list', 'click', (e) => { const btn = e.target.closest('.remove-tracked-wallet-btn'); if (btn) removeTrackedWallet(btn.dataset.walletAddress); });

    safeAddEventListener('accept-disclaimer-btn', 'click', () => { 
        localStorage.setItem('disclaimerAccepted', 'true'); 
        document.getElementById('disclaimer-overlay').style.display = 'none'; 
    });

    safeAddEventListener('close-reminder-btn', 'click', () => {
        const banner = document.getElementById('reminder-banner');
        banner.style.display = 'none';
        localStorage.setItem(REMINDER_BANNER_DISMISSED_KEY, Date.now().toString());
    });
    
    safeAddEventListener('close-top50-notice-btn', 'click', () => {
        const noticeContainer = document.getElementById('top50-notice-container');
        if (noticeContainer) {
            noticeContainer.style.display = 'none';
            noticeContainer.classList.remove('is-visible');
        }
        if (noticeTimeout) clearTimeout(noticeTimeout); 
    });

    const disclaimerOverlay = document.getElementById('disclaimer-overlay');
    if (disclaimerOverlay && localStorage.getItem('disclaimerAccepted') !== 'true') {
        disclaimerOverlay.style.display = 'flex';
    } else {
        const reminderBanner = document.getElementById('reminder-banner');
        const dismissedTimestamp = localStorage.getItem(REMINDER_BANNER_DISMISSED_KEY);
        if (reminderBanner && (!dismissedTimestamp || (Date.now() - parseInt(dismissedTimestamp, 10)) > FOURTEEN_DAYS_MS)) {
            reminderBanner.style.display = 'flex';
        }
    }

    safeAddEventListener('connect-wallet-btn', 'click', () => {
        if (!userAddress) {
            connectWallet();
        } else {
            currencyDropdown.classList.remove('show');
            walletDropdown.classList.toggle('show');
        }
    });
    safeAddEventListener('copy-address-btn', 'click', copyUserAddressToClipboard);
    safeAddEventListener('disconnect-btn', 'click', disconnectWallet);
    
    safeAddEventListener('currency-selector-btn', 'click', () => {
        walletDropdown.classList.remove('show');
        currencyDropdown.classList.toggle('show');
    });

    currencyDropdown.addEventListener('click', (e) => {
        const target = e.target.closest('.dropdown-item');
        if (target && target.dataset.currency) {
            handleCurrencyChange(target.dataset.currency);
            currencyDropdown.classList.remove('show');
        }
    });
    
    window.addEventListener('click', (e) => { 
        if (!e.target.closest('.wallet-widget')) {
            walletDropdown.classList.remove('show');
        }
        if (!e.target.closest('.currency-widget')) {
            currencyDropdown.classList.remove('show');
        }
    });

    if (window.CultWalletSession?.read().connected) connectWallet({ requestAccounts: false });

    safeAddEventListener('stake-btn', 'click', stake);
    safeAddEventListener('unstake-btn', 'click', unstake);
    safeAddEventListener('claim-rewards-btn', 'click', claimRewards);
    safeAddEventListener('delegate-btn', 'click', delegateToSelf);
    safeAddEventListener('submit-proposal-btn', 'click', submitProposal);
    safeAddEventListener('load-more-btn', 'click', displayMoreProposals);
    safeAddEventListener('stake-max-btn', 'click', () => { document.getElementById('stake-amount').value = document.getElementById('available-cult').textContent.split(':')[1].trim(); });
    safeAddEventListener('unstake-max-btn', 'click', () => { document.getElementById('unstake-amount').value = document.getElementById('available-dcult').textContent.split(':')[1].trim(); });
    
    ['search-proposals', 'filter-executed', 'filter-defeated', 'filter-hide-cancelled'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            const eventType = el.type === 'checkbox' ? 'change' : 'input';
            el.addEventListener(eventType, () => {
                if (el.id === 'filter-executed' && el.checked) document.getElementById('filter-defeated').checked = false;
                if (el.id === 'filter-defeated' && el.checked) document.getElementById('filter-executed').checked = false;
                displayedPastProposalsCount = INITIAL_PAST_PROPOSAL_COUNT;
                refreshPastProposalView();
            });
        }
    });

    safeAddEventListener('sign-delegation-btn', 'click', signDelegation);
    safeAddEventListener('push-delegates-btn', 'click', pushAllDelegations);
    
    document.body.addEventListener('click', (e) => {
        const copyAction = e.target.closest('.copy-action');
        if (copyAction && copyAction.dataset.copyAddress) {
            copyTextToClipboard(copyAction.dataset.copyAddress);
            return;
        }

        const batchNoticeClose = e.target.closest('.batch-api-close-btn');
        if (batchNoticeClose) {
            hideBatchApiNotice(batchNoticeClose.closest('.batch-api-notice'));
            return;
        }

        const proposalDiv = e.target.closest('.proposal');
        if (!proposalDiv) return;
        const proposalId = proposalDiv.dataset.proposalId;
        const button = e.target.closest('button');
        if (!button || !proposalId) return;
        
        if (button.classList.contains('vote-for-btn')) castVote(proposalId, 1);
        else if (button.classList.contains('vote-against-btn')) castVote(proposalId, 0);
        else if (button.classList.contains('vote-for-sig-btn')) signVote(proposalId, 1);
        else if (button.classList.contains('vote-against-sig-btn')) signVote(proposalId, 0);
        else if (button.classList.contains('execute-btn')) executeProposal(proposalId);
        else if (button.classList.contains('cancel-btn')) cancelProposal(proposalId);
        else if (button.classList.contains('queue-btn')) queueProposal(proposalId);
        else if (button.classList.contains('push-votes-btn')) pushAllVotesForProposal(proposalId);
        else if (button.classList.contains('view-details-btn')) { 
            const detailsEl = proposalDiv.querySelector('.proposal-details');
            if (detailsEl) {
                const isHidden = detailsEl.style.display === 'none' || detailsEl.style.display === '';
                detailsEl.style.display = isHidden ? 'block' : 'none';
                button.innerHTML = isHidden ? 'Hide Details ▲' : 'Show Details ▼';
            }
        }
    });
});

window.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    const themeToggleBtn = document.getElementById('theme-toggle');
    const shuffleBtn = document.getElementById('shuffle-theme-btn');
    const THEME_STORAGE_KEY = 'cultDaoThemeSettings'; 

    let isPublishTheme = false; 

    function applyTheme(themeName) {
        if (themeName === 'publish') {
            root.style.setProperty('--background-image', 'radial-gradient(circle, #ff5252, black)');
            root.style.setProperty('--btn-bg', '#333333');
            root.style.setProperty('--wallet-dropdown-bg', '#050505');
            root.style.setProperty('--ui-section-blur', 'blur(0px)');
            root.style.setProperty('--theme-name', 'publish');
        } else { 
            root.style.setProperty('--background-image', 'radial-gradient(circle, #222222, black)');
            root.style.setProperty('--btn-bg', '#ff5252');
            root.style.setProperty('--wallet-dropdown-bg', '#ff5252');
            root.style.setProperty('--ui-section-blur', 'blur(0px)');
            root.style.setProperty('--theme-name', 'default');
        }
    }


    themeToggleBtn.addEventListener('click', () => {
        isPublishTheme = !isPublishTheme;
        const newThemeName = isPublishTheme ? 'publish' : 'default';
        applyTheme(newThemeName);

        const themeToSave = { type: 'standard', name: newThemeName };
        localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(themeToSave));
    });

    shuffleBtn.addEventListener('click', () => {
        const letters = '0123456789ABCDEF';
        const getRandomColor = () => {
            let color = '#';
            for (let i = 0; i < 6; i++) {
                color += letters[Math.floor(Math.random() * 16)];
            }
            return color;
        };

        const color1 = getRandomColor();
        const color2 = getRandomColor();
        const btnColor = getRandomColor();
        const surfaceColor = 'var(--color-details)';
        
        root.style.setProperty('--background-image', `radial-gradient(circle, ${color1}, ${color2})`);
        root.style.setProperty('--btn-bg', btnColor);
        root.style.setProperty('--wallet-dropdown-bg', surfaceColor);
        root.style.setProperty('--ui-section-blur', 'blur(0px)');

        const themeToSave = { type: 'random', colors: { color1, color2, btnColor } };
        localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(themeToSave));
    });

    function loadAndApplySavedTheme() {
        const savedThemeJSON = localStorage.getItem(THEME_STORAGE_KEY);

        if (savedThemeJSON) {
            const savedTheme = JSON.parse(savedThemeJSON);

            if (savedTheme.type === 'standard') {
                applyTheme(savedTheme.name);
                isPublishTheme = (savedTheme.name === 'publish'); 
            } else if (savedTheme.type === 'random') {
                const { color1, color2, btnColor } = savedTheme.colors;
                root.style.setProperty('--background-image', `radial-gradient(circle, ${color1}, ${color2})`);
                root.style.setProperty('--btn-bg', btnColor);
                root.style.setProperty('--wallet-dropdown-bg', 'var(--color-details)');
                root.style.setProperty('--ui-section-blur', 'blur(0px)');
            }

        } else {
            applyTheme('default');
            isPublishTheme = false;
        }
    }

    loadAndApplySavedTheme(); 
});
document.addEventListener("DOMContentLoaded", () => {
  const banner = document.getElementById("reminder-banner");

  if (banner) {
    setTimeout(() => {
      banner.style.transition = "opacity 3.5s ease";
      banner.style.opacity = "0";

      setTimeout(() => {
        banner.style.display = "none";
      }, 5000);
    }, 120000); // 
  }
});
