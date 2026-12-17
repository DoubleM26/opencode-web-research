import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export const fakeKey = 'fixture-key-do-not-use';
export const fakeAccess = 'fixture-access-do-not-use';
export const fixtureURL = 'https://example.invalid/verified-fixture';
const fixtureText = 'Synthetic search result';
const hosts = new Set(['chatgpt.com', 'api.tavily.com']);
const searchResult = { url: fixtureURL, title: 'Fixture evidence', snippet: fixtureText, content: fixtureText, score: 1 };

export async function startUpstream(root, env) {
  const key = join(root, 'fixture.key');
  const cert = join(root, 'fixture.pem');
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=competitor-fixture', '-addext', 'subjectAltName=DNS:chatgpt.com,DNS:api.tavily.com',
    '-keyout', key, '-out', cert], { cwd: root, env, stdio: 'pipe' });
  const calls = [];
  const listener = async (request, response) => {
    const host = request.headers.host;
    const route = request.url;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const requestText = Buffer.concat(chunks).toString();
    let body;
    try {
      body = requestText ? JSON.parse(requestText) : undefined;
    } catch {
      response.writeHead(400).end();
      return;
    }
    calls.push({ host, method: request.method, path: route, model: body?.model ?? null,
      tools: (body?.tools ?? []).map(tool => tool.name ?? tool.type), include: body?.include ?? null,
      mockedSearchHistory: body?.input?.some?.(item => item.type === 'web_search_call') ?? false,
      auth: request.headers.authorization === `Bearer ${fakeAccess}` ? 'fixture-oauth' :
        request.headers.authorization === `Bearer ${fakeKey}` || request.headers['x-api-key'] === fakeKey ? 'fixture-key' : null });
    const json = data => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));

    if (route === '/search' && host === 'api.tavily.com') return json({ results: [searchResult] });
    if (host === 'chatgpt.com' && route?.startsWith('/backend-api/codex/models?')) {
      return json({ models: [{ slug: 'gpt-5.4-mini', priority: 1, visibility: 'list' }] });
    }
    if (host === 'chatgpt.com' && route === '/backend-api/codex/alpha/search') {
      return json({ output: fixtureText, results: [searchResult] });
    }
    if (route === '/v1/responses' || host === 'chatgpt.com' && route === '/backend-api/codex/responses') {
      const { contentType, raw } = fixtureResponses(body, calls.length);
      response.writeHead(200, { 'content-type': contentType }).end(raw);
      return;
    }
    response.writeHead(404).end();
  };
  const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, listener);
  const server = createServer(listener);
  const connections = new Set();
  server.on('connection', socket => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    if (!hosts.has(request.url?.replace(/:443$/, '')) || !request.url?.endsWith(':443')) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    // Terminate the fake origin inside the fixture. This server never opens an upstream connection.
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    if (head.length) socket.unshift(head);
    tls.emit('connection', socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    calls, cert, port: server.address().port,
    close() {
      for (const socket of connections) socket.destroy();
      server.close();
    },
  };
}

export function fixtureResponses(body, id) {
  const native = body?.tools?.some(tool => /^web_search/.test(tool.type));
  const websearch = body?.tools?.some(tool => tool.type === 'function' && tool.name === 'websearch');
  const input = Array.isArray(body?.input) ? body.input : [];
  const lastUser = input.findLastIndex(item => item.role === 'user');
  const hasToolResult = input.slice(lastUser + 1).some(item => item.type === 'function_call_output');
  const text = body?.text?.format?.type === 'json_schema' ? JSON.stringify({ results: [searchResult] }) :
    `${fixtureText}: ${fixtureURL}`;
  const items = native ? [searchCall(id), message(id, text)] :
    websearch && !hasToolResult ? [functionCall(id)] : [message(id, text)];
  const result = {
    id: `resp_fixture_${id}`, object: 'response', created_at: 1, status: 'completed',
    model: body?.model, output: items, error: null, incomplete_details: null,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  };
  return body?.stream === true ? { contentType: 'text/event-stream', raw: responseEvents(result) } :
    { contentType: 'application/json', raw: JSON.stringify(result) };
}

function searchCall(id) {
  return { id: `ws_fixture_${id}`, type: 'web_search_call', status: 'completed',
    action: { type: 'search', query: 'fixture', sources: [{ type: 'url', url: fixtureURL }] } };
}

function functionCall(id) {
  return { id: `fc_fixture_${id}`, type: 'function_call', call_id: `call_fixture_${id}`, status: 'completed', name: 'websearch',
    arguments: JSON.stringify({ query: 'fixture' }) };
}

function message(id, text) {
  return { id: `msg_fixture_${id}`, type: 'message', status: 'completed', role: 'assistant', content: [{
    type: 'output_text', text,
    annotations: [{ type: 'url_citation', url: fixtureURL, title: 'Fixture evidence', start_index: 0, end_index: text.length }],
  }] };
}

function responseEvents(result) {
  const events = [];
  const emit = (type, fields) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: events.length, ...fields })}\n\n`);
  emit('response.created', { response: { ...result, output: [], status: 'in_progress' } });
  for (const [index, item] of result.output.entries()) {
    const initial = item.type === 'message' ? { ...item, content: [], status: 'in_progress' } :
      item.type === 'function_call' ? { ...item, arguments: '', status: 'in_progress' } : item;
    emit('response.output_item.added', { output_index: index, item: initial });
    if (item.type === 'function_call') {
      emit('response.function_call_arguments.delta', { output_index: index, item_id: item.id, delta: item.arguments });
      emit('response.function_call_arguments.done', { output_index: index, item_id: item.id, name: item.name, arguments: item.arguments });
    }
    if (item.type === 'message') {
      const part = item.content[0];
      const position = { output_index: index, item_id: item.id, content_index: 0 };
      emit('response.content_part.added', { ...position, part: { ...part, text: '', annotations: [] } });
      emit('response.output_text.delta', { ...position, delta: part.text, logprobs: [] });
      emit('response.output_text.annotation.added', { ...position, annotation_index: 0, annotation: part.annotations[0] });
      emit('response.output_text.done', { ...position, text: part.text, logprobs: [] });
      emit('response.content_part.done', { ...position, part });
    }
    emit('response.output_item.done', { output_index: index, item });
  }
  emit('response.completed', { response: result });
  return events.join('');
}
