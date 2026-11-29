import {
  CONFIG,
  DCULT_GOVERNANCE_ABI,
  ERC20_ABI,
  MULTICALL3_ABI,
  POSITION_MANAGER_ABI,
  SABLIER_LOCKUP_ABI,
  UNCX_VESTING_ABI,
  UNISWAP_V2_PAIR_ABI,
  UNISWAP_V3_FACTORY_ABI,
  UNISWAP_V3_POOL_ABI
} from "./config.js?v=20261129-space-provenance";
import {
  UNICRYPT_ACTIVE_ALLOCATION_FALLBACKS,
  UNICRYPT_ACTIVE_FALLBACK_BLOCK,
  UNICRYPT_WALLETS
} from "./unicrypt-wallets.js?v=20261129-space-provenance";
import { createJsonClient } from "./request-client.js?v=20261129-space-provenance";
import { loadMigrationOutflow } from "./migration-flow-service.js?v=20261129-space-provenance";

const { ethers } = window;
const UNICRYPT_SET = new Set(UNICRYPT_WALLETS.map((address) => address.toLowerCase()));
const UNCLAIMABLE_UNCX_OWNER_SET = new Set(
  CONFIG.protocol.uncxUnclaimableLocks.map((lock) => lock.owner.toLowerCase())
);
const ZERO = ethers.BigNumber.from(0);
const ZERO_ADDRESS = ethers.constants.AddressZero.toLowerCase();
const MAX_UINT128 = ethers.BigNumber.from(2).pow(128).sub(1);
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;
const TICK_CONSTANTS = [
  0xfffcb933bd6fad37aa2d162d1a594001n,
  0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n,
  0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c790a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n,
  0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n,
  0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n
];

const KNOWN_IDENTITIES = new Map([
  [CONFIG.protocol.treasury.toLowerCase(), { label: "Treasury", role: "treasury" }],
  [CONFIG.protocol.burns[0].toLowerCase(), { label: "Burn Wallet 01", role: "burn" }],
  [CONFIG.protocol.burns[1].toLowerCase(), { label: "Burn Wallet 02", role: "burn" }],
  [CONFIG.protocol.cultWethPair.toLowerCase(), { label: "CULT / WETH", role: "pool" }],
  [CONFIG.protocol.uncxVesting.toLowerCase(), { label: "UNCX Vesting Contract", role: "unicrypt-vesting", isContract: true }],
  ...CONFIG.lmWallets.map((wallet, index) => [wallet.address.toLowerCase(), { label: wallet.label, role: `lm-${index + 1}` }]),
  ...CONFIG.v3.wallets.map((wallet) => [wallet.address.toLowerCase(), { label: wallet.label }])
]);

function withTimeout(promise, milliseconds, label = "Request") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds); })
  ]).finally(() => clearTimeout(timer));
}

let requestProgress;
const requestJson = createJsonClient({
  intervalMs: CONFIG.loading.explorerRequestIntervalMs,
  attempts: CONFIG.loading.retryCount,
  timeoutMs: CONFIG.loading.requestTimeoutMs,
  maxCooldownWaitMs: 30000,
  skipQueuedCooldown: true
});

function fetchJson(url, options = {}) {
  return requestJson(url, {
    ...options,
    onRetry: ({ origin, status, delayMs, deferred }) => requestProgress?.(deferred
      ? `${new URL(origin).hostname}: temporary pause. Continuing with available balances.`
      : `${new URL(origin).hostname}: ${status || "network/browser access error"}. Retrying in ${Math.ceil(delayMs / 1000)}s.`)
  });
}

let providerPromise;
const portfolioProviderPromises = new Map();

