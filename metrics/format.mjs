const n=(x,d=0)=>Number(x).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d});
const usd=(x,d=2)=>x==null?'Price unavailable':'$'+n(x,d);
const pct=(a,b,d=2)=>n(Number(a)*100/Number(b),d)+'%';
const unit=x=>Number(x)/1e18;
const day=ts=>new Date(ts*1000).toLocaleDateString('en-GB',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'});
export function format({block,timestamp,props,core}){
 if(!Number.isSafeInteger(block)||block<=0||!Number.isSafeInteger(timestamp)||timestamp<=0) throw Error('Invalid snapshot');
 const [count,supply,dc,b1,b2,t,t0,t1,res,lp,held,locks,lock,round,dec]=core;
 if(props.length!==+count[0]||!props.every((p,i)=>p.id===i+1 && Number.isInteger(p.state)&&p.state>=0&&p.state<=7&&p.executed===(p.state===7)&&p.cancel===(p.state===2)))throw Error('Incomplete proposal history');
 if(BigInt(t0[0])!==0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2n||BigInt(t1[0])!==0xf0f9d895aca5c8678f706fb8216fa22957685a13n)throw Error('Unexpected pair');
 const total=BigInt(supply[0]),staked=BigInt(dc[0]),burned=BigInt(b1[0])+BigInt(b2[0]),circ=total-burned;
 const cult=unit(res[1]),eth=unit(res[0]),price=eth/cult;
 if(!(total>burned&&eth>0&&cult>0))throw Error('Invalid pool or supply');
 const havePrice=round&&dec&&+dec[0]===8&&+round[1]>0&&+round[3]<=timestamp&&timestamp-Number(round[3])<=7200;
 const ethUsd=havePrice&&Number.isFinite(+round[1])&&BigInt(round[1])<(1n<<255n)?Number(round[1])/1e8:null;
 const inUSD=(x,d)=>usd(ethUsd==null?null:x*ethUsd,d);
 const states=(...set)=>props.filter(p=>set.includes(p.state)).length;
 const skipped=props.filter(p=>p.cancel&&!p.eta&&BigInt(p.for)>BigInt(p.against));
 const passed=states(4,5,7), legacy=passed-skipped.length;
 const lockOk=lock&&lock.length===6&&+locks?.[0]===1&&lock[1]===held?.[0]&&+lock[3]>timestamp&&+lp?.[0]>0;
 const frac=(a,b)=>Number(a*10000n/b)/100;
 const bars={burned:frac(burned,total),circulating:frac(circ,total),staked:frac(staked,total),'staked-vs-circ':frac(staked,circ),'lp-percent-total':100*cult/unit(total),'lp-percent-circ':100*cult/unit(circ)};
 const values={
  'active-proposals':states(0,1),'passed-proposals':passed,'defeated-proposals':states(3),
  'executed-proposals':states(7),'skipped-passed-proposals':skipped.length,'cancelled-proposals':states(2),'total-proposals':props.length,
  'cult-supply':n(unit(total)),'cult-burned':n(unit(burned)),'cult-burned-percent':n(bars.burned,1)+'%',
  'cult-circulating':n(unit(circ)),'cult-circulating-percent':n(bars.circulating,1)+'%',
  'cult-staked':n(unit(staked)),'staked-value':inUSD(unit(staked)*price),'staked-percent':n(bars.staked,1)+'%',
  'staked-vs-circ-percent':n(bars['staked-vs-circ'],1)+'%',
  'treasury-cult':n(unit(t[0])),'treasury-value-eth':n(unit(t[0])*price,2)+' ETH','treasury-value':inUSD(unit(t[0])*price),
  'eth-burned':n(legacy*2.5,2)+' ETH','eth-funded':n(legacy*13,2)+' ETH','eth-total-disbursed':n(legacy*15.5,2)+' ETH',
  'cult-price':inUSD(price,10),'cult-lp':n(cult,2),'eth-lp':n(eth,4),'liquidity':inUSD(2*eth),'mcap':inUSD(unit(circ)*price),
  'liq-mcap':pct(2*cult,unit(circ)),'locked-liq':lockOk?pct(lock[1],lp[0]):'Unavailable','unlock-liq':lockOk?day(+lock[3]):'Unavailable',
  'eth-price-cult':'1 ETH = '+n(1/price)+' CULT','cult-price-eth':'1 CULT = '+price.toExponential(4)+' ETH',
  'lp-percent-total':n(bars['lp-percent-total'],2)+'%','lp-percent-circ':n(bars['lp-percent-circ'],2)+'%'
 };
 return {values,bars,block,blockLabel:'Block '+n(block),date:new Date(timestamp*1000).toISOString().replace('T',' ').replace('.000Z',' UTC'),
 priceSource:ethUsd?'Chainlink ETH/USD · '+usd(ethUsd)+' at '+new Date(Number(round[3])*1000).toISOString().slice(11,19)+' UTC':'ETH/USD unavailable or stale',
 legacyNote:'The legacy formula estimates '+legacy+' payouts from '+passed+' passes minus '+skipped.length+' cancellations¹. It assumes 2.5 ETH for burns and 13 ETH for investees per payout. These ETH equivalents do not confirm payments.'};
}
