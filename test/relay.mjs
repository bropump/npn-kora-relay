import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {createRelay} from '../server.mjs';
import {listen,call as post,close} from './service-fixture.mjs';
import {keystring,keybytes,recordAddress,attestationMessage} from '../record.mjs';
const WS=createRequire(new URL('../server.mjs',import.meta.url))('ws');
const makeKey=()=>{const {publicKey,privateKey}=generateKeyPairSync('ed25519');return {addr:keystring(publicKey.export({format:'der',type:'spki'}).subarray(-32)),privateKey};};
const a=makeKey(),b=makeKey(),third=makeKey();
const origin='https://mac.fixture.test';
const genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const terms={genesis,mint:'CTg3ZgYx79zrE1MteDVkmkcGniiFrK1hJ6yiabropump',operator:a.addr,oracle:'Jupiter',payment:a.addr,price:{margin:0.5,type:'margin'},url:origin+'/'+a.addr,v:6};
const raw=Buffer.alloc(733),body=Buffer.from(JSON.stringify(terms));
raw[0]=1;keybytes(a.addr).copy(raw,1);raw.write('NEIRO069',33);raw.writeUInt16LE(body.length,41);body.copy(raw,43);
sign(null,attestationMessage(recordAddress(a.addr),genesis,body),a.privateKey).copy(raw,43+body.length);
let listed=false;
let genesisCalls=0, accountCalls=0;
let rpcDelayMs=0;
const record={owner:'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5',executable:false,lamports:5992560,data:[raw.toString('base64'),'base64']};
const host='mac.fixture.test';
const relay=createRelay({PUBLIC_HOST:host,OPERATORS:[a.addr,b.addr].join(','),REGISTRY_RPC:'https://fixture.invalid',LISTING_CACHE_MS:'250'},
  async (_url,opts)=>{
    if(rpcDelayMs>0) await new Promise(r=>setTimeout(r,rpcDelayMs));
    const r=JSON.parse(opts.body);
    if(r.method==='getGenesisHash') genesisCalls++;
    else if(r.method==='getAccountInfo') accountCalls++;
    return Response.json({jsonrpc:'2.0',id:r.id,result:r.method==='getGenesisHash'?genesis:{context:{slot:1234},value:r.method==='getMultipleAccounts'?[null,listed?record:null]:listed?record:null}});
  });
