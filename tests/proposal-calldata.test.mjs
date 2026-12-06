import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('proposal submission sends the investee address without a function selector', async () => {
    const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
    const submitProposal = source.match(/^async function submitProposal\(\) \{[\s\S]*?^\}/m)?.[0];
    assert.ok(submitProposal, 'missing proposal submission handler');

    const governor = '0x0831172B9b136813b0B35e7cc898B1398bB4d7e7';
    const wallet = '0x4Dd03F9cfcCB6dE93346852Fd7B2031d2fAC72be';
    const addressWord = '0x0000000000000000000000004dd03f9cfccb6de93346852fd7b2031d2fac72be';
    const encode = (types, values) => {
        assert.equal(JSON.stringify(types), '["address"]');
        assert.equal(values[0], wallet);
        return `0x${values[0].slice(2).toLowerCase().padStart(64, '0')}`;
    };

    let submitted;
    await runInNewContext(`${submitProposal}\nsubmitProposal();`, {
        HUB_PROPOSAL_SUBMISSIONS_ENABLED: true,
        openProposalsState: null,
        requireEthereumMainnet: async () => true,
        document: {
            querySelectorAll: () => [],
            getElementById: id => ({ value: id === 'p-investeeWallet' ? wallet : '' }),
        },
        userAddress: governor,
        ethers: {
            Contract: class {},
            utils: {
                isAddress: value => value === wallet,
                defaultAbiCoder: { encode },
                Interface: class {
                    encodeFunctionData(_signature, values) {
                        return `0x06b8aa49${encode(['address'], values).slice(2)}`;
                    }
                },
            },
        },
        GOVERNOR_BRAVO_ADDRESS: governor,
        GOVERNOR_BRAVO_ABI: [],
        signer: {},
        sendTransaction: (_contract, method, args) => {
            submitted = { method, args };
        },
    });

    assert.equal(submitted?.method, 'propose');
    const [targets, values, signatures, calldatas, description] = submitted.args;
    assert.deepEqual([...targets], [governor]);
    assert.deepEqual([...values], [0]);
    assert.deepEqual([...signatures], ['_setInvesteeDetails(address)']);
    assert.deepEqual([...calldatas], [addressWord]);
    assert.equal(JSON.parse(description).wallet, wallet);
});
