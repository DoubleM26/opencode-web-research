// Runs only in the operator's trusted OpenCode service, never in a competitor host.
import { Plugin } from '@opencode/plugin';
import { Rpc } from '@opencode/plugin/rpc';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { accept, arms, endpoint, inspect, pilotCase, prepare } from './policy.mjs';

const providerID = 'relayfast-openai';
const brokerID = 'competitor-relayfast-broker';
const cases = JSON.parse(await readFile(new URL('../cases.json', import.meta.url)));
const nonce = { type: 'string' };
const arm = { type: 'string', enum: arms };
const input = (properties, required) => ({ type: 'object', properties: { nonce, ...properties }, required: ['nonce', ...required], additionalProperties: false });
const rpc = Rpc.define({ id: brokerID, methods: {
  probe: { input: input({}, []), output: { type: 'object' } },
  forward: { input: input({ arm, body: { type: 'string' } }, ['arm', 'body']), output: { type: 'object' } },
}, events: {} });

export default Plugin.define({ id: brokerID, async setup(host) {
  const secret = host.options?.nonce;
  if (!/^[0-9a-f]{64}$/.test(secret ?? '')) throw new Error('Trusted broker requires a fresh launch nonce');
  const { id: caseID, query } = pilotCase(cases, host.options?.caseID);
  const plans = new Map(arms.map(id => [id, { step: 0, attempted: 0, closed: false, busy: false }]));
  function permitted(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(secret), Buffer.from(value));
  }
  const registration = await host.rpc.register(rpc, {
    async probe({ nonce }) {
      if (!permitted(nonce)) return { status: 'denied' };
      try {
        await resolveKey(host);
        return { status: 'ready', caseID };
      } catch (error) {
        return { status: error.code ?? 'trusted_auth_unavailable' };
      }
    },
    async forward({ nonce, arm, body }, context) {
      if (!permitted(nonce) || Buffer.byteLength(body) > 80_000) return { status: 'denied' };
      const plan = plans.get(arm);
      const budget = arm === 'petkiii' ? 1 : 3;
      if (!plan || plan.closed || plan.busy || plan.attempted >= budget) return { status: 'turn_budget_exhausted' };
      plan.busy = true;
      let started;
      let wire;
      let kind;
      try {
        ({ wire, kind } = prepare(arm, plan, JSON.parse(body), query));
      } catch (error) {
        plan.busy = false;
        plan.closed = true;
        return { status: /^\w{1,64}$/.test(error.message) ? error.message : 'request_rejected', dispatched: false };
      }
      try {
        const key = await resolveKey(host);
        plan.attempted += 1; // Reserve before dispatch. A bad status, timeout or disconnect closes the plan.
        started = performance.now();
        const response = await requestOnce(wire, key, context.signal);
        if (response.status !== 200) {
          plan.closed = true;
          return { status: 'upstream_http_error', dispatched: true, http: response.status, kind, elapsed_ms: Math.round(performance.now() - started) };
        }
        const inspected = inspect(response.raw, wire.stream === true);
        accept(arm, plan, inspected);
        return { status: 'completed', dispatched: true, kind, contentType: response.contentType, raw: response.raw,
          usage: inspected.tokens, searches: inspected.searches, web_actions: inspected.webActions,
          elapsed_ms: Math.round(performance.now() - started) };
      } catch (error) {
        plan.closed = true;
        return { status: error.code ?? (started === undefined ? 'trusted_auth_unavailable' : 'upstream_failed_or_incomplete'),
          dispatched: started !== undefined, kind, ...(started !== undefined ? { elapsed_ms: Math.round(performance.now() - started) } : {}) };
      } finally {
        plan.busy = false;
      }
    },
  });
  return () => registration.dispose();
} });

async function resolveKey(host) {
  const fail = code => { throw Object.assign(new Error(code), { code }); };
  const provider = (await host.provider.get({ providerID })).data;
  if (provider?.id !== providerID || provider.integrationID !== providerID ||
    provider.package !== '@opencode/ai/providers/openai-compatible/responses' ||
    `${provider.settings?.baseURL}/responses` !== endpoint) fail('untrusted_provider_endpoint');
  const active = await host.integration.connection.active(providerID);
  if (!active || !(active.type === 'env' || active.type === 'credential' && active.method === 'key') ||
    active.experimental?.identity || active.status?.status === 'needs_auth') fail('no_active_relayfast_key_connection');
  const credential = await host.integration.connection.resolve(active);
  if (credential?.type !== 'key' || !/^[\x21-\x7e]{12,4096}$/.test(credential.key)) fail('no_usable_relayfast_key');
  return credential.key;
}

function requestOnce(body, key, signal) {
  const text = JSON.stringify(body);
  const expected = body.stream ? 'text/event-stream' : 'application/json';
  return new Promise((resolve, reject) => {
    const req = request(endpoint, { agent: false, method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(95_000)]),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), accept: expected,
        'accept-encoding': 'identity', authorization: `Bearer ${key}` } }, async res => {
      try {
        if (res.statusCode !== 200) {
          res.destroy();
          return resolve({ status: res.statusCode });
        }
        if (res.headers['content-type']?.split(';', 1)[0].trim() !== expected) throw new Error('Unexpected content type');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > 800_000) throw new Error('Upstream response exceeded size limit');
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        // Never return response headers or diagnostics; reject even escaped reflections of the credential.
        const decodedKeys = [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)];
        if (decodedKeys.some(value => raw.includes(value)) || raw.replace(/\\u([\da-f]{4})/gi,
          (_, code) => String.fromCharCode(parseInt(code, 16))).includes(key)) throw new Error('Unexpected credential reflection');
        resolve({ status: res.statusCode, contentType: expected, raw });
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(text);
  });
}
