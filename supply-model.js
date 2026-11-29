/*
 * Exact CULT supply accounting for the packed universe.
 *
 * dCULT's contract balance is deliberately not an atom: its CULT is replaced
 * by the dCULT holders' principal plus a separate backing-reward reserve. All
 * arithmetic stays in integer token units until the display-only Number fields
 * are produced.
 */

const CULT_DECIMALS = 18;
const CULT_SCALE = 10n ** BigInt(CULT_DECIMALS);
const SPECIAL_ROLES = new Set(["burn", "treasury", "pool"]);

function rawInteger(value) {
  if (typeof value === "bigint") return value > 0n ? value : 0n;
  if (typeof value !== "string" && typeof value !== "number") return 0n;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return 0n;
  try {
    const parsed = BigInt(text);
    return parsed > 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
}

function decimalCultToRaw(value) {
  if (value === null || value === undefined) return 0n;
  const match = String(value).trim().match(/^\+?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match || (!match[1] && !match[2])) return 0n;
  const whole = match[1] || "0";
  const fraction = match[2] || "";
  const exponent = Number(match[3] || 0);
  if (!Number.isSafeInteger(exponent)) return 0n;
  const digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, "") || "0";
  const power = CULT_DECIMALS + exponent - fraction.length;
  const coefficient = BigInt(digits);
  return power >= 0
    ? coefficient * (10n ** BigInt(power))
    : coefficient / (10n ** BigInt(-power));
}

function displayAmount(raw) {
  if (raw === 0n) return 0;
  const whole = raw / CULT_SCALE;
  const fraction = String(raw % CULT_SCALE).padStart(CULT_DECIMALS, "0").replace(/0+$/, "");
  const amount = Number(fraction ? `${whole}.${fraction}` : String(whole));
  return Number.isFinite(amount) ? amount : 0;
}

function shortAddress(address) {
  if (!address) return "Unknown holder";
  return address.length > 14 ? `${address.slice(0, 8)}...${address.slice(-6)}` : address;
}

function rowAddress(row) {
  return typeof row?.address === "string" ? row.address.trim() : "";
}

function hasOwn(row, property) {
  return Object.prototype.hasOwnProperty.call(row || {}, property);
}

function rowCultRaw(row) {
  return rawInteger(hasOwn(row, "cultRaw") ? row.cultRaw : row?.raw);
}

function rowDcultRaw(row) {
  return rawInteger(row?.dcultRaw);
}

function compareKeys(first, second) {
  return first.key.localeCompare(second.key);
}

/* Hamilton apportionment avoids assigning every integer rounding unit to the
 * last wallet while still hitting the requested target exactly. */
function apportion(rows, target, rawFor) {
  const allocations = new Map(rows.map((row) => [row.key, 0n]));
  if (target <= 0n || rows.length === 0) return allocations;
  const total = rows.reduce((sum, row) => sum + rawFor(row), 0n);
  if (total <= 0n) return allocations;

  const shares = rows.map((row) => {
    const numerator = rawFor(row) * target;
    return {
      row,
      raw: rawFor(row),
      amount: numerator / total,
      remainder: numerator % total
    };
  });
  let allocated = shares.reduce((sum, share) => sum + share.amount, 0n);
  shares.sort((first, second) => {
    if (first.remainder !== second.remainder) return first.remainder > second.remainder ? -1 : 1;
    if (first.raw !== second.raw) return first.raw > second.raw ? -1 : 1;
    return compareKeys(first.row, second.row);
  });
  for (let index = 0; allocated < target; index += 1) {
    shares[index].amount += 1n;
    allocated += 1n;
  }
  shares.forEach((share) => allocations.set(share.row.key, share.amount));
  return allocations;
}

/*
 * If indexed balances fit, they remain untouched and the unknown difference is
 * explicit. If they exceed the bucket, special balances are protected first,
 * then verified balances, then unverified index balances.
 */
