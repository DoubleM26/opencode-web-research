import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { accept, arms, inspect, model, prepare, promptFor } from './policy.mjs';
import { fakeKey, fixtureResponses } from './upstream.mjs';

const exec = promisify(execFile);
const brokerID = 'competitor-relayfast-broker';
const brokerPackage = fileURLToPath(new URL('.', import.meta.url));

export async function rehearsalBroker(outputDirectory, selectedCase) {
  await mkdir(outputDirectory, { mode: 0o700 });
  const plans = new Map(arms.map(arm => [arm, { step: 0 }]));
  return { output: outputDirectory, selectedCase, async forward(arm, body) {
    try {
      const plan = plans.get(arm);
      const { wire, kind } = prepare(arm, plan, JSON.parse(body), selectedCase.query);
      const response = fixtureResponses(wire, plan.step + 1);
      accept(arm, plan, inspect(response.raw, wire.stream));
      return { status: 'completed', dispatched: false, kind, ...response };
    } catch (error) {
      return { status: /^\w{1,64}$/.test(error.message) ? error.message : 'rehearsal_error', dispatched: false };
    }
  } };
}

export async function connectTrusted(binary, root, outputDirectory, selectedCase) {
  const output = resolve(outputDirectory);
  // A result directory must be new. Reusing it must not resubmit an ambiguous attempt.
  await mkdir(output, { mode: 0o700 });
  const trusted = join(root, 'trusted');
  await mkdir(trusted, { mode: 0o700 });
  const nonce = randomBytes(32).toString('hex');
  async function call(method, path, payload, cwd = trusted) {
    const location = new URLSearchParams({ 'location[directory]': cwd });
    try {
      const { stdout } = await exec(binary, ['api', method, `${path}?${location}`,
        ...(payload ? ['--data', JSON.stringify(payload)] : [])], { cwd, timeout: 120_000, maxBuffer: 4_000_000 });
      return stdout.trim() ? JSON.parse(stdout) : undefined;
    } catch (error) {
      let tag;
      let type;
      try { ({ _tag: tag, type } = JSON.parse(error.stdout)); } catch { /* No structured error. */ }
      const codes = [tag, type].filter(value => typeof value === 'string' && /^[A-Za-z_.-]{1,40}$/.test(value));
      throw new Error(`Trusted OpenCode API ${path} did not produce an unambiguous result${codes.length ? ` (${codes.join('/')})` : ''}`);
    }
  }
  // Add only the locally authored broker. The service's existing trusted plugins remain in their normal trust domain.
  const existing = (await call('get', '/api/plugin', undefined, process.cwd())).data;
  const active = existing.filter(plugin => plugin.state.status === 'active' && plugin.source.type !== 'builtin');
  const forbidden = /(?:^|[/.-])(?:opencode-websearch|opencode-openai-websearch|opencode-chatgpt-websearch|opencode-codex-websearch|codex-search-opencode)(?:$|[/.-])/i;
  if (active.some(plugin => forbidden.test(plugin.id) || forbidden.test(JSON.stringify(plugin.source)))) {
    throw new Error('A competitor is already active in the trusted credential service');
  }
  await writeFile(join(trusted, 'opencode.json'), JSON.stringify({ plugins: [{ package: brokerPackage,
    options: { nonce, caseID: selectedCase.id } }] }),
    { mode: 0o600, flag: 'wx' });
  let inventory;
  for (let attempt = 0; attempt < 25; attempt++) {
    inventory = (await call('get', '/api/plugin')).data;
    if (inventory.some(plugin => plugin.id === brokerID && ['active', 'failed'].includes(plugin.state.status))) break;
    await delay(100);
  }
  const broker = inventory.find(plugin => plugin.id === brokerID);
  if (broker?.state.status !== 'active' || broker.source.type !== 'local' ||
    broker.source.path.replace(/\/$/, '') !== brokerPackage.replace(/\/$/, '') ||
    inventory.some(plugin => plugin.id !== brokerID && plugin.source.type !== 'builtin' && plugin.state.status === 'active' &&
      !active.some(prior => prior.id === plugin.id && JSON.stringify(prior.source) === JSON.stringify(plugin.source)))) {
    const statuses = inventory.filter(plugin => plugin.source.type !== 'builtin').map(plugin =>
      ({ id: plugin.id, status: plugin.state.status, source: plugin.source.type,
        matchesPath: plugin.source.path?.replace(/\/$/, '') === brokerPackage.replace(/\/$/, '') }));
    throw new Error(`Trusted broker did not activate with the expected plugin inventory: ${JSON.stringify(statuses)}`);
  }
  const rpc = async (name, input = {}) => (await call('post', `/api/rpc/${brokerID}/${name}`, { input: { nonce, ...input } })).output;
  const preflight = await rpc('probe');
  if (preflight?.status !== 'ready') throw new Error(`Trusted key preflight failed: ${preflight?.status ?? 'missing_reply'}`);
  if (preflight.caseID !== selectedCase.id) throw new Error('Trusted broker did not confirm the selected case');
  return { output, selectedCase, forward: (arm, body) => rpc('forward', { arm, body }) };
}

