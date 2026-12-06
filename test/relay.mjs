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
const record={owner:'recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5',executable:false,lamports:5992560,data:[raw.toString('base64'),'base64']};
const host='mac.fixture.test';
const relay=createRelay({PUBLIC_HOST:host,OPERATORS:[a.addr,b.addr].join(','),REGISTRY_RPC:'https://fixture.invalid'},
  async (_url,opts)=>{
    const r=JSON.parse(opts.body);
    return Response.json({jsonrpc:'2.0',id:r.id,result:r.method==='getGenesisHash'?genesis:{context:{slot:1234},value:listed?record:null}});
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
  assert.equal((await call(a.addr,'getPayerSigner')).body.result.signer_address,a.addr);
  assert.equal((await call(b.addr,'getPayerSigner')).status,503);
  assert.equal((await call(a.addr,'signTransaction')).status,404);
  listed=true;
  assert.equal((await call(a.addr,'estimateTransactionFee')).body.result.signer_address,a.addr);
  listed=false;
  assert.equal((await call(a.addr,'estimateTransactionFee')).status,404);
  const received=once(ws,'message');
  const waiting=call(a.addr,'getConfig');
  await received;
  const replacement=await authenticate(a.addr,a,false);
  assert.equal(replacement.status,'ready');
  assert.equal((await waiting).status,503);
  listed=true;
  assert.equal((await call(a.addr,'signTransaction')).body.error.code,-32601);
  console.log('PASS relay admission, wallet proof, live forwarding, listing, disconnect, replacement and sponsorship policy');
}finally{
  for(const client of clients) client.terminate();
  await close(relay);
}