function normalizeBucket(rows, target, rawFor) {
  const allocation = new Map(rows.map((row) => [row.key, 0n]));
  const sourceRaw = rows.reduce((sum, row) => sum + rawFor(row), 0n);
  if (sourceRaw <= target) {
    rows.forEach((row) => allocation.set(row.key, rawFor(row)));
    return {
      allocation,
      sourceRaw,
      holderRaw: sourceRaw,
      reserveRaw: target - sourceRaw,
      adjustedRows: 0
    };
  }

  const groups = [
    rows.filter((row) => row.special),
    rows.filter((row) => !row.special && row.verified),
    rows.filter((row) => !row.special && !row.verified)
  ];
  let remaining = target;
  for (const group of groups) {
    if (remaining <= 0n || group.length === 0) continue;
    const groupRaw = group.reduce((sum, row) => sum + rawFor(row), 0n);
    if (groupRaw <= remaining) {
      group.forEach((row) => allocation.set(row.key, rawFor(row)));
      remaining -= groupRaw;
      continue;
    }
    const scaled = apportion(group, remaining, rawFor);
    group.forEach((row) => allocation.set(row.key, scaled.get(row.key) || 0n));
    remaining = 0n;
  }

  const holderRaw = [...allocation.values()].reduce((sum, raw) => sum + raw, 0n);
  return {
    allocation,
    sourceRaw,
    holderRaw,
    reserveRaw: target - holderRaw,
    adjustedRows: rows.filter((row) => allocation.get(row.key) !== rawFor(row)).length
  };
}

function backingRawFrom(data, totalDcultRaw) {
  const dcult = data?.tokens?.dcult || {};
  if (hasOwn(dcult, "backingCultRaw") && String(dcult.backingCultRaw ?? "").trim() !== "") {
    return rawInteger(dcult.backingCultRaw);
  }
  if (hasOwn(dcult, "backingCult")) return decimalCultToRaw(dcult.backingCult);
  return totalDcultRaw;
}

function atomCategory(row, cultRaw, dcultClaimRaw) {
  if (SPECIAL_ROLES.has(row.role)) return row.role;
  if (cultRaw > 0n && dcultClaimRaw > 0n) return "mixed";
  if (dcultClaimRaw > 0n) return "dcult";
  return "cult";
}

function makeAtom({ id, address = null, label, role, category, cultRaw = 0n, dcultClaimRaw = 0n, verified = false, unicrypt = false, unicryptActive = null, unicryptAllocation = null }) {
  const amountRaw = cultRaw + dcultClaimRaw;
  return {
    id,
    address,
    label,
    role,
    category,
    cultRaw: String(cultRaw),
    dcultClaimRaw: String(dcultClaimRaw),
    amountRaw: String(amountRaw),
    amount: displayAmount(amountRaw),
    cult: displayAmount(cultRaw),
    dcultClaim: displayAmount(dcultClaimRaw),
    verified: Boolean(verified),
    unicrypt: Boolean(unicrypt),
    unicryptActive: unicryptActive == null ? Boolean(unicrypt) : Boolean(unicryptActive),
    unicryptAllocation
  };
}

function reserveAtom(id, label, role, cultRaw, dcultClaimRaw) {
  return makeAtom({
    id,
    label,
    role,
    category: "reserve",
    cultRaw,
    dcultClaimRaw
  });
}

function compareAtoms(first, second) {
  const firstRaw = BigInt(first.amountRaw);
  const secondRaw = BigInt(second.amountRaw);
  if (firstRaw !== secondRaw) return firstRaw > secondRaw ? -1 : 1;
  return first.id.localeCompare(second.id);
}

/**
 * Build the single, exactly conserved collection of spheres used by the total
 * CULT-supply view.
 */
