import { DCULT_TOKEN_ADDRESS, GOVERNOR_BRAVO_ADDRESS } from '../contracts.js';

const PUBLIC_RPCS = ['https://mainnet.gateway.tenderly.co', 'https://rpc.mevblocker.io', 'https://ethereum.publicnode.com', 'https://eth.drpc.org'];
const CHECKPOINT_URL = new URL('../governance/dcult-snapshot-checkpoint.json', import.meta.url);
const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11';
const ZERO = '0x' + '0'.repeat(40);
const MAX_RANGE = 4_096;
const asKey = value => String(value || '').toLowerCase();
const hex = value => '0x' + Number(value).toString(16);
const eventOrder = (a, b) => Number(a.blockNumber) - Number(b.blockNumber)
    || Number(a.transactionIndex) - Number(b.transactionIndex) || Number(a.logIndex) - Number(b.logIndex);
let requestId = 0;

async function publicRpc(method, params) {
    const errors = [];
    for (const url of PUBLIC_RPCS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6_000);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
            const reply = await response.json();
            if (reply.error || reply.result == null) throw new Error(reply.error?.message || 'Missing RPC result');
            return reply.result;
        } catch (error) {
            errors.push(error.message);
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error(errors.join(' · '));
}

export function hasCompleteProposalVoteIndex(record) {
    const proposal = record?.proposal;
    const scanned = Number(record?.scannedToBlock || 0);
    const end = Number(proposal?.endBlock || 0);
    return Boolean(!record?.scanError && record?.delegateDutyIndexed && record?.holderMetricsIndexed
        && record.delegateDuty && Array.isArray(record.voteEvents) && end > 0
        && (scanned >= end || (record.finalizedCancellation === true && proposal.canceled === true)));
}

export function mergeProposalVoteEvents(earlier, later) {
    const events = new Map();
    for (const event of [...earlier, ...later]) {
        events.set(`${asKey(event.transactionHash)}:${Number(event.logIndex)}`, event);
    }
    return [...events.values()].sort(eventOrder);
}

export function matchesProposalVoteTally(events, proposal) {
    const tally = [0n, 0n, 0n];
    for (const event of events) {
        const side = Number(event.support);
        if (!Number.isInteger(side) || side < 0 || side > 2) return false;
        tally[side] += BigInt(event.votes);
    }
    return [proposal.againstVotes, proposal.forVotes, proposal.abstainVotes]
        .every((value, index) => tally[index] === BigInt(value));
}

// The staking snapshot identifies eligible delegatees and the stake attached to
// them; VoteCast logs (not the historical absent/voted bucket) determine duty.
export function classifyProposalDelegateDuty(duty, voteEvents) {
    const delegates = new Map();
    for (const row of [...(duty?.votedDelegates || []), ...(duty?.absentDelegates || [])]) {
        delegates.set(asKey(row.delegatee), row);
    }
    const votes = new Map();
    for (const event of voteEvents) {
        const voter = asKey(event.voter);
        if (!votes.has(voter) && BigInt(event.votes) > 0n) votes.set(voter, event);
    }
    const votedDelegates = [], absentDelegates = [];
    for (const [address, row] of delegates) {
        const vote = votes.get(address);
        (vote ? votedDelegates : absentDelegates).push({
            ...row, support: vote ? Number(vote.support) : null, votes: vote ? String(vote.votes) : '0',
        });
    }
    function byPower(a, b) {
        const diff = BigInt(b.delegatedPower) - BigInt(a.delegatedPower);
        return diff < 0n ? -1 : diff > 0n ? 1 : asKey(a.delegatee).localeCompare(asKey(b.delegatee));
    }
    votedDelegates.sort(byPower);
    absentDelegates.sort(byPower);
    const wallets = rows => rows.reduce((sum, row) => sum + Number(row.delegatorCount || 0), 0);
    const power = rows => rows.reduce((sum, row) => sum + BigInt(row.delegatedPower), 0n);
    const votedPower = power(votedDelegates), absentPower = power(absentDelegates);
    return {
        activeDelegateCount: delegates.size, votedDelegateCount: votedDelegates.length, absentDelegateCount: absentDelegates.length,
        activeDelegatorCount: wallets(votedDelegates) + wallets(absentDelegates),
        votedDelegatorCount: wallets(votedDelegates), absentDelegatorCount: wallets(absentDelegates),
        activeDelegatedPower: String(votedPower + absentPower), votedDelegatedPower: String(votedPower), absentDelegatedPower: String(absentPower),
        votedDelegates, absentDelegates,
    };
}

