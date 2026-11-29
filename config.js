export const CONFIG = Object.freeze({
  network: Object.freeze({
    chainId: 1,
    name: "Ethereum Mainnet",
    blockscout: "https://eth.blockscout.com",
    explorer: "https://etherscan.io/address/",
    rpc: Object.freeze([
      "https://ethereum.publicnode.com",
      "https://cloudflare-eth.com",
      "https://eth.drpc.org",
      "https://1rpc.io/eth"
    ])
  }),
  tokens: Object.freeze({
    cult: Object.freeze({
      address: "0xf0f9d895aca5c8678f706fb8216fa22957685a13",
      symbol: "CULT",
      coingeckoId: "cult-dao"
    }),
    dcult: Object.freeze({
      address: "0x2d77b594b9bbaed03221f7c63af8c4307432daf1",
      symbol: "dCULT"
    }),
    weth: Object.freeze({
      address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      symbol: "WETH",
      coingeckoId: "ethereum"
    }),
    ena: Object.freeze({
      address: "0x57e114B691Db790C35207b2e685D4A43181e6061",
      symbol: "ENA",
      coingeckoId: "ethena"
    }),
    zkfol: Object.freeze({
      address: "0x660ef3737ca6bf60a192b6561b1d246a98fbe587",
      symbol: "zkFOL",
      decimals: 18
    })
  }),
  protocol: Object.freeze({
    treasury: "0x55ac81186e1a8454c79ad78c615c43f54f87403b",
    burns: Object.freeze([
      "0x000000000000000000000000000000000000dEaD",
      "0xdEAD000000000000000042069420694206942069"
    ]),
    cultWethPair: "0x5281e311734869c64ca60ef047fd87759397efe6",
    uncxVesting: "0xdba68f07d1b7ca219f78ae8582c213d975c25caf",
    uncxUnclaimableLocks: Object.freeze([
      Object.freeze({
        lockId: 1420,
        owner: "0xf0f9d895aca5c8678f706fb8216fa22957685a13",
        label: "UNCX Lock 1420 · CULT token contract",
        reason: "Lock owner is the renounced CULT token contract",
        fallbackRaw: "52083733333306760000000000014"
      }),
      Object.freeze({
        lockId: 1505,
        owner: "0xdead000000000000000042069420694206942069",
        label: "UNCX Lock 1505 · dead owner",
        reason: "Lock owner is a non-signable dead address",
        fallbackRaw: "15680000000004000000000000002"
      })
    ]),
    uncxUnclaimableLastVerifiedBlock: 25819724,
    multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    uniswapV3PositionManager: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
    uniswapV3Factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984"
  }),
  v3: Object.freeze({
    pool: "0x636e7a2b71f832c257d14b47b4326a4cbdaeb2d5",
    migration: "0xc0056cca2cd8a9891d411457c4cf8aa14931ade3",
    flowTarget: "0xed9ab5bc05a0152b9dc2f7902e8369af7bc18771",
    burns: Object.freeze(["0x000000000000000000000000000000000000dead"]),
    wallets: Object.freeze([
      Object.freeze({ address: "0xc0056cca2cd8a9891d411457c4cf8aa14931ade3", label: "Migration contract", roles: ["Migration", "Team-controlled contract"], migration: true }),
      Object.freeze({ address: "0x254d9ba168d7deae34c0007b2a148e1b4bc4f1f5", label: "Deployer / team signer", roles: ["Deployer", "Team signer"], externalReference: true, excludeCultTestBalance: true }),
      Object.freeze({ address: "0x81fd28fdde64c358f719861c418e04f1a4159258", label: "Team · 4% LP tax recipient", roles: ["Team multisig · 2/2", "Tax source: zkFOL / WETH pool"], taxRecipient: true, externalReference: true }),
      Object.freeze({ address: "0x717869c941f2691af1338a8cade7690d0d846fce", label: "Migration CULT recipient", roles: ["Team signer", "CULT withdrawal recipient", "Migration-related CULT balance"], migrationRecipient: true, externalReference: true }),
      Object.freeze({ address: "0x11be1aed2fd5399c9ce5f82dec6fe7b9d6de6b7a", label: "Team transfer wallet", roles: ["Team transfer"], externalReference: true, flowTransit: true })
    ]),
    balanceTokens: Object.freeze([
      Object.freeze({ address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", decimals: 18, priceKey: "ethUsd" }),
      Object.freeze({ address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6, priceKey: "usdcUsd" }),
      Object.freeze({ address: "0xdac17f958d2ee523a2206206994597c13d831ec7", symbol: "USDT", decimals: 6, priceKey: "usdtUsd" }),
      Object.freeze({ address: "0x6b175474e89094c44da98b954eedeac495271d0f", symbol: "DAI", decimals: 18, priceKey: "daiUsd" })
    ])
  }),
  holderFilters: Object.freeze({
    preappointed: Object.freeze({
      label: "Pre-appointed Guardians",
      selectionLabel: "Pre-appointed Guardian",
      source: "CULT Hub curated-addresses v1",
      addresses: Object.freeze([
        "0x39728cfc22d7da6c7e21392be05f82f24ff6ece0",
        "0xa5bba563d37f3781799ff62c0e6ec777ab8257f8",
        "0x32a9f7977f4d5ffade64207906f49fc87c20718f",
        "0x9a5919f0508a1df283df89d0b832ee19a977042e",
        "0x1defc86fa2e22289cf32fb487b48e9f101be6b1c",
        "0x08747fe795cd6ffd1906ac4f38939ec17011ddd1",
        "0x23db246031fd6f4e81b0814e9c1dc0901a18da2d",
        "0xcd2c2a749defc05a170d76d0eebea259752db798",
        "0xfa53d837b5ddd616007f91487f041d27edb683a0",
        "0x5eff77571184427f5a9e951597571b5259820b48",
        "0xca4ad39f872e89ef23eabd5716363fc22513e147",
        "0xcc32e6d5cfeadfa6a4e980dea3df201b64918f10",
        "0x008de861efedc4617caeb1d27a6aa0e6e7e2c987",
        "0x1253594843798ff0fcd7fa221b820c2d3ca58fd5",
        "0x2de14db256db2597fe3c8eed46ef5b20ba390823",
        "0x570f6332239cd68cb029042f5487a4e01d7c46e7",
        "0x92307d434682e0fc14cb612a3cf99b520d1211a2",
        "0xc73add416e2119d20ce80e0904fc1877e33ef246",
        "0xd714dd60e22bbb1cbafd0e40de5cfa7bbdd3f3c8",
        "0xeba89da53802b4e224565f3380931b6d12a11f46"
      ])
    }),
    devAllocation: Object.freeze({
      label: "Dev Allocation",
      selectionLabel: "Dev allocation",
      source: "CULT Hub curated-addresses v1",
      addresses: Object.freeze([
        "0x0acc730056f05d3a88673183ba99fb9eb830e50f",
        "0x33bbaf545f868c861ec9868a902e3a04b7f33aaa",
        "0x3b7a80dcada904e3fae005301825495178224412",
        "0xf92ee6161c9d0754003d9f9bcf07cf40cbc317f6",
        "0x4e9f019b1126f9faf63d183ac8fb02f0f9310dbf",
        "0x80c7d000a22c0d7b603c6618393a117e0b85f8ca",
        "0xd33b7420b31ef99a4a4b19400395875ef6a08790",
        "0x345d9a173f9125e719210d5b78c9d7c93bd187be",
        "0xb6b5c79f6ecb0acc157aa6d543050178dc5f7118"
      ])
    })
  }),
  lmWallets: Object.freeze([
    Object.freeze({ address: "0x1F9d87D431B9584Dc201430cDc0b709449fAF183", label: "LM Wallet 01" }),
    Object.freeze({ address: "0x0AE1235455F92B9784d95b98d5667835098Ee0B1", label: "LM Wallet 02" })
  ]),
  portfolio: Object.freeze({
    networks: Object.freeze({
      ethereum: Object.freeze({
        key: "ethereum",
        chainId: 1,
        name: "Ethereum",
        blockscout: "https://eth.blockscout.com",
        explorer: "https://etherscan.io/address/",
        nativeSymbol: "ETH",
        nativePriceKey: "ethUsd",
        rpc: Object.freeze([
          "https://ethereum.publicnode.com",
          "https://cloudflare-eth.com"
        ])
      }),
      base: Object.freeze({
        key: "base",
        chainId: 8453,
        name: "Base",
        blockscout: "https://base.blockscout.com",
        explorer: "https://basescan.org/address/",
        nativeSymbol: "ETH",
        nativePriceKey: "ethUsd",
        rpc: Object.freeze([
          "https://mainnet.base.org",
          "https://base.publicnode.com"
        ])
      }),
      polygon: Object.freeze({
        key: "polygon",
        chainId: 137,
        name: "Polygon",
        blockscout: "https://polygon.blockscout.com",
        explorer: "https://polygonscan.com/address/",
        nativeSymbol: "POL",
        nativePriceKey: "polUsd",
        rpc: Object.freeze([
          "https://polygon.blockscout.com/api/eth-rpc",
          "https://polygon-bor-rpc.publicnode.com",
          "https://polygon-rpc.com"
        ])
      })
    }),
    references: Object.freeze([
      Object.freeze({
        id: "proposal-186-187",
        label: "ENA LM",
        proposal: "Proposals 186 / 187",
        kind: "liquidity-manager",
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0x0AE1235455F92B9784d95b98d5667835098Ee0B1" }),
          Object.freeze({ network: "ethereum", address: "0x5f0b768E49BeBac6408E327b6e69Eab199464438" }),
          Object.freeze({ network: "ethereum", address: "0x1F9d87D431B9584Dc201430cDc0b709449fAF183" }),
          Object.freeze({ network: "ethereum", address: "0x57fb5558B540c4A052B097157D0b5253b63d0f9B" })
        ])
      }),
      Object.freeze({
        id: "proposal-161",
        label: "XEN",
        proposal: "Proposal 161",
        balanceTokens: Object.freeze(["0x06450dee7fd2fb8e39061434babcfc05599a6fb8"]),
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0x2F177F79A078efbB8cC329b96dE4fE55f534A138" })
        ])
      }),
      Object.freeze({
        id: "proposal-177",
        label: "Pepecoin",
        proposal: "Proposal 177",
        balanceTokens: Object.freeze(["0xa9e8acf069c58aec8825542845fd754e41a9489a"]),
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0x00737334C7662C04051044E18AfE9965C265f944" })
        ])
      }),
      Object.freeze({
        id: "proposal-90",
        label: "IDRISS",
        proposal: "Proposal 90",
        sources: Object.freeze([
          Object.freeze({ network: "base", address: "0x1c8e0d0a33face438684c6a1dbd6560474B122c0" })
        ]),
        sablier: Object.freeze({
          network: "base",
          contract: "0xf4937657Ed8B3f3cB379Eed47b8818eE947BEb1e",
          streamId: 1980,
          asset: "0x000096630066820566162C94874A776532705231",
          recipient: "0x1c8e0d0a33face438684c6a1dbd6560474B122c0",
          symbol: "IDRISS",
          decimals: 18,
          fallbackTotal: 1000000,
          fallbackRemaining: 666664,
          url: "https://app.sablier.com/vesting/stream/LT3-8453-1980"
        })
      }),
      Object.freeze({
        id: "gasless-refund",
        label: "Gasless Refund",
        proposal: "cultgaslessrefund.eth",
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0xDFbBd2a0911707C96E216a22294cc284f9811787" })
        ])
      }),
      Object.freeze({
        id: "proposal-79",
        label: "Pot of Gold",
        proposal: "Proposal 79",
        balanceTokens: Object.freeze(["0xf0f9d895aca5c8678f706fb8216fa22957685a13"]),
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0x0114bE4D9D75Cc294331f1cf3bccAA0353c8c6b1" })
        ])
      }),
      Object.freeze({
        id: "proposal-176",
        label: "Unused CULT",
        proposal: "Proposal 176",
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0xb2525a2D6488EA0037bB2f439959AeB3BfaF8651" })
        ]),
        assetRefs: Object.freeze([
          "ethereum:0xf0f9d895aca5c8678f706fb8216fa22957685a13"
        ])
      }),
      Object.freeze({
        id: "proposal-184",
        label: "SPECTRE",
        proposal: "Proposal 184",
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0xb2525a2D6488EA0037bB2f439959AeB3BfaF8651" })
        ]),
        assetRefs: Object.freeze([
          "ethereum:0x9cf0ed013e67db12ca3af8e7506fe401aa14dad6"
        ])
      }),
      Object.freeze({
        id: "proposal-126",
        label: "BONE",
        proposal: "Proposal 126",
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0xb2525a2D6488EA0037bB2f439959AeB3BfaF8651" })
        ]),
        assetRefs: Object.freeze([
          "ethereum:0x9813037ee2218799597d83d4a5b6f3b6778218d9"
        ])
      }),
      Object.freeze({
        id: "proposal-183",
        label: "Common Wealth",
        proposal: "Proposal 183",
        sources: Object.freeze([
          Object.freeze({ network: "base", address: "0xb2525a2D6488EA0037bB2f439959AeB3BfaF8651" })
        ]),
        assetRefs: Object.freeze([
          "base:0x99b2b1a2adb02b38222adcd057783d7e5d1fcc7d"
        ])
      }),
      Object.freeze({
        id: "treasury-safeguard",
        label: "Treasury Safeguard",
        proposal: "Community treasury safeguard",
        kind: "treasury-safeguard",
        hideWhenEmpty: true,
        balanceTokens: Object.freeze([
          "0xf0f9d895aca5c8678f706fb8216fa22957685a13",
          "0x2d77b594b9bbaed03221f7c63af8c4307432daf1",
          "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
          "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
          "0xdac17f958d2ee523a2206206994597c13d831ec7",
          "0x6b175474e89094c44da98b954eedeac495271d0f"
        ]),
        sources: Object.freeze([
          Object.freeze({ network: "ethereum", address: "0x4dd03f9cfccb6de93346852fd7b2031d2fac72be" })
        ])
      })
    ]),
    idriss: Object.freeze({
      coingeckoId: "idriss",
      baseAddress: "0x000096630066820566162C94874A776532705231"
    }),
    legacyRvlt: Object.freeze({
      polygonAddress: "0xf0f9d895aca5c8678f706fb8216fa22957685a13",
      pair: "0x3902b89e0e28a23f82086b87bb81ef5a1eabf276",
      quote: "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619",
      symbol: "RVLT"
    })
  }),
  loading: Object.freeze({
    // Request page size only; holder pagination and rendering have no wallet cap.
    legacyHolderPageSize: 10000,
    holderRequestTimeoutMs: 30000,
    onChainHolderSampleSize: 200,
    onChainChunkSize: 50,
    maxUniswapV3Positions: 24,
    requestTimeoutMs: 9000,
    explorerRequestIntervalMs: 500,
    retryCount: 3
  })
});

