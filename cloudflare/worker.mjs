import {nodeRoute,nodeAuth} from '../relay-v2.mjs';
import {DurableObject} from 'cloudflare:workers';
import {keybytes} from '../record.mjs';
import {listingQuery,matchesListing,matchesAccount} from '../listing.mjs';

const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEFAULT_LISTING_CACHE_MS=60_000;
const STALE_GRACE_MS=120_000;
const GENESIS_CACHE_MS=3_600_000;
const MAX_RPC_BYTES=65_536;
const MAX_UNAUTH_SOCKETS=4;
const MAX_IN_FLIGHT=12;
const READ_RPC_TIMEOUT_MS=15_000;
const SEND_RPC_TIMEOUT_MS=45_000;
const MAX_BOOTSTRAP_REQ_BYTES=1_024;
const MAX_BOOTSTRAP_RES_BYTES=8_192;
const MAX_BOOTSTRAP_PER_MIN=30;
const MAX_WS_MESSAGE_BYTES=262_144;
const enc=new TextEncoder();
const dec=new TextDecoder();
const bootstrap=new Set(['npnOperatorProof','getPayerSigner','getConfig','getVersion']);
const sendMethods=new Set(['signAndSendTransaction','signTransactionIfPaid']);
const paymentMethods=new Set(['signTransaction','signAndSendTransaction','signTransactionIfPaid']);
const methods=new Set([...bootstrap,...paymentMethods,'getBlockhash','getSupportedTokens','estimateTransactionFee','liveness']);

export function rateLimitKey(req,prefix='') {
  const ip=req.headers.get('CF-Connecting-IP')?.trim();
  if (ip) return prefix ? `${prefix}:${ip}` : ip;
  const fallback=req.headers.get('cf-ray')?.trim() || crypto.randomUUID();
  return prefix ? `${prefix}:anon:${fallback}` : `anon:${fallback}`;
}

const SEC_HEADERS={
  'cache-control':'no-store',
  'access-control-allow-origin':'*',
  'x-content-type-options':'nosniff',
  'strict-transport-security':'max-age=31536000; includeSubDomains',
};
const json=(body,status=200)=>Response.json(body,{status,headers:SEC_HEADERS});

const genesisCache=new Map();     // rpcUrl -> untilMs
const genesisInFlight=new Map();  // rpcUrl -> Promise<void>
const listingCache=new Map();     // `${payer}\0${publicUrl}` -> untilMs (positive hits only)
const listingInFlight=new Map();  // `${payer}\0${publicUrl}` -> Promise<boolean>

export function invalidateListing(payer) {
  const prefix=payer+'\0';
  for (const key of listingCache.keys()) if (key.startsWith(prefix)) listingCache.delete(key);
}

export function resetListingCache() {
  genesisCache.clear();
  genesisInFlight.clear();
  listingCache.clear();
  listingInFlight.clear();
}

function parseCacheMs(raw,fallback=DEFAULT_LISTING_CACHE_MS) {
  if (raw===undefined || raw===null || raw==='') return fallback;
  const n=Number(raw);
  return Number.isSafeInteger(n) && n>=0 && n<=300_000 ? n : fallback;
}

function parseRpcEndpoints(raw) {
  const list=String(raw||'')
    .split(',')
    .map(s=>s.trim())
    .filter(Boolean);
  const valid=[];
  for (const entry of list) {
    try {
      const u=new URL(entry);
      if (u.protocol==='https:') valid.push(u.href);
    } catch {}
  }
  if (!valid.length) throw Error('Configure HTTPS REGISTRY_RPC');
  return valid;
}

function supportsDeviceListings(env) {
  if (env.PERSONAL) return true;
  try {
    parseRpcEndpoints(env.TRITON_MAINNET_RPC || env.REGISTRY_RPC);
    return true;
  } catch {
    return false;
  }
}

