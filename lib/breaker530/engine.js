// Port of Breaker Block Engine [AGPro Series] v2.1 (default settings) + the 5:30 AM BUY rule.
// Identical to the scanner page engine.
const EMA20_AT_OPEN_IS_PREV = true; // eslint-disable-line no-unused-vars
//ENGINE_START
const P = {pivotLen:5, srcBars:10, maxActive:4, overlapPct:60, atrLen:14, disp:0.75, sens:1.0, invBuf:0.12, volLen:20};

// Pine ta.pivothigh/ta.pivotlow equivalents (center bar = n - pivotLen). Tie rule: left >=, right strict.
function isPivotHigh(c, n){
  const k=n-P.pivotLen; if(k<P.pivotLen) return false;
  const v=c[k].h;
  for(let j=k-P.pivotLen;j<k;j++) if(c[j].h>v) return false;
  for(let j=k+1;j<=n;j++) if(c[j].h>=v) return false;
  return true;
}
function isPivotLow(c, n){
  const k=n-P.pivotLen; if(k<P.pivotLen) return false;
  const v=c[k].l;
  for(let j=k-P.pivotLen;j<k;j++) if(c[j].l<v) return false;
  for(let j=k+1;j<=n;j++) if(c[j].l<=v) return false;
  return true;
}
function emaArr(src,len){ const a=2/(len+1), o=new Array(src.length); for(let i=0;i<src.length;i++) o[i]= i===0?src[0]:a*src[i]+(1-a)*o[i-1]; return o; }
function atrArr(c,len){ // ta.atr = RMA(tr), tr[0]=high-low, seed = SMA(len)
  const o=new Array(c.length).fill(null); let sum=0, prev=null;
  for(let i=0;i<c.length;i++){
    const tr= i===0 ? c[i].h-c[i].l : Math.max(c[i].h-c[i].l, Math.abs(c[i].h-c[i-1].c), Math.abs(c[i].l-c[i-1].c));
    if(i<len-1){ sum+=tr; }
    else if(i===len-1){ sum+=tr; prev=sum/len; o[i]=prev; }
    else { prev=(prev*(len-1)+tr)/len; o[i]=prev; }
  }
  return o;
}
function overlap(a,b){ const oh=Math.max(0,Math.min(a.top,b.top)-Math.max(a.bot,b.bot)); const sm=Math.max(Math.min(a.top-a.bot,b.top-b.bot),1e-12); return oh/sm; }

// Returns per-bar info for closed candles c: [{blueBull,blueBear,bulls:[zones],bears:[zones]}] (only blue flags + touch results needed)
function runEngine(c,e200){
  const N=c.length, atr=atrArr(c,P.atrLen);
  let bearSrc=null, bullSrc=null, bulls=[], bears=[];
  const out=new Array(N);
  for(let n=0;n<N;n++){
    const a=atr[n];
    // pending source candles (set when a swing is confirmed, searched backwards from the pivot bar)
    if(isPivotHigh(c,n)){
      for(let i=P.pivotLen;i<=P.pivotLen+P.srcBars;i++){
        if(i<n && c[n-i].c<c[n-i].o){ bearSrc={top:c[n-i].h,bot:c[n-i].l,ob:n-i}; break; }
      }
    }
    if(isPivotLow(c,n)){
      for(let i=P.pivotLen;i<=P.pivotLen+P.srcBars;i++){
        if(i<n && c[n-i].c>c[n-i].o){ bullSrc={top:c[n-i].h,bot:c[n-i].l,ob:n-i}; break; }
      }
    }
    const thr = a==null ? null : a*P.disp*P.sens;
    let blueBull=false, blueBear=false;
    if(bearSrc && thr!=null && c[n].c > bearSrc.top+thr){
      const z={top:bearSrc.top,bot:bearSrc.bot,ob:bearSrc.ob};
      bulls=bulls.filter(e=>overlap(e,z)*100<P.overlapPct);
      bears=bears.filter(e=>overlap(e,z)*100<P.overlapPct);
      bulls.push(z); while(bulls.length>P.maxActive) bulls.shift();
      bearSrc=null; blueBull=true;
    }
    if(bullSrc && thr!=null && c[n].c < bullSrc.bot-thr){
      const z={top:bullSrc.top,bot:bullSrc.bot,ob:bullSrc.ob};
      bears=bears.filter(e=>overlap(e,z)*100<P.overlapPct);
      bulls=bulls.filter(e=>overlap(e,z)*100<P.overlapPct);
      bears.push(z); while(bears.length>P.maxActive) bears.shift();
      bullSrc=null; blueBear=true;
    }
    // invalidation (close beyond far edge +/- ATR buffer) removes the zone
    if(a!=null){
      bulls=bulls.filter(z=>!(c[n].c < z.bot-a*P.invBuf));
      bears=bears.filter(z=>!(c[n].c > z.top+a*P.invBuf));
    }
    const hi=c[n].h, lo=c[n].l;
    out[n]={blueBull,blueBear,
      touchGreen:bulls.some(z=>hi>=z.bot && lo<=z.top),
      touchRed:bears.some(z=>hi>=z.bot && lo<=z.top),
      e200InRed: e200 ? bears.some(z=>e200[n]>=z.bot && e200[n]<=z.top) : false,
      redZ: e200 ? (bears.find(z=>e200[n]>=z.bot && e200[n]<=z.top)||null) : null};
  }
  out.finalBears=bears; // red zones still alive on the last bar = what TradingView shows on the chart now
  return out;
}

// Strategy rules. Returns [{i, side}] for setup candle index i.
function findSignals(c, m530){
  const e20=emaArr(c.map(x=>x.c),20), e50=emaArr(c.map(x=>x.c),50), e200=emaArr(c.map(x=>x.c),200);
  const res=[];
  if(m530){
    // 5:30 AM (Sri Lanka) = 00:00 UTC mode, BUY only. Only the candle that OPENS at 00:00 UTC is checked.
    // Green candle opens below both EMA20/50 and closes above both; close < EMA200.
    // EMA200 value AT that candle must sit inside a RED breaker box that is drawn on the chart now and whose
    // box covers that candle horizontally (box left edge = source candle <= 5:30 candle). No blue shape needed.
    // NOTE: this matches what you see on TradingView today, so a zone born AFTER the 5:30 candle can qualify it later.
    const eng=runEngine(c,e200), fz=eng.finalBears;
    for(let n=200;n<c.length;n++){
      const k=c[n]; if(k.t%86400000!==0) continue;
      const lo=Math.min(e20[n],e50[n]), hi=Math.max(e20[n],e50[n]);
      if(!(k.c<e200[n] && k.o<k.c && k.o<lo && k.c>hi)) continue;
      const z=fz.find(z=>z.ob<=n && e200[n]>=z.bot && e200[n]<=z.top);
      if(z) res.push({i:n,side:'BUY',info:`EMA200 ${e200[n].toPrecision(6)} in red ${z.bot}-${z.top}`});
    }
    return res;
  }
  const eng=runEngine(c);
  for(let n=200;n<c.length;n++){
    const k=c[n], g=eng[n];
    const ema20Open = EMA20_AT_OPEN_IS_PREV ? e20[n-1] : e20[n];
    if(k.c<e200[n] && k.o<k.c && k.o<ema20Open && k.c>e50[n] && g.blueBull && g.touchGreen) res.push({i:n,side:'BUY'});
    else if(k.c>e200[n] && k.o>k.c && k.o>ema20Open && k.c<e50[n] && g.blueBear && g.touchRed) res.push({i:n,side:'SELL'});
  }
  return res;
}

export { findSignals, runEngine, emaArr };
