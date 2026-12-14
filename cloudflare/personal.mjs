import common, {OperatorRelay as BaseRelay,personalHostname,rateLimitKey} from './worker.mjs';
import {nodeRoute} from '../relay-v2.mjs';
import {keybytes} from '../record.mjs';

function timingSafeHexEqual(actualBytes, expectedHex) {
  if (typeof expectedHex !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHex) || actualBytes.length !== 32) return false;
  const expected = new Uint8Array(32);
  for (let i = 0; i < 32; i++) expected[i] = parseInt(expectedHex.slice(i * 2, i * 2 + 2), 16);
  if (typeof crypto.subtle?.timingSafeEqual === 'function') return crypto.subtle.timingSafeEqual(actualBytes, expected);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= actualBytes[i] ^ expected[i];
  return diff === 0;
}

function pairRateKey(req) {
  const ip = req.headers.get('CF-Connecting-IP')?.trim();
  return ip ? `pair:${ip}` : 'pair:unidentified';
}

// Only the checked Worker above owns this binding. Objects still verify the wallet signature.
export class OperatorRelay extends BaseRelay {
  constructor(ctx, env) {
    super(ctx,{...env,PERSONAL:true,ADMISSION:'wallet'});
    ctx.blockConcurrencyWhile(async()=>{
      this.walletRouteRetired=!!await ctx.storage.get('walletRouteRetired');
    });
  }
  async fetch(req) {
    if (this.walletRouteRetired) return reply({error:'Unknown operator'},404);
    return super.fetch(req);
  }
  async webSocketMessage(ws,data) {
    if (this.walletRouteRetired) { ws.close(1008,'Wallet route retired'); return; }
    return super.webSocketMessage(ws,data);
  }
  // Private Durable Object RPC. Only PersonalOwner calls this on the v1 wallet object.
  async retireWalletRoute() {
    this.walletRouteRetired=true;
    for (const ws of this.ctx.getWebSockets()) {
      ws.serializeAttachment({ready:false,until:0});
      this.webSocketClose(ws);
      if (ws.readyState===1) ws.close(1008,'Wallet route retired');
    }
    await this.ctx.storage.put('walletRouteRetired',true);
  }
}
const reply = (value, status = 200) => Response.json(value, {
  status, headers: {'cache-control':'no-store','referrer-policy':'no-referrer'},
});