export async function getReadProvider() {
  if (providerPromise) return providerPromise;
  providerPromise = (async () => {
    let lastError;
    for (const url of CONFIG.network.rpc) {
      try {
        const provider = new ethers.providers.StaticJsonRpcProvider(
          { url, timeout: 6500, throttleLimit: 1 },
          { chainId: 1, name: "homestead" }
        );
        await withTimeout(provider.getBlockNumber(), 6500, "Ethereum RPC");
        return provider;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("No Ethereum RPC available");
  })().catch((error) => {
    providerPromise = null;
    throw error;
  });
  return providerPromise;
}

async function getPortfolioProvider(networkKey) {
  if (networkKey === "ethereum") return getReadProvider();
  if (portfolioProviderPromises.has(networkKey)) return portfolioProviderPromises.get(networkKey);
  const network = CONFIG.portfolio.networks[networkKey];
  if (!network) throw new Error(`Unknown portfolio network ${networkKey}`);
  const promise = (async () => {
    let lastError;
    for (const url of network.rpc) {
      try {
      const provider = new ethers.providers.StaticJsonRpcProvider(
        { url, timeout: 6500, throttleLimit: 1 },
        { chainId: network.chainId, name: network.key }
      );
        await withTimeout(provider.getBlockNumber(), 6500, `${network.name} RPC`);
        return provider;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error(`No ${network.name} RPC available`);
  })().catch((error) => {
    portfolioProviderPromises.delete(networkKey);
    throw error;
  });
  portfolioProviderPromises.set(networkKey, promise);
  return promise;
}

function rawAddress(entry) {
  const candidate = entry?.address ?? entry?.address_hash ?? entry?.holder_address_hash;
  if (typeof candidate === "string") return candidate;
  return candidate?.hash || candidate?.address_hash || "";
}

function holderLabel(entry, address) {
  const source = entry?.address ?? entry?.address_hash ?? entry?.holder_address_hash ?? {};
  const identity = KNOWN_IDENTITIES.get(address.toLowerCase());
  return identity?.label || source.ens_domain_name || source.name || source.metadata?.name || shortAddress(address);
}

function normalizeRaw(raw, decimals = 18) {
  try {
    const amount = Number(ethers.utils.formatUnits(String(raw || "0"), decimals));
    return Number.isFinite(amount) ? amount : 0;
  } catch {
    return 0;
  }
}

function fallbackUnclaimableState(decimals = 18, reason = "Ethereum RPC unavailable") {
  const blockTag = CONFIG.protocol.uncxUnclaimableLastVerifiedBlock;
  const unclaimableLocks = CONFIG.protocol.uncxUnclaimableLocks.map((configured) => {
    const raw = String(configured.fallbackRaw);
    return {
      lockId: configured.lockId,
      token: ethers.utils.getAddress(CONFIG.tokens.cult.address),
      owner: ethers.utils.getAddress(configured.owner),
      ownerAddress: ethers.utils.getAddress(configured.owner),
      custodyAddress: ethers.utils.getAddress(CONFIG.protocol.uncxVesting),
      label: configured.label,
      reason: configured.reason,
      tokensDepositedRaw: raw,
      tokensWithdrawnRaw: "0",
      remainingRaw: raw,
      withdrawableRaw: raw,
      unclaimableRaw: raw,
      unclaimableSupply: normalizeRaw(raw, decimals),
      verified: false,
      verificationStatus: "fallback",
      blockTag
    };
  });
  const unclaimableRaw = unclaimableLocks
    .reduce((sum, lock) => sum.add(lock.unclaimableRaw), ZERO)
    .toString();
  return {
    vestingContract: ethers.utils.getAddress(CONFIG.protocol.uncxVesting),
    vestingBalanceRaw: null,
    vestingBalance: null,
    unclaimableLocks,
    unclaimableRaw,
    unclaimableSupply: normalizeRaw(unclaimableRaw, decimals),
    verified: false,
    verificationStatus: "fallback",
    verification: {
      status: "fallback",
      verified: false,
      blockTag,
      lastVerifiedBlock: CONFIG.protocol.uncxUnclaimableLastVerifiedBlock,
      lockCount: unclaimableLocks.length,
      vestingBalanceVerified: false,
      reason
    },
    warning: `UNCX unclaimable locks: ${reason}; using the verified block ${blockTag} fallback.`
  };
}

function normalizedUnicryptAllocation(row, decimals = 18) {
  const remainingRaw = String(row.remainingRaw || "0");
  const withdrawableRaw = String(row.withdrawableRaw || "0");
  return {
    owner: ethers.utils.getAddress(row.owner),
    lockCount: Number(row.lockCount || 0),
    remainingRaw,
    remaining: normalizeRaw(remainingRaw, decimals),
    withdrawableRaw,
    withdrawable: normalizeRaw(withdrawableRaw, decimals),
    endEmission: Number(row.endEmission || 0)
  };
}

function fallbackUnicryptAllocationState(decimals = 18, reason = "Ethereum RPC unavailable") {
  return {
    allocations: UNICRYPT_ACTIVE_ALLOCATION_FALLBACKS.map((row) => normalizedUnicryptAllocation(row, decimals)),
    blockTag: UNICRYPT_ACTIVE_FALLBACK_BLOCK,
    verified: false,
    source: "CULT Hub verified fallback",
    warning: `UNCX allocation state: ${reason}; using the verified block ${UNICRYPT_ACTIVE_FALLBACK_BLOCK} fallback.`
  };
}

async function readUnicryptAllocationState(provider, blockTag, decimals = 18) {
  if (!provider || !Number.isInteger(blockTag)) return fallbackUnicryptAllocationState(decimals);
  try {
    const vesting = new ethers.Contract(CONFIG.protocol.uncxVesting, UNCX_VESTING_ABI, provider);
    const vestingInterface = new ethers.utils.Interface(UNCX_VESTING_ABI);
    const multicall = new ethers.Contract(CONFIG.protocol.multicall3, MULTICALL3_ABI, provider);
    const lengthValue = await withTimeout(
      vesting.getTokenLocksLength(CONFIG.tokens.cult.address, { blockTag }),
      Math.max(CONFIG.loading.requestTimeoutMs, 15000),
      "UNCX lock count"
    );
    const lockCount = Number(lengthValue.toString());
    if (!Number.isInteger(lockCount) || lockCount < 1 || lockCount > 512) {
      throw new Error(`unexpected CULT lock count ${lockCount}`);
    }

    const idCalls = Array.from({ length: lockCount }, (_, index) => ({
      target: CONFIG.protocol.uncxVesting,
      callData: vestingInterface.encodeFunctionData("getTokenLockIDAtIndex", [CONFIG.tokens.cult.address, index])
    }));
    const idResults = await withTimeout(
      multicall.callStatic.tryAggregate(false, idCalls, { blockTag }),
      Math.max(CONFIG.loading.requestTimeoutMs, 20000),
      "UNCX lock identifiers"
    );
    const lockIds = idResults.map((result) => {
      const success = Boolean(result?.success ?? result?.[0]);
      const returnData = result?.returnData ?? result?.[1];
      if (!success || !returnData || returnData === "0x") return null;
      return vestingInterface.decodeFunctionResult("getTokenLockIDAtIndex", returnData)[0];
    });
    if (lockIds.some((lockId) => !lockId)) throw new Error("incomplete UNCX lock identifier batch");

    const lockCalls = lockIds.flatMap((lockId) => ([
      {
        target: CONFIG.protocol.uncxVesting,
        callData: vestingInterface.encodeFunctionData("getLock", [lockId])
      },
      {
        target: CONFIG.protocol.uncxVesting,
        callData: vestingInterface.encodeFunctionData("getWithdrawableTokens", [lockId])
      }
    ]));
    const lockResults = await withTimeout(
      multicall.callStatic.tryAggregate(false, lockCalls, { blockTag }),
      Math.max(CONFIG.loading.requestTimeoutMs, 25000),
      "UNCX lock state"
    );
    const byOwner = new Map();
    lockIds.forEach((lockId, index) => {
      const lockResult = lockResults[index * 2];
      const withdrawableResult = lockResults[index * 2 + 1];
      const lockSuccess = Boolean(lockResult?.success ?? lockResult?.[0]);
      const withdrawableSuccess = Boolean(withdrawableResult?.success ?? withdrawableResult?.[0]);
      if (!lockSuccess || !withdrawableSuccess) throw new Error("incomplete UNCX lock state batch");
      const lockData = vestingInterface.decodeFunctionResult("getLock", lockResult.returnData ?? lockResult[1]);
      const withdrawable = vestingInterface.decodeFunctionResult(
        "getWithdrawableTokens",
        withdrawableResult.returnData ?? withdrawableResult[1]
      )[0];
      const token = String(lockData.token ?? lockData[1]).toLowerCase();
      if (token !== CONFIG.tokens.cult.address.toLowerCase()) return;
      const deposited = ethers.BigNumber.from(lockData.tokensDeposited ?? lockData[2]);
      const withdrawn = ethers.BigNumber.from(lockData.tokensWithdrawn ?? lockData[3]);
      const remaining = deposited.sub(withdrawn);
      if (!remaining.gt(0)) return;
      const owner = ethers.utils.getAddress(lockData.owner ?? lockData[8]);
      const ownerKey = owner.toLowerCase();
      const current = byOwner.get(ownerKey) || {
        owner,
        lockCount: 0,
        remainingRaw: ZERO,
        withdrawableRaw: ZERO,
        endEmission: 0
      };
      current.lockCount += 1;
      current.remainingRaw = current.remainingRaw.add(remaining);
      current.withdrawableRaw = current.withdrawableRaw.add(withdrawable);
      current.endEmission = Math.max(current.endEmission, Number((lockData.endEmission ?? lockData[7]).toString()));
      byOwner.set(ownerKey, current);
    });

    return {
      allocations: [...byOwner.values()].map((row) => normalizedUnicryptAllocation({
        ...row,
        remainingRaw: row.remainingRaw.toString(),
        withdrawableRaw: row.withdrawableRaw.toString()
      }, decimals)),
      blockTag,
      verified: true,
      source: "Ethereum · UNCX live lock state",
      warning: null
    };
  } catch (error) {
    return fallbackUnicryptAllocationState(decimals, error?.message || "live verification failed");
  }
}

async function readUnclaimableState(provider, blockTag, decimals = 18) {
  if (!provider || !Number.isInteger(blockTag)) return fallbackUnclaimableState(decimals);
  try {
    const vesting = new ethers.Contract(CONFIG.protocol.uncxVesting, UNCX_VESTING_ABI, provider);
    const cult = new ethers.Contract(CONFIG.tokens.cult.address, ERC20_ABI, provider);
    const reads = CONFIG.protocol.uncxUnclaimableLocks.map(async (configured) => {
      const [lock, withdrawable] = await Promise.all([
        vesting.getLock(configured.lockId, { blockTag }),
        vesting.getWithdrawableTokens(configured.lockId, { blockTag })
      ]);
      const returnedLockId = ethers.BigNumber.from(lock.returnedLockId ?? lock[0]);
      const token = ethers.utils.getAddress(lock.token ?? lock[1]);
      const deposited = ethers.BigNumber.from(lock.tokensDeposited ?? lock[2]);
      const withdrawn = ethers.BigNumber.from(lock.tokensWithdrawn ?? lock[3]);
      const owner = ethers.utils.getAddress(lock.owner ?? lock[8]);
      const withdrawableRaw = ethers.BigNumber.from(withdrawable);
      if (!returnedLockId.eq(configured.lockId)) throw new Error(`lock ${configured.lockId} returned id ${returnedLockId.toString()}`);
      if (token.toLowerCase() !== CONFIG.tokens.cult.address.toLowerCase()) throw new Error(`lock ${configured.lockId} returned another token`);
      if (owner.toLowerCase() !== configured.owner.toLowerCase()) throw new Error(`lock ${configured.lockId} returned another owner`);
      if (withdrawn.gt(deposited)) throw new Error(`lock ${configured.lockId} has withdrawn more than deposited`);
      const remaining = deposited.sub(withdrawn);
      if (withdrawableRaw.gt(remaining)) throw new Error(`lock ${configured.lockId} reports excess withdrawable tokens`);
      const raw = remaining.toString();
      return {
        lockId: configured.lockId,
        token,
        owner,
        ownerAddress: owner,
        custodyAddress: ethers.utils.getAddress(CONFIG.protocol.uncxVesting),
        label: configured.label,
        reason: configured.reason,
        tokensDepositedRaw: deposited.toString(),
        tokensWithdrawnRaw: withdrawn.toString(),
        remainingRaw: raw,
        withdrawableRaw: withdrawableRaw.toString(),
        unclaimableRaw: raw,
        unclaimableSupply: normalizeRaw(raw, decimals),
        verified: true,
        verificationStatus: "verified",
        blockTag
      };
    });
    const [unclaimableLocks, vestingBalance] = await withTimeout(
      Promise.all([
        Promise.all(reads),
        cult.balanceOf(CONFIG.protocol.uncxVesting, { blockTag })
      ]),
      CONFIG.loading.requestTimeoutMs,
      "UNCX vesting verification"
    );
    const unclaimable = unclaimableLocks.reduce((sum, lock) => sum.add(lock.unclaimableRaw), ZERO);
    if (vestingBalance.lt(unclaimable)) throw new Error("vesting CULT balance is below the unclaimable lock total");
    return {
      vestingContract: ethers.utils.getAddress(CONFIG.protocol.uncxVesting),
      vestingBalanceRaw: vestingBalance.toString(),
      vestingBalance: normalizeRaw(vestingBalance.toString(), decimals),
      unclaimableLocks,
      unclaimableRaw: unclaimable.toString(),
      unclaimableSupply: normalizeRaw(unclaimable.toString(), decimals),
      verified: true,
      verificationStatus: "verified",
      verification: {
        status: "verified",
        verified: true,
        blockTag,
        lastVerifiedBlock: CONFIG.protocol.uncxUnclaimableLastVerifiedBlock,
        lockCount: unclaimableLocks.length,
        vestingBalanceVerified: true
      },
      warning: null
    };
  } catch (error) {
    return fallbackUnclaimableState(decimals, error?.message || "live verification failed");
  }
}

function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function tokenHolderCount(info) {
  return Number(info?.holders_count ?? info?.holders ?? info?.holder_count ?? 0) || 0;
}

function positiveRawBalance(raw) {
  try {
    return ethers.BigNumber.from(String(raw || "0")).gt(0);
  } catch {
    return false;
  }
}

function compareHolderBalance(a, b) {
  try {
    const first = ethers.BigNumber.from(a.balanceRaw);
    const second = ethers.BigNumber.from(b.balanceRaw);
    if (first.eq(second)) return a.address.localeCompare(b.address);
    return first.gt(second) ? -1 : 1;
  } catch {
    return b.amount - a.amount;
  }
}

function normalizeHolderEntry(entry, token) {
  const address = rawAddress(entry);
  if (!ethers.utils.isAddress(address)) return null;
  const balanceRaw = String(entry?.value ?? entry?.balance ?? entry?.balance_value ?? "0");
  if (!positiveRawBalance(balanceRaw)) return null;
  const normalized = ethers.utils.getAddress(address);
  return {
    address: normalized,
    balanceRaw,
    amount: normalizeRaw(balanceRaw, token.decimals),
    label: holderLabel(entry, normalized),
    isContract: Boolean((entry.address ?? entry.address_hash)?.is_contract),
    verified: false
  };
}

function uniqueSortedHolders(items) {
  const unique = new Map();
  items.forEach((item) => {
    if (item && positiveRawBalance(item.balanceRaw)) unique.set(item.address.toLowerCase(), item);
  });
  return [...unique.values()].sort(compareHolderBalance);
}

async function fetchTokenInfo(token, { provider, blockTag } = {}) {
  const chainInfo = async () => {
    if (!provider) throw new Error("Ethereum RPC unavailable");
    const contract = new ethers.Contract(token.address, ERC20_ABI, provider);
    const [supply, decimals] = await withTimeout(Promise.all([
      contract.totalSupply({ blockTag }), contract.decimals({ blockTag })
    ]), CONFIG.loading.requestTimeoutMs, `${token.symbol} token supply`);
    return { totalSupplyRaw: supply.toString(), decimals: Number(decimals), supplyVerified: true };
  };
  const [indexed, chain] = await Promise.allSettled([
    fetchJson(`${CONFIG.network.blockscout}/api/v2/tokens/${token.address}`), chainInfo()
  ]);
  if (indexed.status === "rejected" && chain.status === "rejected") throw indexed.reason;
  const info = indexed.status === "fulfilled" ? indexed.value : {};
  return {
    ...token,
    decimals: Number(info.decimals ?? 18),
    totalSupplyRaw: String(info.total_supply ?? "0"),
    holderCount: tokenHolderCount(info),
    indexedUsd: Number(info.exchange_rate || 0),
    icon: info.icon_url || null,
    ...(chain.status === "fulfilled" ? chain.value : {}),
    metadataWarning: indexed.status === "rejected" ? `${token.symbol} holder index unavailable: ${indexed.reason.message}` : null
  };
}

async function fetchLegacyHolderCandidates(token, onProgress) {
  const pageSize = CONFIG.loading.legacyHolderPageSize;
  const expected = Math.max(0, token.holderCount || 0);
  const plannedPages = Math.max(1, Math.ceil(expected / pageSize));
  const items = [];
  const seenAddresses = new Set();
  let page = 1;
  let lastPageSize = pageSize;

  try {
    while (page <= plannedPages || lastPageSize === pageSize) {
      const params = new URLSearchParams({
        module: "token",
        action: "getTokenHolders",
        contractaddress: token.address,
        page: String(page),
        offset: String(pageSize)
      });
      const payload = await fetchJson(`${CONFIG.network.blockscout}/api?${params.toString()}`, {
        timeout: CONFIG.loading.holderRequestTimeoutMs
      });
      if (!Array.isArray(payload?.result) || String(payload.status) !== "1") {
        throw new Error(String(payload?.message || payload?.result || "Legacy holder API unavailable"));
      }
      const rows = payload.result;
      const beforePage = seenAddresses.size;
      rows.forEach((entry) => {
        const item = normalizeHolderEntry(entry, token);
        const key = item?.address.toLowerCase();
        if (item && !seenAddresses.has(key)) {
          seenAddresses.add(key);
          items.push(item);
        }
      });
      lastPageSize = rows.length;
      if (rows.length && seenAddresses.size === beforePage) {
        throw new Error("Legacy API repeated a holder page without new addresses");
      }
      onProgress?.({ token: token.symbol, source: "Blockscout Legacy", page, loaded: seenAddresses.size, total: expected });
      page += 1;
      if (!rows.length || (page > plannedPages && lastPageSize < pageSize)) break;
    }

    const rows = uniqueSortedHolders(items);
    if (expected > 0 && rows.length < expected) {
      throw new Error(`Legacy API returned ${rows.length} of ${expected} indexed holders`);
    }
    return {
      rows,
      source: "Blockscout Legacy API",
      sourceId: "blockscout-legacy",
      complete: (expected > 0 ? rows.length >= expected : lastPageSize < pageSize)
        && (rows.length > 0 || !positiveRawBalance(token.totalSupplyRaw)),
      expected,
      pages: page - 1,
      fallbackReason: rows.length === 0 && positiveRawBalance(token.totalSupplyRaw)
        ? "Holder index contains no balances for a positive supply" : null
    };
  } catch (error) {
    error.partialHolderFetch = { rows: uniqueSortedHolders(items), pages: page - 1 };
    throw error;
  }
}

async function fetchV2HolderCandidates(token, onProgress, fallbackReason = null) {
  const items = [];
  const seenAddresses = new Set();
  const seenCursors = new Set();
  const expected = Math.max(0, token.holderCount || 0);
  let nextPage = null;
  let page = 0;

  try {
    do {
      const params = new URLSearchParams();
      if (nextPage) {
        Object.entries(nextPage).forEach(([key, value]) => {
          if (value !== null && value !== undefined) params.set(key, String(value));
        });
      }
      const cursor = params.toString();
      if (page > 0 && seenCursors.has(cursor)) throw new Error("Blockscout V2 repeated the same holder cursor");
      seenCursors.add(cursor);
      const suffix = cursor ? `?${cursor}` : "";
      const payload = await fetchJson(`${CONFIG.network.blockscout}/api/v2/tokens/${token.address}/holders${suffix}`, {
        timeout: CONFIG.loading.holderRequestTimeoutMs
      });
      if (!Array.isArray(payload?.items)) throw new Error("Blockscout V2 returned no holder list");
      payload.items.forEach((entry) => {
        const item = normalizeHolderEntry(entry, token);
        const key = item?.address.toLowerCase();
        if (item && !seenAddresses.has(key)) {
          seenAddresses.add(key);
          items.push(item);
        }
      });
      page += 1;
      onProgress?.({ token: token.symbol, source: "Blockscout V2", page, loaded: seenAddresses.size, total: expected });
      const cursorValues = payload.next_page_params;
      nextPage = cursorValues && Object.keys(cursorValues).length ? cursorValues : null;
    } while (nextPage);

    const rows = uniqueSortedHolders(items);
    return {
      rows,
      source: "Blockscout V2 API",
      sourceId: "blockscout-v2",
      complete: (expected > 0 ? rows.length >= expected : true)
        && (rows.length > 0 || !positiveRawBalance(token.totalSupplyRaw)),
      expected,
      pages: page,
      fallbackReason: rows.length === 0 && positiveRawBalance(token.totalSupplyRaw)
        ? "Holder index contains no balances for a positive supply"
        : expected > rows.length
        ? `Blockscout V2 returned ${rows.length} of ${expected} indexed holders`
        : fallbackReason
    };
  } catch (error) {
    error.partialHolderFetch = { rows: uniqueSortedHolders(items), pages: page };
    throw error;
  }
}

async function fetchHolderCandidates(token, onProgress) {
  try {
    return await fetchLegacyHolderCandidates(token, onProgress);
  } catch (error) {
    console.warn(`${token.symbol} legacy holder API unavailable; using complete V2 pagination`, error);
    onProgress?.({ token: token.symbol, source: "Blockscout V2 fallback", page: 0, loaded: 0, total: token.holderCount || 0 });
    try {
      const result = await fetchV2HolderCandidates(token, onProgress, error.message);
      if (!result.complete && error.partialHolderFetch?.rows.length) {
        return {
          ...result,
          rows: uniqueSortedHolders([...error.partialHolderFetch.rows, ...result.rows]),
          source: "Blockscout partial index",
          sourceId: "blockscout-partial",
          pages: error.partialHolderFetch.pages + result.pages
        };
      }
      return result;
    } catch (v2Error) {
      const rows = uniqueSortedHolders([
        ...(error.partialHolderFetch?.rows || []),
        ...(v2Error.partialHolderFetch?.rows || [])
      ]);
      if (!rows.length) throw v2Error;
      return {
        rows,
        source: "Blockscout partial index",
        sourceId: "blockscout-partial",
        complete: false,
        expected: token.holderCount || 0,
        pages: (error.partialHolderFetch?.pages || 0) + (v2Error.partialHolderFetch?.pages || 0),
        fallbackReason: `${error.message}; ${v2Error.message}`
      };
    }
  }
}

async function readBalancesMulticall(provider, tokenAddress, addresses, blockTag) {
  if (!addresses.length) return new Map();
  const tokenInterface = new ethers.utils.Interface(ERC20_ABI);
  const multicall = new ethers.Contract(CONFIG.protocol.multicall3, MULTICALL3_ABI, provider);
  const balances = new Map();
  for (let start = 0; start < addresses.length; start += CONFIG.loading.onChainChunkSize) {
    const chunk = addresses.slice(start, start + CONFIG.loading.onChainChunkSize);
    const calls = chunk.map((address) => ({
      target: tokenAddress,
      callData: tokenInterface.encodeFunctionData("balanceOf", [address])
    }));
    const rows = await withTimeout(
      multicall.callStatic.tryAggregate(false, calls, { blockTag }),
      CONFIG.loading.requestTimeoutMs,
      "Multicall holder verification"
    );
    rows.forEach((row, index) => {
      const success = row.success ?? row[0];
      const returnData = row.returnData ?? row[1];
      if (!success || returnData === "0x") return;
      try {
        const decoded = tokenInterface.decodeFunctionResult("balanceOf", returnData)[0];
        balances.set(chunk[index].toLowerCase(), decoded);
      } catch { /* malformed calls are ignored */ }
    });
  }
  return balances;
}

async function verifyHolders(provider, token, candidates, blockTag) {
  const sampleSize = Math.min(CONFIG.loading.onChainHolderSampleSize, candidates.length);
  if (!provider || !sampleSize) {
    return { rows: candidates.filter((item) => item.amount > 0), sampled: 0, verified: 0, zeroRemoved: 0 };
  }
  try {
    const sample = candidates.slice(0, sampleSize);
    const live = await readBalancesMulticall(provider, token.address, sample.map((item) => item.address), blockTag);
    let verified = 0;
    let zeroRemoved = 0;
    const rows = candidates.map((item, index) => {
      if (index >= sampleSize) return item;
      const balance = live.get(item.address.toLowerCase());
      if (!balance) return item;
      const raw = balance.toString();
      verified += 1;
      if (balance.isZero()) zeroRemoved += 1;
      return { ...item, balanceRaw: raw, amount: normalizeRaw(raw, token.decimals), verified: true };
    }).filter((item) => item.amount > 0);
    return { rows, sampled: sampleSize, verified, zeroRemoved };
  } catch (error) {
    console.warn(`${token.symbol} holder verification unavailable`, error);
    return { rows: candidates.filter((item) => item.amount > 0), sampled: sampleSize, verified: 0, zeroRemoved: 0 };
  }
}

function emptyGovernanceState(blockTag = null, reason = null) {
  return {
    blockTag: Number.isInteger(blockTag) ? blockTag : null,
    source: "Ethereum",
    available: false,
    complete: false,
    wallets: [],
    counts: { guardians: 0, eligible: 0, ready: 0 },
    reason
  };
}

async function readGovernanceState(provider, dcultRows, blockTag, onProgress) {
  if (!provider || !Number.isInteger(blockTag)) {
    return emptyGovernanceState(blockTag, "Ethereum RPC unavailable");
  }

  const addresses = [...new Map((dcultRows || [])
    .filter((row) => positiveRawBalance(row?.balanceRaw))
    .map((row) => [row.address.toLowerCase(), ethers.utils.getAddress(row.address)])).values()];
  if (!addresses.length) return emptyGovernanceState(blockTag, "No dCULT holders were loaded");

  const governanceInterface = new ethers.utils.Interface(DCULT_GOVERNANCE_ABI);
  const multicall = new ethers.Contract(CONFIG.protocol.multicall3, MULTICALL3_ABI, provider);
  const states = new Map();
  let successfulReads = 0;

  for (let start = 0; start < addresses.length; start += CONFIG.loading.onChainChunkSize) {
    const chunk = addresses.slice(start, start + CONFIG.loading.onChainChunkSize);
    const calls = chunk.flatMap((address) => ([
      {
        target: CONFIG.tokens.dcult.address,
        callData: governanceInterface.encodeFunctionData("delegates", [address])
      },
      {
        target: CONFIG.tokens.dcult.address,
        callData: governanceInterface.encodeFunctionData("checkHighestStaker", [0, address])
      }
    ]));
    const results = await withTimeout(
      multicall.callStatic.tryAggregate(false, calls, { blockTag }),
      Math.max(CONFIG.loading.requestTimeoutMs, 15000),
      "Governance status batch"
    );

    chunk.forEach((address, index) => {
      const delegateResult = results[index * 2];
      const guardianResult = results[index * 2 + 1];
      const delegateSuccess = Boolean(delegateResult?.success ?? delegateResult?.[0]);
      const guardianSuccess = Boolean(guardianResult?.success ?? guardianResult?.[0]);
      let delegatee = ZERO_ADDRESS;
      let isGuardian = false;
      let delegateDecoded = false;
      let guardianDecoded = false;
      if (delegateSuccess) {
        try {
          const returnData = delegateResult.returnData ?? delegateResult[1];
          delegatee = String(governanceInterface.decodeFunctionResult("delegates", returnData)[0]).toLowerCase();
          delegateDecoded = true;
          successfulReads += 1;
        } catch { /* incomplete reads remain unavailable for this wallet */ }
      }
      if (guardianSuccess) {
        try {
          const returnData = guardianResult.returnData ?? guardianResult[1];
          isGuardian = Boolean(governanceInterface.decodeFunctionResult("checkHighestStaker", returnData)[0]);
          guardianDecoded = true;
          successfulReads += 1;
        } catch { /* incomplete reads remain unavailable for this wallet */ }
      }
      states.set(address.toLowerCase(), {
        address,
        delegatee,
        isGuardian,
        complete: delegateDecoded && guardianDecoded
      });
    });

    onProgress?.(`Governance: ${Math.min(start + chunk.length, addresses.length).toLocaleString("en-CH")} / ${addresses.length.toLocaleString("en-CH")} dCULT holders`);
  }

  const wallets = addresses.map((address) => {
    const key = address.toLowerCase();
    const state = states.get(key) || {};
    const isGuardian = Boolean(state.complete && state.isGuardian);
    const eligible = Boolean(state.complete && !isGuardian);
    const ready = eligible && state.delegatee === key;
    return {
      address,
      delegatee: state.delegatee || ZERO_ADDRESS,
      isGuardian,
      eligible,
      ready,
      complete: Boolean(state.complete)
    };
  });
  const complete = successfulReads === addresses.length * 2 && wallets.every((wallet) => wallet.complete);
  return {
    blockTag,
    source: "Ethereum dCULT governance",
    available: wallets.some((wallet) => wallet.complete),
    complete,
    wallets,
    counts: {
      guardians: wallets.filter((wallet) => wallet.isGuardian).length,
      eligible: wallets.filter((wallet) => wallet.eligible).length,
      ready: wallets.filter((wallet) => wallet.ready).length
    },
    reason: complete ? null : "Some governance reads were unavailable"
  };
}

async function fetchMarketPrices() {
  const ids = [
    CONFIG.tokens.cult.coingeckoId,
    CONFIG.tokens.weth.coingeckoId,
    CONFIG.tokens.ena.coingeckoId,
    CONFIG.portfolio.idriss.coingeckoId,
    "matic-network", "usd-coin", "tether", "dai"
  ].join(",");
  const payload = await fetchJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd,eth`, { attempts: 2 });
  return {
    ethUsd: Number(payload[CONFIG.tokens.weth.coingeckoId]?.usd || 0),
    cultUsdIndexed: Number(payload[CONFIG.tokens.cult.coingeckoId]?.usd || 0),
    cultEthIndexed: Number(payload[CONFIG.tokens.cult.coingeckoId]?.eth || 0),
    enaUsd: Number(payload[CONFIG.tokens.ena.coingeckoId]?.usd || 0),
    idrissUsd: Number(payload[CONFIG.portfolio.idriss.coingeckoId]?.usd || 0),
    polUsd: Number(payload["matic-network"]?.usd || 0),
    usdcUsd: Number(payload["usd-coin"]?.usd || 0),
    usdtUsd: Number(payload.tether?.usd || 0),
    daiUsd: Number(payload.dai?.usd || 0),
    source: "CoinGecko + CULT/WETH"
  };
}

async function fetchPoolState(provider, market) {
  if (!provider) return null;
  const pair = new ethers.Contract(CONFIG.protocol.cultWethPair, UNISWAP_V2_PAIR_ABI, provider);
  const [token0, token1, reserves] = await Promise.all([
    withTimeout(pair.token0(), 7000, "Pool token0"),
    withTimeout(pair.token1(), 7000, "Pool token1"),
    withTimeout(pair.getReserves(), 7000, "Pool reserves")
  ]);
  const cultFirst = token0.toLowerCase() === CONFIG.tokens.cult.address.toLowerCase();
  const cultRaw = cultFirst ? reserves.reserve0 : reserves.reserve1;
  const wethRaw = cultFirst ? reserves.reserve1 : reserves.reserve0;
  const cultAmount = normalizeRaw(cultRaw.toString(), 18);
  const wethAmount = normalizeRaw(wethRaw.toString(), 18);
  const cultEth = cultAmount > 0 ? wethAmount / cultAmount : market.cultEthIndexed;
  const cultUsd = cultEth > 0 && market.ethUsd > 0 ? cultEth * market.ethUsd : market.cultUsdIndexed;
  return {
    address: CONFIG.protocol.cultWethPair,
    label: "CULT / WETH Uniswap V2",
    token0,
    token1,
    cultRaw: cultRaw.toString(),
    wethRaw: wethRaw.toString(),
    cultAmount,
    wethAmount,
    cultEth,
    cultUsd,
    valueUsd: cultAmount * cultUsd + wethAmount * market.ethUsd
  };
}

function indexedAsset(entry, market) {
  const token = entry.token || {};
  const address = String(token.address_hash || "");
  if (!ethers.utils.isAddress(address)) return null;
  const type = token.type || "ERC-20";
  if (type !== "ERC-20") return null;
  const decimals = Number(token.decimals || 0);
  const amount = normalizeRaw(entry.value, decimals);
  if (!(amount > 0)) return null;
  const lower = address.toLowerCase();
  let unitUsd = Number(token.exchange_rate || 0);
  if (lower === CONFIG.tokens.cult.address.toLowerCase() || lower === CONFIG.tokens.dcult.address.toLowerCase()) unitUsd = market.cultUsd;
  if (lower === CONFIG.tokens.weth.address.toLowerCase()) unitUsd = market.ethUsd;
  if (lower === CONFIG.tokens.ena.address.toLowerCase() && market.enaUsd > 0) unitUsd = market.enaUsd;
  const known = unitUsd > 0 || [CONFIG.tokens.cult.address, CONFIG.tokens.dcult.address, CONFIG.tokens.weth.address, CONFIG.tokens.ena.address]
    .some((value) => value.toLowerCase() === lower);
  if (!known) return null;
  return {
    id: `${lower}:erc20`,
    address: ethers.utils.getAddress(address),
    name: token.name || token.symbol || shortAddress(address),
    symbol: token.symbol || token.name || "Token",
    type: "ERC-20",
    amount,
    valueUsd: unitUsd > 0 ? amount * unitUsd : 0,
    unitUsd,
    priced: unitUsd > 0
  };
}

async function tokenInfoForPosition(provider, address, market) {
  const lower = address.toLowerCase();
  const token = new ethers.Contract(address, ERC20_ABI, provider);
  const [symbol, decimals] = await Promise.all([
    withTimeout(token.symbol(), 6500, "LP token symbol").catch(() => shortAddress(address)),
    withTimeout(token.decimals(), 6500, "LP token decimals").catch(() => 18)
  ]);
  let price = 0;
  if (lower === CONFIG.tokens.weth.address.toLowerCase()) price = market.ethUsd;
  if (lower === CONFIG.tokens.ena.address.toLowerCase()) price = market.enaUsd;
  if (lower === CONFIG.tokens.cult.address.toLowerCase() || lower === CONFIG.tokens.dcult.address.toLowerCase()) price = market.cultUsd;
  if (!(price > 0)) {
    try {
      const indexed = await fetchJson(`${CONFIG.network.blockscout}/api/v2/tokens/${address}`, { attempts: 1, timeout: 6500 });
      price = Number(indexed.exchange_rate || 0);
    } catch { /* unpriced underlyings remain visible */ }
  }
  return { address: ethers.utils.getAddress(address), symbol: String(symbol), decimals: Number(decimals), price };
}

function sqrtRatioAtTick(tick) {
  if (tick < -887272 || tick > 887272) throw new Error("Invalid LP tick");
  const absTick = BigInt(tick < 0 ? -tick : tick);
  let ratio = (absTick & 1n) !== 0n ? TICK_CONSTANTS[0] : 0x100000000000000000000000000000000n;
  for (let index = 1; index < TICK_CONSTANTS.length; index += 1) {
    if ((absTick & (1n << BigInt(index))) !== 0n) ratio = (ratio * TICK_CONSTANTS[index]) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  const remainder = ratio & ((1n << 32n) - 1n);
  return (ratio >> 32n) + (remainder === 0n ? 0n : 1n);
}

function amount0ForLiquidity(sqrtA, sqrtB, liquidity) {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return ((liquidity << 96n) * (sqrtB - sqrtA)) / sqrtB / sqrtA;
}

function amount1ForLiquidity(sqrtA, sqrtB, liquidity) {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return liquidity * (sqrtB - sqrtA) / Q96;
}

function amountsForLiquidity(sqrtPrice, sqrtA, sqrtB, liquidity) {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  if (sqrtPrice <= sqrtA) return { amount0: amount0ForLiquidity(sqrtA, sqrtB, liquidity), amount1: 0n };
  if (sqrtPrice < sqrtB) return {
    amount0: amount0ForLiquidity(sqrtPrice, sqrtB, liquidity),
    amount1: amount1ForLiquidity(sqrtA, sqrtPrice, liquidity)
  };
  return { amount0: 0n, amount1: amount1ForLiquidity(sqrtA, sqrtB, liquidity) };
}

async function fetchV3Positions(provider, wallet, market) {
  if (!provider) return [];
  const manager = new ethers.Contract(CONFIG.protocol.uniswapV3PositionManager, POSITION_MANAGER_ABI, provider);
  const ownedCount = await withTimeout(manager.balanceOf(wallet), 7000, "Uniswap V3 position count");
  const positionCap = ethers.BigNumber.from(CONFIG.loading.maxUniswapV3Positions);
  const count = ownedCount.gt(positionCap) ? CONFIG.loading.maxUniswapV3Positions : ownedCount.toNumber();
  if (!count) return [];
  const factory = new ethers.Contract(CONFIG.protocol.uniswapV3Factory, UNISWAP_V3_FACTORY_ABI, provider);
  const tokenInfoCache = new Map();
  const poolStateCache = new Map();
  const getTokenInfo = (address) => {
    const key = address.toLowerCase();
    if (!tokenInfoCache.has(key)) tokenInfoCache.set(key, tokenInfoForPosition(provider, address, market));
    return tokenInfoCache.get(key);
  };
  const getPoolState = async (token0, token1, fee) => {
    const key = `${token0.toLowerCase()}:${token1.toLowerCase()}:${fee}`;
    if (!poolStateCache.has(key)) {
      poolStateCache.set(key, (async () => {
        const address = await withTimeout(factory.getPool(token0, token1, fee), 7000, "Uniswap V3 pool");
        if (address === ethers.constants.AddressZero) return null;
        const pool = new ethers.Contract(address, UNISWAP_V3_POOL_ABI, provider);
        const slot0 = await withTimeout(pool.slot0(), 7000, "Uniswap V3 pool state");
        return { address, slot0 };
      })());
    }
    return poolStateCache.get(key);
  };
  const positions = [];
  for (let index = 0; index < count; index += 1) {
    try {
      const tokenId = await withTimeout(manager.tokenOfOwnerByIndex(wallet, index), 7000, "Uniswap V3 token id");
      const position = await withTimeout(manager.positions(tokenId), 7000, "Uniswap V3 position");
      const token0 = String(position.token0 ?? position[2]);
      const token1 = String(position.token1 ?? position[3]);
      const fee = Number(position.fee ?? position[4]);
      const liquidity = BigInt((position.liquidity ?? position[7]).toString());
      const tickLower = Number(position.tickLower ?? position[5]);
      const tickUpper = Number(position.tickUpper ?? position[6]);
      const [info0, info1] = await Promise.all([getTokenInfo(token0), getTokenInfo(token1)]);
      let fee0 = BigInt((position.tokensOwed0 ?? position[10]).toString());
      let fee1 = BigInt((position.tokensOwed1 ?? position[11]).toString());
      try {
        const collectable = await withTimeout(manager.callStatic.collect({
          tokenId,
          recipient: wallet,
          amount0Max: MAX_UINT128,
          amount1Max: MAX_UINT128
        }, { from: wallet }), 7000, "Uniswap V3 fees");
        fee0 = BigInt((collectable.amount0 ?? collectable[0]).toString());
        fee1 = BigInt((collectable.amount1 ?? collectable[1]).toString());
      } catch { /* recorded owed fees remain the fallback */ }

      let poolAddress = null;
      let currentTick = null;
      let principal = { amount0: 0n, amount1: 0n };
      if (liquidity > 0n) {
        try {
          const poolState = await getPoolState(token0, token1, fee);
          if (poolState) {
            poolAddress = poolState.address;
            currentTick = Number(poolState.slot0.tick ?? poolState.slot0[1]);
            principal = amountsForLiquidity(
              BigInt((poolState.slot0.sqrtPriceX96 ?? poolState.slot0[0]).toString()),
              sqrtRatioAtTick(tickLower),
              sqrtRatioAtTick(tickUpper),
              liquidity
            );
          }
        } catch (error) {
          console.warn(`Uniswap V3 pool state unavailable for position ${tokenId.toString()}`, error);
        }
      }
      const amount0 = normalizeRaw(principal.amount0.toString(), info0.decimals);
      const amount1 = normalizeRaw(principal.amount1.toString(), info1.decimals);
      const fees0 = normalizeRaw(fee0.toString(), info0.decimals);
      const fees1 = normalizeRaw(fee1.toString(), info1.decimals);
      const priced = info0.price > 0 && info1.price > 0;
      const active = liquidity > 0n;
      positions.push({
        id: `univ3:${tokenId.toString()}`,
        address: CONFIG.protocol.uniswapV3PositionManager,
        name: `${info0.symbol} / ${info1.symbol} Position #${tokenId.toString()}`,
        symbol: `${info0.symbol}/${info1.symbol}`,
        type: "Uniswap V3 LP",
        amount: 1,
        valueUsd: priced ? (amount0 + fees0) * info0.price + (amount1 + fees1) * info1.price : 0,
        priced,
        tokenId: tokenId.toString(),
        poolAddress,
        feeTier: fee,
        liquidityRaw: liquidity.toString(),
        active,
        status: active ? "active" : "closed",
        inRange: currentTick === null ? undefined : currentTick >= tickLower && currentTick < tickUpper,
        underlyings: [
          { symbol: info0.symbol, amount: amount0 + fees0, valueUsd: info0.price > 0 ? (amount0 + fees0) * info0.price : 0 },
          { symbol: info1.symbol, amount: amount1 + fees1, valueUsd: info1.price > 0 ? (amount1 + fees1) * info1.price : 0 }
        ]
      });
    } catch (error) {
      console.warn(`Uniswap V3 position ${index} unavailable for ${wallet}`, error);
    }
  }
  return positions;
}

