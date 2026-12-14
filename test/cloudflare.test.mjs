import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {registerHooks} from 'node:module';
import {keybytes,keystring,recordAddress,attestationMessage,PROGRAM,MINT} from '../record.mjs';

registerHooks({resolve(specifier,context,next) {
  if (specifier==='cloudflare:workers') {
    return {
      url:'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}',
      shortCircuit:true,
    };
  }
  return next(specifier,context);
}});

const {default:worker,OperatorRelay,isListed,invalidateListing,resetListingCache}=await import('../cloudflare/worker.mjs');

test('a legacy-only registry preserves routing without offering device enrollment',async()=>{
  const keys=generateKeyPairSync('ed25519');
  const node=keystring(keys.publicKey.export({format:'der',type:'spki'}).subarray(-32));
  const url=origin+'/n/'+node;
  const env={PUBLIC_HOST:host,ADMISSION:'wallet',REGISTRY:{publicListed:async(p,u)=>p===payer && u===url}};
  const metadata=await worker.fetch(new Request(url),env);
  assert.equal((await metadata.json()).listingVersion,6);
  assert.equal(await isListed(env,payer,url),true);
  resetListingCache();
});

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const payer=keystring(publicKey.export({format:'der',type:'spki'}).subarray(-32));
const host='relay.neiropay.com';
const origin='https://'+host;
const publicUrl=origin+'/'+payer;
const address=recordAddress(payer);
const genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

function makeAccount(overrides={}) {
  const terms=Buffer.from(JSON.stringify({v:6,operator:payer,payment:payer,url:publicUrl,mint:MINT,genesis,oracle:'Jupiter',price:{type:'free'},...overrides}));
  const buf=Buffer.alloc(733);
  buf[0]=1;keybytes(payer).copy(buf,1);buf.write('NEIRO069',33);
  buf.writeUInt16LE(terms.length,41);terms.copy(buf,43);
  sign(null,attestationMessage(address,genesis,terms),privateKey).copy(buf,43+terms.length);
  return {owner:PROGRAM,executable:false,lamports:5992560,data:[buf.toString('base64'),'base64']};
}

test('Cloudflare Worker edge handles OPTIONS and unknown routes with 0 Solana RPC calls',async t=>{
  resetListingCache();
  let rpcCalls=0;
  t.mock.method(globalThis,'fetch',async()=>{rpcCalls++;throw Error('unexpected RPC');});
  const env={PUBLIC_HOST:host,ADMISSION:'wallet',LIMIT:{limit:async()=>({success:true})},RELAY:{idFromName:id=>id,get:()=>({fetch:()=>new Response('ok')})}};
  assert.equal((await worker.fetch(new Request(publicUrl,{method:'OPTIONS'}),env)).status,204);
  assert.equal((await worker.fetch(new Request(origin+'/bad-key',{method:'POST'}),env)).status,404);
  assert.equal((await worker.fetch(new Request('https://wrong.example.com/'+payer,{method:'POST'}),env)).status,404);
  assert.equal(rpcCalls,0);
});

