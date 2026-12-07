# NPN Kora Relay

Run a public HTTPS relay for wallet-authenticated Kora operators. One Node.js process holds the outbound operator WebSockets in memory. The relay uses no database, Cloudflare account or Durable Objects. Customer apps use stock Kora JSON-RPC.

## Deploy your own Cloudflare relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bropump/npn-kora-relay/tree/cloudflare-setup)

Sign in to Cloudflare, connect your Git provider, and enter your public NPN operator wallet address in OPERATORS and your HTTPS Solana mainnet RPC in REGISTRY_RPC. Deploy and copy the resulting workers.dev URL into the NPN terminal. Over SSH, open the deployment link in a browser on your own computer. Fund and list the operator through NPN. The relay verifies the signed listing before forwarding quotes and sponsorship requests. The operator wallet stays on the device.

## Host a relay

1. Use Node 24.2 or newer. Run `npm ci` and `npm test`.
2. Copy `server.env.example` to `.env`. Set `PUBLIC_HOST` to your public hostname and `REGISTRY_RPC` to your HTTPS Solana mainnet RPC. Keep provider credentials on the server. In allowlist mode, add comma-separated operator wallet public keys to `OPERATORS`. Setting `ADMISSION=wallet` lets any wallet authenticate for bootstrap metadata. Both modes check a finalized, wallet-signed NPN listing for the exact hostname and wallet before forwarding quotes or sponsorship requests.
3. Run `node --env-file=.env server.mjs` as a supervised service. It listens on 127.0.0.1:8787. Point your TLS reverse proxy at this listener. Preserve the Host header and WebSocket upgrades, and overwrite X-Real-IP at the trusted proxy. Use one process per public hostname so requests reach the live operator sockets.
4. Give operators your HTTPS origin, for example `https://relay.example.com`. Each operator chooses it in a compatible NPN operator app. Its public Kora endpoint is `https://relay.example.com/<wallet>`. Registering that endpoint and leaving a previous relay are operator decisions.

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

Open `wss://<host>/connect/<wallet>`. The server sends a fresh base64url challenge. Sign the byte 0xff followed by the UTF-8 bytes of `NeiroPayRelay/1\nhttps://<host>\n<wallet>\n<nonce>`. Send an auth frame with type, payer, base64 Ed25519 signature, and a boolean payments flag. Clients supporting the optional npnOperatorProof method can also send operatorProof=true. After a ready frame the server sends request frames with a ticket and JSON-RPC body. Respond with a reply frame carrying the ticket and JSON-RPC response.

The relay can see public Kora traffic. Its endpoint authenticates wallet control. Membership alone provides no hardware attestation or access to a private upstream RPC gateway. The source includes session, size and rate limits. Hosting and upstream RPC usage depend on traffic.
