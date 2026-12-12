
const D=[[1,0],[-1,0],[0,1],[0,-1]],G=[[1,1],[1,-1],[-1,1],[-1,-1]],N=[[1,2],[2,1],[-1,2],[-2,1],[1,-2],[2,-1],[-1,-2],[-2,-1]];
const P={k:'♚',q:'♛',r:'♜',b:'♝',n:'♞',p:'♟'};
const START="rnbqkbnr"+"pppppppp"+".".repeat(32)+"PPPPPPPP"+"RNBQKBNR";
const col=p=>p==='.'?null:(p===p.toUpperCase()?'w':'b');
function atk(b,s,by){const r=s>>3,c=s&7,Q=x=>by==='w'?x.toUpperCase():x.toLowerCase();
 const at=(a,d)=>a>=0&&a<8&&d>=0&&d<8?b[a*8+d]:null;
 const pr=by==='w'?r+1:r-1;
 for(const dc of[-1,1])if(at(pr,c+dc)===Q('p'))return true;
 for(const[a,d]of N)if(at(r+a,c+d)===Q('n'))return true;
 for(const[a,d]of[...D,...G])if(at(r+a,c+d)===Q('k'))return true;
 for(const[dirs,ps]of[[D,'rq'],[G,'bq']])for(const[a,d]of dirs){let rr=r+a,cc=c+d;while(at(rr,cc)==='.'){rr+=a;cc+=d}const x=at(rr,cc);if(x&&(x===Q(ps[0])||x===Q(ps[1])))return true}
 return false}
function gen(st,s){const b=st.b,p=b[s],me=col(p);if(!me||me!==st.t)return[];
 const r=s>>3,c=s&7,out=[],t=p.toLowerCase(),ok=(a,d)=>a>=0&&a<8&&d>=0&&d<8;
 const add=(a,d)=>{const x=b[a*8+d];if(col(x)!==me)out.push(a*8+d);return x==='.'};
 if(t==='p'){const f=me==='w'?-1:1,s0=me==='w'?6:1;
  if(ok(r+f,c)&&b[(r+f)*8+c]==='.'){out.push((r+f)*8+c);if(r===s0&&b[(r+2*f)*8+c]==='.')out.push((r+2*f)*8+c)}
  for(const dc of[-1,1])if(ok(r+f,c+dc)){const q=(r+f)*8+c+dc;if((b[q]!=='.'&&col(b[q])!==me)||q===st.e)out.push(q)}}
 else if(t==='n'){for(const[a,d]of N)if(ok(r+a,c+d))add(r+a,c+d)}
 else if(t==='k'){for(const[a,d]of[...D,...G])if(ok(r+a,c+d))add(r+a,c+d);
  const row=me==='w'?7:0,o=me==='w'?'b':'w',R=me==='w'?'R':'r';
  if(s===row*8+4&&!atk(b,s,o)){
   if(st.c.includes(me==='w'?'K':'k')&&b[s+1]==='.'&&b[s+2]==='.'&&b[s+3]===R&&!atk(b,s+1,o)&&!atk(b,s+2,o))out.push(s+2);
   if(st.c.includes(me==='w'?'Q':'q')&&b[s-1]==='.'&&b[s-2]==='.'&&b[s-3]==='.'&&b[s-4]===R&&!atk(b,s-1,o)&&!atk(b,s-2,o))out.push(s-2)}}
 else{const dirs=t==='r'?D:t==='b'?G:[...D,...G];for(const[a,d]of dirs){let rr=r+a,cc=c+d;while(ok(rr,cc)){if(!add(rr,cc))break;rr+=a;cc+=d}}}
 return out}
function mv(st,f,t,pr){const b=st.b.split(''),p=b[f],me=col(p),ty=p.toLowerCase();let c=st.c,e=-1;
 const cap=b[t]!=='.'||(ty==='p'&&t===st.e);
 if(ty==='p'&&t===st.e&&b[t]==='.')b[t+(me==='w'?8:-8)]='.';
 if(ty==='p'&&Math.abs(t-f)===16)e=(f+t)/2;
 if(ty==='k'&&Math.abs(t-f)===2){const rf=t>f?f+3:f-4,rt=t>f?f+1:f-1;b[rt]=b[rf];b[rf]='.'}
 b[t]=p;b[f]='.';
 if(ty==='p'&&((t>>3)===0||(t>>3)===7)){const q=/^[qrbn]$/.test(pr)?pr:'q';b[t]=me==='w'?q.toUpperCase():q}
 if(ty==='k')c=c.replace(me==='w'?/[KQ]/g:/[kq]/g,'');
 for(const[q,h]of[[63,'K'],[56,'Q'],[7,'k'],[0,'q']])if(f===q||t===q)c=c.replace(h,'');
 return{...st,b:b.join(''),t:me==='w'?'b':'w',c,e,last:[f,t],hm:(ty==='p'||cap)?0:(st.hm||0)+1,pl:(st.pl||0)+1,dr:''}}
const kingSq=(b,t)=>b.indexOf(t==='w'?'K':'k');
const inChk=st=>atk(st.b,kingSq(st.b,st.t),st.t==='w'?'b':'w');
function legal(st,s){return gen(st,s).filter(t=>{const n=mv(st,s,t);return !atk(n.b,kingSq(n.b,st.t),st.t==='w'?'b':'w')})}
function hasMove(st){for(let i=0;i<64;i++)if(col(st.b[i])===st.t&&legal(st,i).length)return true;return false}

// tekrar anahtarı: en passant sadece gerçekten yapılabiliyorsa hesaba katılır
function rkey(st){let e=-1;
 if(st.e>=0){const pw=st.t==='w'?'P':'p',r=(st.e>>3)+(st.t==='w'?1:-1);
  for(const dc of[-1,1]){const c=(st.e&7)+dc;if(c>=0&&c<8&&st.b[r*8+c]===pw&&legal(st,r*8+c).includes(st.e)){e=st.e;break}}}
 return st.b+st.t+st.c+e}
// iki tarafta da mat imkânı yok mu? (K-K, K+at/fil-K, aynı renk filler)
function insufficient(b){const m=[];
 for(let i=0;i<64;i++){const p=b[i].toLowerCase();if(p==='.'||p==='k')continue;if(p==='p'||p==='r'||p==='q')return false;m.push([p,((i>>3)+(i&7))&1])}
 return m.length<=1||(m.every(x=>x[0]==='b')&&m.every(x=>x[1]===m[0][1]))}
// süre dolduğunda rakibin mat edebilecek taşı var mı?
function canMate(b,c){let n=0;
 for(let i=0;i<64;i++){if(col(b[i])!==c)continue;const t=b[i].toLowerCase();if(t==='p'||t==='r'||t==='q')return true;if(t==='b'||t==='n')n++}
 return n>=2}

// Bot seviyeleri 1-10 için tahmini Elo (seviye 10: 3200+). Tahmindir, chess.com ile ölçülmüş değildir.
const BOT_ELO=[0,400,700,1000,1300,1600,1900,2200,2500,2800,3200];

const fresh=(w,tc)=>({b:START,t:'w',c:'KQkq',e:-1,last:[-1,-1],w:w||'',k:'',res:'',win:'',tc:tc||0,tm:tc?{w:tc*1000,b:tc*1000}:null,ts:null,hm:0,pl:0,dr:''});
if(typeof module!=='undefined')module.exports={START,col,atk,gen,mv,kingSq,inChk,legal,hasMove,fresh,rkey,insufficient,canMate,BOT_ELO};