export function buildSupplyAtoms(data = {}) {
  const totalRawValue = rawInteger(data?.tokens?.cult?.totalSupplyRaw);
  const totalDcultRaw = rawInteger(data?.tokens?.dcult?.totalSupplyRaw);
  const backingRawValue = backingRawFrom(data, totalDcultRaw);

  if (backingRawValue > totalRawValue) {
    throw new RangeError("dCULT backing cannot exceed the total CULT supply");
  }
  if (totalDcultRaw > backingRawValue) {
    throw new RangeError("dCULT supply cannot exceed its CULT backing");
  }

  const dcultContract = typeof data?.tokens?.dcult?.address === "string"
    ? data.tokens.dcult.address.trim().toLowerCase()
    : "";
  const records = new Map();
  let sourceRowCount = 0;
  let includedRowCount = 0;
  let excludedDcultContractRows = 0;

  const mergeRow = (row, index, special) => {
    sourceRowCount += 1;
    const address = rowAddress(row);
    const normalizedAddress = address.toLowerCase();
    if (dcultContract && normalizedAddress === dcultContract) {
      excludedDcultContractRows += 1;
      return;
    }
    includedRowCount += 1;
    const key = normalizedAddress || `${special ? "special" : "wallet"}:anonymous:${index}`;
    let record = records.get(key);
    if (!record) {
      record = {
        key,
        address: address || null,
        label: row?.label || shortAddress(address),
        role: "holder",
        special: false,
        verified: Boolean(row?.verified),
        unicrypt: Boolean(row?.unicrypt),
        unicryptActive: hasOwn(row, "unicryptActive")
          ? Boolean(row.unicryptActive)
          : Boolean(row?.unicrypt),
        unicryptAllocation: row?.unicryptAllocation || null,
        cultSourceRaw: 0n,
        dcultSourceRaw: 0n
      };
      records.set(key, record);
    }

    if (special) {
      record.special = true;
      if (typeof row?.role === "string" && row.role) record.role = row.role;
      if (row?.label) record.label = row.label;
      if (address) record.address = address;
      record.verified = true;
      if (hasOwn(row, "cultRaw") || hasOwn(row, "raw")) record.cultSourceRaw = rowCultRaw(row);
      if (hasOwn(row, "dcultRaw")) record.dcultSourceRaw = rowDcultRaw(row);
    } else {
      const cultRaw = rowCultRaw(row);
      const dcultRaw = rowDcultRaw(row);
      if (cultRaw > record.cultSourceRaw) record.cultSourceRaw = cultRaw;
      if (dcultRaw > record.dcultSourceRaw) record.dcultSourceRaw = dcultRaw;
      record.verified = record.verified || Boolean(row?.verified);
      record.unicrypt = record.unicrypt || Boolean(row?.unicrypt);
      record.unicryptActive = record.unicryptActive || Boolean(row?.unicryptActive);
      if (!record.unicryptAllocation && row?.unicryptAllocation) record.unicryptAllocation = row.unicryptAllocation;
      if (record.role === "holder" && typeof row?.role === "string" && row.role) record.role = row.role;
      if ((!record.label || record.label === "Unknown holder") && row?.label) record.label = row.label;
    }
  };

  (Array.isArray(data.wallets) ? data.wallets : []).forEach((row, index) => mergeRow(row, index, false));
  (Array.isArray(data.specials) ? data.specials : []).forEach((row, index) => mergeRow(row, index, true));

  const rows = [...records.values()].sort(compareKeys);
  const directTargetRaw = totalRawValue - backingRawValue;
  const directRows = rows.filter((row) => row.cultSourceRaw > 0n);
  const dcultRows = rows.filter((row) => row.dcultSourceRaw > 0n);
  const direct = normalizeBucket(directRows, directTargetRaw, (row) => row.cultSourceRaw);
  const dcult = normalizeBucket(dcultRows, totalDcultRaw, (row) => row.dcultSourceRaw);

  const atoms = [];
  rows.forEach((row) => {
    const cultRaw = direct.allocation.get(row.key) || 0n;
    const dcultClaimRaw = dcult.allocation.get(row.key) || 0n;
    if (cultRaw + dcultClaimRaw <= 0n) return;
    atoms.push(makeAtom({
      id: `holder:${row.key}`,
      address: row.address,
      label: row.label || shortAddress(row.address),
      role: row.role || "holder",
      category: atomCategory(row, cultRaw, dcultClaimRaw),
      cultRaw,
      dcultClaimRaw,
      verified: row.special || row.verified,
      unicrypt: row.unicrypt,
      unicryptActive: row.unicryptActive,
      unicryptAllocation: row.unicryptAllocation
    }));
  });

  if (direct.reserveRaw > 0n) {
    atoms.push(reserveAtom(
      "reserve:cult-unindexed",
      "Unindexed CULT supply",
      "cult-supply-reserve",
      direct.reserveRaw,
      0n
    ));
  }
  if (dcult.reserveRaw > 0n) {
    atoms.push(reserveAtom(
      "reserve:dcult-unassigned",
      "Unassigned dCULT principal",
      "dcult-holder-reserve",
      0n,
      dcult.reserveRaw
    ));
  }
  const backingRewardRaw = backingRawValue - totalDcultRaw;
  if (backingRewardRaw > 0n) {
    atoms.push(reserveAtom(
      "reserve:dcult-backing-rewards",
      "dCULT backing rewards",
      "dcult-backing-reserve",
      backingRewardRaw,
      0n
    ));
  }

  atoms.sort(compareAtoms);
  const totalAtomRawValue = atoms.reduce((sum, atom) => sum + BigInt(atom.amountRaw), 0n);
  const differenceRawValue = totalRawValue - totalAtomRawValue;
  const reserveAtomCount = atoms.filter((atom) => atom.category === "reserve").length;

  return {
    atoms,
    totalRaw: String(totalRawValue),
    total: displayAmount(totalRawValue),
    backingRaw: String(backingRawValue),
    backing: displayAmount(backingRawValue),
    totalAtomRaw: String(totalAtomRawValue),
    totalAtom: displayAmount(totalAtomRawValue),
    differenceRaw: String(differenceRawValue),
    stats: {
      sourceRowCount,
      uniqueAddressCount: rows.length,
      mergedDuplicateRows: Math.max(0, includedRowCount - rows.length),
      excludedDcultContractRows,
      walletAtomCount: atoms.length - reserveAtomCount,
      reserveAtomCount,
      directTargetRaw: String(directTargetRaw),
      directSourceRaw: String(direct.sourceRaw),
      directHolderRaw: String(direct.holderRaw),
      directReserveRaw: String(direct.reserveRaw),
      directAdjustedRows: direct.adjustedRows,
      dcultTargetRaw: String(totalDcultRaw),
      dcultSourceRaw: String(dcult.sourceRaw),
      dcultHolderRaw: String(dcult.holderRaw),
      dcultReserveRaw: String(dcult.reserveRaw),
      dcultAdjustedRows: dcult.adjustedRows,
      backingRewardRaw: String(backingRewardRaw),
      conserved: differenceRawValue === 0n
    }
  };
}