test('Cloudflare Worker OperatorRelay: 0 idle/alarm RPC calls, coalescing, TTL cache, fallback RPC, and disconnect invalidation',async t=>{
  resetListingCache();
  let genesisCalls=0, accountCalls=0, listed=true, failPrimary=false;
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if (failPrimary && String(url).includes('primary.invalid')) return new Response(null,{status:429});
    await new Promise(r=>setTimeout(r,15));
    const body=JSON.parse(opts.body);
    if (body.method==='getGenesisHash') { genesisCalls++; return Response.json({jsonrpc:'2.0',id:1,result:genesis}); }
    accountCalls++;
    return Response.json({jsonrpc:'2.0',id:1,result:{context:{slot:99},value:listed?makeAccount():null}});
  });

  const env={
    PUBLIC_HOST:host,
    ADMISSION:'wallet',
    LISTING_CACHE_MS:'5000',
    REGISTRY_RPC:'https://primary.invalid,https://backup.invalid',
  };

  let attachment={ready:true,payments:true,operatorProof:true,payer,publicUrl};
  let deserializeCount=0;
  const ws={
    readyState:1,
    deserializeAttachment:()=>{deserializeCount++;return attachment;},
    serializeAttachment:d=>{attachment=d;},
    send(raw) {
      const m=JSON.parse(raw);
      relay.webSocketMessage(ws,JSON.stringify({type:'reply',ticket:m.ticket,body:{jsonrpc:'2.0',id:m.body.id,result:'ok'}}));
    },
    close(){},
  };
  const relay=new OperatorRelay({
    getWebSockets:()=>[ws],
    storage:{getAlarm:async()=>null,setAlarm:async()=>{}},
  },env);

  // 1. Alarm on idle ready socket makes 0 Solana RPC calls
  await relay.alarm();
  assert.equal(genesisCalls,0);
  assert.equal(accountCalls,0);

  // 2. Bootstrap method makes 0 Solana RPC calls
  const bootRes=await relay.fetch(new Request(publicUrl,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getPayerSigner',params:{}})}));
  assert.equal(bootRes.status,200);
  assert.equal(genesisCalls,0);
  assert.equal(accountCalls,0);

  // 3. 6 concurrent non-bootstrap calls coalesce into 1 getGenesisHash + 1 getAccountInfo
  const burst=await Promise.all(Array.from({length:6},(_,i)=>relay.fetch(
    new Request(publicUrl,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:i+10,method:'estimateTransactionFee',params:{}})}),
  )));
  for (const res of burst) assert.equal(res.status,200);
  assert.equal(genesisCalls,1);
  assert.equal(accountCalls,1);

  // 4. Subsequent call within TTL makes 0 additional RPC calls AND 0 deserializeAttachment calls (RAM-cached active socket!)
  const beforeCachedDeserialize=deserializeCount;
  const cachedRes=await relay.fetch(new Request(publicUrl,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:20,method:'liveness',params:{}})}));
  assert.equal(cachedRes.status,200);
  assert.equal(accountCalls,1);
  assert.equal(deserializeCount,beforeCachedDeserialize,'hot path must use RAM-cached socket without deserializeAttachment');

  // 5. Disconnect immediately invalidates listing cache + fallback RPC works when primary 429s
  relay.webSocketClose(ws);
  failPrimary=true;
  listed=false;
  const removedRes=await relay.fetch(new Request(publicUrl,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:21,method:'liveness',params:{}})}));
  assert.equal(removedRes.status,404);
  assert.equal(accountCalls,2);

  // 6. Negative result is never cached
  listed=true;
  const restoredRes=await relay.fetch(new Request(publicUrl,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:22,method:'liveness',params:{}})}));
  assert.equal(restoredRes.status,200);
  assert.equal(accountCalls,3);

  invalidateListing(payer);
  resetListingCache();
  assert.ok(deserializeCount>0);
});

test('Cloudflare Worker isListed prefers REGISTRY service binding, fails over on 429/5xx, and serves stale grace only for transient errors',async t=>{
  resetListingCache();
  let serviceCalls=0, primaryCalls=0, backupCalls=0;
  let serviceOk=true, serviceThrows=false, primary429=false, backup503=false;
  const fetcher=async (url,opts)=>{
    const u=String(url);
    if (u.includes('primary.invalid')) {
      primaryCalls++;
      if (primary429) return new Response(null,{status:429});
    } else if (u.includes('backup.invalid')) {
      backupCalls++;
      if (backup503) return new Response(null,{status:503});
    }
    const body=JSON.parse(opts.body);
    if (body.method==='getGenesisHash') return Response.json({jsonrpc:'2.0',id:1,result:genesis});
    return Response.json({jsonrpc:'2.0',id:1,result:{context:{slot:100},value:makeAccount()}});
  };

  const env={
    LISTING_CACHE_MS:'50',
    REGISTRY_RPC:'https://primary.invalid,https://backup.invalid',
    REGISTRY:{
      publicListed:async (p,u)=>{
        serviceCalls++;
        assert.equal(p,payer);
        assert.equal(u,publicUrl);
        if (serviceThrows) throw Error('service busy');
        return serviceOk;
      },
    },
  };

  // 1. Primary service binding succeeds with 0 public RPC calls
  assert.equal(await isListed(env,payer,publicUrl,fetcher),true);
  assert.equal(serviceCalls,1);
  assert.equal(primaryCalls,0);

  // 2. Service throws + primary 429s -> fails over cleanly to backup RPC
  await new Promise(r=>setTimeout(r,60));
  serviceThrows=true;
  primary429=true;
  assert.equal(await isListed(env,payer,publicUrl,fetcher),true);
  assert.equal(primaryCalls,1);
  assert.ok(backupCalls>=1);

  // 3. All upstreams transiently fail (service throws + primary 429 + backup 503) -> serves stale grace for already-verified listing
  await new Promise(r=>setTimeout(r,60));
  backup503=true;
  assert.equal(await isListed(env,payer,publicUrl,fetcher),true);

  // 4. Confirmed removal (serviceOk=false) immediately rejects with false (never masked by grace)
  await new Promise(r=>setTimeout(r,60));
  serviceThrows=false;
  serviceOk=false;
  assert.equal(await isListed(env,payer,publicUrl,fetcher),false);
  resetListingCache();
});

