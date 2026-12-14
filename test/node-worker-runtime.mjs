// Run against a dry-run personal Worker bundle. The only network listener is local.
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {keybytes,keystring,recordAddress,attestationMessage,PROGRAM,MINT} from '../record.mjs';

const script=await readFile(process.argv[2],'utf8');
const mode=process.argv[3] || 'legacy';
const managed=mode==='managed';
const origin=managed ? 'https://relay.neiropay.com' : 'https://npn-test.local-operator.workers.dev';
const key=()=>{
  const keys=generateKeyPairSync('ed25519');
  return {...keys,address:keystring(keys.publicKey.export({format:'der',type:'spki'}).subarray(-32))};
};
const node=key(), otherNode=key(), original=key(), second=key();
const urlFor=node=>origin+'/n/'+node.address;
const genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const listings=new Map();
function makeListing(wallet,url,device) {
  const payer=wallet.address;
  const terms=Buffer.from(JSON.stringify({v:device?7:6,node:device?.address,operator:payer,payment:payer,url,mint:MINT,genesis,oracle:'Jupiter',price:{type:'free'}}));
  const bytes=Buffer.alloc(733);
  bytes[0]=1;keybytes(payer).copy(bytes,1);bytes.write('NEIRO069',33);
  bytes.writeUInt16LE(terms.length,41);terms.copy(bytes,43);
  sign(null,attestationMessage(recordAddress(payer,device?.address),genesis,terms),wallet.privateKey).copy(bytes,43+terms.length);
  return {owner:PROGRAM,executable:false,lamports:5992560,data:[bytes.toString('base64'),'base64']};
}
const code='ab'.repeat(32);
const storage=await mkdtemp(join(tmpdir(),'npn-node-relay-test-'));
let mf; const clients=new Set();
let oldSocket, receivedLegacyRequest, legacyClosed, pendingLegacyCall;
async function runtime(vars={}) {
  const options={name:'relay',modules:true,script,cf:false,host:'127.0.0.1',port:0,
    compatibilityDate:'2026-03-01',compatibilityFlags:['nodejs_compat'],
    bindings:managed ? {ADMISSION:'wallet',PUBLIC_HOST:'relay.neiropay.com',REGISTRY_RPC:'https://rpc.invalid'} :
      {PAIR_HASH:createHash('sha256').update(code).digest('hex'),PAIR_UNTIL:String(Date.now()+300000),...vars},
    durableObjects:{...managed ? {} : {OWNER:{className:'PersonalOwner',useSQLite:true}},RELAY:{className:'OperatorRelay',useSQLite:true}},
    durableObjectsPersist:storage,ratelimits:{LIMIT:{namespace_id:'883024',simple:{limit:120,period:60}}},
    outboundService:async req=>{
      assert.equal(req.url,'https://rpc.invalid/');assert.ok(managed);const body=await req.json();
      const result=body.method==='getGenesisHash'?genesis:{context:{slot:1},value:body.method==='getMultipleAccounts' ? body.params[0].map(address=>listings.get(address)??null) : listings.get(body.params[0])??null};
      return Response.json({jsonrpc:'2.0',id:body.id,result});
    }};
  const instance=new Miniflare({...convertV4MiniflareOptions(options),resourcePersistencePath:storage});
  await instance.ready;return instance;
}
async function auth(node,wallet,{validWallet=true,validNode=true,legacy=false,probe=false}={}) {
  const path='/connect/'+(legacy ? wallet.address : 'n/'+node.address);
  const response=await mf.dispatchFetch(origin+path,{headers:{Upgrade:'websocket'}});
  if (response.status!==101) return response.status;
  const ws=response.webSocket; clients.add(ws);
  if (legacy && mode==='legacy') {
    oldSocket=ws;
    legacyClosed=new Promise(resolve=>ws.addEventListener('close',ev=>resolve(ev.code),{once:true}));
  }
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('WebSocket handshake timeout')),4000);
    const done=status=>{clearTimeout(timer);resolve(status);};
    ws.addEventListener('close',()=>done('closed'));
    ws.addEventListener('message',evt=>{
      const msg=JSON.parse(evt.data);
      if (msg.type==='challenge') {
        if (probe) {ws.close(1000,'end probe');return done('probed');}
        const fields=legacy?['NeiroPayRelay/1',origin,wallet.address,msg.nonce]:
          ['NPN-Relay/2',origin,node.address,wallet.address,msg.nonce];
        const proof=Buffer.concat([Buffer.from([255]),Buffer.from(fields.join('\n'))]);
        const signature=k=>sign(null,proof,k.privateKey).toString('base64');
        ws.send(JSON.stringify({type:'auth',payer:wallet.address,payments:true,...legacy ? {signature:signature(wallet)} : {
          node:node.address,nodeSignature:signature(validNode ? node : otherNode),walletSignature:signature(validWallet ? wallet : otherNode),
        }}));
      } else if (msg.type==='ready') done('ready');
      else if (msg.type==='request') {
        if (ws===oldSocket && msg.body.method==='getConfig' && receivedLegacyRequest) {receivedLegacyRequest();return;}
        const result=msg.body.method==='npnReadListing'
          ? listings.get(recordAddress(wallet.address,node.address)) ?? listings.get(recordAddress(wallet.address)) ?? null
          : wallet.address;
        ws.send(JSON.stringify({type:'reply',ticket:msg.ticket,body:{jsonrpc:'2.0',id:msg.body.id,result}}));
      }
    });
    ws.accept();
  });
}
const pair=(identity,wallet=false)=>mf.dispatchFetch(origin+'/pair',{method:'POST',
  headers:{Authorization:'Bearer '+code,[wallet?'NPN-Operator':'NPN-Node']:identity.address}});