async function fetchLmWallet(wallet, provider, market) {
  const indexedPromise = fetchJson(`${CONFIG.network.blockscout}/api/v2/addresses/${wallet.address}/token-balances`)
    .then((rows) => (Array.isArray(rows) ? rows.map((entry) => indexedAsset(entry, market)).filter(Boolean) : []))
    .catch((error) => {
      console.warn(`Indexed assets unavailable for ${wallet.address}`, error);
      return [];
    });
  const nativePromise = provider
    ? withTimeout(provider.getBalance(wallet.address), 7000, "LM ETH balance")
      .then((raw) => {
        const amount = Number(ethers.utils.formatEther(raw));
        return amount > 0 ? {
          id: "native:eth",
          address: null,
          name: "Ether",
          symbol: "ETH",
          type: "Native",
          amount,
          valueUsd: amount * market.ethUsd,
          unitUsd: market.ethUsd,
          priced: market.ethUsd > 0
        } : null;
      }).catch(() => null)
    : Promise.resolve(null);
  const positionsPromise = fetchV3Positions(provider, wallet.address, market).catch((error) => {
    console.warn(`LP positions unavailable for ${wallet.address}`, error);
    return [];
  });
  const [indexed, native, positions] = await Promise.all([indexedPromise, nativePromise, positionsPromise]);
  const assets = [...indexed, ...(native ? [native] : []), ...positions]
    .map((asset) => ({ chain: "ethereum", ...asset }))
    .sort((a, b) => b.valueUsd - a.valueUsd);
  return {
    ...wallet,
    assets,
    valueUsd: assets.reduce((sum, asset) => sum + (asset.valueUsd || 0), 0),
    pricedAssets: assets.filter((asset) => asset.priced).length,
    positionCount: positions.length,
    activePositionCount: positions.filter((position) => position.active).length
  };
}

