import {Buffer} from 'node:buffer';
import {keybytes,keystring,verifyAttestation} from './record.mjs';

export function nodeRoute(path, origin) {
  const match=/^\/(connect\/)?n\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(path);
  if (!match) return null;
  const node=match[2];
  try { if (keystring(keybytes(node))!==node) return null; } catch { return null; }
  return {node,connect:!!match[1],origin,publicUrl:origin+'/n/'+node,sessionKey:'n:'+node};
}

// Both keys authorize the same session and destination. The initial byte prevents
// the signed bytes from ever being interpreted as a Solana transaction message.
export function nodeAuth(frame,target,nonce) {
  if (!frame || frame.type!=='auth' || frame.node!==target.node || frame.payer===target.node) return false;
  try {
    if (keystring(keybytes(frame.payer))!==frame.payer) return false;
    const message=Buffer.concat([Buffer.from([255]),Buffer.from(['NPN-Relay/2',target.origin,target.node,frame.payer,nonce].join('\n'))]);
    return [[frame.node,frame.nodeSignature],[frame.payer,frame.walletSignature]].every(([key,signature])=>{
      if (typeof signature!=='string' || signature.length!==88) return false;
      const bytes=Buffer.from(signature,'base64');
      return bytes.length===64 && bytes.toString('base64')===signature && verifyAttestation(key,message,bytes);
    });
  } catch { return false; }
}