test('personal relay setup accepts only its operator on a workers.dev hostname', async () => {
  const personal = 'https://npn-kora-relay.alice.workers.dev';
  const env = {OPERATORS:payer,REGISTRY_RPC:'https://rpc.example.org'};
  const get = (url, bindings) => worker.fetch(new Request(url),bindings);
  const own = await get(personal+'/'+payer,env);
  assert.deepEqual(await own.json(),{protocol:'npn-relay/1',operator:payer});
  assert.equal((await get(personal+'/'+payer,{...env,OPERATORS:''})).status,404);
  assert.equal((await get(personal+'/'+payer,{...env,REGISTRY_RPC:''})).status,503);
  assert.equal((await get('https://unrelated.example/'+payer,env)).status,404);
  assert.equal((await get(personal+'/'+payer,{...env,PUBLIC_HOST:'relay.example.org'})).status,404);
});

test('personal Worker pins one wallet across deployments and rejects other owners on every route', async () => {
  const {default:personal,PersonalOwner}=await import('../cloudflare/personal.mjs');
  const storage=new Map();
  storage.transaction=fn=>fn(storage);
  storage.put=storage.set.bind(storage);
  const object=new PersonalOwner({storage});
  const owner={fetch:(url,opts)=>object.fetch(new Request(url,opts))};
  const origin='https://npn-personal-tunnel.alice.workers.dev';
  const code='b'.repeat(64), bad='c'.repeat(64);
  const {createHash}=await import('node:crypto');
  const env={OWNER:{idFromName:()=>1,get:()=>owner},PAIR_HASH:createHash('sha256').update(code).digest('hex'),
    PAIR_UNTIL:Date.now()+10000,LIMIT:{limit:async()=>({success:true})}};
  const other=keystring(generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).subarray(-32));
  const get=(path,opts,bindings=env)=>personal.fetch(new Request(origin+path,opts),bindings);
  const pair=(wallet,token,bindings)=>get('/pair',{method:'POST',headers:{Authorization:'Bearer '+token,'NPN-Operator':wallet}},bindings);
  assert.equal((await get('/'+payer)).status,404);
  assert.equal((await pair(payer,bad)).status,403);
  assert.equal((await pair(payer,code,{...env,PAIR_UNTIL:1})).status,403);
  assert.equal((await pair(payer,code)).status,200);
  assert.equal((await pair(payer,code)).status,200);
  assert.equal((await pair(other,code)).status,409);
  assert.equal((await get('/'+other)).status,404);
  assert.equal((await get('/connect/'+other,{headers:{Upgrade:'websocket'}})).status,404);
  assert.equal((await get('/'+payer,{method:'GET'},{...env,PAIR_HASH:'',PAIR_UNTIL:0})).status,200);
  assert.equal((await get('/pair',{method:'POST'},{...env,OWNER_WALLET:payer})).status,409);
});

test('personal relay verifies the exact signed listing and exposes no general registry RPC',async()=>{
  const {OperatorRelay:PersonalRelay}=await import('../cloudflare/personal.mjs');
  const origin='https://npn-personal-tunnel.alice.workers.dev', publicUrl=origin+'/'+payer;
  const attachment={payer,publicUrl,ready:true,payments:true};
  let account=null,calls=[];
  const ws={readyState:1,deserializeAttachment:()=>attachment,send(raw){
    const {ticket,body}=JSON.parse(raw);calls.push(body.method);
    const result=body.method==='npnReadListing'?account:'forwarded';
    relay.webSocketMessage(ws,JSON.stringify({type:'reply',ticket,body:{jsonrpc:'2.0',id:body.id,result}}));
  }};
  const relay=new PersonalRelay({getWebSockets:()=>[ws],blockConcurrencyWhile:fn=>fn(),storage:new Map()}, {});
  const req=method=>relay.fetch(new Request(publicUrl,{method:'POST',body:JSON.stringify({id:1,jsonrpc:'2.0',method})}));
  assert.equal((await req('npnReadListing')).status,400);
  assert.equal((await req('estimateTransactionFee')).status,404);
  assert.deepEqual(calls,['npnReadListing']);
  relay.listingCheck=null;account=makeAccount();
  assert.equal((await req('estimateTransactionFee')).status,404);
  relay.listingCheck=null;account=makeAccount({url:publicUrl});calls=[];
  assert.equal((await (await req('estimateTransactionFee')).json()).result,'forwarded');
  assert.equal((await (await req('getBlockhash')).json()).result,'forwarded');
  assert.deepEqual(calls,['npnReadListing','estimateTransactionFee','getBlockhash']);
});

