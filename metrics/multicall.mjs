import { AbiCoder, id as hash } from './vendor/abi.mjs';

export const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const abi = AbiCoder.defaultAbiCoder();

export function encode(signature, ...args) {
  const types = signature.slice(signature.indexOf('(') + 1, -1).split(',').filter(Boolean);
  return hash(signature).slice(0, 10) + abi.encode(types, args).slice(2);
}

export function decode(types, raw) {
  const result = abi.decode(types, raw);
  if (abi.encode(types, result) !== raw.toLowerCase()) throw new Error('Unexpected ABI response');
  return result;
}

// Failure of a subcall is distinct from missing, invalid or incomplete RPC data.
export function aggregateCall(inputs) {
  const data = hash('aggregate3((address,bool,bytes)[])').slice(0, 10)
    + abi.encode(['tuple(address,bool,bytes)[]'], [inputs]).slice(2);
  return { to: multicall, data };
}

export async function aggregate(call, inputs) {
  const { to, data } = aggregateCall(inputs);
  const result = await call(to, data).catch(cause => {
    throw new Error('Batch unavailable', { cause });
  });
  const [rows] = decode(['tuple(bool,bytes)[]'], result);
  if (rows.length !== inputs.length) throw new Error('Incomplete batch');
  return rows;
}
