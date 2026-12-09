import { publicRpc } from '../shared/governance-reader.js';

export const PUBLIC_LOG_WINDOW = 10_000;

// One JSON-RPC request per call; a working head request is not proof that the
// same endpoint can answer an archive call or a wider log query.
export function createAnalyticsRpc(rpc = publicRpc, concurrency = 6) {
    const queue = [];
    let active = 0;
    function drain() {
        while (active < concurrency && queue.length) {
            const { method, params, resolve, reject } = queue.shift();
            active++;
            Promise.resolve().then(() => rpc(method, params)).then(resolve, reject).finally(() => {
                active--;
                drain();
            });
        }
    }
    return (method, params) => new Promise((resolve, reject) => {
        queue.push({ method, params, resolve, reject });
        drain();
    });
}

const numberHex = value => '0x' + value.toString(16);

export async function readAnalyticsLogs(filter, chunkSize, request, maxWindow = PUBLIC_LOG_WINDOW) {
    const from = Number(filter.fromBlock), to = Number(filter.toBlock);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0) throw new Error('Invalid governance log range');
    if (from > to) return [];
    const windowSize = Math.min(Number(chunkSize) || maxWindow, maxWindow);
    if (!Number.isSafeInteger(windowSize) || windowSize < 1) throw new Error('Invalid governance log window');
    const output = [];

    async function readWindow(start, end, depth = 0) {
        try {
            const logs = await request('eth_getLogs', [{ ...filter, fromBlock: numberHex(start), toBlock: numberHex(end) }]);
            if (!Array.isArray(logs)) throw new Error('Malformed governance log response');
            if (logs.length >= 10_000) throw new Error('Governance log result too large');
            const seen = new Set();
            for (const log of logs) {
                const block = Number(log?.blockNumber), index = Number(log?.logIndex);
                const key = `${block}:${index}`;
                if (!log || log.removed || log.blockNumber == null || log.logIndex == null
                    || !Number.isSafeInteger(block) || block < start || block > end
                    || !Number.isSafeInteger(index) || index < 0 || seen.has(key)
                    || (filter.address && log.address?.toLowerCase() !== filter.address.toLowerCase())) {
                    throw new Error('Incomplete or inconsistent governance log response');
                }
                seen.add(key);
            }
            output.push(...logs);
        } catch (error) {
            // A quota or outage isn't fixed by recursively multiplying requests.
            if (start >= end || depth >= 5
                || !/query returned more than|response size exceeded|too many results|result too large|range .*exceeds|maximum block range/i.test(error.message)) throw error;
            const mid = Math.floor((start + end) / 2);
            await readWindow(start, mid, depth + 1);
            await readWindow(mid + 1, end, depth + 1);
        }
    }

    for (let start = from; start <= to; start += windowSize) await readWindow(start, Math.min(to, start + windowSize - 1));
    return output;
}
