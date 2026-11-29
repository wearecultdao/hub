// Cumulative transfers across the configured migration/team boundary.
// This ledger follows migration-derived proceeds, never recipient balances.
const key = value => String(value || "").toLowerCase();
const integer = value => { try { return BigInt(value || 0); } catch { return 0n; } };
const minimum = (a,b) => a < b ? a : b;
const zero = "0x0000000000000000000000000000000000000000";
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const V2_SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const WETH_DEPOSIT="0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL="0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

export function flowAssets(config) {
  return new Map([
    ["eth", { id:"eth", symbol:"ETH", decimals:18, priceKey:"ethUsd", monetary:true }],
    [key(config.tokens.cult.address), { id:key(config.tokens.cult.address), symbol:"CULT", decimals:18, priceKey:"cultUsd" }],
    ...config.v3.balanceTokens.map(token => [key(token.address), { ...token, id:key(token.address), monetary:true }]),
    ...[config.v3.pool,config.protocol.cultWethPair].map(address => [key(address), {
      id:key(address), symbol:"LP", decimals:18, liquidity:true
    }])
  ]);
}

// Legacy explorers omit logIndex. Preserve repeated identical events within
// one response, but take the maximum multiplicity across address responses.
export function normalizeFlowHistory(histories, config, receipts = new Map()) {
  const assets=flowAssets(config), transactions=new Map(), events=new Map();
  const tracked=new Set(config.v3.wallets.map(wallet=>key(wallet.address)));
  const txFor=row=>{
    const hash=key(row.hash||row.transactionHash);
    if(!/^0x[0-9a-f]{64}$/.test(hash))return null;
    if(!transactions.has(hash))transactions.set(hash,{hash,block:Number(row.blockNumber),index:Number(row.transactionIndex||0),
      timestamp:Number(row.timeStamp||0),movements:[],normal:null});
    return transactions.get(hash);
  };
  for(const history of histories){
    const occurrences=new Map();
    for(const row of history.rows||[]){
      const tx=txFor(row);if(!tx)continue;
      if(history.kind==="tx"){
        tx.normal={...row,from:key(row.from),to:key(row.to)};
        tx.index=Number(row.transactionIndex||0);
      }
      if(String(row.isError||"0")==="1"||String(row.txreceipt_status||"1")==="0")continue;
      const asset=history.kind==="tokens"?key(row.contractAddress):"eth";
      if(!assets.has(asset)||integer(row.value)<=0n)continue;
      const from=key(row.from),to=key(row.to);
      if(!tracked.has(from)&&!tracked.has(to))continue;
      const identity=[history.kind,tx.hash,asset,from,to,row.value,
        history.kind==="internal"?row.traceId??row.index??"":""].join(":");
      const ordinal=(occurrences.get(identity)||0)+1;occurrences.set(identity,ordinal);
      const id=`${identity}:${ordinal}`;
      if(!events.has(id))events.set(id,{hash:tx.hash,kind:history.kind,asset,from,to,raw:String(row.value),
        order:Number(row.logIndex??row.index??0),rootTrace:history.kind==="internal"&&String(row.traceId??row.index)==="0"});
    }
  }
  for(const event of events.values()){
    const tx=transactions.get(event.hash);
    if(tx.normal&&(String(tx.normal.isError||"0")==="1"||String(tx.normal.txreceipt_status||"1")==="0"))continue;
    if(event.rootTrace&&tx.normal&&event.from===tx.normal.from&&event.to===tx.normal.to&&event.raw===tx.normal.value)continue;
    if(event.kind==="tokens"&&receipts.has(tx.hash))continue;
    tx.movements.push(event);
  }
  for(const [hash,receipt]of receipts){
    const tx=transactions.get(key(hash));if(!tx)continue;
    if(Number(receipt.status)===0){tx.movements=[];continue;}
    tx.receiptChecked=true;
    tx.unknownAssetReturn=false;
    tx.poolFunding=[];
    tx.poolSwaps=[];
    for(const log of receipt.logs||[]){
      const topic=key(log.topics?.[0]);
      if(key(log.address)===key(config.protocol.cultWethPair)&&topic===V2_SWAP_TOPIC
        &&/^0x[0-9a-f]{256}$/i.test(log.data||"")){
        const amounts=Array.from({length:4},(_,index)=>integer(`0x${log.data.slice(2+index*64,66+index*64)}`));
        const cultIndex=key(config.tokens.cult.address)<key(config.tokens.weth.address)?0:1;
        const cultIn=amounts[cultIndex],wethOut=amounts[2+1-cultIndex];
        if(cultIn>0n&&wethOut>0n)tx.poolSwaps.push({pool:key(log.address),cultInRaw:String(cultIn),
          wethOutRaw:String(wethOut),logIndex:Number(log.logIndex||0)});
        continue;
      }
      if(key(log.address)===key(config.tokens.weth.address)&&log.topics?.length===2
        &&[WETH_DEPOSIT,WETH_WITHDRAWAL].includes(topic)){
        const owner=`0x${log.topics[1].slice(-40)}`.toLowerCase();
        if(tracked.has(owner))tx.movements.push({hash:tx.hash,kind:"tokens",asset:key(config.tokens.weth.address),
          from:topic===WETH_DEPOSIT?zero:owner,to:topic===WETH_DEPOSIT?owner:zero,
          raw:String(integer(log.data)),order:Number(log.logIndex||0)});
        continue;
      }
      if(key(log.topics?.[0])!==TRANSFER_TOPIC||log.topics.length<3)continue;
      const asset=key(log.address);
      const from=`0x${log.topics[1].slice(-40)}`.toLowerCase(),to=`0x${log.topics[2].slice(-40)}`.toLowerCase();
      if(!assets.has(asset)||log.topics.length!==3){
        if(tracked.has(to)&&!tracked.has(from))tx.unknownAssetReturn=true;
        continue;
      }
      if(assets.get(asset).monetary&&assets.get(to)?.liquidity&&integer(log.data)>0n){
        tx.poolFunding.push({pool:to,asset,symbol:assets.get(asset).symbol,decimals:assets.get(asset).decimals,
          raw:String(integer(log.data)),logIndex:Number(log.logIndex||0)});
      }
      if(!tracked.has(from)&&!tracked.has(to))continue;
      const raw=integer(log.data);if(raw<=0n)continue;
      tx.movements.push({hash:tx.hash,kind:"tokens",asset,from,to,raw:String(raw),order:Number(log.logIndex||0)});
    }
  }
  return [...transactions.values()].sort((a,b)=>a.block-b.block||a.index-b.index||a.hash.localeCompare(b.hash));
}

