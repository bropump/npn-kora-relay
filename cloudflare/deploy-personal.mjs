// The private Cloudflare Workers Builds deploy step (or the operator's own terminal).
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomBytes,createHash} from 'node:crypto';
if (process.env.GITHUB_ACTIONS || (process.env.CI && !process.env.WORKERS_CI && !process.env.WORKERS_CI_BUILD_UUID)) {
  throw Error('Run from Cloudflare Workers Builds or your own terminal. The setup link is private.');
}
const code=randomBytes(32).toString('hex');
const hash=createHash('sha256').update(code).digest('hex');
// Preserve a legacy OWNER_WALLET binding until both signatures migrate it.
const args=['deploy','--keep-vars','--var','PAIR_HASH:'+hash,'--var','PAIR_UNTIL:'+String(Date.now()+30*60_000)];
const name=process.env.NPN_PERSONAL_WORKER_NAME;
if (name) {
  if (!/^npn-personal-[a-z0-9-]{1,39}$/.test(name)) throw Error('Use an npn-personal- Worker name.');
  args.push('--name',name);
}
const res=spawnSync(process.execPath,[fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url)),...args],
  {encoding:'utf8',env:{...process.env,NO_COLOR:'1'}});
process.stdout.write(res.stdout || '');
process.stderr.write(res.stderr || '');
if (res.status !== 0) process.exit(res.status || 1);
const url=res.stdout.match(/^\s*(https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev)\/?\s*$/m)?.[1];
if (!url) throw Error('Unable to find the deployed workers.dev URL. Check your workers.dev subdomain and deploy again.');
console.log('\nCopy this private link into NPN Kora within 30 minutes:\n'+url+'/#pair='+code);
