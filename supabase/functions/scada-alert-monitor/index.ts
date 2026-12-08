import { createMonitorHandler } from './monitor.js';

Deno.serve(createMonitorHandler({
  env: (key: string) => Deno.env.get(key),
  async rpc(name: string, args: Record<string, unknown>) {
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) throw new Error('Missing Supabase service configuration');
    const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error('Alert state RPC failed');
    return response.json();
  },
}));