export async function startGateway(arm, broker) {
  if (!arms.includes(arm.id)) throw new Error('Arm not allowlisted for the live relay');
  const calls = [];
  let active = false;
  let busy = false;
  let closed = false;
  const budget = arm.id === 'petkiii' ? 1 : 3;
  const server = createServer(async (req, res) => {
    const reject = code => res.writeHead(code, { 'content-type': 'application/json' })
      .end('{"error":{"type":"invalid_request_error","message":"Benchmark gateway rejected the request"}}');
    if (!active || closed || busy || calls.length >= budget || req.method !== 'POST' || req.url !== '/v1/responses' ||
      req.headers.host !== `127.0.0.1:${server.address().port}` || req.headers.authorization !== `Bearer ${fakeKey}` ||
      req.headers['content-type']?.split(';', 1)[0] !== 'application/json' || req.headers['content-encoding']) return reject(403);
    busy = true;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 80_000) { closed = true; return reject(413); }
        chunks.push(chunk);
      }
      const result = await broker.forward(arm.id, Buffer.concat(chunks).toString('utf8'));
      const { raw, contentType, ...metrics } = result;
      calls.push(metrics);
      if (metrics.status !== 'completed') { closed = true; return reject(400); }
      res.writeHead(200, { 'content-type': contentType }).end(raw);
    } catch {
      calls.push({ status: 'gateway_or_rpc_uncertain', dispatched: null });
      closed = true;
      reject(400);
    } finally {
      busy = false;
    }
  });
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, calls, start() { active = true; }, close() { closed = true; server.closeAllConnections(); server.close(); } };
}

export async function runTurn(arm, api, gateway, broker) {
  const { id: caseID, query } = broker.selectedCase;
  const blind = randomBytes(12).toString('hex');
  const file = join(broker.output, `${arm.id}.json`);
  const record = { arm: arm.id, blind, caseID, model, status: 'reserved', started_at: new Date().toISOString() };
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const started = performance.now();
  try {
    const agent = 'competitor-pilot';
    const session = await api('/api/session', { title: 'Competitor pilot', agent, model: { providerID: 'openai', id: model } });
    gateway.start();
    await api(`/api/session/${session.data.id}/prompt`, { text: promptFor(query) });
    await api(`/api/experimental/session/${session.data.id}/wait`, {}, { timeout: 330_000 });
    const { data } = await api(`/api/session/${session.data.id}/message?type=assistant&order=asc`);
    const parts = data.flatMap(message => message.content ?? []);
    const answer = data.findLast(message => message.content?.some(part => part.type === 'text'))?.content
      .filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
    const cited = [...answer.matchAll(/https?:\/\/[^\s<>()\[\]"'`]+/g)].map(match => match[0].replace(/[.,;:]+$/, ''));
    const tools = parts.filter(part => part.type === 'tool').map(({ name, state }) => ({ name, status: state?.status }));
    const expected = arm.id === 'petkiii' ? 'web_search' : 'websearch';
    Object.assign(record, { answer, citations: [...new Set(cited)], tools,
      status: answer && tools.some(tool => tool.name === expected && tool.status === 'completed') &&
        gateway.calls.every(call => call.status === 'completed') ? 'completed' : 'incomplete' });
  } catch {
    record.status = 'incomplete_or_uncertain';
  } finally {
    record.elapsed_ms = Math.round(performance.now() - started);
    record.requests = gateway.calls;
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }
  return record;
}

export async function writeBlind(broker, results) {
  const rows = results.filter(row => row.status === 'completed').map(({ blind, caseID, answer, citations }) =>
    ({ id: blind, case: caseID, answer, citations })).sort((a, b) => a.id.localeCompare(b.id));
  await writeFile(join(broker.output, 'blind.json'), `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
}