const call=async(url,method='getPayerSigner')=>{
  const res=await mf.dispatchFetch(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:14,method})});
  return {status:res.status,...await res.json()};
};
async function shutdown(){
  for (const ws of clients) {try {ws.close(1000,'done');} catch {}}
  clients.clear();await mf?.dispose();
}
try {
  mf=await runtime(mode==='fixed' ? {OWNER_NODE:node.address} : {});
  if (mode==='legacy') {
    assert.equal((await pair(original,true)).status,200);
    assert.equal(await auth(node,original,{legacy:true}),'ready');
    assert.equal((await call(origin+'/'+original.address)).result,original.address);
    assert.equal((await mf.dispatchFetch(urlFor(node))).status,409);
    const migration=await (await mf.dispatchFetch(urlFor(node))).json();
    assert.equal(migration.requiresLegacyWallet,undefined);
    assert.equal(migration.requiresLegacyMigration,true);
    assert.equal(migration.listingVersion,7);
    assert.equal(await auth(node,original,{probe:true}),'probed');
    assert.equal(await auth(node,second),'closed');
    assert.equal((await pair(node)).status,409);
    assert.equal((await mf.dispatchFetch(urlFor(node))).status,409);
    assert.equal((await call(origin+'/'+original.address)).result,original.address);
    const received=new Promise(resolve=>{receivedLegacyRequest=resolve;});
    pendingLegacyCall=call(origin+'/'+original.address,'getConfig');
    await received;
  }
  if (mode==='manual') {
    assert.equal((await mf.dispatchFetch(urlFor(node))).status,404);
    assert.equal(await auth(node,original),404);
    assert.equal((await pair(node)).status,200);
    assert.equal((await pair(original,true)).status,409);
  }
  if (mode==='fixed') {
    assert.equal((await mf.dispatchFetch(urlFor(node))).status,200);
    assert.equal((await pair(otherNode)).status,409);
  }
  assert.equal(await auth(node,original),'ready');
  assert.deepEqual(await(await mf.dispatchFetch(urlFor(node))).json(),{protocol:'npn-relay/2',node:node.address,listingVersion:7});
  assert.equal(await auth(node,second,{validWallet:false}),'closed');
  assert.equal(await auth(node,second,{validNode:false}),'closed');
  assert.equal((await call(urlFor(node))).result,original.address);
  if (!managed) {
    assert.equal((await mf.dispatchFetch(urlFor(otherNode))).status,404);
    assert.equal((await pair(otherNode)).status,409);
    assert.equal(await auth(otherNode,original),404);
  }
  if (mode==='legacy') {
    assert.equal(await Promise.race([legacyClosed,new Promise(resolve=>setTimeout(()=>resolve('timeout'),2000))]),1008);
    assert.equal((await pendingLegacyCall).status,503);
    assert.equal((await pair(original,true)).status,409,'old bearer cannot restore v1');
    assert.equal((await mf.dispatchFetch(origin+'/'+original.address)).status,404);
    assert.equal((await call(origin+'/'+original.address)).status,404);
  }
  if (managed) {
    assert.equal(await auth(node,original,{legacy:true}),'ready');
    assert.equal((await call(origin+'/'+original.address)).result,original.address);
  } else {
    assert.equal(await auth(node,original,{legacy:true}),404);
  }
  listings.set(recordAddress(original.address),makeListing(original,urlFor(node)));
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).result,original.address);
  if (managed) {
    // Sharing a payer must neither disconnect a sibling nor reuse its verified listing.
    assert.equal(await auth(otherNode,original),'ready');
    assert.equal((await call(urlFor(otherNode))).result,original.address);
    assert.equal((await call(urlFor(node))).result,original.address);
    const unlistedQuote=await call(urlFor(otherNode),'estimateTransactionFee');
    assert.equal(unlistedQuote.status,404);
    assert.equal(unlistedQuote.error,'No active mainnet listing');
    assert.equal((await call(urlFor(node),'estimateTransactionFee')).result,original.address);
    const sibling=recordAddress(original.address,otherNode.address);
    listings.set(sibling,makeListing(original,urlFor(otherNode),otherNode));
    for (const method of ['estimateTransactionFee','signAndSendTransaction']) {
      const results=await Promise.all([node,otherNode].map(device=>call(urlFor(device),method)));
      assert.deepEqual(results.map(r=>r.result),[original.address,original.address]);
    }
    listings.delete(sibling);
    assert.equal(await auth(otherNode,original),'ready');
    assert.equal((await call(urlFor(otherNode),'estimateTransactionFee')).status,404);
    assert.equal((await call(urlFor(node),'estimateTransactionFee')).result,original.address);
  }
  const deviceRecord=recordAddress(original.address,node.address);
  listings.delete(recordAddress(original.address));
  listings.set(deviceRecord,makeListing(original,urlFor(node),node));
  assert.equal(await auth(node,original),'ready');
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).result,original.address);
  listings.set(deviceRecord,makeListing(original,urlFor(otherNode),node));
  assert.equal(await auth(node,original),'ready');
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).status,404);
  listings.delete(deviceRecord);
  assert.equal(await auth(node,second),'ready');
  assert.equal((await call(urlFor(node))).result,second.address);
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).status,404,'old payer cache reused');
  listings.set(recordAddress(second.address),makeListing(second,origin+'/'+second.address));
  assert.equal(await auth(node,second),'ready');
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).status,404,'wallet-path listing accepted');
  listings.set(recordAddress(second.address),makeListing(second,urlFor(node)));
  assert.equal(await auth(node,second),'ready');
  assert.equal((await call(urlFor(node),'estimateTransactionFee')).result,second.address);
  if (!managed) {
    await shutdown();mf=await runtime(mode==='legacy' ? {OWNER_WALLET:original.address} : {});
    assert.equal((await mf.dispatchFetch(urlFor(node))).status,200);
    assert.equal((await mf.dispatchFetch(urlFor(otherNode))).status,404);
    assert.equal(await auth(node,original,{legacy:true}),404);
    assert.equal((await call(origin+'/'+original.address)).status,404);
    assert.equal(await auth(node,second),'ready');
    assert.equal((await call(urlFor(node))).result,second.address);
  }
  console.log('PASS workerd v2 '+mode+' setup, dual signatures, payer rotation, exact listing and durable ownership');
} finally {await shutdown();await rm(storage,{recursive:true,force:true});}
