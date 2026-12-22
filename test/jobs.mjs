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
import { main as prepareMain } from "../bin/prepare.mjs";
import { main as signMain } from "../bin/sign.mjs";
import { main as verifyMain } from "../bin/verify.mjs";
import { scratch } from "./helpers.mjs";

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
 * `exportsDir` is the work job's artifact.
 */
export function legOf(t, { remote, kind, exportsDir, trust, secret, now }) {
  const dir = scratch(t, "leg");
  const trustFile = path.join(dir, "trust.json");
  fs.writeFileSync(trustFile, JSON.stringify(trust.doc));
  const prepared = path.join(dir, "prepared");
  const keyOut = path.join(dir, "key-job"); // on the key job's runner only
  const signed = path.join(dir, "signed"); // rebuilt by the publishing job
  const outputs = path.join(dir, "outputs");
  const dataP = path.join(dir, "data-prepare");
  const dataV = path.join(dir, "data-publish");
  const log = [];
  const o = { now, roots: trust.roots, log: (l) => log.push(l) };
  const env = { CONTENT_SIGNING_KEY: secret, GITHUB_OUTPUT: outputs };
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
  return {
    prepare: job([
      ["open", () => dataMain(["open", "--dir", dataP, "--remote", remote], { env: {}, log: o.log })],
      ["prepare", () => prepareMain(["--kind", kind, "--exports", exportsDir, "--data", dataP, "--trust", trustFile, "--work", prepared], { ...o, env: {} })],
    ]),
    sign: job([["sign", () => signMain(["--kind", kind, "--work", prepared, "--out", keyOut], { ...o, env })]]),
    publish: job([
      ["open", () => dataMain(["open", "--dir", dataV, "--remote", remote], { env: {}, log: o.log })],
      ["verify", () => verifyMain(["--kind", kind, "--work", prepared, "--signed", signed, "--data", dataV, "--trust", trustFile], { ...o, env: { SIGNED_RESULT: line() ?? "" } })],
      ["publish", () => dataMain(["publish", "--dir", dataV, "--signed", signed], { env: {}, log: o.log })],
    ]),
    done() {
      assert.ok(!("CONTENT_SIGNING_KEY" in env), "the key leaves the environment once the key step has read it");
      const reportFile = path.join(signed, "report.json");
      const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : { outcome: "refused" };
      return { signed: report, line: line(), exit, failedAt, log, data: dataV };
    },
  };
}
