// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Minice — https://minice.ai
//
// The jobs of sign.yml as the tests run them: the same commands, in the same
// order, against a bare repository on disk and a service written here. No
// network. What each job may see of the others is what the workflow lets it
// see: an artifact directory, one line of job output, and `data` as it is when
// that job opens it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { main as dataMain } from "../bin/data.mjs";
import { main as fetchMain } from "../bin/fetch.mjs";
import { main as prepareMain } from "../bin/prepare.mjs";
import { main as signMain } from "../bin/sign.mjs";
import { main as verifyMain } from "../bin/verify.mjs";
import { KINDS } from "../lib/kinds.mjs";
import { scratch, seedSecret } from "./helpers.mjs";

export const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** An empty bare repository: the remote. */
export function bare(t) {
  const dir = scratch(t, "remote");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", dir]);
  return dir;
}

export const OIDC_ENV = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/token?v=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" };
export const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch that mints numbered tokens and answers the door with `door(kind, token)`. */
export function fakeFetch(door) {
  const calls = { tokens: [], doors: [] };
  let n = 0;
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "oidc.invalid") {
      assert.equal(init.headers.Authorization, "Bearer request-token");
      calls.tokens.push(u.searchParams.get("audience"));
      return json(200, { value: `token-${++n}` });
    }
    const m = /^\/plugins\/v1\/bot\/content\/([a-z]+)\/accepted$/.exec(u.pathname);
    assert.ok(m, `an unexpected path ${u.pathname}`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error", "a redirect would carry the bearer to another host");
    assert.equal(u.origin, "https://api.minice.ai");
    assert.equal(init.body, undefined, "the signer sends the token only");
    calls.doors.push({ kind: m[1], bearer: init.headers.Authorization });
    return door(m[1]);
  };
  return { impl, calls };
}

/**
 * One kind through the three jobs that follow `work`, each a function to call
 * in its turn: `prepare` (open data, prepare), `sign` (the key, alone) and
 * `publish` (open data afresh, verify, publish). Each job has its own data
 * checkout and hands on only its artifact directory or its line. A step that
 * exits 1 ends its job; the later jobs still run, as `!cancelled()` lets them,
 * and find in the artifact that there is nothing for them to do.
 *
 * `exportsDir` is the work job's artifact. `run` is the run and attempt GitHub
 * names in every job's environment, or null for none: by hand. `rerun` starts
 * the named jobs again, later and in another attempt, each on a new machine
 * with whatever the earlier attempt left as artifacts and output.
 */
export function legOf(t, { remote, kind, exportsDir, trust, secret, now, run = null }) {
  const dir = scratch(t, "leg");
  const trustFile = path.join(dir, "trust.json");
  fs.writeFileSync(trustFile, JSON.stringify(trust.doc));
  const prepared = path.join(dir, "prepared");
  const keyOut = path.join(dir, "key-job"); // on the key job's runner only
  const signed = path.join(dir, "signed"); // rebuilt by the publishing job
  const outputs = path.join(dir, "outputs");
  let dataP = path.join(dir, "data-prepare");
  let dataV = path.join(dir, "data-publish");
  const log = [];
  let o = { now, roots: trust.roots, log: (l) => log.push(l) };
  let env = { ...runEnv(run), CONTENT_SIGNING_KEY: secret, GITHUB_OUTPUT: outputs };
  // what the publishing job reads: the key job's output for this kind, as `needs.sign.outputs[kind]`
  const line = () => (fs.existsSync(outputs) ? fs.readFileSync(outputs, "utf8").split("\n").find((l) => l.startsWith(`${kind}=`))?.slice(kind.length + 1) : undefined);
  let exit = 0;
  let failedAt = null;
  const job = (steps) => () => {
    for (const [name, step] of steps) {
      if (step() === 0) continue;
      exit = 1;
      failedAt ??= name;
      return;
    }
  };
  const jobs = {
    prepare: job([
      ["open", () => dataMain(["open", "--dir", dataP, "--remote", remote], { env: {}, log: o.log })],
      ["prepare", () => prepareMain(["--kind", kind, "--exports", exportsDir, "--data", dataP, "--trust", trustFile, "--work", prepared], { ...o, env: runEnv(run) })],
    ]),
    sign: job([["sign", () => signMain(["--kind", kind, "--work", prepared, "--out", keyOut], { ...o, env })]]),
    publish: job([
      ["open", () => dataMain(["open", "--dir", dataV, "--remote", remote], { env: {}, log: o.log })],
      ["verify", () => verifyMain(["--kind", kind, "--work", prepared, "--signed", signed, "--data", dataV, "--trust", trustFile], { ...o, env: { ...runEnv(run), SIGNED_RESULT: line() ?? "" } })],
      ["publish", () => dataMain(["publish", "--dir", dataV, "--signed", signed], { env: {}, log: o.log })],
    ]),
    done() {
      assert.ok(!("CONTENT_SIGNING_KEY" in env), "the key leaves the environment once the key step has read it");
      const reportFile = path.join(signed, "report.json");
      const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : { outcome: "refused" };
      return { signed: report, line: line(), exit, failedAt, log, data: dataV };
    },
    rerun(names, again) {
      ({ run } = again);
      o = { ...o, now: again.now };
      if (names.includes("sign")) {
        env = { ...runEnv(run), CONTENT_SIGNING_KEY: secret, GITHUB_OUTPUT: outputs };
        fs.rmSync(outputs, { force: true });
      }
      dataP = scratch(t, "data-prepare");
      dataV = scratch(t, "data-publish");
      fs.rmSync(signed, { recursive: true, force: true });
      fs.rmSync(keyOut, { recursive: true, force: true });
      log.length = 0;
      exit = 0;
      failedAt = null;
      for (const name of names) jobs[name]();
      return jobs.done();
    },
  };
  return jobs;
}