// One durable, account-controlled binding per deployment, including after an upgrade.
export class PersonalOwner {
  constructor(ctx, env={}) { this.storage=ctx.storage; this.env=env; }
  async fetch(req) {
    const path=new URL(req.url).pathname;
    if (path==='/v2/status') {
      const pair=await this.storage.transaction(async tx=>({
        node:await tx.get('node') || null,wallet:await tx.get('owner') || this.env.OWNER_WALLET || null,
      }));
      return reply({node:pair.node || (pair.wallet ? null : this.env.OWNER_NODE) || null,wallet:pair.wallet});
    }
    if (path==='/v2/pair' || path==='/v2/auth') {
      const {node,payer}=await req.json();
      try { keybytes(node); if (path==='/v2/auth') keybytes(payer); } catch { return reply(null,400); }
      const decision=await this.storage.transaction(async tx=>{
        const current=await tx.get('node');
        const legacy=await tx.get('owner') || this.env.OWNER_WALLET;
        if (current) {
          if (current!==node) return null;
          return {retire:legacy && !await tx.get('retiredLegacyRoute') ? legacy : null};
        }
        if (this.env.OWNER_NODE && this.env.OWNER_NODE!==node) return false;
        if (legacy && (path!=='/v2/auth' || legacy!==payer)) return false;
        if (!legacy && !this.env.OWNER_NODE && path!=='/v2/pair') return false;
        await tx.put('node',node);
        return {retire:legacy};
      });
      if (!decision) return reply(null,409);
      if (decision.retire) {
        const walletObject=this.env.RELAY.get(this.env.RELAY.idFromName(decision.retire));
        await walletObject.retireWalletRoute();
        await this.storage.put('retiredLegacyRoute',true);
      }
      return reply(node);
    }
    if (path!=='/') return reply(null,404);
    if (req.method==='GET') {
      const owner=await this.storage.transaction(async tx=>
        await tx.get('node') ? null : await tx.get('owner') || this.env.OWNER_WALLET || null);
      return reply(owner);
    }
    const payer=await req.text();
    const owner=await this.storage.transaction(async tx=>{
      if (await tx.get('node')) return null;
      const current=await tx.get('owner');
      if (current) return current;
      if (this.env.OWNER_WALLET && this.env.OWNER_WALLET!==payer) return null;
      if (!this.env.OWNER_WALLET && this.env.OWNER_NODE) return null;
      await tx.put('owner',payer);
      return payer;
    });
    return reply(owner,owner===payer ? 200 : 409);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!personalHostname(url)) return reply({error:'Unknown route'},404);
    const setupHost=/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname);
    if (setupHost && url.pathname === '/' && req.method === 'GET') {
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Connect NPN Kora</title><style>body{font:1.1rem system-ui;max-width:31rem;margin:10vh auto;padding:1.5rem;color:#152924}a,button{display:inline-block;padding:.8rem 1rem;margin:.5rem .3rem .5rem 0;border-radius:1rem;background:#164f42;color:white;border:0;text-decoration:none;font:inherit} [hidden]{display:none}</style>
<h1>Connect NPN Kora</h1><p id="message">Open your private setup link from the Cloudflare deploy log.</p>
<a id="android" hidden>Open in NPN Kora</a><button id="copy" hidden>Copy setup link</button>
<script>const code=location.hash.slice(1);if(/^pair=[a-f0-9]{64}$/.test(code)){
const link=location.origin+'/#'+code;history.replaceState(null,'','/');
const text=document.getElementById('message');text.textContent='On a Seeker, open NPN Kora. Over SSH, paste this link into the terminal that runs your operator.';
const a=document.getElementById('android');a.hidden=!/Android/i.test(navigator.userAgent);a.href='intent://pair#Intent;scheme=npnkora;package=com.neiropay.seeker;S.link='+encodeURIComponent(link)+';end';
const b=document.getElementById('copy');b.hidden=false;b.onclick=async()=>{try{await navigator.clipboard.writeText(link);text.textContent='Setup link copied.'}catch{text.textContent='Copy the original setup link from your deploy log.'}};}</script></html>`,
        {headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
          'content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
    }
    const owner = env.OWNER.get(env.OWNER.idFromName('owner'));
    if (setupHost && url.pathname === '/pair' && req.method === 'POST') {
      if (env.OWNER_NODE || env.OWNER_WALLET) return reply({error:'This deployment is already paired'},409);
      if (!(await env.LIMIT.limit({key:pairRateKey(req)})).success)
        return reply({error:'Try again shortly'},429);
      const node=req.headers.get('NPN-Node');
      const payer=req.headers.get('NPN-Operator') || '';
      try { keybytes(node ?? payer); } catch { return reply({error:'Invalid operator identity'},400); }
      const code = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('Authorization') || '')?.[1];
      if (!code || !env.PAIR_UNTIL || Date.now() >= Number(env.PAIR_UNTIL))
        return reply({error:'Setup link expired. Deploy again for a new link.'},403);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(code)));
      if (!timingSafeHexEqual(hash, env.PAIR_HASH)) return reply({error:'Invalid setup link'},403);
      if (node) return owner.fetch('https://owner.internal/v2/pair',{method:'POST',body:JSON.stringify({node})});
      return owner.fetch('https://owner.internal/',{method:'POST',body:payer});
    }
    const target=nodeRoute(url.pathname,url.origin);
    if (target) {
      if (!(await env.LIMIT.limit({key:rateLimitKey(req,'edge')})).success)
        return reply({error:'Try again shortly'},429);
      if (env.OWNER_NODE && env.OWNER_NODE!==target.node) return reply({error:'Unknown node'},404);
      const binding=await owner.fetch('https://owner.internal/v2/status');
      if (!binding.ok) return reply({error:'Unable to verify owner'},503);
      const {node,wallet}=await binding.json();
      if (node!==target.node) {
        if (node || !wallet) return reply({error:'Unknown node'},404);
        const socket=target.connect && req.method==='GET' && req.headers.get('Upgrade')?.toLowerCase()==='websocket';
        if (!socket) return reply({protocol:'npn-relay/2',node:target.node,listingVersion:7,requiresLegacyMigration:true},409);
      }
      return common.fetch(req,{...env,PERSONAL:true,ADMISSION:'wallet',LIMIT:undefined});
    }
    const match = /^\/(?:connect\/)?([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(url.pathname);
    if (!match) return reply({error:'Unknown route'},404);
    if (!(await env.LIMIT.limit({key:rateLimitKey(req,'edge')})).success)
      return reply({error:'Try again shortly'},429);
    if (env.OWNER_WALLET && match[1] !== env.OWNER_WALLET) return reply({error:'Unknown operator'},404);
    const binding = env.OWNER_WALLET
      ? await owner.fetch('https://owner.internal/',{method:'POST',body:env.OWNER_WALLET})
      : await owner.fetch('https://owner.internal/');
    const payer = binding.ok ? await binding.json() : null;
    if (!payer || payer !== match[1]) return reply({error:'Unknown operator'},404);
    // The DO repeats route validation. Its namespace is exclusive to this Worker.
    return common.fetch(req,{...env,OPERATORS:payer,ADMISSION:'single',PERSONAL:true,LIMIT:undefined});
  },
};