function strictProjectionRaw(value, label) {
  if (typeof value === "bigint") {
    if (value < 0n) throw new RangeError(`${label} must be zero or positive`);
    return value;
  }
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) throw new TypeError(`${label} must be a non-negative raw integer`);
  return BigInt(text);
}

function projectionAtomRaw(atom, label) {
  const cultRaw = strictProjectionRaw(atom?.cultRaw ?? "0", `${label}.cultRaw`);
  const dcultClaimRaw = strictProjectionRaw(
    atom?.dcultClaimRaw ?? "0",
    `${label}.dcultClaimRaw`
  );
  const amountRaw = strictProjectionRaw(
    atom?.amountRaw ?? cultRaw + dcultClaimRaw,
    `${label}.amountRaw`
  );
  if (amountRaw !== cultRaw + dcultClaimRaw) {
    throw new RangeError(`${label}.amountRaw must equal cultRaw plus dcultClaimRaw`);
  }
  return { cultRaw, dcultClaimRaw, amountRaw };
}

function unclaimableLockRaw(lock, index) {
  for (const key of ["remainingRaw", "amountRaw", "cultRaw", "raw"]) {
    if (!hasOwn(lock, key) || String(lock[key] ?? "").trim() === "") continue;
    return strictProjectionRaw(lock[key], `data.unicrypt.unclaimableLocks[${index}].${key}`);
  }
  if (hasOwn(lock, "amount")) {
    const raw = decimalCultToRaw(lock.amount);
    if (raw > 0n || Number(lock.amount) === 0) return raw;
  }
  throw new TypeError(
    `data.unicrypt.unclaimableLocks[${index}] requires remainingRaw, amountRaw, cultRaw, raw, or amount`
  );
}