test('a personal Worker serves its bound public domain with a wallet socket and listing for that exact origin',async()=>{
  const {default:personal,OperatorRelay:PersonalRelay}=await import('../cloudflare/personal.mjs');
  const custom='https://pay.operator-zone.net', original='https://npn-personal.alice.workers.dev';
  const customUrl=custom+'/'+payer;
  const accepted={payer,publicUrl:customUrl,ready:true,payments:true};
  let listing=makeAccount({url:original+'/'+payer});
  const ws={readyState:1,deserializeAttachment:()=>accepted,send(raw){
    const {ticket,body}=JSON.parse(raw);
    const result=body.method==='npnReadListing'?listing:'forwarded';
    relay.webSocketMessage(ws,JSON.stringify({type:'reply',ticket,body:{jsonrpc:'2.0',id:body.id,result}}));
  }};
  const relay=new PersonalRelay({getWebSockets:()=>[ws],blockConcurrencyWhile:fn=>fn(),storage:new Map()},{OWNER_WALLET:payer});
  const env={OWNER_WALLET:payer,LIMIT:{limit:async()=>({success:true})},
    OWNER:{idFromName:()=>1,get:()=>({fetch:()=>Response.json(payer)})},
    RELAY:{idFromName:k=>k,get:k=>{assert.equal(k,payer);return relay;}}};
  const get=(url,headers={})=>personal.fetch(new Request(url,{headers}),env);
  const post=(url,method,headers={})=>personal.fetch(new Request(url,{method:'POST',headers,
    body:JSON.stringify({id:1,jsonrpc:'2.0',method})}),env);
  assert.deepEqual(await(await get(customUrl)).json(),{protocol:'npn-relay/1',operator:payer});
  assert.equal((await get(custom+'/'+'1'.repeat(32))).status,404);
  assert.equal((await(await post(customUrl,'getPayerSigner')).json()).result,'forwarded');
  assert.equal((await post(original+'/'+payer,'getPayerSigner',{Host:'pay.operator-zone.net','X-Forwarded-Host':'pay.operator-zone.net'})).status,503);
  assert.equal((await post(customUrl,'estimateTransactionFee')).status,404);
  relay.listingCheck=null;listing=makeAccount({url:customUrl});
  assert.equal((await(await post(customUrl,'estimateTransactionFee')).json()).result,'forwarded');
  const spoof={Host:'pay.operator-zone.net','X-Forwarded-Host':'pay.operator-zone.net'};
  for(const src of ['http://pay.operator-zone.net','https://127.0.0.1','https://localhost','https://pay.operator-zone.net:8443'])
    assert.equal((await get(src+'/'+payer,spoof)).status,404,src);
  assert.equal((await get(customUrl+'?host=pay.operator-zone.net')).status,404);
  assert.equal((await personal.fetch(new Request(custom+'/pair',{method:'POST'}),env)).status,404);
});

