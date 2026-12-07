// Google Cloud monthly SKU tiers reset at midnight Pacific time (UTC-8).
export function googleBillingMonthKey(now = Date.now()) {
  return new Date(now - 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
}
// Strongly consistent reservations. Never refund uncertain/failed synthesis calls.
export class AudioQuota {
  constructor(state) { this.storage = state.storage; }
  async fetch(request) {
    const url = new URL(request.url);
    const caps = { chirp3: 900000, wavenet: 3600000 };
    if (request.method === 'GET') {
      const month = url.searchParams.get('month');
      if (!/^\d{4}-\d{2}$/.test(month || '')) return new Response('Invalid month', { status: 400 });
      const result = {};
      for (const engine of Object.keys(caps)) result[engine] = Number(await this.storage.get(`${month}:${engine}`)) || 0;
      return Response.json(result);
    }
    const { engine, month, chars, seed, cap } = await request.json();
    const currentMonth = googleBillingMonthKey();
    if (!Object.hasOwn(caps, engine) || month !== currentMonth || !Number.isInteger(chars) || chars < 1 || chars > 2200 || !Number.isFinite(seed) || seed < 0 || !Number.isFinite(cap) || cap <= 0) return new Response('Invalid reservation', { status: 400 });
    const limit = Math.min(caps[engine], cap);
    const allowed = await this.storage.transaction(async tx => {
      const key = `${month}:${engine}`;
      const used = Math.max(Number(await tx.get(key)) || 0, seed);
      if (used + chars > limit) return false;
      await tx.put(key, used + chars);
      return true;
    });
    return Response.json({ allowed }, { status: allowed ? 200 : 429 });
  }
}
