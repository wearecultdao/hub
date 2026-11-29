import { CONFIG } from "./config.js?v=20261129-space-provenance";
import { createJsonClient } from "./request-client.js?v=20261129-space-provenance";
import { normalizeFlowHistory, computeMigrationOutflow, flowAssets } from "./migration-flow.js?v=20261129-space-provenance";

const request=createJsonClient({intervalMs:1200,attempts:2,timeoutMs:20000,
  maxCooldownWaitMs:15000,skipQueuedCooldown:false});
const index="https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api";
function validHistory(payload){
  if(!Array.isArray(payload?.result))throw new Error(String(payload?.result||payload?.message||"Invalid history response"));
  if(String(payload.status)==="0"&&!/no (?:transactions|records) found/i.test(payload.message||""))throw new Error(payload.message||"History index rejected request");
  return payload;
}

export async function loadMigrationOutflow({blockTag,market,getReceipt,onProgress,requestJson=request,fallbackRequestJson}={}) {
  const histories=[],warnings=[];
  const actions={tx:"txlist",internal:"txlistinternal",tokens:"tokentx"};
  let complete=true,successfulHistories=0,indexPaused=null,requestCount=0;
  onProgress?.("Reading cumulative migration outflows");
  // Ascending, complete histories include initial unrelated funding. Never
  // request the receiving exchange's unrelated transactions or current assets.
  const priority=wallet=>wallet.migrationRecipient?0:wallet.roles.includes("Team transfer")?1:wallet.migration?4:2;
  const wallets=[...CONFIG.v3.wallets].sort((a,b)=>priority(a)-priority(b));
  for(const wallet of wallets){
    for(const [kind,action]of Object.entries(actions)){
      const rows=[];
      let lastPage="",fallbackOnly=false;
      try{
        for(let page=1;;page++){
          const params=new URLSearchParams({module:"account",action,address:wallet.address,
            startblock:"0",endblock:String(blockTag||99999999),sort:"asc",page:String(page),offset:"1000"});
          let payload;
          try{
            if(fallbackOnly){
              requestCount++;
              payload=validHistory(await fallbackRequestJson(`${CONFIG.network.blockscout}/api?${params}`));
            }else{
              if(indexPaused)throw new Error(indexPaused);
              requestCount++;
              payload=validHistory(await requestJson(`${index}?${params}`));
            }
          }catch(error){
            if(!fallbackOnly&&(error.status===429||(error.code==="EXPLORER_COOLDOWN"&&error.status===429)
              ||/rate.?limit|too many requests|api.?key/i.test(error.message)))indexPaused="History index temporarily unavailable";
            if(!fallbackRequestJson||fallbackOnly)throw error;
            fallbackOnly=true;
            // Restart this address history on the fallback index. Mixing
            // page offsets from two indexes can skip same-block transfers.
            if(page>1){rows.length=0;lastPage="";page=0;continue;}
            requestCount++;
            payload=validHistory(await fallbackRequestJson(`${CONFIG.network.blockscout}/api?${params}`));
          }
          if(String(payload.status)==="2"){
            complete=false;warnings.push(`${wallet.label} ${kind}: ${payload.message||"History index is still processing"}`);
          }
          const batch=payload.result;
          if(batch.some(row=>Number(row.blockNumber)>Number(blockTag||Infinity)))throw new Error("Index returned a future block");
          const signature=batch.length?JSON.stringify([batch[0],batch.at(-1),batch.length]):"";
          if(signature&&signature===lastPage)throw new Error("History pagination repeated a page");
          rows.push(...batch);lastPage=signature;
          if(batch.length<1000)break;
        }
        successfulHistories++;
      }catch(error){
        complete=false;warnings.push(`${wallet.label} ${kind}: ${error.message}`);
      }
      histories.push({address:wallet.address,kind,rows});
    }
  }
  const preliminary=normalizeFlowHistory(histories,CONFIG);
  const tracked=new Set(CONFIG.v3.wallets.map(wallet=>wallet.address));
  const assets=flowAssets(CONFIG),receipts=new Map();
  const candidates=preliminary.filter(tx=>tx.movements.some(row=>tracked.has(row.from)
    &&((row.from!==CONFIG.v3.migration&&!tracked.has(row.to)
      &&(assets.get(row.asset)?.monetary||row.asset===CONFIG.tokens.cult.address))
      ||(row.from===CONFIG.v3.migration&&tracked.has(row.to)&&row.asset===CONFIG.tokens.cult.address))));
  if(getReceipt){
    // Canonical receipts disambiguate identical legacy transfer rows and LP
    // mints. Bound concurrency; receipt reads do not fetch holder pages.
    let cursor=0;
    await Promise.all(Array.from({length:Math.min(3,candidates.length)},async()=>{
      while(cursor<candidates.length){
        const tx=candidates[cursor++];
        try{
          const receipt=await getReceipt(tx.hash);
          if(!receipt||receipt.blockNumber>Number(blockTag||Infinity))throw new Error("Receipt unavailable at snapshot");
          receipts.set(tx.hash,receipt);
        }catch(error){complete=false;warnings.push(`Receipt ${tx.hash.slice(0,10)}: ${error.message}`);}
      }
    }));
  }else if(candidates.length){complete=false;warnings.push("Canonical transaction receipts unavailable");}
  const transactions=normalizeFlowHistory(histories,CONFIG,receipts);
  const result=computeMigrationOutflow(transactions,CONFIG,market,{complete,warnings,blockTag});
  result.historyRequests=requestCount;
  result.historiesLoaded=successfulHistories;
  result.receiptCount=receipts.size;
  result.source=index;
  result.available=successfulHistories>0;
  return result;
}