test('security hardening: unauth WS cap, inFlight TOCTOU, bootstrap limits, record loopback guard, personal 409 non-leak, and clientIP trustProxy', async t => {
  const {readRecord} = await import('../record.mjs');
  const {clientIP} = await import('../http.mjs');
  const {default:personal, PersonalOwner} = await import('../cloudflare/personal.mjs');

  // 1. http.mjs ignores spoofed x-real-ip unless trustProxy is enabled
  const fakeReq = {headers:{'x-real-ip':'1.2.3.4'}, socket:{remoteAddress:'127.0.0.1'}};
  assert.equal(clientIP(fakeReq, false), '127.0.0.1');
  assert.equal(clientIP(fakeReq, true), '1.2.3.4');

  // 2. record.mjs rejects http://127.0.0.1:18080/ by default
  const loopbackAcc = makeAccount({url:'http://127.0.0.1:18080/'});
  assert.throws(() => readRecord(address, loopbackAcc, genesis), /public URL/);

  // 3. OperatorRelay: unauth sockets capped at 4, active ready socket excluded from cap & never evicted,
  //    and unauth socket close does not invalidate active listing cache.
  resetListingCache();
  let rpcCount = 0;
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    await new Promise(r => setTimeout(r, 30));
    const b = JSON.parse(opts.body);
    if (b.method === 'getGenesisHash') return Response.json({jsonrpc:'2.0', id:1, result:genesis});
    rpcCount++;
    return Response.json({jsonrpc:'2.0', id:1, result:{context:{slot:101}, value:makeAccount()}});
  });
  const readyAtt = {ready:true, payments:true, operatorProof:false, payer, publicUrl};
  const unauthAtt = {ready:false, until:Date.now() + 8000, payer, publicUrl};
  const activeWs = {
    readyState:1,
    deserializeAttachment:()=>readyAtt,
    serializeAttachment:()=>{},
    send(raw) {
      const m = JSON.parse(raw);
      const result = m.body.method === 'getVersion' && m.body.params?.huge ? 'x'.repeat(10_000) : 'ok';
      relay.webSocketMessage(activeWs, JSON.stringify({type:'reply', ticket:m.ticket, body:{jsonrpc:'2.0', id:m.body.id, result}}));
    },
    close(){ throw Error('active socket must not be evicted by unauth'); },
  };
  const unauthSockets = Array.from({length:4}, () => ({
    readyState:1,
    deserializeAttachment:()=>unauthAtt,
    close(){},
  }));
  const env = {PUBLIC_HOST:host, ADMISSION:'wallet', LISTING_CACHE_MS:'5000', REGISTRY_RPC:'https://primary.invalid'};
  const relay = new OperatorRelay({
    getWebSockets:()=>[activeWs, ...unauthSockets],
    storage:{getAlarm:async()=>null, setAlarm:async()=>{}},
  }, env);

  // 5th unauth upgrade is rejected with 429 while active ready socket remains unaffected
  const upgradeRes = await relay.fetch(new Request(origin + '/connect/' + payer, {method:'GET', headers:{Upgrade:'websocket'}}));
  assert.equal(upgradeRes.status, 429);

  // inFlight TOCTOU: 16 concurrent requests while isListed awaits -> at most 12 allowed, 4 immediately get 429
  const burst = await Promise.all(Array.from({length:16}, (_, i) =>
    relay.fetch(new Request(publicUrl, {method:'POST', body:JSON.stringify({jsonrpc:'2.0', id:i+1, method:'liveness'})}))
  ));
  assert.equal(burst.filter(r => r.status === 200).length, 12);
  assert.equal(burst.filter(r => r.status === 429).length, 4);
  assert.equal(relay.inFlight, 0);
  assert.equal(rpcCount, 1);

  // Closing an unauth socket must NOT invalidate the active operator's listing cache
  relay.webSocketClose(unauthSockets[0]);
  const cachedAfterUnauthClose = await relay.fetch(new Request(publicUrl, {method:'POST', body:JSON.stringify({jsonrpc:'2.0', id:99, method:'liveness'})}));
  assert.equal(cachedAfterUnauthClose.status, 200);
  assert.equal(rpcCount, 1);

  // Bootstrap request size (>1024 B) rejected with 413
  const bigBoot = await relay.fetch(new Request(publicUrl, {
    method:'POST',
    body:JSON.stringify({jsonrpc:'2.0', id:200, method:'getVersion', params:{pad:'a'.repeat(1200)}}),
  }));
  assert.equal(bigBoot.status, 413);

  // Bootstrap oversized response (>8192 B) rejected with 502
  const hugeBootReply = await relay.fetch(new Request(publicUrl, {
    method:'POST',
    body:JSON.stringify({jsonrpc:'2.0', id:201, method:'getVersion', params:{huge:true}}),
  }));
  assert.equal(hugeBootReply.status, 502);

  // 4. personal.mjs: missing CF-Connecting-IP never collapses to edge:null, and 409 does not leak requiresLegacyWallet
  const storage = new Map();
  storage.transaction = fn => fn(storage);
  storage.put = storage.set.bind(storage);
  storage.set('owner', payer);
  const ownerObj = new PersonalOwner({storage});
  const seenKeys = [];
  const pEnv = {
    OWNER:{idFromName:()=>1, get:()=>({fetch:(u, o) => ownerObj.fetch(new Request(u, o))})},
    LIMIT:{limit:async ({key}) => { seenKeys.push(key); return {success:true}; }},
  };
  const someNode = keystring(generateKeyPairSync('ed25519').publicKey.export({format:'der', type:'spki'}).subarray(-32));
  const res409 = await personal.fetch(new Request('https://npn-personal.alice.workers.dev/n/' + someNode), pEnv);
  assert.equal(res409.status, 409);
  const body409 = await res409.json();
  assert.equal(body409.requiresLegacyWallet, undefined);
  assert.equal(body409.requiresLegacyMigration, true);
  assert.ok(seenKeys.length === 1 && !seenKeys[0].includes('null'), 'rate limit key must not contain null: ' + seenKeys[0]);
  resetListingCache();
});