function voteIndexStorage() {
    let dbPromise;
    function open() {
        if (!globalThis.indexedDB) return Promise.resolve(null);
        if (!dbPromise) dbPromise = new Promise(resolve => {
            const request = indexedDB.open('cultHubProposalVotes', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('proposals');
            request.onsuccess = () => resolve(request.result);
            request.onerror = request.onblocked = () => resolve(null);
        }).catch(() => null);
        return dbPromise;
    }
    return {
        async get(id) {
            const db = await open();
            if (!db) return undefined;
            return new Promise(resolve => {
                const request = db.transaction('proposals').objectStore('proposals').get(id);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => resolve(undefined);
            }).catch(() => undefined);
        },
        async put(id, row) {
            const db = await open();
            if (!db) return;
            await new Promise(resolve => {
                const transaction = db.transaction('proposals', 'readwrite');
                const store = transaction.objectStore('proposals');
                const previous = store.get(id);
                previous.onsuccess = () => {
                    if (!previous.result || row.scannedToBlock >= previous.result.scannedToBlock) store.put(row, id);
                };
                transaction.oncomplete = transaction.onerror = transaction.onabort = () => resolve();
            }).catch(() => {});
        },
    };
}

async function fetchCheckpoint() {
    const response = await fetch(CHECKPOINT_URL, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`Snapshot checkpoint HTTP ${response.status}`);
    return response.json();
}

export function createProposalVoteIndex({ ethers, rpc = publicRpc, readCheckpoint = fetchCheckpoint, storage = voteIndexStorage() }) {
    const { Interface } = ethers.utils;
    const governor = new Interface([
        'function proposals(uint256) view returns (uint256 id,address proposer,uint256 eta,uint256 startBlock,uint256 endBlock,uint256 forVotes,uint256 againstVotes,uint256 abstainVotes,bool canceled,bool executed)',
        'function state(uint256) view returns (uint8)',
        'event VoteCast(address indexed voter,uint256 proposalId,uint8 support,uint256 votes,string reason)',
    ]);
    const dcult = new Interface([
        'function highestStakerInPool(uint256,uint256) view returns (uint256 deposited,address addr)',
        'function totalSupply() view returns (uint256)',
        'function balanceOf(address) view returns (uint256)',
        'function delegates(address) view returns (address)',
        'event Transfer(address indexed from,address indexed to,uint256 value)',
        'event DelegateChanged(address indexed delegator,address indexed fromDelegate,address indexed toDelegate)',
    ]);
    const multicall = new Interface([
        'function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) view returns (tuple(bool success,bytes returnData)[] returnData)',
    ]);
    const request = (target, abi, name, args = []) => ({ target, abi, name, args });
    const g = (name, args) => request(GOVERNOR_BRAVO_ADDRESS, governor, name, args);
    const d = (name, args) => request(DCULT_TOKEN_ADDRESS, dcult, name, args);
    const inFlight = new Map();
    const logCache = new Map();
    let headPromise, headExpires = 0, snapshotQueue = Promise.resolve(), checkpoint;

    function finalizedHead() {
        if (headPromise && Date.now() < headExpires) return headPromise;
        headExpires = Date.now() + 20_000;
        headPromise = rpc('eth_getBlockByNumber', ['finalized', false]).then(block => {
            const number = Number(block?.number);
            if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Finalized block unavailable');
            return number;
        }).catch(error => {
            headPromise = null;
            throw error;
        });
        return headPromise;
    }

    async function readMany(calls, block) {
        const input = calls.map(({ target, abi, name, args }) => ({
            target, allowFailure: false, callData: abi.encodeFunctionData(name, args),
        }));
        const raw = await rpc('eth_call', [{ to: MULTICALL, data: multicall.encodeFunctionData('aggregate3', [input]) }, hex(block)]);
        const results = multicall.decodeFunctionResult('aggregate3', raw)[0];
        if (results.length !== calls.length || results.some(item => !item.success)) throw new Error('Incomplete chain read');
        return results.map(({ returnData }, i) => calls[i].abi.decodeFunctionResult(calls[i].name, returnData));
    }

    function logRange(address, topic, from, to) {
        const key = `${address}:${topic}:${from}:${to}`;
        if (logCache.has(key)) return logCache.get(key);
        const pending = rpc('eth_getLogs', [{ address, topics: [topic], fromBlock: hex(from), toBlock: hex(to) }])
            .then(logs => {
                if (!Array.isArray(logs) || logs.some(log => log.removed || asKey(log.address) !== asKey(address)
                    || !Number.isSafeInteger(Number(log.blockNumber)) || Number(log.blockNumber) < from || Number(log.blockNumber) > to)) {
                    throw new Error('Unexpected event range returned');
                }
                return logs;
            }).catch(async error => {
                logCache.delete(key);
                if (to - from < 100 || !/blocks? range|ranges over|too many results|response size|query returned/i.test(error.message)) throw error;
                const mid = Math.floor((from + to) / 2);
                return (await logRange(address, topic, from, mid)).concat(await logRange(address, topic, mid + 1, to));
            });
        logCache.set(key, pending);
        if (logCache.size > 160) logCache.delete(logCache.keys().next().value);
        return pending;
    }

    async function logs(address, topic, from, to) {
        const result = [];
        // Fixed block boundaries let contemporaneous proposals reuse a request.
        for (let start = from; start <= to;) {
            const end = Math.min(to, (Math.floor(start / MAX_RANGE) + 1) * MAX_RANGE - 1);
            result.push(...await logRange(address, topic, start, end));
            start = end + 1;
        }
        return result;
    }

    async function votesFor(proposal, from, to) {
        return (await logs(GOVERNOR_BRAVO_ADDRESS, governor.getEventTopic('VoteCast'), from, to))
            .map(log => ({ log, args: governor.parseLog(log).args }))
            .filter(({ args }) => args.proposalId.toString() === String(proposal.id))
            .map(({ log, args }) => ({
                voter: args.voter, proposalId: args.proposalId.toString(), support: Number(args.support),
                votes: args.votes.toString(), reason: args.reason, transactionHash: log.transactionHash,
                blockNumber: Number(log.blockNumber), transactionIndex: Number(log.transactionIndex), logIndex: Number(log.logIndex),
            }));
    }

    function snapshotAt(block) {
        const next = snapshotQueue.then(async () => {
            if (!checkpoint) checkpoint = await readCheckpoint();
            if (asKey(checkpoint.token) !== asKey(DCULT_TOKEN_ADDRESS) || block < checkpoint.checkpointBlock
                || !Array.isArray(checkpoint.events) || !Array.isArray(checkpoint.balances) || !Array.isArray(checkpoint.delegates)) {
                throw new Error('No verified dCULT checkpoint for this proposal');
            }
            if (block > checkpoint.throughBlock) {
                const from = checkpoint.throughBlock + 1;
                const [transfers, delegations] = await Promise.all([
                    logs(DCULT_TOKEN_ADDRESS, dcult.getEventTopic('Transfer'), from, block),
                    logs(DCULT_TOKEN_ADDRESS, dcult.getEventTopic('DelegateChanged'), from, block),
                ]);
                const delta = [...transfers, ...delegations].sort(eventOrder).map(log => {
                    const event = dcult.parseLog(log), args = event.args;
                    return event.name === 'Transfer'
                        ? [Number(log.blockNumber), asKey(args.from), asKey(args.to), args.value.toString()]
                        : [Number(log.blockNumber), asKey(args.delegator), asKey(args.toDelegate)];
                });
                checkpoint = { ...checkpoint, throughBlock: block, events: checkpoint.events.concat(delta) };
            }
            const balances = new Map(checkpoint.balances.map(([address, value]) => [asKey(address), BigInt(value)]));
            const delegates = new Map(checkpoint.delegates.map(([address, target]) => [asKey(address), asKey(target)]));
            for (const [at, from, to, value] of checkpoint.events) {
                if (at > block) break;
                if (value === undefined) delegates.set(from, to);
                else {
                    if (from !== ZERO) balances.set(from, (balances.get(from) || 0n) - BigInt(value));
                    if (to !== ZERO) balances.set(to, (balances.get(to) || 0n) + BigInt(value));
                }
            }
            return { balances, delegates };
        });
        snapshotQueue = next.catch(() => {});
        return next;
    }

    async function buildSnapshot(block) {
        const [ledger, [supply, ...seats]] = await Promise.all([
            snapshotAt(block), readMany([d('totalSupply'), ...Array.from({ length: 50 }, (_, i) => d('highestStakerInPool', [0, i]))], block),
        ]);
        const guardians = new Set(seats.map(seat => asKey(seat.addr)));
        const rows = new Map();
        let total = 0n, holderCount = 0, readyCount = 0, readySupply = 0n;
        let guardianCount = 0, guardianReadyCount = 0, guardianSupply = 0n, guardianReadySupply = 0n;
        for (const [address, balance] of ledger.balances) {
            if (balance < 0n) throw new Error('Invalid stake checkpoint');
            if (balance === 0n) continue;
            total += balance;
            holderCount++;
            const delegate = ledger.delegates.get(address) || ZERO;
            if (guardians.has(address)) {
                guardianCount++;
                guardianSupply += balance;
                if (delegate !== ZERO) {
                    guardianReadyCount++;
                    guardianReadySupply += balance;
                }
            }
            if (delegate === ZERO) continue;
            readyCount++;
            readySupply += balance;
            if (delegate === address) continue;
            if (!rows.has(delegate)) rows.set(delegate, { power: 0n, delegators: [] });
            const row = rows.get(delegate);
            row.power += balance;
            row.delegators.push({ delegator: address, balance: String(balance) });
        }
        if (total !== BigInt(supply[0].toString())) throw new Error('Stake checkpoint does not match on-chain supply');
        const absentDelegates = [...rows].map(([delegatee, row]) => {
            const ownBalance = ledger.balances.get(delegatee) || 0n;
            const ownDelegate = ledger.delegates.get(delegatee) || ZERO;
            const ownVotingPower = ownDelegate === delegatee ? ownBalance : 0n;
            return {
                delegatee, delegators: row.delegators.sort((a, b) => {
                    const diff = BigInt(b.balance) - BigInt(a.balance);
                    return diff < 0n ? -1 : diff > 0n ? 1 : a.delegator.localeCompare(b.delegator);
                }),
                delegatorCount: row.delegators.length, delegatedPower: String(row.power),
                ownBalance: String(ownBalance), ownDelegate, ownVotingPower: String(ownVotingPower),
                combinedVotingPower: String(ownVotingPower + row.power),
            };
        });
        return {
            holderMetricsIndexed: true, snapshotTotalSupply: String(total), snapshotHolderCount: holderCount,
            snapshotReadyHolderCount: readyCount, snapshotReadyDcultSupply: String(readySupply),
            snapshotGuardianHolderCount: guardianCount, snapshotGuardianReadyHolderCount: guardianReadyCount,
            snapshotGuardianDcultSupply: String(guardianSupply), snapshotGuardianReadyDcultSupply: String(guardianReadySupply),
            delegateDuty: { absentDelegates },
        };
    }

    async function zeroWalletsFor(events, cached, snapshot, head) {
        const existing = new Map((cached || []).map(row => [asKey(row.voter), row]));
        const zero = new Map();
        for (const event of events) {
            const voter = asKey(event.voter);
            if (!zero.has(voter) && BigInt(event.votes) === 0n) zero.set(voter, event);
        }
        const missing = [...zero].filter(([voter, event]) => existing.get(voter)?.transactionHash !== event.transactionHash);
        for (let offset = 0; offset < missing.length; offset += 20) {
            const batch = missing.slice(offset, offset + 20);
            const calls = batch.flatMap(([voter]) => [d('balanceOf', [voter]), d('delegates', [voter])]);
            const [before, after] = await Promise.all([readMany(calls, snapshot), readMany(calls, head)]);
            batch.forEach(([voter, event], i) => existing.set(voter, {
                ...event, source: 'VoteCast', snapshotBalance: before[i * 2][0].toString(), snapshotDelegate: before[i * 2 + 1][0],
                currentBalance: after[i * 2][0].toString(), currentDelegate: after[i * 2 + 1][0],
            }));
        }
        return [...zero.keys()].map(voter => existing.get(voter));
    }

    async function catchUp(proposal, published) {
        const { id, startBlock, endBlock } = proposal;
        const start = Number(startBlock), end = Number(endBlock);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start) return published;
        const key = String(id), persisted = await storage.get(key);
        const matchesWindow = row => row && Number(row.proposal?.startBlock) === start && Number(row.proposal?.endBlock) === end;
        let base = matchesWindow(published) ? published : undefined;
        if (matchesWindow(persisted) && (!base || persisted.scannedToBlock >= base.scannedToBlock)) base = persisted;
        if (hasCompleteProposalVoteIndex(base)) return { ...base, proposal: { ...proposal, ...base.proposal, state: proposal.state } };
        const head = await finalizedHead();
        if (head < start) return base;
        const target = Math.min(head, end);
        const [chain, [state]] = await readMany([g('proposals', [id]), g('state', [id])], head);
        if (Number(chain.id) !== Number(id) || Number(chain.startBlock) !== start || Number(chain.endBlock) !== end) {
            throw new Error('Proposal voting window does not match Ethereum');
        }
        const confirmed = {
            id: Number(id), proposer: chain.proposer, eta: chain.eta.toString(), startBlock: String(start), endBlock: String(end),
            forVotes: chain.forVotes.toString(), againstVotes: chain.againstVotes.toString(), abstainVotes: chain.abstainVotes.toString(),
            executed: chain.executed, canceled: chain.canceled, state: Number(state),
        };
        const cursor = Math.max(start - 1, Number(base?.scannedToBlock || 0));
        if (cursor > target) return base;
        let voteEvents = mergeProposalVoteEvents(base?.voteEvents || [], await votesFor(confirmed, cursor + 1, target));
        // A provider returning a truncated result must not turn a voter into an absence.
        if (!matchesProposalVoteTally(voteEvents, confirmed) && cursor >= start) {
            logCache.clear();
            voteEvents = mergeProposalVoteEvents([], await votesFor(confirmed, start, target));
        }
        if (!matchesProposalVoteTally(voteEvents, confirmed)) throw new Error('Vote log coverage does not match the on-chain tally');
        const [snapshot, zeroWallets] = await Promise.all([
            base?.holderMetricsIndexed && base?.delegateDutyIndexed && base.delegateDuty ? base : buildSnapshot(start),
            zeroWalletsFor(voteEvents, base?.zeroWallets, start, head),
        ]);
        const record = {
            ...snapshot, id: Number(id), proposal: confirmed, title: base?.title || `Proposal #${id}`,
            voteEvents, zeroWallets, scannedToBlock: target, scanError: '', finalizedCancellation: confirmed.canceled,
            delegateDutyIndexed: true, delegateDuty: classifyProposalDelegateDuty(snapshot.delegateDuty, voteEvents),
        };
        await storage.put(key, record);
        return record;
    }

    return {
        catchUp(proposal, published) {
            const key = String(proposal.id);
            if (inFlight.has(key)) return inFlight.get(key);
            const pending = catchUp(proposal, published).finally(() => inFlight.delete(key));
            inFlight.set(key, pending);
            return pending;
        },
    };
}