export function computeMigrationOutflow(transactions, config, market, {complete=true,warnings=[],blockTag=null}={}) {
  const assets=flowAssets(config),tracked=new Set(config.v3.wallets.map(wallet=>key(wallet.address)));
  const source=key(config.v3.migration),excludedCult=new Set(config.v3.wallets.filter(wallet=>wallet.excludeCultTestBalance).map(wallet=>key(wallet.address)));
  const cult=key(config.tokens.cult.address),inventory=new Map(),liquidityCustody=new Map(),payments=[],retained=[],review=[],internalTransfers=[],poolRealizations=[];
  let gasRaw=0n,firstWithdrawalBlock=null;
  const state=id=>{if(!inventory.has(id))inventory.set(id,{total:0n,tagged:0n});return inventory.get(id);};
  const credit=(id,raw,tagged=0n)=>{const s=state(id);s.total+=raw;s.tagged+=minimum(raw,tagged);};
  // Unrelated funds are consumed first. This is an explicit conservative
  // attribution convention for mixed balances, not proof of beneficial ownership.
  const spend=(id,raw)=>{
    const s=state(id);if(s.total<raw)s.total=raw;
    const unrelated=s.total-s.tagged,tagged=raw>unrelated?minimum(s.tagged,raw-unrelated):0n;
    s.total-=raw;s.tagged-=tagged;return tagged;
  };
  for(const tx of transactions){
    const movements=tx.movements||[];
    const incoming=[],outgoing=[];
    for(const row of movements){
      const raw=integer(row.raw);if(raw<=0n||!assets.has(row.asset))continue;
      const from=key(row.from),to=key(row.to);
      const asset=assets.get(row.asset);
      if(from!==to&&tracked.has(from)&&tracked.has(to)&&(asset.monetary||row.asset===cult)
        && !(row.asset===cult&&(excludedCult.has(from)||excludedCult.has(to)))){
        internalTransfers.push({hash:tx.hash,block:tx.block,timestamp:tx.timestamp,index:tx.index||0,
          from,to,asset:row.asset,symbol:asset.symbol,decimals:asset.decimals,raw:String(raw),grossRaw:String(raw)});
      }
      if(from===source&&tracked.has(to)&&to!==source){
        if(row.asset===cult&&!excludedCult.has(to)){
          credit(row.asset,raw,raw);firstWithdrawalBlock??=tx.block;
        }else if(assets.get(row.asset).monetary){credit(row.asset,raw,raw);firstWithdrawalBlock??=tx.block;}
        continue;
      }
      if(from===source&&!tracked.has(to)&&assets.get(row.asset).monetary){
        outgoing.push({...row,from,to,raw,sourceWithdrawal:true});continue;
      }
      if(to===source&&tracked.has(from)&&from!==source){spend(row.asset,raw);continue;}
      // The migration contract's user deposits/claims and its treasury tax
      // are not team proceeds. Internal team moves never cross this boundary.
      if(from===source||to===source||(tracked.has(from)&&tracked.has(to)))continue;
      if(tracked.has(from))outgoing.push({...row,from,to,raw});
      if(tracked.has(to))incoming.push({...row,from,to,raw});
    }
    const spent=outgoing.map(row=>({...row,tagged:row.sourceWithdrawal?row.raw:spend(row.asset,row.raw)}));
    const relevantInputs=spent.filter(row=>row.tagged>0n||assets.get(row.asset).monetary||row.asset===cult);
    // A swap or LP mint keeps value within the tracked assets. Its proceeds
    // inherit the migration fraction; a later external payment is counted then.
    const returnedAssets=incoming.filter(row=>row.from!==zero||assets.get(row.asset).liquidity||assets.get(row.asset).monetary);
    const conversion=returnedAssets.length>0&&relevantInputs.length>0
      && returnedAssets.some(row=>!spent.some(out=>out.asset===row.asset));
    let fraction=10n**18n;
    if(conversion)for(const row of relevantInputs)fraction=minimum(fraction,row.tagged*10n**18n/row.raw);
    const mintedPools=[...new Set(incoming.filter(row=>row.from===zero&&assets.get(row.asset).liquidity).map(row=>row.asset))];
    const lpMint=mintedPools.length>0;
    const cultPoolInputs=spent.filter(row=>row.asset===cult&&row.to===key(config.protocol.cultWethPair));
    const provenSales=tx.receiptChecked&&!lpMint?(tx.poolSwaps||[]):[];
    const poolCultIn=provenSales.reduce((sum,row)=>sum+integer(row.cultInRaw),0n);
    const poolTaggedIn=cultPoolInputs.reduce((sum,row)=>sum+row.tagged,0n);
    const poolFraction=poolCultIn>0n?minimum(fraction,poolTaggedIn*10n**18n/poolCultIn):0n;
    for(const row of incoming){
      let tagged=conversion?row.raw*fraction/10n**18n:0n;
      if(assets.get(row.asset).liquidity&&!conversion){
        const custody=liquidityCustody.get(`${row.asset}:${row.from}`);
        if(custody?.total>0n){
          const returned=minimum(row.raw,custody.total);
          tagged=custody.tagged*returned/custody.total;
          custody.total-=returned;custody.tagged-=tagged;
        }
      }
      credit(row.asset,row.raw,tagged);
      const realised=minimum(tagged,row.raw*poolFraction/10n**18n);
      if(realised>0n&&assets.get(row.asset).monetary){
        poolRealizations.push({hash:tx.hash,block:tx.block,index:tx.index||0,timestamp:tx.timestamp,
          from:key(config.protocol.cultWethPair),to:row.to,pool:key(config.protocol.cultWethPair),
          sellers:[...new Set(cultPoolInputs.filter(input=>input.tagged>0n).map(input=>input.from))],
          asset:row.asset,symbol:assets.get(row.asset).symbol,decimals:assets.get(row.asset).decimals,
          raw:String(realised),grossRaw:String(row.raw),cultInRaw:String(minimum(poolTaggedIn,poolCultIn)),
          poolWethOutRaw:String(provenSales.reduce((sum,sale)=>sum+integer(sale.wethOutRaw),0n))});
      }
    }
    for(const row of spent){
      const asset=assets.get(row.asset);
      if(asset.liquidity&&!conversion&&row.to!==zero){
        const id=`${row.asset}:${row.to}`,custody=liquidityCustody.get(id)||{total:0n,tagged:0n};
        custody.total+=row.raw;custody.tagged+=row.tagged;liquidityCustody.set(id,custody);
      }
      if(row.tagged<=0n)continue;
      if(!asset.monetary)continue;
      const record={hash:tx.hash,block:tx.block,index:tx.index||0,timestamp:tx.timestamp,from:row.from,to:row.to,
        asset:row.asset,symbol:asset.symbol,decimals:asset.decimals,raw:String(row.tagged),grossRaw:String(row.raw)};
      if(lpMint){retained.push({...record,pools:mintedPools,
        poolFunding:(tx.poolFunding||[]).filter(deposit=>mintedPools.includes(deposit.pool))});continue;}
      if(conversion)continue;
      // A non-empty contract call without an identified asset return can be
      // a purchase/bridge. Keep it reviewable, outside the confirmed total.
      const directNative=!tx.unknownAssetReturn&&(row.asset!=="eth"||tx.normal?.input==="0x"||tx.receiptChecked);
      if(!directNative){review.push(record);continue;}
      payments.push(record);
    }
    const normal=tx.normal;
    if(normal&&tracked.has(key(normal.from))&&key(normal.from)!==source){
      const gas=integer(normal.gasUsed)*integer(normal.gasPrice);
      gasRaw+=spend("eth",gas);
    }
  }
  const groupRecords=records=>{
    const totals=new Map();
    for(const row of records){
      if(!totals.has(row.asset))totals.set(row.asset,{...assets.get(row.asset),raw:0n});
      totals.get(row.asset).raw+=integer(row.raw);
    }
    return [...totals.values()].map(row=>{const amount=Number(row.raw)/10**row.decimals,price=Number(market[row.priceKey]||0);
      return {...row,raw:String(row.raw),amount,valueUsd:amount*price,priced:price>0};});
  };
  const totals=groupRecords(payments),recipients=new Map();
  for(const payment of payments){
    if(!recipients.has(payment.to))recipients.set(payment.to,[]);
    recipients.get(payment.to).push(payment);
  }
  const recipientRows=[...recipients].map(([address,records])=>{const totals=groupRecords(records);
    return {address,totals,valueUsd:totals.reduce((sum,row)=>sum+row.valueUsd,0),transactions:records};
  }).sort((a,b)=>b.valueUsd-a.valueUsd||a.address.localeCompare(b.address));
  // Keep observed internal steps separate from the external-payment ledger.
  // Walk backwards in time from the paying wallets; no internal amount is
  // added to the cumulative sphere or asserted to be a new external payment.
  const needed=new Map();
  const order=row=>BigInt(row.block)*1000000000n+BigInt(row.index||0);
  for(const payment of [...payments,...retained]){const latest=order(payment);if(latest>(needed.get(payment.from)??-1n))needed.set(payment.from,latest);}
  for(const sale of poolRealizations)for(const address of [...sale.sellers,sale.to]){
    const latest=order(sale);if(latest>(needed.get(address)??-1n))needed.set(address,latest);
  }
  const provenance=[];
  for(let index=internalTransfers.length-1;index>=0;index--){
    const row=internalTransfers[index];
    const latest=order(row);
    if(firstWithdrawalBlock==null||row.block<firstWithdrawalBlock||latest>(needed.get(row.to)??-1n))continue;
    provenance.push(row);if(latest>(needed.get(row.from)??-1n))needed.set(row.from,latest);
  }
  provenance.reverse();
  return {available:true,complete,blockTag,firstWithdrawalBlock,totals,recipients:recipientRows,transactions:payments,
    valueUsd:totals.reduce((sum,row)=>sum+row.valueUsd,0),valuationComplete:totals.every(row=>row.priced),
    retainedLiquidity:groupRecords(retained),liquidityDeposits:retained,poolRealizations,review,internalTransfers:provenance,gasRaw:String(gasRaw),warnings,
    attribution:"Migration proceeds; unrelated funds spent first",valuation:"Cumulative token amounts at current prices"};
}

// A failed refresh must not erase already loaded historical payments. This is
// current-page state only; nothing is written to browser or disk storage.
export function retainOutflowHistory(previous,next,market){
  if(next?.complete||!previous?.available
    ||!(previous.transactions?.length||previous.poolRealizations?.length||previous.liquidityDeposits?.length))return next;
  const reprice=rows=>(rows||[]).map(row=>{const price=Number(market[row.priceKey]||0);
    return{...row,priced:price>0,valueUsd:row.amount*price};});
  const totals=reprice(previous.totals);
  return{...previous,complete:false,retainedHistory:true,totals,
    valueUsd:totals.reduce((sum,row)=>sum+row.valueUsd,0),valuationComplete:totals.every(row=>row.priced),
    recipients:previous.recipients.map(recipient=>{const totals=reprice(recipient.totals);
      return{...recipient,totals,valueUsd:totals.reduce((sum,row)=>sum+row.valueUsd,0)};}),
    warnings:["History refresh incomplete; retaining previously loaded payments at current prices.",...(next?.warnings||[])]};
}
