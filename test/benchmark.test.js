import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"

const exec = promisify(execFile)
const runner = fileURLToPath(new URL("../benchmark/run.mjs", import.meta.url))

test("benchmark bounds dispatch, resumes without replay, and separates blinded scores from usage", async t => {
  const root = await mkdtemp(join(tmpdir(), "web-research-benchmark-"))
  t.after(() => rm(root, { force: true, recursive: true }))
  const run = join(root, "run")
  const calls = join(root, "calls.txt")
  await writeFile(join(root, "opencode"), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('opencode v2.6.0');
else if (args.includes('get')) console.log(JSON.stringify({data:[{id:'web-research-benchmark',state:{status:'active'}}]}));
else {
  const input = JSON.parse(args[args.indexOf('--data') + 1]).input;
  if (input.caseID.endsWith('followup') && input.parentID !== 'fixture-sqlite-wal') process.exit(1);
  fs.appendFileSync(process.env.SIMULATED_CALLS, input.caseID + '\\n');
  console.log(JSON.stringify({output:{status:'completed', elapsed_ms:5, research_id:'fixture-' + input.caseID,
    provider:'openai', model:'gpt-6.1-sol', answer:'Public test answer', sources:[{url:'https://sqlite.org/wal.html',cited:true}], usage:{total_tokens:123}}}));
}
`, { mode: 0o700 })
  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}`, SIMULATED_CALLS: calls }
  const invoke = async (command, ...args) => (await exec(process.execPath, [runner, command, run, ...args], { env })).stdout
  await invoke("init")
  const selection = ["--cases", "sqlite-wal-followup"]
  await assert.rejects(invoke("run", ...selection, "--budget", "1"), /New turns exceed --budget/)
  await assert.rejects(readFile(calls), { code: "ENOENT" })
  await invoke("run", ...selection, "--budget", "2")
  await invoke("run", ...selection, "--budget", "1")
  assert.equal(await readFile(calls, "utf8"), "sqlite-wal\nsqlite-wal-followup\n")
  assert.equal((await readdir(join(run, "results"))).length, 2)
  const review = JSON.parse(await invoke("review"))
  assert.equal(review.length, 2)
  for (const item of review) {
    assert.equal(item.answer, "Public test answer")
    assert.deepEqual(item.cited, ["https://sqlite.org/wal.html"])
    assert.equal(item.model, undefined)
    assert.equal(item.usage, undefined)
  }
  const scores = join(root, "scores.json")
  await writeFile(scores, JSON.stringify(review.map(item => ({ id: item.id,
    checks: item.checks.map(() => "correct"), citations: ["supports"],
  }))))
  const summary = JSON.parse(await invoke("summary", "--scores", scores))
  assert.equal(summary.reduce((total, row) => total + row.completed, 0), 2)
  for (const row of summary) {
    assert.equal(row.p95_ms, 5)
    assert.equal(row.p95_tokens, 123)
    assert.equal(row.p95_answer_characters, 18)
  }
  const corpus = join(run, "cases.snapshot.json")
  const snapshot = JSON.parse(await readFile(corpus))
  snapshot.find(item => item.id === "sqlite-wal").checks = []
  await writeFile(corpus, JSON.stringify(snapshot))
  await assert.rejects(invoke("review"), /Saved corpus does not match the run fingerprint/)
  await rm(corpus)
  assert.deepEqual(JSON.parse(await invoke("review")), review)
  const environment = join(run, "environment.json")
  await writeFile(environment, JSON.stringify({ corpus_sha256: "different" }))
  await assert.rejects(invoke("review"), /Corpus snapshot is missing and the checkout does not match/)
  await assert.rejects(invoke("summary", "--scores", scores), /Corpus snapshot is missing and the checkout does not match/)
})
