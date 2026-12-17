// Run explicitly after npm ci: node test/lifecycle-smoke.mjs /absolute/path/to/native/opencode
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const repo = fileURLToPath(new URL("..", import.meta.url))
const citation = "https://example.org/lifecycle-fixture"
const json = async path => JSON.parse(await readFile(path, "utf8"))
const save = (path, value) => writeFile(path, JSON.stringify(value))

async function until(description, check) {
  const deadline = Date.now() + 15_000
  do {
    const value = await check()
    if (value) return value
    await delay(50)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

async function smoke(binary) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "opencode-lifecycle-"))
  const project = join(root, "project")
  const plugin = join(root, "plugin")
  const probe = join(root, "probe")
  const env = {
    PATH: [dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].join(delimiter),
    HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: join(root, "runtime"),
    OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1", GIT_CONFIG_NOSYSTEM: "1", NO_COLOR: "1",
    OPENCODE_SERVER_PASSWORD: randomBytes(24).toString("hex"),
  }
  const data = join(env.XDG_DATA_HOME, "opencode", "web-research")
  const checkpoint = id => join(data, id, "job.json")
  const requests = []
  const upstream = createServer((request, response) => {
    const call = { method: request.method, path: request.url, auth: request.headers.authorization, closed: false }
    requests.push(call)
    response.on("close", () => { call.closed = true })
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      // Only explicit cancellation or killing the worker should close this stream.
      response.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0,
        item: { type: "web_search_call", id: "ws_fixture", status: "completed",
          action: { type: "search", query: "fixture", sources: [{ type: "url", url: citation }] } },
      })}\n\n`)
    }).resume()
  })

  let child
  let exited
  let output
  async function stop(signal = "SIGTERM") {
    if (!child) return
    child.kill(signal)
    await Promise.race([exited, delay(2000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
    child = undefined
  }

  async function boot(key) {
    const { port } = upstream.address()
    // The clean environment removes real credentials; macOS also blocks outbound
    // connections except to the fixture and prevents writes outside this directory.
    const sandbox = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-D", `ROOT=${root}`, "-p",
      `(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:${port}")) ` +
      '(deny file-write*) (allow file-write* (subpath (param "ROOT")))'] : []
    const [command, ...args] = [...sandbox, binary, "serve", "--hostname", "127.0.0.1", "--port", "0"]
    child = spawn(command, args, { cwd: project, env: { ...env, LIFECYCLE_KEY: key }, stdio: ["ignore", "pipe", "pipe"] })
    exited = new Promise(resolve => child.once("close", resolve))
    output = ""
    child.once("error", error => { output += error.message })
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-4000) })
    }
    const origin = await until("private OpenCode listener", () => {
      assert(child.exitCode === null && child.signalCode === null, "OpenCode exited before listening")
      return /^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(output)?.[1]
    })
    const authorization = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`
    async function api(path, input) {
      const url = new URL(path, origin)
      url.searchParams.set(path.startsWith("/api/rpc/") ? "location[directory]" : "directory", project)
      const response = await fetch(url, { method: input ? "POST" : "GET", signal: AbortSignal.timeout(20_000),
        headers: { authorization, "content-type": "application/json" }, body: input && JSON.stringify(input) })
      const body = await response.text()
      assert.equal(response.status, 200, `${path}: ${body}`)
      return JSON.parse(body)
    }
    const info = await api("/api/info")
    assert.equal(info.pid, child.pid)
    assert.equal(info.version, "2.6.0")
    assert.equal(info.paths.tmp, join(env.TMPDIR, "opencode"))
    const configDir = join(env.XDG_CONFIG_HOME, "opencode")
    assert((await api("/api/config")).every(source =>
      source.path === configDir || source.path === join(configDir, "opencode.json")),
    "Private OpenCode loaded config outside the fixture")
    await until("both lifecycle plugins to activate", async () => {
      const { data: entries, location } = await api("/api/plugin")
      assert.equal(location.directory, project)
      const wanted = entries.filter(entry => ["opencode-web-research", "lifecycle-probe"].includes(entry.id))
      assert(!wanted.some(entry => entry.state.status === "failed"), JSON.stringify(wanted))
      return wanted.length === 2 && wanted.every(entry => entry.state.status === "active")
    })
    return async (tool, input, sessionID = "ses_fixture") => {
      const { output: result } = await api("/api/rpc/lifecycle-probe/call", { input: { tool, input, sessionID } })
      if (result.error) throw new Error(result.error)
      return result.content
    }
  }

  try {
    await Promise.all([project, plugin, probe, ...Object.entries(env).filter(([name]) =>
      /^(HOME|TMPDIR|XDG_)/.test(name)).map(([, value]) => value)].map(path => mkdir(path)))
    await cp(join(repo, "src"), join(plugin, "src"), { recursive: true })
    await cp(join(repo, "package.json"), join(plugin, "package.json"))
    await symlink(join(repo, "node_modules"), join(root, "node_modules"), "dir")
    await save(join(probe, "package.json"), { name: "lifecycle-probe", type: "module", exports: "./index.js" })
    // v2.6.0 exposes no direct tool-call HTTP route. Call the registered executor
    // without a model turn; this does not exercise session tool permissions.
    await writeFile(join(probe, "index.js"), `
      import { Plugin } from "@opencode/plugin"
      import { Rpc } from "@opencode/plugin/rpc"
      const rpc = Rpc.define({ id: "lifecycle-probe", events: {}, methods: {
        call: { input: { type: "object" }, output: { type: "object" } },
      } })
      export default Plugin.define({ id: "lifecycle-probe", async setup(host) {
        await host.rpc.register(rpc, { async call({ tool, input, sessionID }, { signal }) {
          if (!["web_research", "web_research_control"].includes(tool)) return { error: "Unknown research tool" }
          const definition = (await host.tool.list()).find(item => item.id === tool)
          if (!definition) return { error: "Research tool is not registered: " + tool }
          try {
            const result = await definition.execute(input, { signal, sessionID, progress: async () => {} })
            return { content: JSON.parse(result.content) }
          } catch (error) { return { error: error.message } }
        } })
      } })
    `)
    upstream.listen(0, "127.0.0.1")
    await once(upstream, "listening")
    const baseURL = `http://127.0.0.1:${upstream.address().port}/v1`
    const config = join(env.XDG_CONFIG_HOME, "opencode")
    await mkdir(config)
    await save(join(config, "opencode.json"), {
      providers: { fixture: { env: ["LIFECYCLE_KEY"], package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL }, models: { fixture: {} } } },
      plugins: [{ package: plugin, options: { provider: "fixture", compatibleProviders: [{ provider: "fixture", baseURL }],
        models: { standard: "fixture" }, retentionDays: 1 } }, probe],
    })

    let call = await boot("fixture-account-a")
    const control = (action, research_id, sessionID) => call("web_research_control", { action, research_id }, sessionID)
    const started = await call("web_research", { query: "Cancel this fixture", background: true })
    const cancelled = started.research_id
    assert.equal(started.status, "running")
    await until("first provider POST", () => requests.length === 1)
    assert.equal((await control("status", cancelled)).status, "running")
    assert.equal((await control("cancel", cancelled)).status, "cancelled")
    assert.equal((await json(checkpoint(cancelled))).status, "cancelled")
    await until("cancelled provider stream to close", () => requests[0].closed)

    let settled
    const inFlight = call("web_research", { query: "Interrupt this fixture by killing its worker" })
      .then(result => { settled = result }, error => { settled = error })
    const orphan = await until("checkpoint containing partial evidence", async () => {
      assert.equal(settled, undefined, "The foreground RPC settled before its worker was killed")
      const id = (await readdir(data)).find(id => id !== cancelled)
      if (!id) return
      const saved = await json(checkpoint(id)).catch(error => { if (error.code !== "ENOENT") throw error })
      if (saved?.state.output.some(item => item?.id === "ws_fixture")) return saved
    })
    assert.equal(orphan.status, "running")
    assert.equal(orphan.workerPID, child.pid)
    await stop("SIGKILL")
    await inFlight
    assert.match(settled?.message ?? "", /fetch failed/)
    await until("old provider stream to close", () => requests[1].closed)

    const expired = await json(checkpoint(cancelled))
    expired.endedAt = Date.now() - 2 * 86_400_000
    await save(checkpoint(cancelled), expired)
    call = await boot("fixture-account-b")
    for (const action of ["status", "wait", "sources", "report"]) {
      await assert.rejects(control(action, orphan.id), /different provider connection or account/)
    }
    await assert.rejects(control("cancel", orphan.id, "ses_other"), /different provider connection or account/)
    assert.deepEqual(await control("cancel", orphan.id), { research_id: orphan.id, status: "interrupted" })
    await assert.rejects(call("web_research", { query: "Wrong account", research_id: orphan.id }), /different provider connection or account/)
    await assert.rejects(control("status", cancelled), /not found or expired/)
    await until("expired job directory to be removed", () => stat(dirname(checkpoint(cancelled))).then(() => false, error => {
      if (error.code !== "ENOENT") throw error
      return true
    }))
    await stop()

    call = await boot("fixture-account-a")
    const recovered = await control("wait", orphan.id)
    assert.equal(recovered.status, "interrupted")
    assert.equal(recovered.stop_reason, "worker_unavailable")
    assert.equal((await control("sources", orphan.id)).sources[0].url, citation)
    await assert.rejects(call("web_research", { query: "Unfinished parent", research_id: orphan.id }), /completed research turn/)
    assert.deepEqual(requests.map(({ method, path, auth }) => [method, path, auth]),
      Array(2).fill(["POST", "/v1/responses", "Bearer fixture-account-a"]))
    console.log("OpenCode v2.6.0 lifecycle passed: cancellation, interrupted restart with evidence, account mismatch, and expiration cleanup.")
  } catch (error) {
    if (output) console.error(output.replaceAll(env.OPENCODE_SERVER_PASSWORD, "[private listener password]"))
    throw error
  } finally {
    await stop()
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
}

if (!process.env.NODE_TEST_CONTEXT) {
  const [binary] = process.argv.slice(2)
  assert(binary && isAbsolute(binary), "Pass the absolute path to the native OpenCode v2.6.0 binary")
  await smoke(binary)
}
