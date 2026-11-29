# CULT Space

An interactive 3D map of CULT, dCULT-backed holdings, zkFOL and community assets.

[Open CULT Space](https://wearecultdao.github.io/space/)

## Explore

- **Red:** direct CULT holdings.
- **Cyan:** CULT backing dCULT holders.
- **Violet:** zkFOL holdings.
- **Grey:** burn and unclaimable allocations.
- **Yellow:** CULT Treasury.
- **Green:** external proposal and community asset references.
- **Orange:** migration outflows and the separate team LP-tax recipient.

Search for a loaded wallet address, select a sphere to inspect its balances, or use the category and Guardian/allocation filters. **All** restores full colour; **X-Ray** reveals the internal structure.

White role rims identify configured dev/team and migration relationships, including the external tax recipient and cumulative outflow reference. The **Team** filter includes both token halves of the team-controlled migration contract. Related elements keep a softer rim when one is selected. External recipient markers do not imply a team role. Select a glowing connection to inspect its route and highlight its connected elements. A slow travelling light pulse indicates the flow direction; its timing is a visual cue rather than live transaction activity. The grey LP-funding pulse makes ten passes and then stops; its historical connection remains visible.

Drag to orbit, Shift-drag to rotate the model around the viewing axis, and scroll to zoom. Left/right arrow keys move through external investments or the selected Burn aggregate and its components. Escape clears the selection.

## CULT × zkFOL

The CULT ledger accounts for a maximum supply of **6,666,666,666,666 CULT**. dCULT backing is represented by its holders rather than counted twice. Direct burn balances and unclaimable UNCX allocations form an inactive aggregate with a selectable breakdown.

CULT and zkFOL have separate supply spheres, overview panels and legends. When both prices are available, bubble volumes share a common USD scale. Each overview values its token supply at the current market price; this is distinct from the WETH reserves held in its pool.

Ordinary wallets holding both assets appear once in the overlap, coloured by their highest-value holding. The migration contract and migration recipient retain separate token bubbles. Their CULT balances remain in the CULT ledger and do not enlarge the violet envelope or increase the zkFOL overview value. The deployer's direct CULT test balance is explicitly excluded from the map.

The contact follows the remaining migration-linked CULT: first the migration contract, then its recipient if the contract is empty. Cards preserve the actual owner of each token half. When both CULT sides are empty, monetary assets can dock to the remaining linked zkFOL half without entering either token ledger. Fully emptied wallets remain only as tiny historical connection endpoints. Without migration-linked CULT, the supply spheres overlap only as needed for shared holders. Both burn regions use the same ash-grey material, transparency and rim.

Every loaded positive holder remains represented, including dust. Missing holder data is shown as unindexed supply rather than invented wallets.

## Community assets and outflows

The **Treasury Safeguard** multisig, `0x4Dd03F9cfcCB6dE93346852Fd7B2031d2fAC72be`, is monitored alongside community investments. It stays hidden while confirmed empty and appears when funded with priced assets. Its funding source is not restricted. CULT and dCULT held there remain non-additive references to their original supply.

External investment bubbles combine the configured assets for each proposal, including positions spread across wallets or networks. CULT already represented inside its supply remains a non-additive reference outside it.

The detached migration-outflow sphere represents cumulative realised ETH, WETH and stablecoin payments to addresses outside the known migration/team wallets. Recipient ownership is not inferred from transfers alone. Internal transfers, swaps, LP deposits and gas are excluded. Attribution follows migration-derived proceeds, treating unrelated funding as spent first when balances mix. Small selectable wallet markers form a compact cluster inside the transparent outflow sphere and identify the first external recipients. They do not add value to the outer aggregate, and forwarding onward does not add to the total. Connection widths follow each route's relative value. Preceding transfers between migration/team wallets are shown as separate, selectable connections with their observed amounts and transaction links. These internal steps never increase the outflow total.

A separate amber connection identifies receipt-confirmed CULT-pool sales and the monetary proceeds received by migration/team wallets. The source must be a real swap in the configured CULT/WETH pool with attributed migration CULT input; receiving ETH alone is insufficient. These conversion records never increase external-outflow totals. Selecting the connection shows its amounts, source pool, recipient and transaction links.

Outflow valuation uses cumulative token quantities at current prices. It is a historical reference, separate from both token supply spheres and from current recipient balances.

The **Team · 4% LP tax recipient** wallet is shown separately in orange, with a curved connection identifying the zkFOL/WETH pool as its tax source. Its current wallet assets do not increase the zkFOL overview value. This source connection does not assert a cumulative tax amount. The tax wallet and outflow aggregate keep clear gaps from the violet supply and from each other. The small known team-transfer wallet is included as a non-additive marker in the same cluster, with its team role identified in its card. External routes meet at the centre of the combined outflow sphere; the individual recipient markers remain selectable. The outflow aggregate sits on the side of zkFOL facing away from CULT, with reserved separation from the tax recipient and its LP connection. A softer white rim identifies both halves of the team-owned zkFOL pool. Grey circular connections identify confirmed zkFOL pool-creation/funding transactions and highlight both pool halves. Receipt-backed amounts show assets actually transferred into that pool; they do not add to the outflow total. Each connection is one continuous, planar circular arc from the actual centre of its source sphere to the actual centre of its destination sphere, favouring broad, near-semicircular loops. The sphere surfaces are crossings, not curve endpoints. Lines, glow and pulses are hidden inside the source and destination bodies; routes entering the combined outflow sphere disappear at its outer hull. Long native-source routes leave their supply envelope before returning to their destination. The neighbouring migration-contract/recipient pair uses a smaller local arc. Routes with the same origin and destination keep narrow, regularly spaced circular lanes. Incoming connections have no forced shared surface attachment. The grey LP-funding route remains independent. Routes minimise crossings of other bubbles; the selectable route card identifies the origin. Inner sections remain faintly visible through the CULT or zkFOL supply.

## Data

Balances, holder lists and transaction history use public Blockscout, Routescan and Ethereum RPC endpoints. Prices use CoinGecko, pool reserves and DEX Screener. Community references also include configured assets on Base and Polygon and the IDRISS Sablier allocation.

The status indicator reports incomplete data, unavailable prices and source warnings. Public endpoints can rate-limit or become temporarily unavailable; partial data is identified explicitly. No wallet connection is required to explore the map.
