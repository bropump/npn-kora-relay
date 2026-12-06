import {randomBytes,randomUUID,createPublicKey,verify} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {keybytes,readRecord,recordAddress} from './record.mjs';
import {clientIP,json,rateLimiter,readBytes,serverFor} from './http.mjs';

const genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEFAULT_LISTING_CACHE_MS=15_000;
const GENESIS_CACHE_MS=3_600_000;
const bootstrap=new Set(['npnOperatorProof','getPayerSigner','getConfig','getVersion']);
const methods=new Set([...bootstrap,'signTransaction','signAndSendTransaction','getBlockhash','getSupportedTokens','estimateTransactionFee','liveness']);

function parseCacheMs(raw, fallback) {
  if (raw===undefined || raw==='') return fallback;
  const n=Number(raw);
  if (!Number.isSafeInteger(n) || n<0 || n>300_000) throw Error('Invalid LISTING_CACHE_MS');
  return n;
}

function createListingChecker(fetcher, upstream, cacheMs=DEFAULT_LISTING_CACHE_MS) {
  let genesisVerifiedUntil=0;
  let genesisInFlight=null;
  const cache=new Map();
  const inFlight=new Map();

  async function rpc(method,params) {
    const res=await fetcher(upstream,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(6000)});
    if (!res.ok) throw Error('Registry unavailable');
    const reply=JSON.parse(await readBytes(res.body,32_768));
    if (reply.id!==1 || reply.error || !Object.hasOwn(reply,'result')) throw Error('Invalid RPC reply');
    return reply.result;
  }

  async function ensureGenesis() {
    if (Date.now()<genesisVerifiedUntil) return;
    if (!genesisInFlight) {
      genesisInFlight=(async()=>{
        if (await rpc('getGenesisHash',[]) !== genesis) throw Error('Wrong network');
        genesisVerifiedUntil=Date.now()+GENESIS_CACHE_MS;
      })().finally(()=>{genesisInFlight=null;});
    }
    return genesisInFlight;
  }

  function invalidate(payer) {
    const prefix=payer+'\0';
    for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
  }

  async function isListed(payer,publicURL) {
    const key=payer+'\0'+publicURL;
    const now=Date.now();
    if (cacheMs>0) {
      const until=cache.get(key);
      if (until!==undefined) {
        if (until>now) return true;
        cache.delete(key);
      }
    }
    const pending=inFlight.get(key);
    if (pending) return pending;

    const job=(async()=>{
      await ensureGenesis();
      const address=recordAddress(payer);
      const account=await rpc('getAccountInfo',[address,{encoding:'base64',commitment:'finalized'}]);
      if (!Number.isSafeInteger(account?.context?.slot) || !account.value || !Number.isSafeInteger(account.value.lamports) || account.value.lamports<=0) {
        cache.delete(key);
        return false;
      }
      let ok=false;
      try {
        const record=readRecord(address,account.value,genesis);
        ok=record.operator===payer && record.payment===payer && record.url===publicURL;
      } catch {
        ok=false;
      }
      if (ok && cacheMs>0) {
        if (cache.size>=16_384) {
          const ts=Date.now();
          for (const [k,u] of cache) if (u<=ts) cache.delete(k);
          if (cache.size>=16_384) cache.delete(cache.keys().next().value);
        }
        cache.set(key,Date.now()+cacheMs);
      } else {
        cache.delete(key);
      }
      return ok;
    })().finally(()=>{inFlight.delete(key);});

    inFlight.set(key,job);
    return job;
  }

  return {isListed,invalidate};
}