const runEnv = (run) => (run === null ? {} : { GITHUB_ACTIONS: "true", GITHUB_RUN_ID: run.id, GITHUB_RUN_ATTEMPT: run.attempt });
let runs = 0;

/**
 * A whole run of sign.yml: `work`, and then, only when it says `todo`, the
 * three jobs of all five kinds, job after job as the workflow orders them.
 *
 * `door(kind)` is the service's answer. `elsewhere` is the repository variable
 * CONTENT_KINDS_SIGNED_ELSEWHERE as `vars` gives it; undefined leaves it out of
 * the environment. `run` is a new run unless it is given; `lost` names a kind
 * whose preparing job never got a machine. `rerun` of a leg in the result is
 * legOf's.
 */
export async function runWorkflow(t, { remote, trust, now, door, elsewhere, lost, run = { id: String(++runs), attempt: "1" }, beforePrepare = () => {}, beforePublish = () => {} }) {
  const dir = scratch(t, "run");
  const exportsDir = path.join(dir, "exports");
  const outputs = path.join(dir, "outputs");
  const data = path.join(dir, "data");
  const log = [];
  assert.equal(dataMain(["open", "--dir", data, "--remote", remote], { env: {}, log: () => {} }), 0);
  const { impl, calls } = fakeFetch(door);
  const env = { ...OIDC_ENV, ...runEnv(run), GITHUB_OUTPUT: outputs, ...(elsewhere === undefined ? {} : { CONTENT_KINDS_SIGNED_ELSEWHERE: elsewhere }) };
  const work = await fetchMain(["--out", exportsDir, "--data", data], { env, fetchImpl: impl, log: (l) => log.push(l), now });
  const said = Object.fromEntries(fs.readFileSync(outputs, "utf8").trim().split("\n").map((l) => l.split("=")));
  const out = { run, kinds: work.kinds, todo: said.todo, failed: said.failed, asked: calls.doors.map((d) => d.kind), log, legs: {} };
  if (said.todo !== "true") return out;
  const legs = KINDS.map((kind) => [kind, legOf(t, { remote, kind, exportsDir, trust, secret: seedSecret(trust.seeds[kind].current), now, run })]);
  beforePrepare();
  for (const [kind, leg] of legs) if (kind !== lost) leg.prepare();
  for (const [, leg] of legs) leg.sign();
  beforePublish();
  for (const [, leg] of legs) leg.publish();
  for (const [kind, leg] of legs) out.legs[kind] = { ...leg.done(), rerun: leg.rerun };
  return out;
}
