import { r2Budget } from './r2-audio.mjs';
import { geminiDayKey } from './gemini-accounts.mjs';
// Google Cloud monthly SKU tiers reset at midnight Pacific time (UTC-8).
export function googleBillingMonthKey(now = Date.now()) {
  return new Date(now - 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
}
// Strongly consistent reservations. Never refund uncertain/failed synthesis calls.
export class AudioQuota {
  constructor(state) { this.storage = state.storage; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/r2/')) return r2Budget(this.storage, request);
    if (url.pathname.startsWith('/gemini/')) return this.geminiRequest(request, url);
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
  async geminiRequest(request, url) {
    if (['/gemini/select', '/gemini/selection'].includes(url.pathname)) return this.geminiSelection(request, url);
    const now = Date.now(), day = geminiDayKey(now);
    const key = `gemini:${day}`, minute = Math.floor(now / 60000);
    if (request.method === 'GET' && url.pathname === '/gemini/status') {
      if (url.searchParams.get('day') !== day) return new Response('Invalid day', { status: 400 });
      const state = await this.storage.get(key) || {};
      return Response.json({ day, requests: state.requests || 0, chars: state.chars || 0,
        successfulRequests: state.providerResultsTracked ? state.successfulRequests || 0 : null, providerResultsTracked: state.providerResultsTracked || 0, lastProviderResult: state.lastProviderResult || null,
        minuteRequests: state.minute === minute ? state.minuteRequests || 0 : 0, cooldownUntil: state.cooldownUntil || 0 });
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if(url.pathname==='/gemini/provider-result'){
      if(!Number.isInteger(body.status)||body.status<200||body.status>599||!Array.isArray(body.violations)||body.violations.length>20)return new Response('Invalid result',{status:400});
      const violations=body.violations.map(v=>({quotaId:/^[A-Za-z0-9_.-]{1,160}$/.test(v.quotaId||'')?v.quotaId:null,limit:Number.isSafeInteger(v.limit)&&v.limit>=0?v.limit:null}));
      await this.storage.transaction(async tx=>{const state=await tx.get(key)||{};await tx.put(key,{...state,providerResultsTracked:(state.providerResultsTracked||0)+1,successfulRequests:(state.successfulRequests||0)+(body.status===200?1:0),lastProviderResult:{status:body.status,violations,at:now}});});return Response.json({saved:true});
    }
    if (url.pathname === '/gemini/cooldown') {
      if (!Number.isFinite(body.until) || body.until < now || body.until > now + 86400000) return new Response('Invalid cooldown', { status: 400 });
      await this.storage.transaction(async tx => {
        const state = await tx.get(key) || {};
        await tx.put(key, { ...state, cooldownUntil: Math.max(state.cooldownUntil || 0, body.until) });
      });
      return Response.json({ saved: true });
    }
    if (url.pathname !== '/gemini/reserve') return new Response('Not found', { status: 404 });
    const { chars, dailyLimit, rpm, observeOnly } = body;
    if (!Number.isInteger(chars) || chars < 1 || chars > 2200 || [dailyLimit, rpm].some(limit => limit != null && (!Number.isSafeInteger(limit) || limit <= 0))) return new Response('Invalid limits', { status: 400 });
    const allowed = await this.storage.transaction(async tx => {
      const state = await tx.get(key) || {};
      const requests = state.requests || 0;
      const minuteRequests = state.minute === minute ? state.minuteRequests || 0 : 0;
      if (observeOnly !== true && ((state.cooldownUntil || 0) > now || (dailyLimit != null && requests >= dailyLimit) || (rpm != null && minuteRequests >= rpm))) return false;
      await tx.put(key, { ...state, requests: requests + 1, chars: (state.chars || 0) + chars, minute, minuteRequests: minuteRequests + 1 });
      return true;
    });
    return Response.json({ allowed }, { status: allowed ? 200 : 429 });
  }
  async geminiSelection(request, url) {
    if (request.method === 'GET' && url.pathname === '/gemini/selection') return Response.json(await this.storage.get('gemini-selection') || null);
    if (request.method !== 'POST' || url.pathname !== '/gemini/select') return new Response('Method not allowed', { status: 405 });
    let body;
    try { body = await request.json(); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const { accounts, rejectedId, expectedGeneration, nextId } = body;
    if (!Array.isArray(accounts) || !accounts.length || accounts.some(account => !/^[a-f0-9]{64}$/.test(account?.id || '') || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(account?.projectId || ''))) return new Response('Invalid accounts', { status: 400 });
    if (rejectedId != null && (!accounts.some(account => account.id === rejectedId) || !accounts.some(account => account.id === nextId) || !Number.isSafeInteger(expectedGeneration))) return new Response('Invalid rejection', { status: 400 });
    const selected = await this.storage.transaction(async tx => {
      let current = await tx.get('gemini-selection');
      if (!current || !accounts.some(account => account.id === current.id)) {
        current = { ...accounts[0], generation: (current?.generation || 0) + 1 };
        await tx.put('gemini-selection', current);
      }
      // Only a refusal for the current selection may advance it. Late responses
      // from concurrent requests must never revert a newer selection.
      if (rejectedId === current.id && expectedGeneration === current.generation && nextId !== current.id) {
        current = { ...accounts.find(account => account.id === nextId), generation: current.generation + 1 };
        await tx.put('gemini-selection', current);
      }
      return current;
    });
    return Response.json(selected);
  }
}
