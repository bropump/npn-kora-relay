# NPN Kora Relay

Run a public HTTPS relay for wallet-authenticated Kora operators. One Node.js process holds the outbound operator WebSockets in memory. The relay uses no database, Cloudflare account or Durable Objects. Customer apps use stock Kora JSON-RPC.

## Deploy your own Cloudflare relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bropump/npn-kora-relay/tree/cloudflare-setup)

NPN Kora’s built-in **Cloudflare relay** setup creates a separate Cloudflare account. Claiming it adds that account to your Cloudflare login.

To deploy the template into an **existing account**, use the button above, select the account that should own the Worker, and authorize the deployment in Cloudflare. Cloudflare may ask you to connect a Git provider. The deployment log prints a private setup link valid for 30 minutes. On the operator terminal use `npn tunnel --manual` to pair that deployment. Over SSH you can open Cloudflare in a browser on another device.

For a preconfigured personal Worker, set `OWNER_NODE` to the installation's public node identity. Manual setup pairs that identity using the private deployment link. Keep the link private until pairing. The first pairing pins the node in Durable Object storage and survives redeployment. The node can authorize a replacement operator wallet for the same public URL.

An upgraded Worker previously paired to a wallet requires the existing wallet and the installation key to sign its first v2 connection. The wallet URL works until that connection succeeds. At that point the Worker closes existing wallet-only tunnels, retires the wallet URL, and serves the installation at `/n/<node>`. Update the on-chain listing to this URL for paid requests. A later wallet change keeps the installation URL.

The operator opens an outbound authenticated WebSocket. A personal Worker reads only the operator’s finalized listing through that socket and verifies its signature, wallet, and exact URL. It trusts the paired operator’s RPC view of mainnet. The RPC URL and its credentials stay with the operator. Public clients can independently check the on-chain listing.

### Use your own Cloudflare domain

In Cloudflare, select your personal Worker and open **Settings → Domains & Routes → Add → Custom Domain**. Enter a hostname in an active zone you own. In NPN Kora, choose **Custom relay**, enter that HTTPS address, verify it, and select **Use relay**. The operator’s WebSocket and clients both use this exact hostname. Review the updated mainnet listing so paid requests can reach it. [Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

## Host a relay

1. Use Node 24.2 or newer. Run `npm ci` and `npm test`.
2. Copy `server.env.example` to `.env`. Set `PUBLIC_HOST` to your public hostname and `REGISTRY_RPC` to your HTTPS Solana mainnet RPC. Keep provider credentials on the server. In allowlist mode, add comma-separated operator wallet public keys to `OPERATORS`. Setting `ADMISSION=wallet` lets any wallet authenticate for bootstrap metadata. Both modes check a finalized, wallet-signed NPN listing for the exact hostname and wallet before forwarding quotes or sponsorship requests.
3. Run `node --env-file=.env server.mjs` as a supervised service. It listens on 127.0.0.1:8787. Point your TLS reverse proxy at this listener. Preserve the Host header and WebSocket upgrades, and overwrite X-Real-IP at the trusted proxy. Use one process per public hostname so requests reach the live operator sockets.
4. Give operators your HTTPS origin, for example `https://relay.example.com`. Each operator chooses it in a compatible NPN operator app. Its installation-bound Kora endpoint is `https://relay.example.com/n/<node>`. Registering that endpoint and leaving a previous relay are operator decisions.

Example Caddy configuration:

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787 {
        header_up X-Real-IP {remote_host}
    }
}
```

## Cloudflare Workers deployment

A zero-idle-RPC Cloudflare Worker + Durable Object (`OperatorRelay` with WebSocket Hibernation) is included in `cloudflare/`:

1. Copy `cloudflare/wrangler.example.toml` to `cloudflare/wrangler.toml` and set `PUBLIC_HOST` / `routes`.
2. Optionally set a private mainnet RPC secret (`wrangler secret put REGISTRY_RPC`). Comma-separated HTTPS mainnet RPC fallback URLs are supported.
3. Run `cd cloudflare && wrangler deploy`.

Idle connected operators make **0 Solana RPC calls** (no periodic listing alarms); finalized mainnet SPL Records are verified only on non-bootstrap client traffic with a 1-hour coalesced `getGenesisHash` cache, in-flight `getAccountInfo` deduplication, a short positive TTL cache (`LISTING_CACHE_MS`, default `15000`), and immediate invalidation on disconnect/reconnect.

## Operator protocol

New installations use `GET https://<host>/n/<node>` for protocol discovery and open `wss://<host>/connect/n/<node>`. For the fresh server nonce, both the installation key and the active operator wallet sign byte `0xff` followed by UTF-8 `NPN-Relay/2\nhttps://<host>\n<node>\n<payer>\n<nonce>`. Send an `auth` frame with `node`, `payer`, standard padded base64 `nodeSignature` and `walletSignature`, and the boolean capabilities `payments` and `operatorProof`. The public URL stays the same when rotating wallets. The new wallet must list that exact URL before serving paid requests.

Legacy clients use the v1 protocol below.

Open `wss://<host>/connect/<wallet>`. The server sends a fresh base64url challenge. Sign the byte 0xff followed by the UTF-8 bytes of `NeiroPayRelay/1\nhttps://<host>\n<wallet>\n<nonce>`. Send an auth frame with type, payer, base64 Ed25519 signature, and a boolean payments flag. Clients supporting the optional npnOperatorProof method can also send operatorProof=true. After a ready frame the server sends request frames with a ticket and JSON-RPC body. Respond with a reply frame carrying the ticket and JSON-RPC response.

The relay can see public Kora traffic. Its endpoint authenticates wallet control. Membership alone provides no hardware attestation or access to a private upstream RPC gateway. The source includes session, size and rate limits. Hosting and upstream RPC usage depend on traffic.