async function readBoundedBytes(stream,limit) {
  if (!stream) throw Error('Missing body');
  const reader=stream.getReader();
  const chunks=[];
  let size=0;
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>limit) { await reader.cancel(); throw Object.assign(Error('Request too large'),{status:413}); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (chunks.length===1) return chunks[0];
  const out=new Uint8Array(size);
  let offset=0;
  for (const c of chunks) { out.set(c,offset); offset+=c.byteLength; }
  return out;
}

async function rpcCall(endpoint,method,params,fetcher) {
  const res=await fetcher(endpoint,{
    method:'POST',
    redirect:'manual',
    keepalive:true,
    headers:{'content-type':'application/json','cache-control':'no-store'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    signal:AbortSignal.timeout(6000),
  });
  if (!res.ok) throw Error('Registry HTTP '+res.status);
  const text=dec.decode(await readBoundedBytes(res.body,MAX_RPC_BYTES));
  const reply=JSON.parse(text);
  if (reply.error || reply.id!==1 || !Object.hasOwn(reply,'result')) throw Error('Incomplete registry response');
  return reply.result;
}

async function ensureGenesis(endpoint,fetcher) {
  const until=genesisCache.get(endpoint)||0;
  if (Date.now()<until) return;
  let pending=genesisInFlight.get(endpoint);
  if (!pending) {
    pending=(async()=>{
      if (await rpcCall(endpoint,'getGenesisHash',[],fetcher)!==GENESIS) throw Error('Expected Solana mainnet');
      genesisCache.set(endpoint,Date.now()+GENESIS_CACHE_MS);
    })().finally(()=>{genesisInFlight.delete(endpoint);});
    genesisInFlight.set(endpoint,pending);
  }
  return pending;
}

export async function isListed(env,payer,publicUrl,fetcher=fetch,session='') {
  const cacheMs=parseCacheMs(env.LISTING_CACHE_MS,DEFAULT_LISTING_CACHE_MS);
  const key=payer+'\0'+publicUrl+(session ? '\0'+session : '');
  const now=Date.now();
  const cached=cacheMs>0 ? listingCache.get(key) : undefined;
  if (cached && cached.until>now) return true;
  const existing=listingInFlight.get(key);
  if (existing) return existing;

  const storePositive=()=>{
    if (cacheMs<=0) return;
    if (listingCache.size>=16_384) {
      const ts=Date.now();
      for (const [k,v] of listingCache) if (v.staleUntil<=ts) listingCache.delete(k);
      if (listingCache.size>=16_384) listingCache.delete(listingCache.keys().next().value);
    }
    const ts=Date.now();
    listingCache.set(key,{until:ts+cacheMs,staleUntil:ts+cacheMs+STALE_GRACE_MS});
  };

  const job=(async()=>{
    let lastError;

    // 1. Prefer private Cloudflare Service Binding (paid Triton mainnet RPC, zero public 429s)
    const query=listingQuery(payer,publicUrl);
    if (env.REGISTRY?.publicListed && (query.addresses.length===1 || !supportsDeviceListings(env))) {
      try {
        const ok=(await env.REGISTRY.publicListed(payer,publicUrl))===true;
        if (ok) storePositive(); else listingCache.delete(key);
        return ok;
      } catch (err) {
        lastError=err;
      }
    }

    // 2. Configured HTTPS Solana mainnet RPC (e.g. Triton via REGISTRY_RPC / TRITON_MAINNET_RPC secret)
    const endpoints=parseRpcEndpoints(env.TRITON_MAINNET_RPC || env.REGISTRY_RPC);
    for (const endpoint of endpoints) {
      try {
        await ensureGenesis(endpoint,fetcher);
        const result=await rpcCall(endpoint,query.method,query.params,fetcher);
        const ok=matchesListing(query,result,GENESIS,payer,publicUrl);
        if (ok) storePositive(); else listingCache.delete(key);
        return ok;
      } catch (err) {
        lastError=err;
      }
    }

    // 3. Stale-while-revalidate grace ONLY for transient RPC transport/429/5xx errors
    //    when this operator already had a verified positive listing (never for confirmed removals).
    if (query.addresses.length===1 && cached && cached.staleUntil>Date.now()) {
      console.warn('Registry RPC transient failure; serving positive listing within grace window');
      return true;
    }
    listingCache.delete(key);
    throw lastError || Error('Registry unavailable');
  })().finally(()=>{listingInFlight.delete(key);});

  listingInFlight.set(key,job);
  return job;
}

// Cloudflare dispatches a custom domain to the Worker through its configured route.
// Derive the public origin only from that Request URL. Never inspect forwarding headers.
export function personalHostname(url) {
  if (url.protocol!=='https:' || url.username || url.password || url.port || url.search || url.hash) return null;
  const host=url.hostname;
  const labels=host.split('.');
  if (host.length>253 || labels.length<2 || !/^[a-z][a-z0-9-]*$/.test(labels.at(-1)) ||
      !labels.every(l=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ||
      /(^|\.)(localhost|local|internal|onion|invalid|test|example|arpa)$/.test(host)) return null;
  return host;
}

function parseTarget(url,env) {
  // Cloudflare routes the deployed workers.dev hostname to this Worker.
  const host=env.PERSONAL ? personalHostname(url) : env.PUBLIC_HOST || (/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) ? url.hostname : '');
  if (url.protocol!=='https:' || url.hostname!==host || url.search) return null;
  const node=nodeRoute(url.pathname,'https://'+host);
  if (node) return url.origin===node.origin && !url.search && !url.hash ? node : null;
  const connect=url.pathname.startsWith('/connect/');
  const match=connect
    ? /^\/connect\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(url.pathname)
    : /^\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(url.pathname);
  if (!match) return null;
  const payer=match[1];
  try {
    const key=keybytes(payer);
    const publicEnrollment=env.ADMISSION==='wallet';
    if (!publicEnrollment) {
      const allowed=new Set((env.OPERATORS||'').split(',').map(s=>s.trim()).filter(Boolean));
      if (!allowed.has(payer)) return null;
    }
    return {payer,key,connect,origin:'https://'+host,publicUrl:'https://'+host+'/'+payer};
  } catch {
    return null;
  }
}

export default {
  async fetch(req,env) {
    const url=new URL(req.url);
    const target=parseTarget(url,env);
    if (!target) return json({error:'Unknown operator'},404);
    if (!target.node && req.method==='GET' && !target.connect) {
      try { if (!env.PERSONAL) parseRpcEndpoints(env.REGISTRY_RPC || env.TRITON_MAINNET_RPC); }
      catch { return json({error:'Configure the REGISTRY_RPC secret in Cloudflare'},503); }
      return json({protocol:'npn-relay/1',operator:target.payer});
    }
    if (target.node && req.method==='GET' && !target.connect) {
      return json({protocol:'npn-relay/2',node:target.node,listingVersion:supportsDeviceListings(env) ? 7 : 6});
    }
    if (req.method==='OPTIONS' && !target.connect) {
      return new Response(null,{status:204,headers:{
        'access-control-allow-origin':'*',
        'access-control-allow-methods':'POST, OPTIONS',
        'access-control-allow-headers':'content-type',
      }});
    }
    const isSocket=target.connect && req.method==='GET' && req.headers.get('Upgrade')?.toLowerCase()==='websocket';
    if (!isSocket && (target.connect || req.method!=='POST')) return json({error:'Unknown route'},404);
    if (env.LIMIT) {
      if (!(await env.LIMIT.limit({key:rateLimitKey(req,'edge')})).success) return json({error:'Rate limited'},429);
    }
    return env.RELAY.get(env.RELAY.idFromName(target.sessionKey || target.payer)).fetch(req);
  },
};

export class OperatorRelay extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.pending=new Map();
    this.inFlight=0;
    this.bootstrapWindowEnd=0;
    this.bootstrapCount=0;
    this.activeWs=null;
    this.activeAttachment=null;
  }

  getActiveSession(publicUrl) {
    if (this.activeWs && this.activeWs.readyState===1 && this.activeAttachment?.ready && this.activeAttachment.publicUrl===publicUrl) {
      return {ws:this.activeWs,attachment:this.activeAttachment};
    }
    this.activeWs=null;
    this.activeAttachment=null;
    for (const w of this.ctx.getWebSockets()) {
      const d=w.deserializeAttachment();
      if (w.readyState===1 && d?.ready && d.publicUrl===publicUrl) {
        this.activeWs=w;
        this.activeAttachment=d;
        return {ws:w,attachment:d};
      }
    }
    return null;
  }

  async fetch(req) {
    const url=new URL(req.url);
    const target=parseTarget(url,this.env);
    if (!target) return json({error:'Unknown operator'},404);

    if (target.connect && req.method==='GET' && req.headers.get('Upgrade')?.toLowerCase()==='websocket') {
      const now=Date.now();
      let unauthCount=0;
      for (const w of this.ctx.getWebSockets()) {
        const d=w.deserializeAttachment();
        if (d?.ready) continue;
        if (now>(d?.until||0)) { w.close(1008,'Expired'); continue; }
        if (w.readyState===1) unauthCount++;
      }
      if (unauthCount>=MAX_UNAUTH_SOCKETS) return json({error:'Busy'},429);
      const pair=new WebSocketPair();
      const ws=pair[1];
      this.ctx.acceptWebSocket(ws);
      const nonce=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
      ws.serializeAttachment({
        payer:target.payer,
        node:target.node,
        origin:target.origin,
        publicUrl:target.publicUrl,
        nonce,
        ready:false,
        until:now+8000,
      });
      // Short handshake timeout alarm ONLY — zero periodic alarms after auth!
      const nextAlarm=await this.ctx.storage.getAlarm();
      if (nextAlarm===null || nextAlarm>now+8500) await this.ctx.storage.setAlarm(now+8500);
      ws.send(JSON.stringify({type:'challenge',nonce}));
      return new Response(null,{status:101,webSocket:pair[0]});
    }

    if (req.method!=='POST' || target.connect) return json({error:'Use JSON-RPC POST'},405);
    if (Number(req.headers.get('content-length'))>64_000) return json({error:'Request too large'},413);
    let raw,body;
    try {
      raw=await readBoundedBytes(req.body,64_000);
      body=JSON.parse(dec.decode(raw));
    } catch (err) {
      if (err?.status===413) return json({error:'Request too large'},413);
      return json({error:'Invalid JSON'},400);
    }
    if (!body || Array.isArray(body) || body.jsonrpc!=='2.0' || !methods.has(body.method) || !(Number.isSafeInteger(body.id) || typeof body.id==='string')) {
      return json({jsonrpc:'2.0',id:body?.id??null,error:{code:-32601,message:'Unsupported Kora method'}},400);
    }

    const isBootstrap=bootstrap.has(body.method);
    if (isBootstrap) {
      if (raw.byteLength>MAX_BOOTSTRAP_REQ_BYTES) return json({error:'Bootstrap request too large'},413);
      const now=Date.now();
      if (now>=this.bootstrapWindowEnd) {
        this.bootstrapWindowEnd=now+60_000;
        this.bootstrapCount=0;
      }
      if (this.bootstrapCount>=MAX_BOOTSTRAP_PER_MIN) return json({error:'Bootstrap rate limited'},429);
      this.bootstrapCount++;
    }

    const active=this.getActiveSession(target.publicUrl);
    if (!active) return json({error:'Operator offline'},503);
    const {ws,attachment}=active;
    if (target.node) target.payer=attachment.payer;
    if (body.method==='npnOperatorProof' && !attachment.operatorProof) {
      return json({jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Operator proof method unavailable'}});
    }
    if (this.inFlight>=MAX_IN_FLIGHT) return json({error:'Operator busy'},429);
    this.inFlight++;
    try {
      if (!isBootstrap) {
        try {
          const listed = this.env.PERSONAL
            ? await this.personalListing(target,ws)
            : await isListed(this.env,target.payer,target.publicUrl,fetch,attachment.session);
          if (!listed) {
            return json({error:'No active mainnet listing'},404);
          }
        } catch {
          console.warn('Registry check failed');
          return json({error:'Unable to verify mainnet listing'},503);
        }
      }

      if (ws.readyState!==1 || (target.node && this.getActiveSession(target.publicUrl)?.ws!==ws)) return json({error:'Operator disconnected'},503);
      if (paymentMethods.has(body.method) && !attachment.payments) {
        return json({jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Public sponsorship is disabled on this operator'}});
      }

      const timeout=sendMethods.has(body.method) ? SEND_RPC_TIMEOUT_MS : READ_RPC_TIMEOUT_MS;
      const maxResponseBytes=isBootstrap ? MAX_BOOTSTRAP_RES_BYTES : MAX_WS_MESSAGE_BYTES;
      return await this.forward(ws,body,timeout,maxResponseBytes);
    } finally {
      this.inFlight--;
    }
  }

  async personalListing(target,ws) {
    const cached=this.listingCheck;
    if (cached?.ws===ws && cached.publicUrl===target.publicUrl && cached.until>Date.now()) return cached.result;
    // Query only this wallet's finalized record through the already authenticated operator.
    const result=(async()=>{
      const reply=await this.forward(ws,{jsonrpc:'2.0',id:crypto.randomUUID(),method:'npnReadListing',params:{}},12_000);
      const body=await reply.json();
      if (!reply.ok || body.error || !Object.hasOwn(body,'result')) throw Error('Listing unavailable');
      if (body.result===null) return false;
      const {addresses}=listingQuery(target.payer,target.publicUrl);
      return addresses.some(address=>
        matchesAccount(address,body.result,GENESIS,target.payer,target.publicUrl));
    })();
    const entry={ws,publicUrl:target.publicUrl,until:Date.now()+15_000,result};
    this.listingCheck=entry;
    try {
      const ok=await result;
      entry.until=Date.now()+(ok ? 30_000 : 3_000);
      return ok;
    } catch (e) {
      if (this.listingCheck===entry) this.listingCheck=null;
      throw e;
    }
  }

  forward(ws,body,timeout=READ_RPC_TIMEOUT_MS,maxResponseBytes=MAX_WS_MESSAGE_BYTES) {
    const ticket=crypto.randomUUID();
    return new Promise(resolve=>{
      const done=reply=>{
        clearTimeout(timer);
        this.pending.delete(ticket);
        if (reply?.__oversize) {
          resolve(json({error:'Operator response too large'},502));
          return;
        }
        resolve(reply?.jsonrpc==='2.0' && reply.id===body.id
          ? json(reply)
          : json({error:'Operator disconnected or timed out'},503));
      };
      const timer=setTimeout(()=>done(null),timeout);
      this.pending.set(ticket,{done,ws,maxResponseBytes});
      try { ws.send(JSON.stringify({type:'request',ticket,body})); } catch { done(null); }
    });
  }

  async webSocketMessage(ws,data) {
    try {
      if (typeof data!=='string' || data.length>MAX_WS_MESSAGE_BYTES) throw Error();
      const m=JSON.parse(data);
      // Fast path for replies on the active RAM-cached socket (0 deserializeAttachment calls)
      if (ws===this.activeWs && this.activeAttachment?.ready) {
        if (m.type!=='reply') throw Error();
        const pending=this.pending.get(m.ticket);
        if (pending?.ws===ws) {
          if (data.length>pending.maxResponseBytes) pending.done({__oversize:true});
          else pending.done(m.body);
        }
        return;
      }
      const d=ws.deserializeAttachment();
      if (!d) throw Error();
      if (!d.ready) {
        if (Date.now()>d.until || m.type!=='auth') throw Error();
        if (d.node) {
          if (!nodeAuth(m,d,d.nonce)) throw Error();
          const open=this.env.ADMISSION==='wallet';
          if (!open && !(this.env.OPERATORS||'').split(',').some(key=>key.trim()===m.payer)) throw Error();
          if (this.env.PERSONAL) {
            if (this.env.OWNER_NODE && this.env.OWNER_NODE!==d.node) throw Error();
            const owner=this.env.OWNER.get(this.env.OWNER.idFromName('owner'));
            const accepted=await owner.fetch('https://owner.internal/v2/auth',{
              method:'POST',body:JSON.stringify({node:d.node,payer:m.payer}),
            });
            if (!accepted.ok) throw Error();
          }
          d.payer=m.payer;
        } else {
          if (Date.now()>d.until || m.type!=='auth' || m.payer!==d.payer || typeof m.signature!=='string' || m.signature.length!==88) throw Error();
          const raw=keybytes(d.payer);
          const key=await crypto.subtle.importKey('raw',raw,{name:'Ed25519'},false,['verify']);
          const proof=enc.encode('\0NeiroPayRelay/1\n'+d.origin+'\n'+d.payer+'\n'+d.nonce);
          proof[0]=255;
          const valid=await crypto.subtle.verify('Ed25519',key,Uint8Array.from(atob(m.signature),c=>c.charCodeAt(0)),proof);
          if (!valid) throw Error();
        }
        if (Date.now()>d.until || ws.readyState!==1) throw Error();
        let hasPendingHandshake=false;
        for (const other of this.ctx.getWebSockets()) {
          if (other===ws) continue;
          const od=other.deserializeAttachment();
          if (od?.ready) {
            other.serializeAttachment({ready:false,until:0,payer:d.payer});
            other.close(1000,'Reconnected');
            if (d.node) for (const p of this.pending.values()) if (p.ws===other) p.done(null);
          } else if (other.readyState===1) {
            hasPendingHandshake=true;
          }
        }
        invalidateListing(d.payer);
        const readyAttachment={
          ready:true,
          payments:m.payments===true,
          operatorProof:m.operatorProof===true,
          payer:d.payer,
          node:d.node,
          session:d.node ? d.nonce : undefined,
          publicUrl:d.publicUrl,
        };
        ws.serializeAttachment(readyAttachment);
        this.activeWs=ws;
        this.activeAttachment=readyAttachment;
        if (!hasPendingHandshake && this.ctx.storage?.deleteAlarm) await this.ctx.storage.deleteAlarm();
        ws.send(JSON.stringify({type:'ready'}));
        return;
      }
      if (!d.publicUrl || m.type!=='reply') throw Error();
      this.activeWs=ws;
      this.activeAttachment=d;
      const pending=this.pending.get(m.ticket);
      if (pending?.ws===ws) {
        if (data.length>pending.maxResponseBytes) pending.done({__oversize:true});
        else pending.done(m.body);
      }
    } catch {
      ws.close(1008,'Message rejected');
    }
  }

  // Only cleans up expired unauthenticated handshakes — ZERO Solana RPC calls while idle!
  async alarm() {
    const now=Date.now();
    let next=Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const d=ws.deserializeAttachment();
      if (d?.ready) continue;
      if (now>(d?.until||0)) ws.close(1008,'Expired');
      else if (ws.readyState===1) next=Math.min(next,d.until+1);
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
  }

  webSocketClose(ws) {
    const att=(ws===this.activeWs ? this.activeAttachment : null) || ws.deserializeAttachment?.();
    const wasReady=Boolean(att?.ready);
    const payer=att?.payer;
    if (ws===this.activeWs) {
      this.activeWs=null;
      this.activeAttachment=null;
    }
    if (wasReady && payer) invalidateListing(payer);
    for (const p of this.pending.values()) if (p.ws===ws) p.done(null);
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