function portfolioTokenPrice(networkKey, address, indexedUsd, market) {
  const lower = String(address || "").toLowerCase();
  if (networkKey === "ethereum") {
    if (lower === CONFIG.tokens.cult.address.toLowerCase() || lower === CONFIG.tokens.dcult.address.toLowerCase()) return market.cultUsd || 0;
    if (lower === CONFIG.tokens.weth.address.toLowerCase()) return market.ethUsd || 0;
    if (lower === CONFIG.tokens.ena.address.toLowerCase()) return market.enaUsd || indexedUsd || 0;
  }
  if (networkKey === "base" && lower === CONFIG.portfolio.idriss.baseAddress.toLowerCase()) {
    return market.idrissUsd || indexedUsd || 0;
  }
  if (networkKey === "polygon" && lower === CONFIG.portfolio.legacyRvlt.polygonAddress.toLowerCase()) {
    return market.legacyRvltUsd || indexedUsd || 0;
  }
  return indexedUsd || 0;
}

function isKnownPortfolioToken(networkKey, address) {
  const lower = String(address || "").toLowerCase();
  const referenceKey = `${networkKey}:${lower}`;
  const curatedProposalAsset = CONFIG.portfolio.references.some((reference) => (
    (reference.assetRefs || []).some((assetRef) => String(assetRef).toLowerCase() === referenceKey)
    || ((reference.balanceTokens || []).some((address) => address.toLowerCase() === lower)
      && reference.sources.some((source) => source.network === networkKey))
  ));
  if (curatedProposalAsset) return true;
  return (networkKey === "ethereum" && [
    CONFIG.tokens.cult.address,
    CONFIG.tokens.dcult.address,
    CONFIG.tokens.weth.address,
    CONFIG.tokens.ena.address
  ].some((candidate) => candidate.toLowerCase() === lower))
    || (networkKey === "base" && lower === CONFIG.portfolio.idriss.baseAddress.toLowerCase())
    || (networkKey === "polygon" && lower === CONFIG.portfolio.legacyRvlt.polygonAddress.toLowerCase());
}