function claimableAllocationRaw(allocation, index) {
  for (const key of ["remainingRaw", "amountRaw", "cultRaw", "raw"]) {
    if (!hasOwn(allocation, key) || String(allocation[key] ?? "").trim() === "") continue;
    return strictProjectionRaw(
      allocation[key],
      `data.unicrypt.allocations[${index}].${key}`
    );
  }
  if (hasOwn(allocation, "remaining")) {
    const raw = decimalCultToRaw(allocation.remaining);
    if (raw > 0n || Number(allocation.remaining) === 0) return raw;
  }
  throw new TypeError(
    `data.unicrypt.allocations[${index}] requires remainingRaw, amountRaw, cultRaw, raw, or remaining`
  );
}

function normalizedProjectionAddress(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Project the exact ledger atoms into the physical supply packing.
 *
 * The ledger remains address-based. This pure projection deducts individually
 * attributable unclaimable locks from UNCX custody, replaces the remaining
 * custody balance with one volume-accurate atom per active beneficiary claim,
 * then nests the unclaimable locks and direct burn addresses inside one
 * volume-equivalent physical burn atom. Component metadata remains attached so
 * the UI can disclose every source row without duplicating supply.
 */
export function buildSupplyPackingAtoms(model = {}, data = {}) {
  if (!Array.isArray(model?.atoms)) throw new TypeError("model.atoms must be an array");
  const totalRaw = strictProjectionRaw(model.totalRaw, "model.totalRaw");
  const sourceAtoms = model.atoms.map((atom, index) => {
    if (!atom || typeof atom !== "object") {
      throw new TypeError(`model.atoms[${index}] must be an object`);
    }
    projectionAtomRaw(atom, `model.atoms[${index}]`);
    return { ...atom };
  });
  const unclaimableLocks = Array.isArray(data?.unicrypt?.unclaimableLocks)
    ? data.unicrypt.unclaimableLocks
    : [];
  const claimableAllocations = Array.isArray(data?.unicrypt?.allocations)
    ? data.unicrypt.allocations
    : [];
  const defaultCustodyAddress = data?.unicrypt?.custodyAddress
    ?? data?.unicrypt?.vestingContract;
  const custodyGroups = new Map();
  let unclaimableRaw = 0n;

  const ensureCustodyGroup = (custodyAddress, label) => {
    const custodyKey = normalizedProjectionAddress(custodyAddress);
    if (!custodyKey) throw new TypeError(`${label}.custodyAddress is required`);
    let group = custodyGroups.get(custodyKey);
    if (!group) {
      group = {
        custodyAddress: String(custodyAddress).trim(),
        locks: [],
        claims: [],
        amountRaw: 0n
      };
      custodyGroups.set(custodyKey, group);
    }
    return { custodyKey, group };
  };

  unclaimableLocks.forEach((lock, index) => {
    if (!lock || typeof lock !== "object") {
      throw new TypeError(`data.unicrypt.unclaimableLocks[${index}] must be an object`);
    }
    const amountRaw = unclaimableLockRaw(lock, index);
    if (amountRaw === 0n) return;
    const custodyAddress = lock.custodyAddress ?? lock.custody ?? defaultCustodyAddress;
    const { group } = ensureCustodyGroup(
      custodyAddress,
      `data.unicrypt.unclaimableLocks[${index}]`
    );
    group.amountRaw += amountRaw;
    group.locks.push({ lock, index, amountRaw });
    unclaimableRaw += amountRaw;
  });

  const unclaimableOwnerKeys = new Set(unclaimableLocks.map((lock) => (
    normalizedProjectionAddress(lock.ownerAddress ?? lock.owner)
  )).filter(Boolean));
  let excludedUnclaimableAllocationCount = 0;
  claimableAllocations.forEach((allocation, index) => {
    if (!allocation || typeof allocation !== "object") {
      throw new TypeError(`data.unicrypt.allocations[${index}] must be an object`);
    }
    const ownerAddress = allocation.ownerAddress ?? allocation.owner ?? allocation.address;
    const ownerKey = normalizedProjectionAddress(ownerAddress);
    if (!ownerKey) throw new TypeError(`data.unicrypt.allocations[${index}].owner is required`);
    if (unclaimableOwnerKeys.has(ownerKey)) {
      excludedUnclaimableAllocationCount += 1;
      return;
    }
    const amountRaw = claimableAllocationRaw(allocation, index);
    if (amountRaw === 0n) return;
    const custodyAddress = allocation.custodyAddress
      ?? allocation.custody
      ?? defaultCustodyAddress;
    const { group } = ensureCustodyGroup(
      custodyAddress,
      `data.unicrypt.allocations[${index}]`
    );
    group.claims.push({
      key: `${ownerKey}:${index}`,
      allocation,
      index,
      ownerAddress: String(ownerAddress).trim(),
      ownerKey,
      amountRaw
    });
  });

  const custodyAdjustments = new Map();
  for (const [custodyKey, group] of custodyGroups) {
    const matches = sourceAtoms.filter((atom) => (
      normalizedProjectionAddress(atom.address) === custodyKey
    ));
    if (matches.length !== 1) {
      throw new RangeError(
        `UNCX custody ${group.custodyAddress} must match exactly one physical Unicrypt atom; found ${matches.length}`
      );
    }
    const custodyAtom = matches[0];
    const custodyRaw = projectionAtomRaw(custodyAtom, `UNCX custody ${group.custodyAddress}`);
    if (group.amountRaw > custodyRaw.cultRaw) {
      throw new RangeError(
        `Unclaimable lock amount ${group.amountRaw} exceeds UNCX custody ${custodyRaw.cultRaw} at ${group.custodyAddress}`
      );
    }
    const remainingCultRaw = custodyRaw.cultRaw - group.amountRaw;
    const claimSourceRaw = group.claims.reduce((sum, claim) => sum + claim.amountRaw, 0n);
    const claimAllocation = claimSourceRaw > 0n && remainingCultRaw > 0n
      ? apportion(group.claims, remainingCultRaw, (claim) => claim.amountRaw)
      : new Map(group.claims.map((claim) => [claim.key, 0n]));
    custodyAdjustments.set(custodyKey, {
      source: custodyAtom,
      remainingCultRaw,
      dcultClaimRaw: custodyRaw.dcultClaimRaw,
      claimSourceRaw,
      claimAllocation,
      group
    });
  }

  const projectedAtoms = [];
  let claimAtomCount = 0;
  let claimSourceRaw = 0n;
  let claimProjectedRaw = 0n;
  let adjustedClaimCount = 0;
  for (const atom of sourceAtoms) {
    const custodyKey = normalizedProjectionAddress(atom.address);
    const adjustment = custodyAdjustments.get(custodyKey);
    if (!adjustment) {
      projectedAtoms.push(atom);
      continue;
    }
    const splitIntoClaims = adjustment.claimSourceRaw > 0n;
    const retainedCustodyCultRaw = splitIntoClaims ? 0n : adjustment.remainingCultRaw;
    const remainingAmountRaw = retainedCustodyCultRaw + adjustment.dcultClaimRaw;
    if (remainingAmountRaw > 0n) {
      projectedAtoms.push({
        ...atom,
        cultRaw: String(retainedCustodyCultRaw),
        dcultClaimRaw: String(adjustment.dcultClaimRaw),
        amountRaw: String(remainingAmountRaw),
        amount: displayAmount(remainingAmountRaw),
        cult: displayAmount(retainedCustodyCultRaw),
        dcultClaim: displayAmount(adjustment.dcultClaimRaw),
        unicrypt: true,
        unicryptActive: true
      });
    }

    if (splitIntoClaims) {
      adjustment.group.claims.forEach((claim) => {
        const representedRaw = adjustment.claimAllocation.get(claim.key) || 0n;
        if (representedRaw <= 0n) return;
        const matchingOwnerAtom = sourceAtoms.find((candidate) => (
          normalizedProjectionAddress(candidate.address) === claim.ownerKey
          && candidate !== atom
        ));
        const ownerLabel = claim.allocation.label
          || matchingOwnerAtom?.label
          || shortAddress(claim.ownerAddress);
        const claimAtom = makeAtom({
          id: `unicrypt-claim:${claim.ownerKey}`,
          address: claim.ownerAddress,
          label: `UNCX claim · ${ownerLabel}`,
          role: "unicrypt-claim",
          category: "cult",
          cultRaw: representedRaw,
          dcultClaimRaw: 0n,
          verified: Boolean(data?.unicrypt?.allocationVerified),
          unicrypt: true,
          unicryptActive: true,
          unicryptAllocation: claim.allocation
        });
        projectedAtoms.push({
          ...claimAtom,
          custodyAddress: adjustment.group.custodyAddress,
          custody: adjustment.group.custodyAddress,
          ownerAddress: claim.ownerAddress,
          owner: claim.ownerAddress,
          claimSourceRaw: String(claim.amountRaw),
          claimRepresentedRaw: String(representedRaw),
          claimAdjusted: representedRaw !== claim.amountRaw
        });
        claimAtomCount += 1;
        claimSourceRaw += claim.amountRaw;
        claimProjectedRaw += representedRaw;
        if (representedRaw !== claim.amountRaw) adjustedClaimCount += 1;
      });
    }

    adjustment.group.locks.forEach(({ lock, index, amountRaw }) => {
      const ownerAddress = lock.ownerAddress ?? lock.owner ?? null;
      const lockId = lock.lockId ?? lock.lock ?? lock.id ?? index;
      projectedAtoms.push({
        id: `unicrypt-burn:${custodyKey}:${String(lockId)}`,
        address: ownerAddress || null,
        label: lock.label || `Unclaimable UNCX lock ${String(lockId)}`,
        role: "unicrypt-burn",
        category: "burn",
        cultRaw: String(amountRaw),
        dcultClaimRaw: "0",
        amountRaw: String(amountRaw),
        amount: displayAmount(amountRaw),
        cult: displayAmount(amountRaw),
        dcultClaim: 0,
        verified: Boolean(lock.verified),
        unicrypt: true,
        unclaimable: true,
        ownerAddress,
        owner: ownerAddress,
        lockId,
        custodyAddress: adjustment.group.custodyAddress,
        custody: adjustment.group.custodyAddress,
        reason: lock.reason ?? null,
        lockMetadata: { ...lock }
      });
    });
  }

  const directBurnAtoms = projectedAtoms.filter((atom) => atom.role === "burn");
  const unicryptBurnAtoms = projectedAtoms.filter((atom) => atom.role === "unicrypt-burn");
  const inactiveSourceAtoms = [...directBurnAtoms, ...unicryptBurnAtoms];
  let directBurnRaw = 0n;
  let inactiveAggregateRaw = 0n;
  if (inactiveSourceAtoms.length) {
    let inactiveCultRaw = 0n;
    let inactiveDcultClaimRaw = 0n;
    inactiveSourceAtoms.forEach((atom, index) => {
      const raw = projectionAtomRaw(atom, `inactive source atom ${index}`);
      inactiveCultRaw += raw.cultRaw;
      inactiveDcultClaimRaw += raw.dcultClaimRaw;
      inactiveAggregateRaw += raw.amountRaw;
    });
    directBurnRaw = directBurnAtoms.reduce((sum, atom, index) => (
      sum + projectionAtomRaw(atom, `direct burn atom ${index}`).amountRaw
    ), 0n);
    for (let index = projectedAtoms.length - 1; index >= 0; index -= 1) {
      if (["burn", "unicrypt-burn"].includes(projectedAtoms[index].role)) {
        projectedAtoms.splice(index, 1);
      }
    }
    projectedAtoms.push({
      id: "burn:aggregate",
      address: null,
      label: "Burn Aggregate",
      role: "burn",
      category: "burn",
      cultRaw: String(inactiveCultRaw),
      dcultClaimRaw: String(inactiveDcultClaimRaw),
      amountRaw: String(inactiveAggregateRaw),
      amount: displayAmount(inactiveAggregateRaw),
      cult: displayAmount(inactiveCultRaw),
      dcultClaim: displayAmount(inactiveDcultClaimRaw),
      verified: inactiveSourceAtoms.every((atom) => atom.verified === true),
      unicrypt: false,
      containsUnicrypt: unicryptBurnAtoms.length > 0,
      unclaimable: unicryptBurnAtoms.length > 0,
      components: inactiveSourceAtoms.map((atom) => {
        const isUnicryptBurn = atom.role === "unicrypt-burn";
        const ownerAddress = atom.ownerAddress ?? atom.owner ?? atom.address ?? null;
        const custodyAddress = atom.custodyAddress ?? atom.custody ?? null;
        return {
          ...atom,
          type: isUnicryptBurn ? "unicrypt-unclaimable-lock" : "direct-burn-address",
          origin: isUnicryptBurn ? "unicrypt-custody" : "ledger",
          ownerAddress,
          owner: atom.owner ?? ownerAddress,
          lockId: atom.lockId ?? null,
          custodyAddress,
          custody: atom.custody ?? custodyAddress
        };
      })
    });
  }

  projectedAtoms.sort(compareAtoms);
  const projectedRaw = projectedAtoms.reduce((sum, atom, index) => (
    sum + projectionAtomRaw(atom, `projected atom ${index}`).amountRaw
  ), 0n);
  if (projectedRaw !== totalRaw) {
    throw new RangeError(
      `Projected packing raw total ${projectedRaw} does not match model.totalRaw ${totalRaw}`
    );
  }

  return {
    ...model,
    atoms: projectedAtoms,
    totalAtomRaw: String(projectedRaw),
    totalAtom: displayAmount(projectedRaw),
    differenceRaw: String(totalRaw - projectedRaw),
    stats: {
      ...(model.stats || {}),
      sourceAtomCount: sourceAtoms.length,
      projectedAtomCount: projectedAtoms.length,
      unicryptCustodySourceCount: custodyAdjustments.size,
      unicryptCustodyRemainderCount: [...custodyAdjustments.values()].filter((adjustment) => (
        (adjustment.claimSourceRaw <= 0n ? adjustment.remainingCultRaw : 0n)
          + adjustment.dcultClaimRaw > 0n
      )).length,
      unicryptClaimSourceCount: claimableAllocations.length,
      unicryptClaimExcludedUnclaimableCount: excludedUnclaimableAllocationCount,
      unicryptClaimAtomCount: claimAtomCount,
      unicryptClaimSourceRaw: String(claimSourceRaw),
      unicryptClaimProjectedRaw: String(claimProjectedRaw),
      unicryptClaimAdjustedCount: adjustedClaimCount,
      unclaimableLockSourceCount: unclaimableLocks.length,
      unclaimableLockAtomCount: 0,
      unclaimableLockComponentCount: unicryptBurnAtoms.length,
      unclaimableRaw: String(unclaimableRaw),
      directBurnSourceCount: directBurnAtoms.length,
      directBurnAggregateCount: directBurnAtoms.length ? 1 : 0,
      directBurnRaw: String(directBurnRaw),
      inactiveSourceCount: inactiveSourceAtoms.length,
      inactiveAggregateCount: inactiveSourceAtoms.length ? 1 : 0,
      inactiveAggregateComponentCount: inactiveSourceAtoms.length,
      inactiveAggregateRaw: String(inactiveAggregateRaw),
      projectedRaw: String(projectedRaw),
      conserved: projectedRaw === totalRaw
    }
  };
}
