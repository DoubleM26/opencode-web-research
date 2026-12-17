// macOS fixture: run with an absolute path to the native OpenCode 2.6.0 binary.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fakeAccess, fakeKey, fixtureURL, startUpstream } from './competitors/upstream.mjs';
import { connectTrusted, rehearsalBroker, runTurn, startGateway, writeBlind } from './competitors/live.mjs';
import { arms as liveArms, model as liveModel, pilotCase } from './competitors/policy.mjs';

const pins = JSON.parse(readFileSync(new URL('./competitors/pins.json', import.meta.url), 'utf8'));
const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const caseIDs = ['sqlite-wal', 'sqlite-wal-followup'];
const queries = caseIDs.map(id => cases.find(item => item.id === id).query);
const npmRegistry = 'https://registry.npmjs.org';
const sandbox = '/usr/bin/sandbox-exec';
const mainModel = 'fixture-model';

async function install(arm, root, env) {
  if (!arm.package) return {};
  const registryPack = arm.integrity.startsWith('sha512-');
  const url = registryPack ? `${npmRegistry}/${arm.package}/-/${arm.package}-${arm.version}.tgz` :
    `https://codeload.github.com/${arm.repo}/tar.gz/${arm.commit}`;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  assert(response.ok, `Could not download ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const [algorithm, expected] = arm.integrity.split('-');
  assert.equal(createHash(algorithm).update(bytes).digest('base64'), expected, `Artifact changed: ${url}`);

  const archive = join(root, 'artifact.tgz');
  writeFileSync(archive, bytes);
  let plugin;
  if (!registryPack) {
    plugin = join(root, 'plugin');
    mkdirSync(plugin);
    execFileSync('/usr/bin/tar', ['-xzf', archive, '--strip-components', '1', '-C', plugin], { env, cwd: root });
    const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'));
    assert.equal(manifest.name, arm.package);
    assert.equal(manifest.version, arm.version);
    if (!Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }).length) return { plugin };
  }
  const installDir = join(root, 'install');
  mkdirSync(installDir);
  const dependencies = { [arm.package]: registryPack ? `file:${archive}` : `file:${plugin}` };
  // Emilsvennesson and the add-ons declare SDK ranges; exercise the target host SDK.
  const overrides = ['emilsvennesson', 'gotenksin'].includes(arm.id) ? { '@opencode/plugin': pins.openCode } : {};
  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ name: 'offline-competitor-install', private: true, dependencies, overrides }));
  const npm = ['--userconfig', join(root, 'user.npmrc'), '--globalconfig', join(root, 'global.npmrc'),
    '--registry', npmRegistry, '--cache', join(dirname(root), 'npm-cache'), '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-update-notifier', '--fetch-timeout=15000', '--fetch-retries=1', '--fetch-retry-mintimeout=1000', '--install-links', '--omit=dev'];
  execFileSync('npm', [...npm, 'install'], { env, cwd: installDir, timeout: 180_000, stdio: 'pipe' });
  const lock = JSON.parse(readFileSync(join(installDir, 'package-lock.json'), 'utf8'));
  const dependencyVersions = Object.entries(lock.packages)
    .filter(([path, entry]) => path && entry.version && entry.integrity && entry.resolved?.startsWith(`${npmRegistry}/`))
    .map(([path, { version, integrity }]) => ({ path, version, integrity }));
  plugin = join(installDir, 'node_modules', arm.package);
  const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'));
  assert.equal(manifest.name, arm.package);
  assert.equal(manifest.version, arm.version);
  return { plugin, dependencyVersions };
}

function makeEnv(root) {
  const env = {
    PATH: [dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(delimiter),
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'), XDG_RUNTIME_DIR: join(root, 'runtime'),
    TMPDIR: join(root, 'tmp'), OPENCODE_CONFIG_PROJECT_DISABLE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1',
  };
  for (const directory of [env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME,
    env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR, env.TMPDIR]) mkdirSync(directory);
  return env;
}

function config(arm, plugin, upstream, mainProvider, live) {
  const allowSearch = { action: 'websearch', resource: '*', effect: 'allow' };
  const denyOther = { action: '*', resource: '*', effect: 'deny' };
  const selectedModel = live ? liveModel : mainModel;
  const configuredPlugin = live && arm.id === 'gotenksin' ? { package: plugin, options: { openai: { model: selectedModel } } } : plugin;
  return {
    model: `${mainProvider}/${selectedModel}`, plugins: plugin ? [configuredPlugin] : [],
    websearch: { provider: arm.provider ?? 'tavily' }, permissions: [denyOther, allowSearch],
    ...(live ? { agents: { 'competitor-pilot': { mode: 'primary', steps: 3,
      system: 'Answer public technical questions and cite primary sources.' } } } : {}),
    providers: { [mainProvider]: {
      package: '@opencode/ai/providers/openai/responses',
      settings: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: fakeKey, transport: 'http', encoding: 'none' },
      models: { [selectedModel]: { name: selectedModel, capabilities: { tools: true } } },
    } },
  };
}

function startOpenCode(binary, root, project, baseEnv, upstream, canary) {
  const policy = `(version 1) (allow default)
    (deny mach-lookup)
    (deny process-info*) (allow process-info* (target self))
    (deny signal) (allow signal (target self))
    (deny file-read-data (subpath (param "OUTSIDE")) (subpath "/Library/Application Support/opencode")
      (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
    (allow file-read-data (subpath (param "ROOT")) (literal (param "OPENCODE")))
    (deny file-write*) (allow file-write* (subpath (param "ROOT")))
    (deny network*)
    (allow network-bind (local ip "localhost:*"))
    (allow network-inbound (local ip "localhost:*"))
    (allow network-outbound (remote ip "localhost:${upstream.port}"))`;
  const sandboxArgs = ['-D', `ROOT=${root}`, '-D', `OUTSIDE=${dirname(root)}`, '-D', `OPENCODE=${binary}`, '-p', policy];
  const proxy = `http://127.0.0.1:${upstream.port}`;
  const env = { ...baseEnv, PATH: '/usr/bin:/bin', ...(upstream.cert ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy,
    NO_PROXY: '127.0.0.1,localhost', NODE_EXTRA_CA_CERTS: upstream.cert, SSL_CERT_FILE: upstream.cert, TAVILY_API_KEY: fakeKey } : {}) };
  const deniedRead = spawnSync(sandbox, [...sandboxArgs, '/bin/cat', canary.path], { cwd: project, env, encoding: 'utf8', timeout: 3000 });
  assert.match(deniedRead.stderr ?? '', /Operation not permitted/, 'Sandbox canary read did not fail closed');
  const deniedConnection = spawnSync(sandbox, [...sandboxArgs, '/usr/bin/nc', '-z', '-v', '-w', '1', '127.0.0.1', String(canary.port)],
    { cwd: project, env, encoding: 'utf8', timeout: 3000 });
  assert.match(deniedConnection.stderr ?? '', /Operation not permitted/, 'Sandbox canary connection did not fail closed');
  const version = execFileSync(sandbox, [...sandboxArgs, binary, '--version'], { cwd: project, env, encoding: 'utf8', timeout: 10_000 }).trim();
  assert.equal(version, `opencode v${pins.openCode}`);
  const child = spawn(sandbox, [...sandboxArgs, binary, 'serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout = (stdout + text).slice(-8000); });
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-8000); });
  const closed = new Promise(resolve => child.once('close', resolve));
  return {
    child,
    async connect() {
      const deadline = Date.now() + 15_000;
      do {
        const origin = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(stdout)?.[1];
        const password = /^server password (\S+)\r?$/m.exec(stdout)?.[1];
        if (origin && password) return makeAPI(origin, password, project);
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(50);
      } while (Date.now() < deadline);
      throw new Error(`Private OpenCode server did not start: ${stderr}`);
    },
    async stop() {
      child.kill();
      await Promise.race([closed, delay(2000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

function makeAPI(origin, password, project) {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  return (path, data, options = {}) => new Promise((resolve, reject) => {
    const url = new URL(path, origin);
    url.searchParams.set('location[directory]', project);
    const request = httpRequest(url, { agent: false, method: data === undefined ? 'GET' : 'POST',
      headers: { authorization, 'content-type': 'application/json' }, signal: AbortSignal.timeout(options.timeout ?? 20_000) }, async response => {
      try {
        response.setEncoding('utf8');
        let text = '';
        for await (const chunk of response) text += chunk;
        const body = response.headers['content-type']?.includes('json') ? JSON.parse(text) : text || null;
        if (!options.raw) assert(response.statusCode < 300, `${path} returned ${response.statusCode}: ${JSON.stringify(body)}`);
        resolve(options.raw ? { http: response.statusCode, body } : body);
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

async function fixture(arm, binary, temporaryParent, canary, broker) {
  const root = mkdtempSync(join(temporaryParent, `opencode-competitor-${arm.id}-`));
  const result = { id: arm.id, mode: arm.mode, status: 'fixture-error' };
  let upstream;
  let host;
  try {
    const env = makeEnv(root);
    const project = join(root, 'project');
    mkdirSync(project);
    const { plugin, dependencyVersions } = await install(arm, root, env);
    result.dependencies = dependencyVersions ?? [];
    upstream = broker ? await startGateway(arm, broker) : await startUpstream(root, env);
    const configDir = join(env.XDG_CONFIG_HOME, 'opencode');
    mkdirSync(configDir);
    const configPath = join(configDir, 'opencode.json');
    // On these arms OpenAI's active connection must be fake OAuth for the search plugin.
    // Keep the main fixture model on a separate provider ID so it uses fixture API-key transport.
    const mainProvider = arm.oauth ? 'fixture-main' : 'openai';
    writeFileSync(configPath, JSON.stringify(config(arm, plugin, upstream, mainProvider, Boolean(broker))));

    host = startOpenCode(binary, root, project, env, upstream, canary);
    const api = await host.connect();
    const info = await api('/api/info');
    assert.equal(info.pid, host.child.pid);
    assert.equal(info.version, pins.openCode);
    assert.equal(info.paths.tmp, join(env.TMPDIR, 'opencode'));
    const configSources = await api('/api/config');
    assert(configSources.every(source => [configDir, configPath].includes(source.path)), 'Unexpected config path');
    let sources;
    const deadline = Date.now() + 10_000;
    do {
      result.providers = (await api('/api/websearch/provider')).data.map(provider => provider.id);
      sources = (await api('/api/plugin')).data.filter(entry => entry.source.type !== 'builtin');
      const providerReady = !arm.provider || result.providers.includes(arm.provider);
      const pluginReady = !plugin || sources.some(({ state }) => !['loading', 'pending'].includes(state.status));
      if (pluginReady && (providerReady || sources.some(({ state }) => state.status === 'failed'))) break;
      await delay(100);
    } while (Date.now() < deadline);
    assert(sources.every(entry => entry.source.path === plugin || entry.source.path?.startsWith(`${plugin}/`)),
      'Unexpected external plugin registration');
    result.plugins = sources.map(({ id, state }) => ({ id, status: state.status, error: state.error ?? null }));
    if (arm.mode === 'legacy') {
      assert(result.plugins.some(entry => entry.status === 'failed' &&
        /must export a default definition with an id and an effect or setup function/.test(entry.error)),
      'Pinned V1 plugin did not report the expected V2 entrypoint rejection');
      result.status = 'legacy-load-blocked';
      return result;
    }
    if (plugin) assert(result.plugins.some(entry => entry.id === arm.pluginID && entry.status === 'active'), 'Pinned plugin did not activate');
    if (broker) return await runTurn(arm, api, upstream, broker);
    if (arm.oauth) {
      await api('/api/credential', { integrationID: 'openai', value: { type: 'oauth', methodID: 'chatgpt-browser',
        access: fakeAccess, refresh: 'fixture-refresh-do-not-use', expires: Date.now() + 3600_000, metadata: { accountID: 'fixture-account' } } });
    }
    if (arm.mode === 'provider') {
      assert(result.providers.includes(arm.provider), `Missing provider ${arm.provider}`);
      const response = await api('/api/websearch', { query: queries[0], providerID: arm.provider }, { raw: true });
      result.directSearch = response.body?.data ?? response.body;
      result.status = response.http === 200 && JSON.stringify(result.directSearch).includes(fixtureURL) ? 'fixture-passed' : 'provider-execution-blocked';
    }
    if (arm.mode === 'native' || result.status === 'fixture-passed') {
      const session = await api('/api/session', { title: 'Offline search fixture', model: { providerID: mainProvider, id: mainModel } });
      for (const text of queries) {
        await api(`/api/session/${session.data.id}/prompt`, { text });
        await api(`/api/experimental/session/${session.data.id}/wait`, {});
      }
      const { data } = await api(`/api/session/${session.data.id}/message?type=assistant`);
      result.assistant = data.flatMap(message => message.content ?? []).map(part => part.type === 'tool' ?
        { type: part.type, name: part.name, status: part.state?.status, evidence: JSON.stringify(part.state).includes(fixtureURL) } :
        { type: part.type, text: part.text });
      const modelCalls = upstream.calls.filter(call => call.path === '/v1/responses' && call.model === mainModel);
      const tool = arm.mode === 'native' ? 'web_search' : 'websearch';
      const toolResults = result.assistant.filter(part => part.name === tool && part.status === 'completed' && part.evidence);
      const sentTool = modelCalls.filter(call => call.tools.includes(tool)).length >= queries.length;
      const continuation = arm.mode !== 'native' || modelCalls.some(call => call.mockedSearchHistory);
      result.status = sentTool && continuation && toolResults.length === queries.length ? 'fixture-passed' : 'session-execution-blocked';
    }
  } catch (error) {
    result.error = String(error.message ?? error).split(root).join('<fixture>');
    result.status = 'fixture-error';
  } finally {
    result.requests = (upstream?.calls ?? []).map(call => ({ ...call, host: call.host?.replace(/^127\.0\.0\.1:\d+$/, 'loopback') }));
    const log = join(root, 'data/opencode/log/opencode.log');
    if (result.status !== 'fixture-passed' && existsSync(log)) {
      result.diagnostics = readFileSync(log, 'utf8').split('\n')
        .filter(line => /failed to load plugin|missing.*setup|module not found|legacy plugin|unable to connect|websearch.*failed/i.test(line))
        .slice(-6).map(line => line.split(root).join('<fixture>'));
    }
    await host?.stop();
    upstream?.close();
    rmSync(root, { recursive: true, force: true });
  }
  return result;
}

const args = process.argv.slice(2);
const live = args[0] === '--live';
const rehearse = args[0] === '--rehearse';
const probe = args[0] === '--probe';
const pipeline = live || rehearse || probe;
const output = pipeline ? args.splice(0, 2)[1] : undefined;
const { positionals: [binaryPath, ...ids], values } = parseArgs({ args, allowPositionals: true, options: { case: { type: 'string' } } });
assert(binaryPath && isAbsolute(binaryPath) && (!pipeline || output && isAbsolute(output)),
  'Usage: node benchmark/competitors.mjs [--live|--rehearse|--probe /new/output/directory] /absolute/path/to/native/opencode [--case ID] [arm-id ...]');
assert(pipeline || values.case === undefined, '--case is only available for the Relayfast pilot');
const selectedCase = pipeline ? pilotCase(cases, values.case) : undefined;
assert(process.platform === 'darwin' && existsSync(sandbox), 'Fixture execution requires macOS sandbox-exec; use these pins in a throwaway VM elsewhere.');
assert(ids.every(id => pins.arms.some(arm => arm.id === id)), `Unknown arm(s): ${ids.join(', ')}`);
assert(!pipeline || probe || ids.length > 0 && ids.every(id => liveArms.includes(id)), 'Explicitly select arms from the fixed Relayfast plan');
const binary = realpathSync(binaryPath);
const header = Buffer.alloc(4);
const file = openSync(binary, 'r');
try {
  readSync(file, header);
} finally {
  closeSync(file);
}
assert(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf', 'bebafeca', 'bfbafeca'].includes(header.toString('hex')),
  'Pass a native OpenCode binary, not a wrapper.');
const approvedTemp = join(homedir(), '.local/share/opencode-v2/tmp/opencode');
const temporaryParent = realpathSync(existsSync(approvedTemp) ? approvedTemp : tmpdir());
const suiteRoot = mkdtempSync(join(temporaryParent, 'opencode-competitor-suite-'));
const canaryPath = join(suiteRoot, 'sandbox-canary.txt');
writeFileSync(canaryPath, 'fixture process must not read this');
const forbidden = createServer(socket => socket.destroy());
forbidden.listen(0, '127.0.0.1');
await once(forbidden, 'listening');
const results = [];
try {
  const broker = live || probe ? await connectTrusted(binary, suiteRoot, output, selectedCase) :
    rehearse ? await rehearsalBroker(output, selectedCase) : null;
  if (probe) console.log('OpenCode resolved the allowlisted Relayfast API-key connection without making an upstream request.');
  let quotaBlocked = false;
  for (const arm of pins.arms.filter(arm => !probe && (!ids.length || ids.includes(arm.id)))) {
    if (quotaBlocked) {
      results.push({ arm: arm.id, caseID: selectedCase.id, status: 'skipped_upstream_quota' });
      continue;
    }
    const result = await fixture(arm, binary, suiteRoot, { path: canaryPath, port: forbidden.address().port }, broker);
    results.push(result);
    quotaBlocked = live && result.requests.some(request => [402, 429].includes(request.http));
  }
  if (broker && !probe) await writeBlind(broker, results);
} finally {
  forbidden.close();
  rmSync(suiteRoot, { recursive: true, force: true });
}
const sha256 = createHash('sha256');
for await (const chunk of createReadStream(binary)) sha256.update(chunk);
if (!probe) console.log(JSON.stringify({ experiment: live ? 'live-relayfast-single-turn' : rehearse ? 'gateway-rehearsal' : 'synthetic-compatibility', openCode: pins.openCode,
  sha256: sha256.digest('hex'), node: process.version, platform: `${process.platform}-${process.arch}`,
  caseIDs: pipeline ? [selectedCase.id] : caseIDs, mainModel: pipeline ? liveModel : mainModel, results }, null, 2));
if (results.some(result => !['fixture-passed', 'legacy-load-blocked', 'completed'].includes(result.status))) process.exitCode = 1;