function indexedPortfolioAsset(entry, networkKey, sourceAddress, market) {
  const token = entry?.token || {};
  const address = String(token.address_hash || "");
  if (!ethers.utils.isAddress(address) || (token.type || "ERC-20") !== "ERC-20") return null;
  const decimals = Number(token.decimals || 0);
  const amount = normalizeRaw(entry.value, decimals);
  if (!(amount > 0)) return null;
  const unitUsd = portfolioTokenPrice(networkKey, address, Number(token.exchange_rate || 0), market);
  const valueUsd = unitUsd > 0 ? amount * unitUsd : 0;
  const known = isKnownPortfolioToken(networkKey, address);
  const reputation = String(token.reputation || "unknown").toLowerCase();
  if (!known && (reputation === "scam" || reputation === "suspicious")) return null;
  if (!known && (!(valueUsd >= 0.01) || !Number.isFinite(valueUsd))) return null;
  return {
    id: `erc20:${networkKey}:${address.toLowerCase()}`,
    chain: networkKey,
    sourceAddress,
    address: ethers.utils.getAddress(address),
    name: token.name || token.symbol || shortAddress(address),
    symbol: token.symbol || token.name || "Token",
    type: "ERC-20",
    amount,
    valueUsd,
    unitUsd,
    priced: unitUsd > 0,
    reputation
  };
}

async function fetchLegacyRvltPrice(market) {
  try {
    const provider = await getPortfolioProvider("polygon");
    const pair = new ethers.Contract(CONFIG.portfolio.legacyRvlt.pair, UNISWAP_V2_PAIR_ABI, provider);
    const [token0, token1, reserves] = await Promise.all([
      withTimeout(pair.token0(), 7000, "Legacy RVLT pool token0"),
      withTimeout(pair.token1(), 7000, "Legacy RVLT pool token1"),
      withTimeout(pair.getReserves(), 7000, "Legacy RVLT pool reserves")
    ]);
    const legacy = CONFIG.portfolio.legacyRvlt.polygonAddress.toLowerCase();
    const quote = CONFIG.portfolio.legacyRvlt.quote.toLowerCase();
    const first = token0.toLowerCase();
    const second = token1.toLowerCase();
    if (!((first === legacy && second === quote) || (first === quote && second === legacy))) {
      throw new Error("Legacy RVLT pool token pair changed");
    }
    const legacyRaw = first === legacy ? reserves.reserve0 : reserves.reserve1;
    const quoteRaw = first === quote ? reserves.reserve0 : reserves.reserve1;
    const legacyAmount = normalizeRaw(legacyRaw.toString(), 18);
    const quoteAmount = normalizeRaw(quoteRaw.toString(), 18);
    return legacyAmount > 0 && market.ethUsd > 0
      ? quoteAmount / legacyAmount * market.ethUsd
      : 0;
  } catch (error) {
    console.warn("Legacy RVLT price unavailable", error);
    return 0;
  }
}

async function fetchLegacyRvltAsset(source, market) {
  if (source.network !== "polygon") return null;
  const provider = await getPortfolioProvider("polygon");
  const token = new ethers.Contract(CONFIG.portfolio.legacyRvlt.polygonAddress, ERC20_ABI, provider);
  const raw = await withTimeout(token.balanceOf(source.address), 7000, "Legacy RVLT balance");
  const amount = normalizeRaw(raw.toString(), 18);
  if (!(amount > 0)) return null;
  const unitUsd = market.legacyRvltUsd || 0;
  return {
    id: `erc20:polygon:${CONFIG.portfolio.legacyRvlt.polygonAddress.toLowerCase()}`,
    chain: "polygon",
    sourceAddress: source.address,
    address: ethers.utils.getAddress(CONFIG.portfolio.legacyRvlt.polygonAddress),
    name: "Revolt 2 Earn (Legacy)",
    symbol: CONFIG.portfolio.legacyRvlt.symbol,
    type: "ERC-20",
    amount,
    valueUsd: unitUsd > 0 ? amount * unitUsd : 0,
    unitUsd,
    priced: unitUsd > 0,
    reputation: "ok"
  };
}

function configuredPortfolioTokens(source) {
  const addresses = new Set();
  for (const reference of CONFIG.portfolio.references) {
    if (!reference.sources.some((candidate) => candidate.network === source.network
      && candidate.address.toLowerCase() === source.address.toLowerCase())) continue;
    for (const address of reference.balanceTokens || []) addresses.add(address.toLowerCase());
    for (const assetRef of reference.assetRefs || []) {
      const [network, address] = assetRef.split(":");
      if (network === source.network) addresses.add(address.toLowerCase());
    }
    if (reference.sablier?.network === source.network) addresses.add(reference.sablier.asset.toLowerCase());
  }
  return [...addresses];
}

async function fetchRpcPortfolioBalances(source, market, { tokens, native }) {
  const provider = await getPortfolioProvider(source.network);
  const addresses = tokens ? configuredPortfolioTokens(source) : [];
  const [nativeResult, ...results] = await Promise.allSettled([
    native ? withTimeout(provider.getBalance(source.address), 7000, "Portfolio native balance") : Promise.resolve(null),
    ...addresses.map(async (address) => {
      const contract = new ethers.Contract(address, ERC20_ABI, provider);
      const raw = await withTimeout(contract.balanceOf(source.address), 7000, "Portfolio token balance");
      if (raw.toString() === "0") return null;
      const [decimals, symbol] = await Promise.all([
        withTimeout(contract.decimals(), 6500, "Portfolio token decimals"),
        withTimeout(contract.symbol(), 6500, "Portfolio token symbol").catch(() => shortAddress(address))
      ]);
      const amount = normalizeRaw(raw.toString(), Number(decimals));
      const unitUsd = portfolioTokenPrice(source.network, address, 0, market);
      return { id: `erc20:${source.network}:${address}`, chain: source.network,
        sourceAddress: source.address, address, name: String(symbol), symbol: String(symbol),
        type: "ERC-20", amount, unitUsd, valueUsd: amount * unitUsd,
        priced: unitUsd > 0, verified: true, balanceSource: "RPC" };
    })
  ]);
  return {
    assets: results.flatMap((result) => result.status === "fulfilled" && result.value ? [result.value] : []),
    nativeRaw: nativeResult.status === "fulfilled" ? nativeResult.value?.toString() ?? null : null,
    errors: results.flatMap((result, index) => result.status === "rejected" ? [`RPC token ${shortAddress(addresses[index])}`] : [])
  };
}

async function pricePortfolioAssets(assets, networkKey) {
  const missing = assets.filter((asset) => asset.address && !asset.priced);
  if (!missing.length) return assets;
  try {
    const addresses = [...new Set(missing.map((asset) => asset.address.toLowerCase()))];
    const pairs = await fetchJson(`https://api.dexscreener.com/tokens/v1/${networkKey}/${addresses.join(",")}`, { attempts: 1, timeout: 6500 });
    const prices = new Map();
    for (const pair of Array.isArray(pairs) ? pairs : []) {
      const address = String(pair.baseToken?.address || "").toLowerCase();
      const price = Number(pair.priceUsd);
      const liquidity = Number(pair.liquidity?.usd);
      if (pair.chainId !== networkKey || !addresses.includes(address)
        || !Number.isFinite(price) || !(price > 0) || !Number.isFinite(liquidity) || !(liquidity > 0)) continue;
      if (!prices.has(address) || liquidity > prices.get(address).liquidity) prices.set(address, { price, liquidity });
    }
    return assets.map((asset) => {
      const quote = !asset.priced && prices.get(String(asset.address || "").toLowerCase());
      return quote ? { ...asset, unitUsd: quote.price, valueUsd: asset.amount * quote.price,
        priced: true, priceSource: "DEX Screener" } : asset;
    });
  } catch { return assets; }
}

async function fetchPortfolioSource(source, market) {
  const network = CONFIG.portfolio.networks[source.network];
  if (!network) throw new Error(`Unknown network ${source.network}`);
  const tokenUrl = `${network.blockscout}/api/v2/addresses/${source.address}/token-balances`;
  const addressUrl = `${network.blockscout}/api/v2/addresses/${source.address}`;
  const [tokensResult, addressResult, legacyResult] = await Promise.allSettled([
    fetchJson(tokenUrl, { attempts: 1, timeout: 8500 }),
    fetchJson(addressUrl, { attempts: 1, timeout: 8500 }),
    fetchLegacyRvltAsset(source, market)
  ]);
  const tokenIndexAvailable = tokensResult.status === "fulfilled" && Array.isArray(tokensResult.value);
  const indexedNativeRaw = addressResult.status === "fulfilled" ? addressResult.value?.coin_balance ?? null : null;
  const rpc = !tokenIndexAvailable || indexedNativeRaw == null
    ? await fetchRpcPortfolioBalances(source, market, { tokens: !tokenIndexAvailable, native: indexedNativeRaw == null })
      .catch(() => ({ assets: [], nativeRaw: null, errors: ["RPC balances unavailable"] }))
    : { assets: [], nativeRaw: null, errors: [] };
  const errors = [...rpc.errors];
  if (!tokenIndexAvailable) errors.push("token index unavailable; only configured assets checked by RPC");
  const indexed = tokensResult.status === "fulfilled" && Array.isArray(tokensResult.value)
    ? tokensResult.value.map((entry) => indexedPortfolioAsset(entry, source.network, source.address, market)).filter(Boolean)
    : [];
  const nativeRaw = indexedNativeRaw ?? rpc.nativeRaw;
  if (nativeRaw == null) errors.push("native balance unavailable");
  const nativeAmount = nativeRaw == null ? 0 : normalizeRaw(nativeRaw, 18);
  const nativeUnitUsd = Number(market[network.nativePriceKey] || 0);
  const nativeValueUsd = nativeAmount * nativeUnitUsd;
  const native = nativeAmount > 0 && (nativeValueUsd >= 0.01 || nativeUnitUsd <= 0)
    ? {
      id: `native:${source.network}`,
      chain: source.network,
      sourceAddress: source.address,
      address: null,
      name: network.nativeSymbol,
      symbol: network.nativeSymbol,
      type: "Native",
      amount: nativeAmount,
      valueUsd: nativeValueUsd,
      unitUsd: nativeUnitUsd,
      priced: nativeUnitUsd > 0
    }
    : null;
  const legacy = legacyResult.status === "fulfilled" ? legacyResult.value : null;
  if (legacyResult.status === "rejected") errors.push("legacy RVLT");
  const unique = new Map();
  [...indexed, ...rpc.assets, ...(native ? [native] : []), ...(legacy ? [legacy] : [])].forEach((asset) => {
    const current = unique.get(asset.id);
    if (!current || Number(asset.valueUsd || 0) >= Number(current.valueUsd || 0)) unique.set(asset.id, asset);
  });
  return {
    ...source,
    networkName: network.name,
    explorerUrl: `${network.explorer}${source.address}`,
    assets: await pricePortfolioAssets([...unique.values()], source.network),
    complete: errors.length === 0,
    errors
  };
}

