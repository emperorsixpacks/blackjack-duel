/** Wakes the game server (free hosts sleep) and reports when it answers. */
const env = import.meta.env as Record<string, string | undefined>;
const q = new URLSearchParams(location.search);
const host = location.hostname || 'localhost';
const wsUrl = q.get('ws') ?? env.VITE_WS_URL ?? `ws://${host}:8080`;
export const SERVICE_URL = q.get('service') ?? env.VITE_SERVICE_URL ?? `http://${host}:8080`;
/** HTTP base of the same server the WebSocket points at. */
export const HEALTH_URL = (wsUrl.replace(/^ws/, 'http').replace(/\/+$/, '')) + '/healthz';

async function ping(url: string, ms: number): Promise<boolean> {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { return (await fetch(url, { signal: ctl.signal, cache: 'no-store' })).ok; } catch { return false; } finally { clearTimeout(t); }
}

/** Polls /healthz until it answers (or `maxMs` passes). Resolves true if the server is up. */
export async function wakeServer(onWaiting?: (secs: number) => void, maxMs = 60_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (await ping(HEALTH_URL, 8000)) return true;
    onWaiting?.(Math.round((Date.now() - start) / 1000));
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

let upUntil = 0;
/** Cheap check right before a game starts: skips the network if the server answered in the last minute. */
export async function ensureUp(onWaiting?: (secs: number) => void): Promise<boolean> {
  if (Date.now() < upUntil) return true;
  const ok = await wakeServer(onWaiting);
  if (ok) upUntil = Date.now() + 60_000;
  return ok;
}
