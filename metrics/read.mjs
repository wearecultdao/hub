import {encode, aggregate} from './multicall.mjs'
import {GOVERNOR_BRAVO_ADDRESS as GOV, CULT_TOKEN_ADDRESS as C, DCULT_TOKEN_ADDRESS as D, DEAD_WALLET_1 as B1, DEAD_WALLET_2 as B2, TREASURY_ADDRESS as T, UNISWAP_PAIR_ADDRESS as P} from '../contracts.js'

const feeds=['https://ethereum-rpc.publicnode.com','https://eth-mainnet.public.blastapi.io']
const LOCK='0x663A5C229c09b049E36dCc11a9B0d4a8Eb9db214', USD='0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419'
let id=0
const rpc=async(i,method,params=[])=>{
 let r=await fetch(feeds[i],{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',method,params,id:++id}),signal:AbortSignal.timeout(12000)})
 if(!r.ok)throw new Error('HTTP '+r.status)
 let x=await r.json()
 if(!x.result) throw new Error(x.error?.message||'no RPC response')
 return x.result
}
export const read=async(i,tag)=>{
 if(await rpc(i,'eth_chainId')!=='0x1')throw Error('wrong network')
 let {number,hash,timestamp}=await rpc(i,'eth_getBlockByNumber',[tag,false])
 const block=Number(number)
 const mc=async cmds=>{
   const rows=await aggregate((to,data)=>rpc(i,'eth_call',[{to,data},number]),cmds.map(([to,sig,...args])=>[to,true,encode(sig,...args)]))
   return rows.map(([ok,raw])=>ok && raw.length>2 ? raw.slice(2).match(/.{64}/g).map(x=>BigInt('0x'+x).toString()):null)
 }
 const core=await mc([[GOV,'proposalCount()'],[C,'totalSupply()'],[D,'totalSupply()'],[C,'balanceOf(address)',B1],[C,'balanceOf(address)',B2],[C,'balanceOf(address)',T],[P,'token0()'],[P,'token1()'],[P,'getReserves()'],[P,'totalSupply()'],[P,'balanceOf(address)',LOCK],[LOCK,'getNumLocksForToken(address)',P],[LOCK,'tokenLocks(address,uint256)',P,0],[USD,'latestRoundData()'],[USD,'decimals()']])

 const count=Number(core[0][0])
 if(!(count>0 && count<2000))throw Error('count')
 let props=[]
 for(let start=1;start<=count;start+=40){
  const calls=[]
  for(let n=start;n<=count&&n<start+40;n++)calls.push([GOV,'state(uint256)',n],[GOV,'proposals(uint256)',n])
  let r=await mc(calls)
  for(let q=0;q<r.length;q+=2){
   let data=r[q+1],n=props.length+1
   if(!r[q]||data?.length!==10||Number(data[0])!==n)throw Error('proposal '+n+' '+JSON.stringify([r[q],data]).slice(0,300))
   props.push({id:n,state:+r[q][0],eta:+data[2],end:+data[4],for:data[5],against:data[6],cancel:data[8]==='1',executed:data[9]==='1'})
  }
 }
 const chk=await rpc(i,'eth_getBlockByNumber',[number,false])
 if(chk.hash!==hash)throw Error('block changed')
 return {block,hash,timestamp:+timestamp,core,props}
}