export const ERC20_ABI = Object.freeze([
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)"
]);

export const DCULT_GOVERNANCE_ABI = Object.freeze([
  "function delegates(address account) view returns (address)",
  "function checkHighestStaker(uint256 poolId,address account) view returns (bool)"
]);

export const UNCX_VESTING_ABI = Object.freeze([
  "function getTokenLocksLength(address token) view returns (uint256)",
  "function getTokenLockIDAtIndex(address token,uint256 index) view returns (uint256)",
  "function getLock(uint256 lockId) view returns (uint256 returnedLockId,address token,uint256 tokensDeposited,uint256 tokensWithdrawn,uint256 sharesDeposited,uint256 sharesWithdrawn,uint256 startEmission,uint256 endEmission,address owner,address condition)",
  "function getWithdrawableTokens(uint256 lockId) view returns (uint256)"
]);

export const UNISWAP_V2_PAIR_ABI = Object.freeze([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0,uint112 reserve1,uint32 blockTimestampLast)",
  "function totalSupply() view returns (uint256)"
]);

export const MULTICALL3_ABI = Object.freeze([
  "function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)"
]);

export const POSITION_MANAGER_ABI = Object.freeze([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner,uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId) view returns (uint96 nonce,address operator,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function collect(tuple(uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max) params) payable returns (uint256 amount0,uint256 amount1)"
]);

export const UNISWAP_V3_FACTORY_ABI = Object.freeze([
  "function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)"
]);

export const UNISWAP_V3_POOL_ABI = Object.freeze([
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)"
]);

export const SABLIER_LOCKUP_ABI = Object.freeze([
  "function getDepositedAmount(uint256 streamId) view returns (uint128)",
  "function getWithdrawnAmount(uint256 streamId) view returns (uint128)",
  "function getRefundedAmount(uint256 streamId) view returns (uint128)",
  "function getRecipient(uint256 streamId) view returns (address)",
  "function getAsset(uint256 streamId) view returns (address)"
]);