function aggregatePortfolioAssets(assets) {
  const merged = new Map();
  assets.forEach((asset) => {
    const isPosition = String(asset.type || "").includes("LP");
    const key = isPosition
      ? `${asset.chain || "ethereum"}:${asset.id}`
      : `${asset.chain || "ethereum"}:${asset.address?.toLowerCase?.() || asset.id}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, {
        ...asset,
        sourceAddresses: [asset.sourceAddress].filter(Boolean)
      });
      return;
    }
    current.amount += Number(asset.amount || 0);
    current.valueUsd += Number(asset.valueUsd || 0);
    current.priced = current.priced || asset.priced;
    if (asset.sourceAddress && !current.sourceAddresses.includes(asset.sourceAddress)) current.sourceAddresses.push(asset.sourceAddress);
  });
  return [...merged.values()].sort((first, second) => Number(second.valueUsd || 0) - Number(first.valueUsd || 0));
}

async function fetchSablierPosition(reference, directAssets, market) {
  const configured = reference.sablier;
  if (!configured) return null;
  const directAmount = directAssets
    .filter((asset) => asset.chain === configured.network
      && String(asset.address || "").toLowerCase() === configured.asset.toLowerCase())
    .reduce((sum, asset) => sum + Number(asset.amount || 0), 0);
  let remaining = Number(configured.fallbackRemaining || Math.max(0, configured.fallbackTotal - directAmount));
  let deposited = Number(configured.fallbackTotal || directAmount + remaining);
  let withdrawn = Math.max(0, deposited - remaining);
  let refunded = 0;
  let verified = false;
  let warning = null;
  try {
    const provider = await getPortfolioProvider(configured.network);
    const stream = new ethers.Contract(configured.contract, SABLIER_LOCKUP_ABI, provider);
    const [depositedRaw, withdrawnRaw, refundedRaw, recipient, asset] = await Promise.all([
      withTimeout(stream.getDepositedAmount(configured.streamId), 7000, "Sablier deposited amount"),
      withTimeout(stream.getWithdrawnAmount(configured.streamId), 7000, "Sablier withdrawn amount"),
      withTimeout(stream.getRefundedAmount(configured.streamId), 7000, "Sablier refunded amount"),
      withTimeout(stream.getRecipient(configured.streamId), 7000, "Sablier recipient"),
      withTimeout(stream.getAsset(configured.streamId), 7000, "Sablier asset")
    ]);
    if (String(recipient).toLowerCase() !== configured.recipient.toLowerCase()) throw new Error("Sablier recipient changed");
    if (String(asset).toLowerCase() !== configured.asset.toLowerCase()) throw new Error("Sablier asset changed");
    const usedRaw = ethers.BigNumber.from(withdrawnRaw).add(refundedRaw);
    if (usedRaw.gt(depositedRaw)) throw new Error("Sablier stream balance is inconsistent");
    deposited = normalizeRaw(depositedRaw.toString(), configured.decimals);
    withdrawn = normalizeRaw(withdrawnRaw.toString(), configured.decimals);
    refunded = normalizeRaw(refundedRaw.toString(), configured.decimals);
    remaining = normalizeRaw(ethers.BigNumber.from(depositedRaw).sub(usedRaw).toString(), configured.decimals);
    verified = true;
  } catch (error) {
    warning = `Sablier ${configured.streamId}: ${error.message}; using the verified remaining allocation.`;
  }
  const directAsset = directAssets.find((asset) => (
    asset.chain === configured.network
    && String(asset.address || "").toLowerCase() === configured.asset.toLowerCase()
  ));
  const unitUsd = Number(directAsset?.unitUsd || market.idrissUsd || 0);
  return {
    asset: {
      id: `sablier:${configured.network}:${configured.contract.toLowerCase()}:${configured.streamId}`,
      chain: configured.network,
      sourceAddress: configured.recipient,
      address: ethers.utils.getAddress(configured.contract),
      name: `Sablier Stream LT3-${configured.streamId}`,
      symbol: configured.symbol,
      type: "Vesting stream",
      amount: remaining,
      valueUsd: unitUsd > 0 ? remaining * unitUsd : 0,
      unitUsd,
      priced: unitUsd > 0,
      streamId: configured.streamId,
      streamUrl: configured.url,
      deposited,
      withdrawn,
      refunded,
      remaining,
      directAmount,
      verified
    },
    warning
  };
}

function portfolioReferenceRow(definition, sources, extraAssets = [], warning = null) {
  const allAssets = aggregatePortfolioAssets([
    ...sources.flatMap((source) => source.assets || []),
    ...extraAssets
  ]);
  const allowedAssetRefs = new Set(
    (definition.assetRefs || []).map((assetRef) => String(assetRef).toLowerCase())
  );
  const assets = allowedAssetRefs.size
    ? allAssets.filter((asset) => allowedAssetRefs.has(
      `${asset.chain || "ethereum"}:${String(asset.address || "").toLowerCase()}`
    ))
    : allAssets;
  const addresses = [...new Set(definition.sources.map((source) => ethers.utils.getAddress(source.address)))];
  const networks = [...new Set(definition.sources.map((source) => source.network))];
  const innerSupplyAssets = assets.filter((asset) => asset.chain === "ethereum" && [
    CONFIG.tokens.cult.address,
    CONFIG.tokens.dcult.address
  ].some((address) => address.toLowerCase() === String(asset.address || "").toLowerCase()));
  const innerCultAmount = innerSupplyAssets.reduce((sum, asset) => sum + Number(asset.amount || 0), 0);
  const innerSupplyValueUsd = innerSupplyAssets.reduce((sum, asset) => sum + Number(asset.valueUsd || 0), 0);
  const valueUsd = assets.reduce((sum, asset) => sum + Number(asset.valueUsd || 0), 0);
  const unpricedAssets = assets.filter((asset) => !asset.priced).length;
  const balancesComplete = sources.every((source) => source.complete !== false) && !warning;
  const firstSource = definition.sources[0];
  const firstNetwork = CONFIG.portfolio.networks[firstSource.network];
  const stream = assets.find((asset) => asset.type === "Vesting stream") || null;
  return {
    id: definition.id,
    label: definition.label,
    proposal: definition.proposal,
    kind: definition.kind || "proposal",
    hideWhenEmpty: Boolean(definition.hideWhenEmpty),
    sources,
    addresses,
    networks,
    assets,
    valueUsd,
    externalValueUsd: Math.max(0, valueUsd - innerSupplyValueUsd),
    innerSupplyValueUsd,
    innerCultAmount,
    pricedAssets: assets.filter((asset) => asset.priced).length,
    unpricedAssets,
    complete: balancesComplete && unpricedAssets === 0,
    valuationStatus: valueUsd > 0 ? balancesComplete && unpricedAssets === 0 ? "valued" : "partial"
      : unpricedAssets > 0 ? "unpriced" : balancesComplete ? "empty" : "unavailable",
    warning,
    stream,
    explorerUrl: `${firstNetwork.explorer}${firstSource.address}`
  };
}

async function loadPortfolioReferences(lmWallets, ethereumProvider, market) {
  const existingLm = new Map(lmWallets.map((wallet) => [wallet.address.toLowerCase(), wallet]));
  // Multiple proposals can be held in the same wallet. Reuse the one live
  // balance scan, then let each proposal keep only its explicitly assigned
  // assets so neither RPC traffic nor proposal value is duplicated.
  const sourceCache = new Map();
  const cachedPortfolioSource = (source) => {
    const key = `${source.network}:${source.address.toLowerCase()}`;
    if (!sourceCache.has(key)) sourceCache.set(key, fetchPortfolioSource(source, market));
    return sourceCache.get(key);
  };
  const settled = await Promise.all(CONFIG.portfolio.references.map(async (definition) => {
    if (definition.kind === "liquidity-manager") {
      const sourceResults = await Promise.allSettled(definition.sources.map(async (source) => {
        const existing = existingLm.get(source.address.toLowerCase());
        const wallet = existing || await fetchLmWallet({
          address: source.address,
          label: definition.label
        }, ethereumProvider, market);
        return {
          ...source,
          networkName: CONFIG.portfolio.networks.ethereum.name,
          explorerUrl: `${CONFIG.portfolio.networks.ethereum.explorer}${source.address}`,
          assets: wallet.assets.map((asset) => ({ ...asset, sourceAddress: source.address })),
          complete: true,
          errors: []
        };
      }));
      const sources = sourceResults.flatMap((result, index) => result.status === "fulfilled"
        ? [result.value]
        : [{ ...definition.sources[index], assets: [], complete: false, errors: [result.reason.message] }]);
      const sourceWarnings = sources.flatMap((source) => source.errors || []);
      return portfolioReferenceRow(
        definition,
        sources,
        [],
        sourceWarnings.length ? sourceWarnings.join(" · ") : null
      );
    }

    const sourceResults = await Promise.allSettled(
      definition.sources.map((source) => cachedPortfolioSource(source))
    );
    const sources = sourceResults.flatMap((result, index) => result.status === "fulfilled"
      ? [result.value]
      : [{ ...definition.sources[index], assets: [], complete: false, errors: [result.reason.message] }]);
    const sourceWarnings = sources.flatMap((source) => source.errors || []);
    const directAssets = sources.flatMap((source) => source.assets || []);
    const sablier = await fetchSablierPosition(definition, directAssets, market);
    const warnings = [...sourceWarnings, ...(sablier?.warning ? [sablier.warning] : [])];
    return portfolioReferenceRow(
      definition,
      sources,
      sablier?.asset ? [sablier.asset] : [],
      warnings.length ? warnings.join(" ") : null
    );
  }));
  // Keep failed/unpriced positions in the data so missing valuations can be
  // disclosed. Only the renderer filters positive, value-scaled bubbles.
  const references = settled;
  return {
    references,
    configuredCount: CONFIG.portfolio.references.length,
    valuedCount: references.filter((reference) => Number(reference.valueUsd || 0) > 0).length,
    valueUsd: references.reduce((sum, reference) => sum + Number(reference.valueUsd || 0), 0),
    warnings: settled.flatMap((reference) => [
      ...(reference.warning ? [`${reference.label}: ${reference.warning}`] : []),
      ...(reference.unpricedAssets > 0 ? [`${reference.label}: prices unavailable for ${reference.unpricedAssets} held asset(s)`] : [])
    ]),
    complete: settled.every((reference) => reference.complete)
  };
}

function specialBalanceRows(cultRows, dcultRows) {
  const cult = new Map(cultRows.map((row) => [row.address.toLowerCase(), row]));
  const dcult = new Map(dcultRows.map((row) => [row.address.toLowerCase(), row]));
  const addresses = [CONFIG.protocol.treasury, ...CONFIG.protocol.burns, CONFIG.protocol.cultWethPair];
  return addresses.map((address) => {
    const key = address.toLowerCase();
    const identity = KNOWN_IDENTITIES.get(key);
    return {
      address,
      label: identity?.label || shortAddress(address),
      role: identity?.role || "protocol",
      cult: cult.get(key)?.amount || 0,
      dcult: dcult.get(key)?.amount || 0,
      cultRaw: cult.get(key)?.balanceRaw || "0",
      dcultRaw: dcult.get(key)?.balanceRaw || "0"
    };
  });
}

async function ensureSpecialBalances(provider, token, rows, blockTag) {
  const protocolAddresses = [CONFIG.protocol.treasury, ...CONFIG.protocol.burns, CONFIG.protocol.cultWethPair,
    ...(token.symbol === "CULT" ? [CONFIG.tokens.dcult.address] : [])];
  const trackedAddresses = CONFIG.v3.wallets.map((wallet) => wallet.address);
  const addresses = [...new Set(token.symbol === "CULT"
    ? [...protocolAddresses, ...UNICRYPT_WALLETS, ...trackedAddresses]
    : [...protocolAddresses, ...trackedAddresses])];
  const existing = new Map(rows.map((row) => [row.address.toLowerCase(), row]));
  if (!provider) return rows;
  try {
    const balances = await readBalancesMulticall(provider, token.address, addresses, blockTag);
    addresses.forEach((address) => {
      const balance = balances.get(address.toLowerCase());
      if (!balance) return;
      if (balance.isZero()) {
        existing.delete(address.toLowerCase());
        return;
      }
      const raw = balance.toString();
      const identity = KNOWN_IDENTITIES.get(address.toLowerCase());
      existing.set(address.toLowerCase(), {
        address: ethers.utils.getAddress(address),
        label: identity?.label || shortAddress(address),
        balanceRaw: raw,
        amount: normalizeRaw(raw, token.decimals),
        isContract: Boolean(identity?.isContract || identity?.role === "pool"),
        verified: true
      });
    });
  } catch (error) {
    console.warn(`${token.symbol} special balances unavailable`, error);
  }
  return uniqueSortedHolders([...existing.values()]);
}

function upsertVerifiedVestingBalance(rows, token, unclaimableState) {
  if (!unclaimableState.verified || !positiveRawBalance(unclaimableState.vestingBalanceRaw)) return rows;
  const address = ethers.utils.getAddress(CONFIG.protocol.uncxVesting);
  return uniqueSortedHolders([
    ...rows,
    {
      address,
      label: "UNCX Vesting Contract",
      balanceRaw: unclaimableState.vestingBalanceRaw,
      amount: normalizeRaw(unclaimableState.vestingBalanceRaw, token.decimals),
      isContract: true,
      verified: true
    }
  ]);
}

function buildWalletRows(cultRows, dcultRows, market, unicryptAllocationState) {
  const rows = new Map();
  const append = (kind, item) => {
    const key = item.address.toLowerCase();
    const current = rows.get(key) || {
      address: item.address,
      label: item.label || shortAddress(item.address),
      isContract: item.isContract,
      cult: 0,
      dcult: 0,
      cultRaw: "0",
      dcultRaw: "0",
      verified: true
    };
    current[kind] = item.amount;
    current[`${kind}Raw`] = item.balanceRaw;
    current.verified = current.verified && item.verified;
    current.isContract = current.isContract || item.isContract;
    if (item.label && item.label !== shortAddress(item.address)) current.label = item.label;
    rows.set(key, current);
  };
  cultRows.forEach((row) => append("cult", row));
  dcultRows.forEach((row) => append("dcult", row));
  const specialAddresses = new Set([
    CONFIG.tokens.dcult.address,
    CONFIG.protocol.treasury,
    ...CONFIG.protocol.burns,
    CONFIG.protocol.cultWethPair
  ].map((address) => address.toLowerCase()));
  const allocationByOwner = new Map((unicryptAllocationState?.allocations || []).map((allocation) => (
    [allocation.owner.toLowerCase(), allocation]
  )));
  const vestingContract = CONFIG.protocol.uncxVesting.toLowerCase();
  return [...rows.values()]
    .filter((row) => !specialAddresses.has(row.address.toLowerCase()))
    .map((row) => {
      const addressKey = row.address.toLowerCase();
      const unicryptAllocation = allocationByOwner.get(addressKey) || null;
      return {
        ...row,
        // Historical receipt remains available as provenance; only the live
        // allocation flag controls the visible and packed UNCX phase.
        unicrypt: UNICRYPT_SET.has(addressKey),
        unicryptActive: addressKey === vestingContract || Boolean(unicryptAllocation),
        unicryptAllocation,
        category: row.cult > 0 && row.dcult > 0 ? "shared" : row.dcult > 0 ? "dcult" : "cult",
        valueUsd: (row.cult + row.dcult) * market.cultUsd
      };
    });
}

async function readV3Balances(provider, token, addresses, rows, blockTag) {
  const existing = new Map(rows.map((row) => [row.address.toLowerCase(), row]));
  if (!provider) return rows;
  const live = await readBalancesMulticall(provider, token.address, addresses, blockTag);
  for (const address of addresses) {
    const key = address.toLowerCase();
    const balance = live.get(key);
    if (!balance) continue;
    if (balance.isZero()) { existing.delete(key); continue; }
    existing.set(key, {
      ...existing.get(key), address: ethers.utils.getAddress(address),
      label: KNOWN_IDENTITIES.get(key)?.label || shortAddress(address),
      balanceRaw: balance.toString(), amount: normalizeRaw(balance.toString(), token.decimals),
      verified: true
    });
  }
  return uniqueSortedHolders([...existing.values()]);
}

async function loadZkfolData(provider, blockTag, market, onProgress, holderProgress) {
  const warnings = [];
  onProgress?.("Loading zkFOL token and complete holder list");
  const token = await fetchTokenInfo(CONFIG.tokens.zkfol, { provider, blockTag }).catch((error) => {
    warnings.push(`zkFOL metadata: ${error.message}`);
    return { ...CONFIG.tokens.zkfol, totalSupplyRaw: "0", holderCount: 0, indexedUsd: 0 };
  });
  if (token.metadataWarning) warnings.push(token.metadataWarning);
  if (!positiveRawBalance(token.totalSupplyRaw)) throw new Error("zkFOL total supply unavailable");
  const holderFetch = await fetchHolderCandidates(token, holderProgress).catch((error) => {
    warnings.push(`zkFOL holders: ${error.message}`);
    return { rows: [], complete: false, source: "unavailable", pages: 0 };
  });
  if (!holderFetch.complete) warnings.push(`zkFOL holder list incomplete${holderFetch.fallbackReason ? `: ${holderFetch.fallbackReason}` : ""}`);
  const verification = await verifyHolders(provider, token, holderFetch.rows, blockTag);
  const tracked = [...new Set([
    CONFIG.v3.pool, CONFIG.v3.migration, ...CONFIG.v3.burns,
    ...CONFIG.v3.wallets.map((row) => row.address)
  ])];
  const holders = await readV3Balances(provider, token, tracked, verification.rows, blockTag);
  let pool = null;
  if (provider) {
    try {
      const pair = new ethers.Contract(CONFIG.v3.pool, UNISWAP_V2_PAIR_ABI, provider);
      const [token0, token1, reserves] = await withTimeout(Promise.all([
        pair.token0({ blockTag }), pair.token1({ blockTag }), pair.getReserves({ blockTag })
      ]), CONFIG.loading.requestTimeoutMs, "zkFOL pool");
      const pairTokens = [token0.toLowerCase(), token1.toLowerCase()];
      if (!pairTokens.includes(token.address.toLowerCase()) || !pairTokens.includes(CONFIG.tokens.weth.address.toLowerCase())) {
        throw new Error("Configured pair is not zkFOL/WETH");
      }
      const first = pairTokens[0] === token.address.toLowerCase();
      const tokenRaw = (first ? reserves.reserve0 : reserves.reserve1).toString();
      const wethRaw = (first ? reserves.reserve1 : reserves.reserve0).toString();
      const tokenAmount = normalizeRaw(tokenRaw, token.decimals);
      const wethAmount = normalizeRaw(wethRaw, 18);
      pool = { address: CONFIG.v3.pool, token0, token1, tokenRaw, wethRaw, tokenAmount, wethAmount, verified: true };
    } catch (error) { warnings.push(`zkFOL pool: ${error.message}`); }
  }
  const unitEth = pool?.tokenAmount > 0 ? pool.wethAmount / pool.tokenAmount : 0;
  const unitUsd = unitEth * (market.ethUsd || 0) || token.indexedUsd || 0;
  onProgress?.("Reading migration and team wallet balances");
  const walletAssets = new Map(CONFIG.v3.wallets.map((row) => [row.address, []]));
  const assetTokens = [
    ...CONFIG.v3.balanceTokens,
    { ...CONFIG.tokens.cult, decimals: 18, unitUsd: market.cultUsd },
    { ...token, unitUsd }
  ];
  let assetsComplete = Boolean(provider);
  if (provider) {
    const results = await Promise.allSettled(assetTokens.map(async (asset) => {
      const live = await readBalancesMulticall(provider, asset.address, [...walletAssets.keys()], blockTag);
      for (const [address, assets] of walletAssets) {
        const balance = live.get(address);
        if (!balance) { assetsComplete = false; continue; }
        const amount = normalizeRaw(balance.toString(), asset.decimals);
        if (!(amount > 0)) continue;
        const price = asset.priceKey ? market[asset.priceKey] || 0 : asset.unitUsd || 0;
        assets.push({ address: asset.address, symbol: asset.symbol, amount, raw: balance.toString(), valueUsd: amount * price });
      }
    }));
    if (results.some((result) => result.status === "rejected")) assetsComplete = false;
    await Promise.all(CONFIG.v3.wallets.map(async (wallet) => {
      try {
        const raw = await withTimeout(provider.getBalance(wallet.address, blockTag), 9000, "Team ETH balance");
        const amount = normalizeRaw(raw.toString(), 18);
        if (amount > 0) walletAssets.get(wallet.address).push({ symbol: "ETH", address: null, raw: raw.toString(), amount, valueUsd: amount * (market.ethUsd || 0) });
      } catch { assetsComplete = false; }
    }));
  }
  if (!assetsComplete) warnings.push("Some tracked wallet balances are unavailable");
  return {
    available: true, token: { ...token, totalSupply: normalizeRaw(token.totalSupplyRaw, token.decimals) },
    holders, pool, unitUsd, unitEth, warnings, blockTag,
    wallets: CONFIG.v3.wallets.map((wallet) => ({ ...wallet, assets: walletAssets.get(wallet.address), assetsComplete })),
    completeness: { loaded: holders.length, total: token.holderCount, complete: holderFetch.complete, source: holderFetch.source, pages: holderFetch.pages },
    verifiedHolders: verification.verified
  };
}

export async function reloadMigrationOutflow({blockTag,market,onProgress,provider}={}){
  const readProvider=provider===undefined?await getReadProvider().catch(()=>null):provider;
  return loadMigrationOutflow({blockTag,market,onProgress,
    getReceipt:readProvider?hash=>withTimeout(readProvider.getTransactionReceipt(hash),9000,"Flow receipt"):null,
    fallbackRequestJson:url=>fetchJson(url,{attempts:1,timeout:15000})});
}

export async function loadUniverseData({ onProgress } = {}) {
  requestProgress = onProgress;
  try {
    return await loadUniverseDataOnce({ onProgress });
  } finally {
    requestProgress = null;
  }
}

async function loadUniverseDataOnce({ onProgress } = {}) {
  const warnings = [];
  onProgress?.("Connecting to Ethereum and market prices");

  let providerResult = await getReadProvider().catch((error) => {
    warnings.push(`RPC: ${error.message}`);
    return null;
  });
  const marketResult = await fetchMarketPrices().catch((error) => {
    warnings.push(`Prices: ${error.message}`);
    return { ethUsd: 0, cultUsdIndexed: 0, cultEthIndexed: 0, enaUsd: 0, idrissUsd: 0, polUsd: 0, source: "unavailable" };
  });
  let blockTag;
  if (providerResult) {
    try {
      blockTag = Math.max(0, (await withTimeout(providerResult.getBlockNumber(), CONFIG.loading.requestTimeoutMs, "Ethereum block number")) - 2);
    } catch (error) {
      warnings.push(`RPC: ${error.message}`);
      providerResult = null;
    }
  }

  onProgress?.("Loading token data and holders");
  const [cultInfoResult, dcultInfoResult] = await Promise.allSettled([
    fetchTokenInfo(CONFIG.tokens.cult, { provider: providerResult, blockTag }),
    fetchTokenInfo(CONFIG.tokens.dcult, { provider: providerResult, blockTag })
  ]);
  const cultInfo = cultInfoResult.status === "fulfilled" ? cultInfoResult.value : { ...CONFIG.tokens.cult, decimals: 18, totalSupplyRaw: "0", holderCount: 0, indexedUsd: 0 };
  const dcultInfo = dcultInfoResult.status === "fulfilled" ? dcultInfoResult.value : { ...CONFIG.tokens.dcult, decimals: 18, totalSupplyRaw: "0", holderCount: 0, indexedUsd: 0 };
  if (cultInfoResult.status === "rejected") warnings.push(`CULT info: ${cultInfoResult.reason.message}`);
  if (dcultInfoResult.status === "rejected") warnings.push(`dCULT info: ${dcultInfoResult.reason.message}`);
  if (cultInfo.metadataWarning) warnings.push(cultInfo.metadataWarning);
  if (dcultInfo.metadataWarning) warnings.push(dcultInfo.metadataWarning);
  const uncxUnclaimablePromise = readUnclaimableState(providerResult, blockTag, cultInfo.decimals);
  const uncxAllocationPromise = readUnicryptAllocationState(providerResult, blockTag, cultInfo.decimals);

  const holderProgress = ({ token, source, page, loaded, total }) => {
    const count = total > 0
      ? `${loaded.toLocaleString("en-CH")} / ${total.toLocaleString("en-CH")}`
      : loaded.toLocaleString("en-CH");
    const pageLabel = page > 0 ? ` · Page ${page}` : "";
    onProgress?.(`${token}: ${count} holders · ${source}${pageLabel}`);
  };
  const [cultCandidatesResult, dcultCandidatesResult] = await Promise.allSettled([
    fetchHolderCandidates(cultInfo, holderProgress),
    fetchHolderCandidates(dcultInfo, holderProgress)
  ]);
  const uncxUnclaimable = await uncxUnclaimablePromise;
  if (uncxUnclaimable.warning) warnings.push(uncxUnclaimable.warning);
  const uncxAllocations = await uncxAllocationPromise;
  if (uncxAllocations.warning) warnings.push(uncxAllocations.warning);
  const emptyHolderFetch = (token) => ({
    rows: [],
    source: "unavailable",
    sourceId: "unavailable",
    complete: false,
    expected: token.holderCount || 0,
    pages: 0,
    fallbackReason: null
  });
  const cultHolderFetch = cultCandidatesResult.status === "fulfilled" ? cultCandidatesResult.value : emptyHolderFetch(cultInfo);
  const dcultHolderFetch = dcultCandidatesResult.status === "fulfilled" ? dcultCandidatesResult.value : emptyHolderFetch(dcultInfo);
  let cultRows = cultHolderFetch.rows;
  let dcultRows = dcultHolderFetch.rows;
  if (cultCandidatesResult.status === "rejected") warnings.push(`CULT holders: ${cultCandidatesResult.reason.message}`);
  if (dcultCandidatesResult.status === "rejected") warnings.push(`dCULT holders: ${dcultCandidatesResult.reason.message}`);
  for (const [token, result] of [["CULT", cultHolderFetch], ["dCULT", dcultHolderFetch]]) {
    if (!result.complete && result.fallbackReason) warnings.push(`${token} holders incomplete: ${result.fallbackReason}`);
  }

  onProgress?.(`Verifying top ${CONFIG.loading.onChainHolderSampleSize} holders at the finalized block`);
  const [cultVerification, dcultVerification] = await Promise.all([
    verifyHolders(providerResult, cultInfo, cultRows, blockTag),
    verifyHolders(providerResult, dcultInfo, dcultRows, blockTag)
  ]);
  cultRows = cultVerification.rows;
  dcultRows = dcultVerification.rows;
  [cultRows, dcultRows] = await Promise.all([
    ensureSpecialBalances(providerResult, cultInfo, cultRows, blockTag),
    ensureSpecialBalances(providerResult, dcultInfo, dcultRows, blockTag)
  ]);
  cultRows = upsertVerifiedVestingBalance(cultRows, cultInfo, uncxUnclaimable);
  if (!cultRows.length && !dcultRows.length) {
    throw new Error(`No indexed or on-chain balances could be loaded. ${warnings.join(" ")}`);
  }

  onProgress?.("Checking Guardians and voting readiness");
  const governance = await readGovernanceState(providerResult, dcultRows, blockTag, onProgress).catch((error) => {
    warnings.push(`Governance filters: ${error.message}`);
    return emptyGovernanceState(blockTag, error.message);
  });
  if (governance.reason && governance.available) warnings.push(`Governance filters: ${governance.reason}`);

  const pool = await fetchPoolState(providerResult, marketResult).catch((error) => {
    warnings.push(`CULT/WETH pool: ${error.message}`);
    return null;
  });
  const cultUsd = pool?.cultUsd || marketResult.cultUsdIndexed || cultInfo.indexedUsd || 0;
  const market = {
    ...marketResult,
    cultUsd,
    cultEth: pool?.cultEth || marketResult.cultEthIndexed || (cultUsd > 0 && marketResult.ethUsd > 0 ? cultUsd / marketResult.ethUsd : 0),
    legacyRvltUsd: 0
  };
  const zkfol = await loadZkfolData(providerResult, blockTag, market, onProgress, holderProgress).catch((error) => ({
    available: false, warnings: [`zkFOL: ${error.message}`], holders: [], wallets: [], pool: null,
    token: { ...CONFIG.tokens.zkfol, totalSupplyRaw: "0", totalSupply: 0 },
    completeness: { complete: false, loaded: 0, total: 0 }
  }));
  warnings.push(...zkfol.warnings);
  const outflowPromise = reloadMigrationOutflow({blockTag,market,onProgress,provider:providerResult})
  .catch(error => ({available:false,complete:false,totals:[],recipients:[],transactions:[],valueUsd:0,
    warnings:[error.message],blockTag}));
  market.legacyRvltUsd = await fetchLegacyRvltPrice(market);

  onProgress?.("Reading LM wallets and positions");
  const lmSettled = await Promise.allSettled(CONFIG.lmWallets.map((wallet) => fetchLmWallet(wallet, providerResult, market)));
  const lmWallets = lmSettled.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    warnings.push(`${CONFIG.lmWallets[index].label}: ${result.reason.message}`);
    return { ...CONFIG.lmWallets[index], assets: [], valueUsd: 0, pricedAssets: 0, positionCount: 0, activePositionCount: 0 };
  });

  onProgress?.("Reading external proposal and community references");
  const portfolio = await loadPortfolioReferences(lmWallets, providerResult, market).catch((error) => ({
    references: [],
    configuredCount: CONFIG.portfolio.references.length,
    valuedCount: 0,
    valueUsd: 0,
    warnings: [`Portfolio references: ${error.message}`],
    complete: false
  }));
  warnings.push(...portfolio.warnings);
  const outflow = await outflowPromise;
  if (!outflow.complete) warnings.push("Migration outflow history is partial; inspect the Outflow card");
  if (outflow.review?.length) warnings.push(`Migration outflow: ${outflow.review.length} contract payments await classification`);
  if (outflow.totals.length && !outflow.valuationComplete) warnings.push("Migration outflow: some asset prices are unavailable");

  const claimableUnicryptAllocations = uncxAllocations.allocations.filter((allocation) => (
    !UNCLAIMABLE_UNCX_OWNER_SET.has(allocation.owner.toLowerCase())
  ));
  const wallets = buildWalletRows(cultRows, dcultRows, market, {
    ...uncxAllocations,
    allocations: claimableUnicryptAllocations
  });
  const specials = specialBalanceRows(cultRows, dcultRows).map((row) => ({
    ...row,
    valueUsd: (row.cult + row.dcult) * market.cultUsd
  }));
  const totalCult = normalizeRaw(cultInfo.totalSupplyRaw, cultInfo.decimals);
  const totalDcult = normalizeRaw(dcultInfo.totalSupplyRaw, dcultInfo.decimals);
  const dcultBackingRow = cultRows.find((row) => (
    row.address.toLowerCase() === CONFIG.tokens.dcult.address.toLowerCase()
  ));
  const dcultBackingCultRaw = dcultBackingRow?.balanceRaw || dcultInfo.totalSupplyRaw;
  const dcultBackingCult = normalizeRaw(dcultBackingCultRaw, cultInfo.decimals) || totalDcult;
  const directBurnedCult = specials.filter((row) => row.role === "burn").reduce((sum, row) => sum + row.cult, 0);
  const unicryptUnclaimableCult = uncxUnclaimable.unclaimableSupply;
  const inactiveCult = directBurnedCult + unicryptUnclaimableCult;
  const activeCult = Math.max(0, totalCult - inactiveCult);
  const unicryptWallets = wallets.filter((wallet) => (
    wallet.unicryptActive && (wallet.cult > 0 || wallet.dcult > 0)
  ));

  return {
    loadedAt: new Date(),
    blockTag,
    providerAvailable: Boolean(providerResult),
    warnings,
    market,
    tokens: {
      cult: {
        ...cultInfo,
        totalSupply: totalCult,
        activeSupply: activeCult,
        burnedSupply: directBurnedCult,
        directBurnedSupply: directBurnedCult,
        unicryptUnclaimableSupply: unicryptUnclaimableCult,
        inactiveSupply: inactiveCult,
        valueUsd: activeCult * market.cultUsd,
        loadedHolders: cultRows.length,
        holderSource: cultHolderFetch.source,
        holderPagesComplete: cultHolderFetch.complete
      },
      dcult: {
        ...dcultInfo,
        totalSupply: totalDcult,
        backingCult: dcultBackingCult,
        backingCultRaw: dcultBackingCultRaw,
        valueUsd: totalDcult * market.cultUsd,
        loadedHolders: dcultRows.length,
        holderSource: dcultHolderFetch.source,
        holderPagesComplete: dcultHolderFetch.complete
      }
    },
    wallets,
    specials,
    pool,
    lm: {
      wallets: lmWallets,
      valueUsd: lmWallets.reduce((sum, wallet) => sum + wallet.valueUsd, 0)
    },
    portfolio,
    zkfol,
    outflow,
    unicrypt: {
      wallets: unicryptWallets,
      valueUsd: unicryptWallets.reduce((sum, wallet) => sum + wallet.valueUsd, 0),
      curatedCount: claimableUnicryptAllocations.length,
      activeAllocationCount: claimableUnicryptAllocations.length,
      allocationBlockTag: uncxAllocations.blockTag,
      allocationVerified: uncxAllocations.verified,
      allocationSource: uncxAllocations.source,
      allocations: claimableUnicryptAllocations,
      vestingContract: uncxUnclaimable.vestingContract,
      custodyAddress: uncxUnclaimable.vestingContract,
      vestingBalance: uncxUnclaimable.vestingBalance,
      vestingBalanceRaw: uncxUnclaimable.vestingBalanceRaw,
      unclaimableLocks: uncxUnclaimable.unclaimableLocks,
      unclaimableSupply: uncxUnclaimable.unclaimableSupply,
      unclaimableRaw: uncxUnclaimable.unclaimableRaw,
      verified: uncxUnclaimable.verified,
      verificationStatus: uncxUnclaimable.verificationStatus,
      verification: uncxUnclaimable.verification
    },
    governance,
    completeness: {
      cult: {
        loaded: cultRows.length,
        total: cultInfo.holderCount,
        allPagesLoaded: cultHolderFetch.complete,
        source: cultHolderFetch.source,
        sourceId: cultHolderFetch.sourceId,
        pages: cultHolderFetch.pages,
        fallbackReason: cultHolderFetch.fallbackReason,
        sampledOnChain: cultVerification.sampled,
        verifiedOnChain: cultVerification.verified,
        zeroBalancesRemoved: cultVerification.zeroRemoved
      },
      dcult: {
        loaded: dcultRows.length,
        total: dcultInfo.holderCount,
        allPagesLoaded: dcultHolderFetch.complete,
        source: dcultHolderFetch.source,
        sourceId: dcultHolderFetch.sourceId,
        pages: dcultHolderFetch.pages,
        fallbackReason: dcultHolderFetch.fallbackReason,
        sampledOnChain: dcultVerification.sampled,
        verifiedOnChain: dcultVerification.verified,
        zeroBalancesRemoved: dcultVerification.zeroRemoved
      },
      verified: [...cultRows, ...dcultRows].filter((row) => row.verified).length,
      verificationPolicy: `Top ${CONFIG.loading.onChainHolderSampleSize} per token plus protocol and UNCX special addresses verified on-chain; remaining holders from the complete Blockscout index.`
    }
  };
}

export function fallbackUniverseData() {
  const uncxUnclaimable = fallbackUnclaimableState(18);
  return {
    loadedAt: new Date(),
    blockTag: null,
    providerAvailable: false,
    warnings: ["Live data is currently unavailable", uncxUnclaimable.warning],
    market: { ethUsd: 0, cultUsd: 0, cultEth: 0, enaUsd: 0, idrissUsd: 0, polUsd: 0, legacyRvltUsd: 0, source: "Fallback model" },
    tokens: {
      cult: { ...CONFIG.tokens.cult, decimals: 18, totalSupply: 0, activeSupply: 0, burnedSupply: 0, directBurnedSupply: 0, unicryptUnclaimableSupply: 0, inactiveSupply: 0, valueUsd: 0, holderCount: 0, loadedHolders: 0, holderSource: "unavailable", holderPagesComplete: false },
      dcult: { ...CONFIG.tokens.dcult, decimals: 18, totalSupply: 0, backingCult: 0, backingCultRaw: "0", valueUsd: 0, holderCount: 0, loadedHolders: 0, holderSource: "unavailable", holderPagesComplete: false }
    },
    wallets: [],
    specials: [
      { address: CONFIG.protocol.treasury, label: "Treasury", role: "treasury", cult: 0, dcult: 0, valueUsd: 0 },
      ...CONFIG.protocol.burns.map((address, index) => ({ address, label: `Burn Wallet 0${index + 1}`, role: "burn", cult: 0, dcult: 0, valueUsd: 0 }))
    ],
    pool: { address: CONFIG.protocol.cultWethPair, label: "CULT / WETH Uniswap V2", cultAmount: 0, wethAmount: 0, valueUsd: 0 },
    lm: { wallets: CONFIG.lmWallets.map((wallet) => ({ ...wallet, assets: [], valueUsd: 0, pricedAssets: 0, positionCount: 0, activePositionCount: 0 })), valueUsd: 0 },
    portfolio: { references: [], configuredCount: CONFIG.portfolio.references.length, valuedCount: 0, valueUsd: 0, warnings: [], complete: false },
    unicrypt: {
      wallets: [],
      valueUsd: 0,
      curatedCount: UNICRYPT_WALLETS.length,
      vestingContract: uncxUnclaimable.vestingContract,
      custodyAddress: uncxUnclaimable.vestingContract,
      vestingBalance: uncxUnclaimable.vestingBalance,
      vestingBalanceRaw: uncxUnclaimable.vestingBalanceRaw,
      unclaimableLocks: [],
      unclaimableSupply: 0,
      unclaimableRaw: "0",
      verified: uncxUnclaimable.verified,
      verificationStatus: uncxUnclaimable.verificationStatus,
      verification: uncxUnclaimable.verification
    },
    governance: emptyGovernanceState(null, "Live governance data is unavailable"),
    completeness: {
      cult: { loaded: 0, total: 0, allPagesLoaded: false, source: "unavailable", sourceId: "unavailable", pages: 0, fallbackReason: null, sampledOnChain: 0, verifiedOnChain: 0, zeroBalancesRemoved: 0 },
      dcult: { loaded: 0, total: 0, allPagesLoaded: false, source: "unavailable", sourceId: "unavailable", pages: 0, fallbackReason: null, sampledOnChain: 0, verifiedOnChain: 0, zeroBalancesRemoved: 0 },
      verified: 0,
      verificationPolicy: `Top ${CONFIG.loading.onChainHolderSampleSize} per token plus protocol and UNCX special addresses verified on-chain; remaining holders from the complete Blockscout index.`
    }
  };
}
