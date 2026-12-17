// Run explicitly: node test/install-smoke.mjs /absolute/path/to/native/opencode [--registry | --offline-cache /absolute/npm/cache]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const tools = ['web_research', 'web_research_control'];
const probeID = 'install-smoke-tool-list';
const repo = fileURLToPath(new URL('..', import.meta.url));

async function smoke(binaryPath, { registry, offlineCache }) {
  assert(isAbsolute(binaryPath), 'Pass the absolute path to the native OpenCode binary.');
  const binary = realpathSync(binaryPath);
  const magic = Buffer.alloc(4);
  const descriptor = openSync(binary, 'r');
  try {
    readSync(descriptor, magic);
  } finally {
    closeSync(descriptor);
  }
  assert(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf', 'bebafeca', 'bfbafeca', '7f454c46'].includes(magic.toString('hex')),
    'Use the native OpenCode executable, rather than a wrapper script.');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'opencode-install-smoke-'));
  const project = join(root, 'consumer');
  const env = {
    PATH: [dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(delimiter),
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    TMPDIR: join(root, 'tmp'),
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    NO_COLOR: '1',
  };
  // macOS additionally blocks outbound connections and writes outside the smoke directory.
  const sandbox = process.platform === 'darwin' ? [
    '/usr/bin/sandbox-exec', '-D', `SMOKE_ROOT=${root}`, '-p',
    '(version 1) (allow default) (deny network-outbound) (deny file-write*) ' +
    '(allow file-write* (subpath (param "SMOKE_ROOT")))',
  ] : [];
  let server;
  let exited;

  try {
    for (const directory of [project, env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME,
      env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR, env.TMPDIR]) mkdirSync(directory);
    const configDir = join(env.XDG_CONFIG_HOME, 'opencode');
    mkdirSync(configDir);
    const run = (command, args, timeout = 30_000) => execFileSync(command, args, {
      cwd: project, env, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const host = (command, args) => {
      const [executable, ...prefix] = [...sandbox, command];
      return run(executable, [...prefix, ...args]);
    };
    const hostVersion = host(binary, ['--version']);
    assert.match(hostVersion, /^opencode v?2\.6\.\d+$/, 'This test targets OpenCode v2.6.');
    for (const [label, expected] of Object.entries({ home: env.HOME, config: configDir,
      data: join(env.XDG_DATA_HOME, 'opencode'), cache: join(env.XDG_CACHE_HOME, 'opencode'),
      state: join(env.XDG_STATE_HOME, 'opencode'), tmp: join(env.TMPDIR, 'opencode') })) {
      assert.equal(host(binary, ['debug', 'paths', label]), expected, `OpenCode ${label} is outside the sandbox.`);
    }

    const npm = (...args) => run('npm', [
      '--userconfig', join(root, 'user.npmrc'), '--globalconfig', join(root, 'global.npmrc'),
      '--registry', 'https://registry.npmjs.org/', '--cache', offlineCache ?? join(root, 'npm-cache'),
      ...(offlineCache ? ['--offline'] : []),
      '--fetch-timeout=20000', '--fetch-retries=1', '--fetch-retry-mintimeout=1000',
      '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', ...args,
    ], 120_000);
    const manifest = readFileSync(join(repo, 'package.json'), 'utf8');
    const { name, version, peerDependencies } = JSON.parse(manifest);
    const source = registry ? `${name}@${version}` : repo;
    const [pack] = JSON.parse(npm('pack', source, '--pack-destination', root, '--json'));
    assert.equal(pack.name, name);
    assert.equal(pack.version, version);
    assert(pack.files.some(({ path }) => path === 'src/index.js'), 'src/index.js is missing from the tarball.');
    if (offlineCache) {
      // Resolve the SDK from integrity-pinned cache entries rather than registry metadata.
      writeFileSync(join(project, 'package.json'), manifest);
      writeFileSync(join(project, 'package-lock.json'), readFileSync(join(repo, 'package-lock.json')));
      npm('ci');
    }
    writeFileSync(join(project, 'package.json'), JSON.stringify({
      name: 'install-smoke-consumer', private: true,
      ...(offlineCache ? { peerDependencies } : {}),
    }));
    npm('install', '--no-save', join(root, pack.filename));
    const installed = join(project, 'node_modules', pack.name);
    const entry = join(installed, 'src', 'index.js');
    const sdk = JSON.parse(readFileSync(join(project, 'node_modules', '@opencode', 'plugin', 'package.json'), 'utf8'));
    host(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { fileURLToPath } from 'node:url';
      const [name, entry] = process.argv.slice(1);
      assert.equal(fileURLToPath(import.meta.resolve(name)), entry);
      await import(name);
    `, pack.name, entry]);

    // V2.6 has no tool-list HTTP route. The observer only reads the native tool registry.
    const snapshot = join(root, 'tool-list.json');
    const observer = join(project, 'observer');
    mkdirSync(observer);
    writeFileSync(join(observer, 'package.json'), JSON.stringify({ name: probeID, type: 'module', exports: './index.js' }));
    writeFileSync(join(observer, 'index.js'), `
      import { Plugin } from '@opencode/plugin';
      import { writeFile } from 'node:fs/promises';
      export default Plugin.define({
        id: ${JSON.stringify(probeID)},
        async setup(ctx) {
          const tools = await ctx.tool.list();
          await writeFile(${JSON.stringify(snapshot)}, JSON.stringify(tools.map(tool => tool.id)));
        },
      });
    `);
    writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({ plugins: [installed, observer] }));

    // Use a private listener directly, with no client/service discovery command and no fixed port.
    const [command, ...args] = [...sandbox, binary, 'serve', '--hostname', '127.0.0.1', '--port', '0', '--log-level', 'debug'];
    server = spawn(command, args, {
      cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    exited = new Promise(resolve => server.once('close', resolve));
    const { origin, password } = await ready(server);
    const get = path => {
      const url = new URL(path, origin);
      url.searchParams.set('directory', project);
      return new Promise((resolve, reject) => {
        // A fresh HTTP agent bypasses the parent process's proxy and agent settings.
        const request = httpGet(url, { agent: false, auth: `opencode:${password}`, signal: AbortSignal.timeout(30_000) }, async response => {
          try {
            assert.equal(response.statusCode, 200, `${path} returned HTTP ${response.statusCode}`);
            response.setEncoding('utf8');
            let body = '';
            for await (const chunk of response) body += chunk;
            resolve(JSON.parse(body));
          } catch (error) {
            response.destroy();
            reject(error);
          }
        });
        request.on('error', reject);
      });
    };
    const info = await get('/api/info');
    assert.equal(info.pid, server.pid, 'Response came from a different service process.');
    assert.equal(info.version, hostVersion.replace(/^opencode v?/, ''));
    assert.equal(info.paths.tmp, join(env.TMPDIR, 'opencode'));
    assert(info.urls.includes(origin), 'Server info did not identify the newly bound listener.');
    const config = await get('/api/config');
    assert(config.every(source => source.path === configDir || source.path === join(configDir, 'opencode.json')),
      'OpenCode loaded config outside the smoke directory.');
    // Location boot schedules plugin activation asynchronously after the initial read.
    let plugins;
    const deadline = Date.now() + 10_000;
    do {
      plugins = await get('/api/plugin');
      if (existsSync(snapshot) && plugins.data.some(plugin => plugin.id === probeID && plugin.state.status === 'active')) break;
      await delay(100);
    } while (Date.now() < deadline);
    assert.equal(plugins.location.directory, project);
    const external = plugins.data.filter(plugin => plugin.source.type !== 'builtin');
    assert.deepEqual(external.map(plugin => plugin.id).sort(), [probeID, pack.name].sort(),
      `Unexpected OpenCode plugin inventory: ${JSON.stringify(external)}`);
    for (const plugin of external) {
      assert.deepEqual(plugin.source, { type: 'local', path: plugin.id === pack.name ? installed : observer });
      assert.equal(plugin.state.status, 'active', `OpenCode did not activate ${plugin.id}: ${JSON.stringify(plugin.state)}`);
    }
    assert(existsSync(snapshot), 'Tool-list observer did not run; check the plugin load state.');
    const registered = JSON.parse(readFileSync(snapshot, 'utf8'));
    for (const name of tools) assert(registered.includes(name), `Native registry is missing ${name}.`);
    console.log(`${pack.filename} installed with @opencode/plugin ${sdk.version}; ` +
      `${hostVersion} registered ${tools.join(' and ')} (private PID ${info.pid}, ${origin}).`);
  } catch (error) {
    const log = join(env.XDG_DATA_HOME, 'opencode', 'log', 'opencode.log');
    if (existsSync(log)) console.error(readFileSync(log, 'utf8').split('\n').filter(line => /plugin/i.test(line)).slice(-10).join('\n'));
    throw error;
  } finally {
    if (server) {
      server.kill();
      await Promise.race([exited, delay(2_000, undefined, { ref: false })]);
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function ready(server) {
  let output = '';
  let errors = '';
  server.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`OpenCode listener did not start. ${errors}`)), 20_000);
    server.once('error', reject);
    server.once('close', code => {
      clearTimeout(timeout);
      reject(new Error(`OpenCode exited before listening (${code}). ${errors}`));
    });
    server.stdout.setEncoding('utf8').on('data', chunk => {
      output = (output + chunk).slice(-4000);
      const origin = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(output)?.[1];
      const password = /^server password (\S+)\r?\n/m.exec(output)?.[1];
      if (origin && password) {
        clearTimeout(timeout);
        resolve({ origin, password });
      }
    });
  });
}

// Keep the npm/network integration check out of the default Node test discovery.
if (!process.env.NODE_TEST_CONTEXT) {
  const [binary, source, cache, ...other] = process.argv.slice(2);
  const registry = source === '--registry';
  const local = !source || registry;
  const offline = source === '--offline-cache' && cache && isAbsolute(cache);
  assert(binary && other.length === 0 && (local ? !cache : offline),
    'Usage: node test/install-smoke.mjs /absolute/path/to/native/opencode [--registry | --offline-cache /absolute/npm/cache]');
  await smoke(binary, { registry, offlineCache: cache });
}
