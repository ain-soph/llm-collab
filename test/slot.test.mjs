import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { slot } from "../src/slot.mjs";

test("one exec across checkouts and states, release on exit or kill, no stale owner", async t => {
  const home = await mkdtemp(join(tmpdir(), "slot-"));
  const runner = join(home, "run");
  const env = { ...process.env, HOME: home, BRIDGE_LLM_COLLAB_RUN: runner };
  const holder = () => Number(execFileSync(slot, ["--holder"], { env }));
  const jobs = [];
  t.after(async () => {
    for (const { child } of jobs) child.kill("SIGKILL");
    await Promise.all(jobs.map(job => job.closed));
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(runner, `#!${process.platform === "darwin" ? "/bin/zsh" : "/bin/sh"}
[ "$1" = --resident-only ] && [ "$2" = --exit-with-parent ] || exit 2
echo $$
read input
exit 0
`, { mode: 0o755 });
  const dirs = Array.from({ length: 8 }, (_, i) => join(home, String(i)));
  await Promise.all(dirs.map(dir => mkdir(dir)));
  function start(cwd) {
    const child = spawn(slot, ["--resident-only", "--exit-with-parent"], {
      cwd, env: { ...env, BRIDGE_COLLABORATION_DIR: join(cwd, "state") },
    });
    const closed = once(child, "close");
    let error = "";
    child.stderr.on("data", chunk => { error += chunk; });
    const ready = Promise.race([
      once(child.stdout, "data").then(([line]) => Number(line)),
      closed.then(([code]) => ({ code, error })),
    ]);
    jobs.push({ child, closed });
    return ready;
  }
  const results = await Promise.all(dirs.map(start));
  const winners = results.filter(Number.isInteger);
  assert.equal(winners.length, 1, JSON.stringify(results));
  const winner = jobs.find(job => job.child.pid === winners[0]);
  assert.equal(holder(), winner.child.pid);
  for (const result of results.filter(value => typeof value === "object")) {
    assert.equal(result.code, 75);
    assert.match(result.error, /本地 worker 正忙/);
  }
  winner.child.stdin.end("done\n");
  assert.equal((await winner.closed)[0], 0);
  assert.equal(holder(), 0);
  const next = await start(dirs[0]);
  assert.equal(holder(), next);
  jobs.at(-1).child.kill("SIGKILL");
  await jobs.at(-1).closed;
  assert.equal(holder(), 0);
  assert.equal(await start(dirs[1]), holder());
});

test("broker admission spans adapter setup and releases on pipe EOF while a detached run stays protected", async t => {
  const home = await mkdtemp(join(tmpdir(), "admit-"));
  const runner = join(home, "run");
  const env = { ...process.env, HOME: home, BRIDGE_LLM_COLLAB_RUN: runner };
  await writeFile(runner, "#!/bin/sh\necho ready\nread input\n", { mode: 0o755 });
  const jobs = [];
  t.after(async () => {
    for (const { child } of jobs) child.kill("SIGKILL");
    await Promise.all(jobs.map(job => job.closed));
    await rm(home, { recursive: true, force: true });
  });
  async function launch(args) {
    const child = spawn(slot, args, { env, detached: true });
    const closed = once(child, "close");
    const job = { child, closed };
    jobs.push(job);
    const [value] = await Promise.race([once(child.stdout, "data"), closed]);
    return String(value).trim() === "ready" ? job : value;
  }
  const gate = await launch(["--admit"]);
  assert.equal(Number(execFileSync(slot, ["--holder"], { env })), gate.child.pid);
  assert.equal(await launch(["--admit"]), 75);
  const run = await launch([]);
  gate.child.stdin.end();
  assert.equal((await gate.closed)[0], 0);
  assert.equal(Number(execFileSync(slot, ["--holder"], { env })), run.child.pid);
  assert.equal(await launch(["--admit"]), 75);
  run.child.kill("SIGKILL");
  await run.closed;
  const fresh = await launch(["--admit"]);
  fresh.child.stdin.end();
  assert.equal((await fresh.closed)[0], 0);
  assert.equal(Number(execFileSync(slot, ["--holder"], { env })), 0);
});
