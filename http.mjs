import http from 'node:http';
import {isIP} from 'node:net';

// The HTTPS proxy must overwrite X-Real-IP. The origin only listens on loopback.
export function clientIP(req) {
  const ip = req.headers['x-real-ip'];
  return typeof ip === 'string' && isIP(ip) ? ip : req.socket.remoteAddress;
}

export function rateLimiter(max) {
  const buckets = new Map();
  let end = 0;
  return key => {
    const now = Date.now();
    if (now >= end) {
      buckets.clear();
      end = now + 60_000;
    }
    const count = buckets.get(key) || 0;
    if (count >= max || (!count && buckets.size >= 16_384)) return false;
    buckets.set(key, count + 1);
    return true;
  };
}

export async function readBytes(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), {status:413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

export function json(res,status,body) {
  res.writeHead(status, {'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(JSON.stringify(body));
}

export function serverFor(handler) {
  const server = http.createServer({requestTimeout:20_000, headersTimeout:10_000}, (req,res) => {
    handler(req,res).catch(error => {
      if (!res.headersSent && !res.destroyed) json(res,error.status === 413 ? 413 : 503,{error:'Request unavailable'});
      else res.destroy();
    });
  });
  server.maxConnections = 1024;
  return server;
}