export function createRelay(env, fetcher=fetch) {
  const host=env.PUBLIC_HOST || 'relay.neiropay.com';
  const origin=new URL('https://'+host).origin;
  if (!host || origin!=='https://'+host || new URL(env.REGISTRY_RPC).protocol!=='https:') throw Error('Configure PUBLIC_HOST and HTTPS REGISTRY_RPC');
  const listingCacheMs=parseCacheMs(env.LISTING_CACHE_MS, DEFAULT_LISTING_CACHE_MS);
  const listing=createListingChecker(fetcher, env.REGISTRY_RPC, listingCacheMs);
  const operators=new Set((env.OPERATORS||'').split(',').map(p=>p.trim()).filter(Boolean));
  for (const payer of operators) keybytes(payer);
  const publicEnrollment=env.ADMISSION==='wallet';
  if (!publicEnrollment && env.ADMISSION && env.ADMISSION!=='allowlist') throw Error('Invalid ADMISSION');
  const sessions=new Map(), slots=new Map();
  const limit=rateLimiter(60);
  const sockets=new WebSocketServer({noServer:true,maxPayload:262144,perMessageDeflate:false});
  function route(req, connect) {
    const pattern=connect ? /^\/connect\/([1-9A-HJ-NP-Za-km-z]{32,44})$/ : /^\/([1-9A-HJ-NP-Za-km-z]{32,44})$/;
    const payer=pattern.exec(req.url)?.[1];
    if (req.headers.host!==host || !payer || (!publicEnrollment && !operators.has(payer))) return null;
    try { keybytes(payer); return payer; } catch { return null; }
  }

  const server=serverFor(async (req,res)=>{
    const payer=route(req,false);
    if (!payer) return json(res,403,{error:'Admission required'});
    if (!limit(clientIP(req))) return json(res,429,{error:'Rate limited'});
    res.setHeader('access-control-allow-origin','*');
    if (req.method==='OPTIONS') {
      res.writeHead(204,{'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'content-type'});
      return res.end();
    }
    if (req.method!=='POST') return json(res,405,{error:'Use JSON-RPC POST'});
    const bytes=await readBytes(req,64000);
    let body;
    try { body=JSON.parse(bytes); } catch {return json(res,400,{error:'Invalid JSON'});}
    if (body?.jsonrpc!=='2.0' || !methods.has(body.method) || !(Number.isSafeInteger(body.id)||typeof body.id==='string'))
      return json(res,400,{jsonrpc:'2.0',id:body?.id,error:{code:-32601,message:'Unsupported Kora method'}});
    const session=sessions.get(payer);
    if (!session) return json(res,503,{error:'Operator offline'});
    if (body.method==='npnOperatorProof' && !session.operatorProof) return json(res,200,{jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Operator proof method unavailable'}});
    if (session.inFlight>=12) return json(res,429,{error:'Operator busy'});
    session.inFlight++;
    try {
      if (!bootstrap.has(body.method) && !await listing.isListed(payer,origin+'/'+payer))
        return json(res,404,{error:'No active mainnet listing'});
      if (sessions.get(payer)!==session || session.ws.readyState!==1) return json(res,503,{error:'Operator disconnected'});
      if (['signTransaction','signAndSendTransaction'].includes(body.method) && !session.payments)
        return json(res,200,{jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Public sponsorship disabled'}});
      const ticket=randomUUID();
      const reply=await new Promise(resolve=>{
        const finish=value=>{clearTimeout(timer);session.pending.delete(ticket);resolve(value);};
        const timer=setTimeout(()=>finish(null),105_000);
        session.pending.set(ticket,finish);
        session.ws.send(JSON.stringify({type:'request',ticket,body}),error=>{if(error)finish(null);});
      });
      if (reply?.jsonrpc!=='2.0' || reply.id!==body.id) return json(res,503,{error:'Operator disconnected or timed out'});
      json(res,200,reply);
    } finally {session.inFlight--;}
  });

  server.on('upgrade',(req,socket,head)=>{
    const payer=route(req,true);
    const reject=status=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (!payer || req.method!=='GET') return reject('403 Forbidden');
    if (!limit(clientIP(req)) || sockets.clients.size>=512 || (slots.get(payer)||0)>=12) return reject('429 Too Many Requests');
    sockets.handleUpgrade(req,socket,head,ws=>{
      slots.set(payer,(slots.get(payer)||0)+1);
      const nonce=randomBytes(32).toString('base64url'), deadline=Date.now()+8000;
      const timer=setTimeout(()=>ws.terminate(),8000);
      const session={ws,pending:new Map(),inFlight:0,payments:false};
      let authenticated=false;
      let alive=true;
      const heartbeat=setInterval(()=>{
        if (!alive) return ws.terminate();
        alive=false;ws.ping();
      },30_000);
      heartbeat.unref();
      ws.on('pong',()=>{alive=true;});
      ws.on('error',()=>ws.terminate());
      ws.on('close',()=>{
        clearTimeout(timer);clearInterval(heartbeat);
        const remaining=slots.get(payer)-1;
        if (remaining) slots.set(payer,remaining); else slots.delete(payer);
        if (sessions.get(payer)===session) {
          sessions.delete(payer);
          listing.invalidate(payer);
        }
        for (const finish of session.pending.values()) finish(null);
      });
      ws.on('message',(data,binary)=>{
        try {
          if (binary) throw Error();
          const msg=JSON.parse(data);
          if (!authenticated) {
            if (Date.now()>deadline || msg.type!=='auth' || msg.payer!==payer || typeof msg.signature!=='string' || msg.signature.length!==88) throw Error();
            const publicKey=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),keybytes(payer)]),type:'spki',format:'der'});
            const proof=Buffer.concat([Buffer.from([255]),Buffer.from(['NeiroPayRelay/1',origin,payer,nonce].join('\n'))]);
            if (!verify(null,proof,publicKey,Buffer.from(msg.signature,'base64'))) throw Error();
            clearTimeout(timer);
            authenticated=true;
            session.payments=msg.payments===true;
            session.operatorProof=msg.operatorProof===true;
            const prev=sessions.get(payer);
            if (prev) {
              listing.invalidate(payer);
              prev.ws.terminate();
            }
            sessions.set(payer,session);
            return ws.send(JSON.stringify({type:'ready'}));
          }
          if (sessions.get(payer)!==session || msg.type!=='reply') throw Error();
          session.pending.get(msg.ticket)?.(msg.body);
        } catch {ws.close(1008,'Message rejected');}
      });
      ws.send(JSON.stringify({type:'challenge',nonce}));
    });
  });
  server.invalidateListing=payer=>listing.invalidate(payer);
  return server;
}

if (import.meta.main) createRelay(process.env).listen(Number(process.env.PORT||8787),'127.0.0.1');
