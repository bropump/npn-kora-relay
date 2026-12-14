import {randomBytes,randomUUID,createPublicKey,verify} from 'node:crypto';
import {nodeRoute,nodeAuth} from './relay-v2.mjs';
import {WebSocketServer} from 'ws';
import {keybytes} from './record.mjs';
import {listingQuery,matchesListing} from './listing.mjs';
import {clientIP,json,rateLimiter,readBytes,serverFor} from './http.mjs';

const genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEFAULT_LISTING_CACHE_MS=15_000;
const GENESIS_CACHE_MS=3_600_000;
const MAX_UNAUTH_PER_KEY=4;
const MAX_UNAUTH_GLOBAL=128;
const MAX_AUTH_SESSIONS=512;
const READ_RPC_TIMEOUT_MS=15_000;
const SEND_RPC_TIMEOUT_MS=45_000;
const MAX_BOOTSTRAP_REQ_BYTES=1_024;
const MAX_BOOTSTRAP_RES_BYTES=8_192;
const MAX_BOOTSTRAP_PER_MIN=30;
const MAX_WS_PAYLOAD_BYTES=262_144;
const bootstrap=new Set(['npnOperatorProof','getPayerSigner','getConfig','getVersion']);
const sendMethods=new Set(['signAndSendTransaction','signTransactionIfPaid']);
const paymentMethods=new Set(['signTransaction','signAndSendTransaction','signTransactionIfPaid']);
const methods=new Set([...bootstrap,...paymentMethods,'getBlockhash','getSupportedTokens','estimateTransactionFee','liveness']);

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

  async function isListed(payer,publicURL,session='') {
    const key=payer+'\0'+publicURL+(session ? '\0'+session : '');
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
      const query=listingQuery(payer,publicURL);
      const result=await rpc(query.method,query.params);
      const ok=matchesListing(query,result,genesis,payer,publicURL);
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
  const trustProxy=env.TRUST_PROXY==='1';
  const sessions=new Map(), unauthSlots=new Map();
  let unauthTotal=0;
  const limit=rateLimiter(60);
  const sockets=new WebSocketServer({noServer:true,maxPayload:MAX_WS_PAYLOAD_BYTES,perMessageDeflate:false});
  function route(req, connect) {
    if (req.headers.host!==host) return null;
    const node=nodeRoute(req.url,origin);
    if (node) return node.connect===connect ? node : null;
    const pattern=connect ? /^\/connect\/([1-9A-HJ-NP-Za-km-z]{32,44})$/ : /^\/([1-9A-HJ-NP-Za-km-z]{32,44})$/;
    const payer=pattern.exec(req.url)?.[1];
    if (req.headers.host!==host || !payer || (!publicEnrollment && !operators.has(payer))) return null;
    try { keybytes(payer); return {payer,sessionKey:payer,publicUrl:origin+'/'+payer}; } catch { return null; }
  }

  const server=serverFor(async (req,res)=>{
    const target=route(req,false);
    if (!target) return json(res,403,{error:'Admission required'});
    if (!limit(clientIP(req,trustProxy))) return json(res,429,{error:'Rate limited'});
    res.setHeader('access-control-allow-origin','*');
    if (target.node && req.method==='GET') return json(res,200,{protocol:'npn-relay/2',node:target.node,listingVersion:7});
    if (req.method==='OPTIONS') {
      res.writeHead(204,{'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'content-type'});
      return res.end();
    }
    if (req.method!=='POST') return json(res,405,{error:'Use JSON-RPC POST'});
    const bytes=await readBytes(req,64000);
    let body;
    try { body=JSON.parse(bytes); } catch {return json(res,400,{error:'Invalid JSON'});}
    if (!body || Array.isArray(body) || body.jsonrpc!=='2.0' || !methods.has(body.method) || !(Number.isSafeInteger(body.id)||typeof body.id==='string'))
      return json(res,400,{jsonrpc:'2.0',id:body?.id,error:{code:-32601,message:'Unsupported Kora method'}});
    const {sessionKey}=target;
    const session=sessions.get(sessionKey);
    if (!session) return json(res,503,{error:'Operator offline'});
    const isBootstrap=bootstrap.has(body.method);
    if (isBootstrap) {
      if (bytes.length>MAX_BOOTSTRAP_REQ_BYTES) return json(res,413,{error:'Bootstrap request too large'});
      const now=Date.now();
      if (now>=session.bootstrapWindowEnd) {
        session.bootstrapWindowEnd=now+60_000;
        session.bootstrapCount=0;
      }
      if (session.bootstrapCount>=MAX_BOOTSTRAP_PER_MIN) return json(res,429,{error:'Bootstrap rate limited'});
      session.bootstrapCount++;
    }
    if (body.method==='npnOperatorProof' && !session.operatorProof) return json(res,200,{jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Operator proof method unavailable'}});
    if (session.inFlight>=12) return json(res,429,{error:'Operator busy'});
    session.inFlight++;
    try {
      if (!isBootstrap && !await listing.isListed(session.payer,target.publicUrl,session.scope))
        return json(res,404,{error:'No active mainnet listing'});
      if (sessions.get(sessionKey)!==session || session.ws.readyState!==1) return json(res,503,{error:'Operator disconnected'});
      if (paymentMethods.has(body.method) && !session.payments)
        return json(res,200,{jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Public sponsorship disabled'}});
      const ticket=randomUUID();
      const timeout=sendMethods.has(body.method) ? SEND_RPC_TIMEOUT_MS : READ_RPC_TIMEOUT_MS;
      const maxResponseBytes=isBootstrap ? MAX_BOOTSTRAP_RES_BYTES : MAX_WS_PAYLOAD_BYTES;
      const reply=await new Promise(resolve=>{
        const finish=value=>{clearTimeout(timer);session.pending.delete(ticket);resolve(value);};
        const timer=setTimeout(()=>finish(null),timeout);
        session.pending.set(ticket,{finish,maxResponseBytes});
        session.ws.send(JSON.stringify({type:'request',ticket,body}),error=>{if(error)finish(null);});
      });
      if (reply?.__oversize) return json(res,502,{error:'Operator response too large'});
      if (reply?.jsonrpc!=='2.0' || reply.id!==body.id) return json(res,503,{error:'Operator disconnected or timed out'});
      json(res,200,reply);
    } finally {session.inFlight--;}
  });

  server.on('upgrade',(req,socket,head)=>{
    const target=route(req,true);
    const reject=status=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (!target || req.method!=='GET') return reject('403 Forbidden');
    const {sessionKey,payer}=target;
    if (!limit(clientIP(req,trustProxy)) || unauthTotal>=MAX_UNAUTH_GLOBAL || (unauthSlots.get(sessionKey)||0)>=MAX_UNAUTH_PER_KEY) return reject('429 Too Many Requests');
    sockets.handleUpgrade(req,socket,head,ws=>{
      unauthTotal++;
      unauthSlots.set(sessionKey,(unauthSlots.get(sessionKey)||0)+1);
      let countedUnauth=true;
      const releaseUnauth=()=>{
        if (!countedUnauth) return;
        countedUnauth=false;
        unauthTotal--;
        const remaining=(unauthSlots.get(sessionKey)||1)-1;
        if (remaining>0) unauthSlots.set(sessionKey,remaining); else unauthSlots.delete(sessionKey);
      };
      const nonce=randomBytes(32).toString('base64url'), deadline=Date.now()+8000;
      const timer=setTimeout(()=>ws.terminate(),8000);
      const session={ws,pending:new Map(),inFlight:0,payments:false,bootstrapWindowEnd:0,bootstrapCount:0};
      let authenticated=false;
      let authenticating=false;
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
        releaseUnauth();
        if (sessions.get(sessionKey)===session) {
          sessions.delete(sessionKey);
          listing.invalidate(session.payer);
        }
        for (const entry of session.pending.values()) entry.finish(null);
      });
      ws.on('message',async(data,binary)=>{
        try {
          if (binary) throw Error();
          const msg=JSON.parse(data);
          if (!authenticated) {
            if (authenticating || Date.now()>deadline || msg.type!=='auth') throw Error();
            authenticating=true;
            if (target.node) {
              if (!nodeAuth(msg,target,nonce)) throw Error();
              if (!publicEnrollment && !operators.has(msg.payer)) throw Error();
              session.scope=nonce;
            } else {
              if (Date.now()>deadline || msg.type!=='auth' || msg.payer!==payer || typeof msg.signature!=='string' || msg.signature.length!==88) throw Error();
              const publicKey=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),keybytes(payer)]),type:'spki',format:'der'});
              const proof=Buffer.concat([Buffer.from([255]),Buffer.from(['NeiroPayRelay/1',origin,payer,nonce].join('\n'))]);
              if (!verify(null,proof,publicKey,Buffer.from(msg.signature,'base64'))) throw Error();
            }
            if (Date.now()>deadline || ws.readyState!==1) throw Error();
            if (!sessions.has(sessionKey) && sessions.size>=MAX_AUTH_SESSIONS) throw Error();
            session.payer=msg.payer;
            clearTimeout(timer);
            releaseUnauth();
            authenticated=true;
            session.payments=msg.payments===true;
            session.operatorProof=msg.operatorProof===true;
            const prev=sessions.get(sessionKey);
            if (prev) {
              listing.invalidate(prev.payer);
              prev.ws.terminate();
            }
            sessions.set(sessionKey,session);
            return ws.send(JSON.stringify({type:'ready'}));
          }
          if (sessions.get(sessionKey)!==session || msg.type!=='reply') throw Error();
          const entry=session.pending.get(msg.ticket);
          if (entry) {
            if (Buffer.byteLength(data)>entry.maxResponseBytes) entry.finish({__oversize:true});
            else entry.finish(msg.body);
          }
        } catch {ws.close(1008,'Message rejected');}
      });
      ws.send(JSON.stringify({type:'challenge',nonce}));
    });
  });
  server.invalidateListing=payer=>listing.invalidate(payer);
  return server;
}

if (import.meta.main) createRelay(process.env).listen(Number(process.env.PORT||8787),'127.0.0.1');
