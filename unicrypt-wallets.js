// Derived from Cult Hub 2.0 shared/curated-addresses.json.
// Union of the UNCX token-vesting contract plus its recipient and lock-owner wallets.
// The CULT token contract and the already separately modelled burn wallet are excluded.
export const UNICRYPT_WALLETS = Object.freeze([
  "0x008de861efedc4617caeb1d27a6aa0e6e7e2c987",
  "0x04bda42de3bc32abb00df46004204424d4cf8287",
  "0x08747fe795cd6ffd1906ac4f38939ec17011ddd1",
  "0x0acc730056f05d3a88673183ba99fb9eb830e50f",
  "0x0f5f237e19a47e433c9b351c548ce4f6695d3b78",
  "0x1253594843798ff0fcd7fa221b820c2d3ca58fd5",
  "0x1defc86fa2e22289cf32fb487b48e9f101be6b1c",
  "0x23db246031fd6f4e81b0814e9c1dc0901a18da2d",
  "0x258f3ee2d43293dfd07ae5fa811757a73255e77c",
  "0x2694a7810b4f578c1f3ee709cdad6e0fd56665c6",
  "0x29104975057c20062596fb755047c1c9fb59daae",
  "0x2de14db256db2597fe3c8eed46ef5b20ba390823",
  "0x32a9f7977f4d5ffade64207906f49fc87c20718f",
  "0x33bbaf545f868c861ec9868a902e3a04b7f33aaa",
  "0x345d9a173f9125e719210d5b78c9d7c93bd187be",
  "0x39728cfc22d7da6c7e21392be05f82f24ff6ece0",
  "0x3a6dd6fcc82f1bad7aebec05f9e9b751aacbc091",
  "0x3b7a80dcada904e3fae005301825495178224412",
  "0x4e9f019b1126f9faf63d183ac8fb02f0f9310dbf",
  "0x570f6332239cd68cb029042f5487a4e01d7c46e7",
  "0x5eff77571184427f5a9e951597571b5259820b48",
  "0x74106908d25425bcb75b0ba6ab41f7d57f6b1b5d",
  "0x757b4e74ffd6596eb56a602f55abb18deb5dbe9e",
  "0x7cf63c073ee61d3d7fe1dcf7690a1f3111403024",
  "0x80c7d000a22c0d7b603c6618393a117e0b85f8ca",
  "0x86d3ee9ff0983bc33b93cc8983371a500f873446",
  "0x92307d434682e0fc14cb612a3cf99b520d1211a2",
  "0x9a5919f0508a1df283df89d0b832ee19a977042e",
  "0xa5bba563d37f3781799ff62c0e6ec777ab8257f8",
  "0xaa3d85ad9d128dfecb55424085754f6dfa643eb1",
  "0xb6b5c79f6ecb0acc157aa6d543050178dc5f7118",
  "0xbf4d11208a8a82c8a39553f3853370e3bc4bec13",
  "0xc73add416e2119d20ce80e0904fc1877e33ef246",
  "0xca4ad39f872e89ef23eabd5716363fc22513e147",
  "0xcc32e6d5cfeadfa6a4e980dea3df201b64918f10",
  "0xcd2c2a749defc05a170d76d0eebea259752db798",
  "0xd33b7420b31ef99a4a4b19400395875ef6a08790",
  "0xd45dd91df475bfd944335160f538c1a14888dc1c",
  "0xd714dd60e22bbb1cbafd0e40de5cfa7bbdd3f3c8",
  "0xdba68f07d1b7ca219f78ae8582c213d975c25caf",
  "0xe55d60c4a48e46daea94ead27eb737bc7233c442",
  "0xeba89da53802b4e224565f3380931b6d12a11f46",
  "0xef0429b038740d98598427980ad78399b8ca0ba2",
  "0xf92ee6161c9d0754003d9f9bcf07cf40cbc317f6",
  "0xfa53d837b5ddd616007f91487f041d27edb683a0",
  "0xfe895d85e1961a3a03d806b2df61d60d74775db5"
]);

// Last verified active UNCX allocations from the Hub data. The application
// refreshes the complete lock set on-chain when Ethereum RPC is available and
// uses these rows only as a continuity fallback. Historical payout recipients
// with no remaining allocation deliberately do not appear here.
export const UNICRYPT_ACTIVE_FALLBACK_BLOCK = 25460894;
export const UNICRYPT_ACTIVE_ALLOCATION_FALLBACKS = Object.freeze([
  Object.freeze({ owner: "0xf0f9d895aca5c8678f706fb8216fa22957685a13", lockCount: 1, remainingRaw: "52083733333306760000000000014", withdrawableRaw: "52083733333306760000000000014", endEmission: 1675166400 }),
  Object.freeze({ owner: "0xeba89da53802b4e224565f3380931b6d12a11f46", lockCount: 2, remainingRaw: "15680000000004000000000000003", withdrawableRaw: "15680000000004000000000000003", endEmission: 1675162800 }),
  Object.freeze({ owner: "0x258f3ee2d43293dfd07ae5fa811757a73255e77c", lockCount: 1, remainingRaw: "15680000000004000000000000002", withdrawableRaw: "15680000000004000000000000002", endEmission: 1643713200 }),
  Object.freeze({ owner: "0xdead000000000000000042069420694206942069", lockCount: 1, remainingRaw: "15680000000004000000000000002", withdrawableRaw: "15680000000004000000000000002", endEmission: 1643713200 }),
  Object.freeze({ owner: "0xe55d60c4a48e46daea94ead27eb737bc7233c442", lockCount: 1, remainingRaw: "15680000000004000000000000002", withdrawableRaw: "15680000000004000000000000002", endEmission: 1643713200 }),
  Object.freeze({ owner: "0xfe895d85e1961a3a03d806b2df61d60d74775db5", lockCount: 2, remainingRaw: "15680000000004000000000000002", withdrawableRaw: "15680000000004000000000000002", endEmission: 1643713200 }),
  Object.freeze({ owner: "0x3a6dd6fcc82f1bad7aebec05f9e9b751aacbc091", lockCount: 1, remainingRaw: "1191148629176425091116238221", withdrawableRaw: "1191148629176425091116238220", endEmission: 1675162800 }),
  Object.freeze({ owner: "0x2694a7810b4f578c1f3ee709cdad6e0fd56665c6", lockCount: 3, remainingRaw: "29894999999999999999999999", withdrawableRaw: "0", endEmission: 1988107200 }),
  Object.freeze({ owner: "0x0f5f237e19a47e433c9b351c548ce4f6695d3b78", lockCount: 1, remainingRaw: "27280260878373504940475000", withdrawableRaw: "0", endEmission: 1787630100 })
]);

export const UNICRYPT_SOURCE = Object.freeze({
  label: "Unicrypt / UNCX Vesting",
  description: "UNCX custody and lock owners with CULT still remaining in vesting. Fully withdrawn historical recipients revert to their ordinary CULT or dCULT phase."
});