const port=await listen(relay);
const clients=[];
function socket(addr) {
  const ws=new WS('ws://127.0.0.1:'+port+'/connect/'+addr,{headers:{host}});
  clients.push(ws);
  return ws;
}
async function authenticate(addr,key,payments=true){
  const ws=socket(addr);
  const [data]=await once(ws,'message');
  const first=JSON.parse(data);
  assert.equal(first.type,'challenge');
  const proof=Buffer.concat([Buffer.from([255]),Buffer.from(['NeiroPayRelay/1',origin,addr,first.nonce].join('\n'))]);
  const result=new Promise(resolve=>{
    ws.once('message',data=>resolve(JSON.parse(data).type));
    ws.once('close',()=>resolve('closed'));
  });
  ws.send(JSON.stringify({type:'auth',payer:addr,signature:sign(null,proof,key.privateKey).toString('base64'),payments}));
  return {ws,status:await result};
}
const call=(addr,method)=>post(port,host,'/'+addr,JSON.stringify({jsonrpc:'2.0',id:5,method,params:{}}));
try{
  assert.equal((await call(third.addr,'getVersion')).status,403);
  assert.equal((await authenticate(a.addr,b)).status,'closed');
  const {ws,status}=await authenticate(a.addr,a);
  assert.equal(status,'ready');
  ws.on('message',bytes=>{
    const m=JSON.parse(bytes);
    if(m.body.method!=='getConfig') ws.send(JSON.stringify({type:'reply',ticket:m.ticket,body:{jsonrpc:'2.0',id:m.body.id,result:{signer_address:a.addr}}}));
  });

  // 1. Idle connected period makes ZERO Solana RPC calls!
  await new Promise(r=>setTimeout(r,150));
  assert.equal(genesisCalls,0,'expected 0 getGenesisHash calls while idle');
  assert.equal(accountCalls,0,'expected 0 getAccountInfo calls while idle');

  // Bootstrap metadata makes 0 Solana RPC calls
  assert.equal((await call(a.addr,'getPayerSigner')).body.result.signer_address,a.addr);
  assert.equal(genesisCalls,0);
  assert.equal(accountCalls,0);
  assert.equal((await call(b.addr,'getPayerSigner')).status,503);

  // Unlisted operator gets 404, and negative result is NEVER cached
  assert.equal((await call(a.addr,'signTransaction')).status,404);
  assert.equal(genesisCalls,1);
  assert.equal(accountCalls,1);

  // 2. Concurrent burst of 8 client requests coalesces into 1 getAccountInfo + 0 extra getGenesisHash!
  listed=true;
  rpcDelayMs=25;
  const burst=await Promise.all(Array.from({length:8},()=>call(a.addr,'estimateTransactionFee')));
  rpcDelayMs=0;
  for(const res of burst) assert.equal(res.body.result.signer_address,a.addr);
  assert.equal(genesisCalls,1,'getGenesisHash must remain cached');
  assert.equal(accountCalls,2,'8 concurrent calls must coalesce into 1 getAccountInfo');

  // 3. Subsequent calls within LISTING_CACHE_MS make 0 extra RPC calls
  for(let i=0;i<5;i++) assert.equal((await call(a.addr,'estimateTransactionFee')).body.result.signer_address,a.addr);
  assert.equal(genesisCalls,1);
  assert.equal(accountCalls,2);

  // 4. Listing removal is enforced after short TTL expires
  listed=false;
  await new Promise(r=>setTimeout(r,270));
  assert.equal((await call(a.addr,'estimateTransactionFee')).status,404);
  assert.equal(accountCalls,3);

  // 5. Replacement invalidates cached listing immediately & closes pending request
  listed=true;
  assert.equal((await call(a.addr,'estimateTransactionFee')).body.result.signer_address,a.addr);
  const received=once(ws,'message');
  const waiting=call(a.addr,'getConfig');
  await received;
  const replacement=await authenticate(a.addr,a,false);
  assert.equal(replacement.status,'ready');
  assert.equal((await waiting).status,503);
  // Replacement invalidated listing cache, so flipping listed=false takes effect immediately
  listed=false;
  assert.equal((await call(a.addr,'estimateTransactionFee')).status,404);
  listed=true;
  assert.equal((await call(a.addr,'signTransaction')).body.error.code,-32601);
  assert.equal(genesisCalls,1,'getGenesisHash cached across entire relay session');

  // An installation can switch wallet while a legacy wallet URL stays online.
  const nodePath='n/'+third.addr;
  async function connectNode(wallet,nodeKey=third,walletKey=wallet) {
    const ws=socket(nodePath);
    const [frame]=await once(ws,'message');
    const nonce=JSON.parse(frame).nonce;
    const message=Buffer.concat([Buffer.from([255]),Buffer.from(['NPN-Relay/2',origin,third.addr,wallet.addr,nonce].join('\n'))]);
    const sig=who=>sign(null,message,who.privateKey).toString('base64');
    const result=new Promise(resolve=>{
      ws.once('message',data=>resolve(JSON.parse(data).type));
      ws.once('close',()=>resolve('closed'));
    });
    ws.send(JSON.stringify({type:'auth',node:third.addr,payer:wallet.addr,nodeSignature:sig(nodeKey),walletSignature:sig(walletKey)}));
    const status=await result;
    if (status==='ready') ws.on('message',raw=>{
      const msg=JSON.parse(raw);
      ws.send(JSON.stringify({type:'reply',ticket:msg.ticket,body:{jsonrpc:'2.0',id:msg.body.id,result:wallet.addr}}));
    });
    return status;
  }
  assert.equal(await connectNode(a),'ready');
  assert.equal((await call(nodePath,'getPayerSigner')).body.result,a.addr);
  assert.equal((await call(nodePath,'estimateTransactionFee')).status,404,'wallet-path listing must not authorize node URL');
  assert.equal(await connectNode(b,a),'closed');
  assert.equal(await connectNode(b,third,a),'closed');
  assert.equal((await call(nodePath,'getPayerSigner')).body.result,a.addr);
  assert.equal(await connectNode(b),'ready');
  assert.equal((await call(nodePath,'getPayerSigner')).body.result,b.addr);
  assert.equal((await call(nodePath,'estimateTransactionFee')).status,404);
  console.log('PASS stable self-hosted node reauthorizes wallet, rejects wrong signer, verifies exact listing URL');
  console.log('PASS relay admission, wallet proof, 0-idle RPC, genesis cache, in-flight coalescing, TTL cache, instant replacement invalidation and sponsorship policy');
}finally{
  for(const client of clients) client.terminate();
  await close(relay);
}
