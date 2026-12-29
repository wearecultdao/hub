const PUBLIC_RPCS = ['https://mainnet.gateway.tenderly.co', 'https://ethereum.publicnode.com', 'https://eth.drpc.org', 'https://rpc.mevblocker.io'];
const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11';
let requestId = 0;
let preferredRpc = PUBLIC_RPCS[0];

export async function publicRpc(method, params) {
    const errors = [];
    for (const url of [preferredRpc, ...PUBLIC_RPCS.filter(url => url !== preferredRpc)]) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6_000);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
                signal: controller.signal,
            });
            const reply = await response.json().catch(() => null);
            if (reply?.error) {
                // Some providers put the block range limit in error.data or return it with HTTP 400.
                const { message, data } = reply.error;
                throw new Error(typeof data === 'string' ? `${message} · ${data}` : message);
            }
            if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
            if (reply?.result == null) throw new Error('Missing RPC result');
            preferredRpc = url;
            return reply.result;
        } catch (error) {
            errors.push(error.message);
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error(errors.join(' · '));
}

export function createGovernanceReader(ethers, rpc = publicRpc) {
    const multicall = new ethers.utils.Interface([
        'function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) view returns (tuple(bool success,bytes returnData)[] returnData)',
    ]);
    return async function readMany(calls, block, { allowFailure = false } = {}) {
        if (!calls.length) return [];
        const input = calls.map(({ target, abi, name, args }) => ({
            target, allowFailure, callData: abi.encodeFunctionData(name, args),
        }));
        const data = multicall.encodeFunctionData('aggregate3', [input]);
        const raw = await rpc('eth_call', [{ to: MULTICALL, data }, '0x' + Number(block).toString(16)]);
        const results = multicall.decodeFunctionResult('aggregate3', raw)[0];
        if (results.length !== calls.length || (!allowFailure && results.some(item => !item.success))) {
            throw new Error('Incomplete chain read');
        }
        return results.map(({ success, returnData }, i) =>
            success ? calls[i].abi.decodeFunctionResult(calls[i].name, returnData) : null);
    };
}
