// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Minice — https://minice.ai
//
// A kind left to another signer (lib/elsewhere.mjs), and taken back: whole
// runs of sign.yml, job after job (test/jobs.mjs, runWorkflow).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { main as fetchMain } from "../bin/fetch.mjs";
import { openData, publishData } from "../lib/data.mjs";
import { ELSEWHERE_VARIABLE, markerState, parseElsewhere } from "../lib/elsewhere.mjs";
import { CLOSED_MAX_AGE, documentPath, KINDS, markerPath, Refused, RESIGN_AFTER, statePath } from "../lib/kinds.mjs";
import { leaveOrder, verifyAndInstall } from "../lib/pipeline.mjs";
import { ROOT } from "../lib/vendored.mjs";
import { assertRun, runOf } from "../lib/workdir.mjs";
import { commitData, exportOf, golden, NOW, scratch, snapshot, throwawayTrust } from "./helpers.mjs";
import { bare, fakeFetch, git, OIDC_ENV, runWorkflow } from "./jobs.mjs";

const refusal = (code, where) => (e) => e instanceof Refused && e.code === code && (where === undefined || e.where === where);
const shut = () => new Response("", { status: 404 });

/** A service that answers for `kinds`, always the same content, and whose other doors are shut. */
const serving = (now, ...kinds) => (kind) =>
  kinds.includes(kind) ? new Response(JSON.stringify(exportOf(kind, { entries: golden(`index/${kind}/valid.json`).signed.entries, at: now }))) : shut();

const tip = (remote) => git(remote, "rev-parse", "data");
const show = (remote, file) => git(remote, "show", `data:${file}`);
const filesAt = (remote) => git(remote, "ls-tree", "-r", "--name-only", "data").split("\n").filter(Boolean);
/** The object ids of a kind's two documents and state file: equal ids are equal bytes. */
const held = (remote, kind) => git(remote, "ls-tree", "-r", "data", "--", `registry/v1/${kind}`, statePath(kind));
const touched = (remote) => git(remote, "show", "--name-status", "--no-renames", "--format=", "data").split("\n").sort();
const serialOf = (remote, kind) => JSON.parse(show(remote, documentPath(kind, "index"))).signed.serial;
const markerOf = (kind, since) => `${JSON.stringify({ schema: "astra.content.signer-elsewhere/1", kind, since }, null, 2)}`;

/** One commit on `data` by somebody who can write it. */
function push(t, remote, change) {
  const dir = scratch(t, "clone");
  openData({ remote, dir });
  change(dir);
  commitData(dir, "by hand");
  git(dir, "push", "-q", "origin", "HEAD:refs/heads/data");
}

/** A remote where `kinds` were signed at NOW, by a run. */
async function signedOnce(t, ...kinds) {
  const remote = bare(t);
  const trust = throwawayTrust();
  const at = (now, o = {}) => runWorkflow(t, { remote, trust, now, door: serving(now, ...kinds), ...o });
  const r = await at(NOW);
  for (const kind of kinds) assert.equal(r.legs[kind].signed.outcome, "signed");
  return { remote, trust, at };
}

test("the variable is kind names, separated by commas and spaces; an unknown or repeated name is a refusal", () => {
  for (const none of [undefined, "", " ", " , ,\n"]) assert.deepEqual(parseElsewhere(none), []);
  for (const two of ["packs,commands", "packs commands", " packs , commands,\n", "packs,,commands"]) assert.deepEqual(parseElsewhere(two), ["packs", "commands"]);
  assert.deepEqual(parseElsewhere(KINDS.join(" ")), [...KINDS]);
  assert.throws(() => parseElsewhere("packs, comands"), refusal("E_ELSEWHERE_UNKNOWN", "comands"));
  assert.throws(() => parseElsewhere("Packs"), refusal("E_ELSEWHERE_UNKNOWN", "Packs"), "a kind's name is lower case");
  assert.throws(() => parseElsewhere("packs;models"), refusal("E_ELSEWHERE_UNKNOWN", "packsmodels"));
  assert.throws(() => parseElsewhere("constructor"), refusal("E_ELSEWHERE_UNKNOWN"));
  assert.throws(() => parseElsewhere("packs models packs"), refusal("E_ELSEWHERE_REPEATED", "packs"));
  assert.throws(() => parseElsewhere("::error::x@y"), refusal("E_ELSEWHERE_UNKNOWN", "errorxy"), "what is printed is sanitised");
});

test("a bad name ends the work job before any kind is asked for, and nothing is handed on", async (t) => {
  for (const [value, line] of [["commands comands", "E_ELSEWHERE_UNKNOWN at comands"], ["commands,commands", "E_ELSEWHERE_REPEATED at commands"]]) {
    const dir = scratch(t);
    const { impl, calls } = fakeFetch(serving(NOW, "commands"));
    const args = ["--out", path.join(dir, "exports"), "--data", path.join(dir, "data")];
    const env = { ...OIDC_ENV, GITHUB_OUTPUT: path.join(dir, "outputs"), [ELSEWHERE_VARIABLE]: value };
    await assert.rejects(fetchMain(args, { env, fetchImpl: impl, now: NOW, log: () => {} }), Refused);
    assert.deepEqual(calls, { tokens: [], doors: [] });
    assert.deepEqual(fs.readdirSync(dir), [], "no `todo` output, so no later job starts, and no artifact directory");
    // as the workflow runs it: a failed step, and the entry named (it stops before it could open a connection)
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin", "fetch.mjs"), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
    assert.deepEqual([r.status, r.stderr.trim(), r.stdout], [1, line, ""]);
  }
});

test("a kind is left to another signer, stays left, and is signed again by the first run without it", async (t) => {
  const { remote, at } = await signedOnce(t, "commands", "models");
  const before = held(remote, "commands");
  const start = tip(remote);

  // listed: not asked for, not signed; the marker is the one thing written, though no kind has any other work
  const left = await at(NOW + 600, { elsewhere: "commands", door: serving(NOW + 600) });
  assert.deepEqual(left.kinds, { commands: "elsewhere", characters: "closed", models: "closed", animsets: "closed", packs: "closed" });
  assert.deepEqual(left.asked, ["characters", "models", "animsets", "packs"]);
  assert.deepEqual([left.todo, left.failed], ["true", "false"], "a marker to write is work");
  assert.deepEqual(left.legs.commands.signed, { schema: "astra.content.signer-report/1", kind: "commands", outcome: "elsewhere", since: NOW + 600, carried: 0 });
  assert.deepEqual(JSON.parse(left.legs.commands.line), { schema: "astra.content.signer-result/1", kind: "commands", outcome: "elsewhere" }, "the key job made no signature");
  assert.ok(Object.values(left.legs).every((l) => l.exit === 0));
  assert.equal(git(remote, "rev-list", "--count", `${start}..data`), "1", "one commit");
  assert.deepEqual(touched(remote), ["A\telsewhere/commands.json"]);
  assert.equal(show(remote, "elsewhere/commands.json"), markerOf("commands", NOW + 600));
  assert.equal(git(remote, "log", "-1", "--format=%s", "data"), `leave commands: signed elsewhere since ${NOW + 600}`);
  assert.equal(held(remote, "commands"), before, "its documents and state are the same bytes");

  // listed still: the run has nothing to do, and later jobs do not start
  const marked = tip(remote);
  const quiet = await at(NOW + 1200, { elsewhere: "commands", door: serving(NOW + 1200) });
  assert.deepEqual([quiet.todo, quiet.failed, quiet.legs], ["false", "false", {}]);
  // and when another kind has work, only that kind moves data
  const other = await at(NOW + 1800, { elsewhere: "commands", door: serving(NOW + 1800, "commands", "packs") });
  assert.equal(other.legs.packs.signed.outcome, "signed");
  assert.equal(other.legs.commands.signed.since, null);
  assert.equal(git(remote, "rev-list", "--count", `${marked}..data`), "1");
  assert.equal(held(remote, "commands"), before);

  // taken back within six hours of its last signature, the answer unchanged: signed at once, later, and the marker goes in that commit
  const base = tip(remote);
  const back = await at(NOW + RESIGN_AFTER - 60, { door: serving(NOW + RESIGN_AFTER - 60, "commands") });
  assert.equal(back.legs.commands.signed.outcome, "signed");
  assert.equal(back.legs.commands.exit, 0);
  assert.equal(serialOf(remote, "commands"), NOW + RESIGN_AFTER - 60);
  assert.equal(git(remote, "rev-list", "--count", `${base}..data`), "1");
  assert.deepEqual(touched(remote), ["D\telsewhere/commands.json", "M\tregistry/v1/commands/index.json", "M\tregistry/v1/commands/withdrawn.json", "M\tstate/commands.json"]);
  assert.ok(back.legs.commands.log.some((l) => l.includes("another signer signed it until now")));

  // and from then on it is a kind like any other
  const after = tip(remote);
  const again = await at(NOW + RESIGN_AFTER, { door: serving(NOW + RESIGN_AFTER, "commands") });
  assert.equal(again.legs.commands.signed.outcome, "unchanged");
  assert.equal(tip(remote), after);
});

test("every kind can be left to another signer: the service is not asked at all", async (t) => {
  const { remote, at } = await signedOnce(t, "packs");
  const r = await at(NOW + 60, { elsewhere: KINDS.join(", ") });
  assert.deepEqual([r.asked, r.todo, r.failed], [[], "true", "false"]);
  assert.deepEqual(filesAt(remote).filter((f) => f.startsWith("elsewhere/")), KINDS.map(markerPath).sort());
  const quiet = await at(NOW + 120, { elsewhere: KINDS.join(", ") });
  assert.deepEqual([quiet.asked, quiet.todo, quiet.failed], [[], "false", "false"]);
  assert.ok(quiet.log.includes("every kind is signed elsewhere: nothing is signed here"));
});

test("a listed kind is never overdue; off the list, with its door shut, it is, and its marker waits", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  const late = NOW + CLOSED_MAX_AGE + 1;
  const listed = await at(late, { elsewhere: "commands", door: shut });
  assert.deepEqual([listed.kinds.commands, listed.failed], ["elsewhere", "false"]);
  const marked = tip(remote);
  const back = await at(late + 60, { door: shut });
  assert.deepEqual([back.kinds.commands, back.todo, back.failed], ["overdue", "false", "true"], "nobody signs it now, and the run says so");
  assert.equal(tip(remote), marked);
});

test("a push that fails leaves the marker's work, or the signing's, to the next run", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  const hook = path.join(remote, "hooks", "pre-receive");
  const refusePushes = () => fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const start = tip(remote);

  refusePushes();
  const lost = await at(NOW + 60, { elsewhere: "commands" });
  assert.deepEqual([lost.legs.commands.exit, lost.legs.commands.failedAt], [1, "publish"], "the run fails, so it is seen");
  assert.equal(tip(remote), start);
  fs.rmSync(hook);
  const written = await at(NOW + 120, { elsewhere: "commands" });
  assert.deepEqual([written.todo, written.legs.commands.signed.since], ["true", NOW + 120]);

  refusePushes();
  const unsigned = await at(NOW + 180);
  assert.equal(unsigned.legs.commands.failedAt, "publish");
  assert.ok(filesAt(remote).includes("elsewhere/commands.json"), "the marker goes only with the signing");
  fs.rmSync(hook);
  assert.equal((await at(NOW + 240)).legs.commands.signed.outcome, "signed");
  assert.ok(!filesAt(remote).includes("elsewhere/commands.json"));
});

test("a kind that was never published can be left and taken back, on a data branch that does not exist yet", async (t) => {
  const remote = bare(t);
  const trust = throwawayTrust();
  const at = (now, o = {}) => runWorkflow(t, { remote, trust, now, door: serving(now, "animsets"), ...o });
  assert.equal((await at(NOW, { elsewhere: "animsets" })).legs.animsets.exit, 0);
  assert.deepEqual(filesAt(remote), ["elsewhere/animsets.json"]);
  // a marker is not a publication: a shut door is still quiet, and the first signing is still a first signing
  const shutDoor = await at(NOW + 60, { door: shut });
  assert.deepEqual([shutDoor.kinds.animsets, shutDoor.failed], ["closed", "false"]);
  assert.ok(shutDoor.log.includes("animsets: service door not open (HTTP 404); left to another signer 60 s ago"));
  // but the marker's second starts the twelve hours, or a kind nobody signs any more would stay quiet for ever
  assert.equal((await at(NOW + CLOSED_MAX_AGE, { door: shut })).kinds.animsets, "closed");
  const overdue = await at(NOW + CLOSED_MAX_AGE + 1, { door: shut });
  assert.deepEqual([overdue.kinds.animsets, overdue.kinds.packs, overdue.failed], ["overdue", "closed", "true"]);
  assert.equal((await at(NOW + 120)).legs.animsets.signed.outcome, "signed");
  assert.deepEqual(filesAt(remote), [documentPath("animsets", "index"), documentPath("animsets", "withdrawn"), statePath("animsets")]);
});

test("a kind listed again: a marker that is still there is kept, one that was removed is written anew", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  await at(NOW + 60, { elsewhere: "commands" });
  const marked = tip(remote);
  // off the list while the door is shut, so nothing signs it; then on the list again
  await at(NOW + 120, { door: shut });
  assert.equal((await at(NOW + 180, { elsewhere: "commands" })).todo, "false");
  assert.equal(tip(remote), marked);
  // off the list and signed; then on the list again
  await at(NOW + 240);
  const second = await at(NOW + 300, { elsewhere: "commands" });
  assert.equal(second.legs.commands.signed.since, NOW + 300);
  assert.equal(show(remote, "elsewhere/commands.json"), markerOf("commands", NOW + 300));
  assert.equal(serialOf(remote, "commands"), NOW + 240);
});

test("a marker that cannot be read means sign, and is written again while the kind is listed", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  const file = (dir) => path.join(dir, "elsewhere", "commands.json");
  const bad = {
    "not JSON": (dir) => fs.writeFileSync(file(dir), "{"),
    empty: (dir) => fs.writeFileSync(file(dir), ""),
    "another kind's": (dir) => fs.writeFileSync(file(dir), markerOf("models", NOW)),
    "another schema's": (dir) => fs.writeFileSync(file(dir), markerOf("commands", NOW).replace("elsewhere/1", "elsewhere/2")),
    "no second": (dir) => fs.writeFileSync(file(dir), markerOf("commands", "soon")),
    "a directory": (dir) => {
      fs.mkdirSync(file(dir));
      fs.writeFileSync(path.join(file(dir), "x"), "");
    },
  };
  let now = NOW;
  for (const [name, write] of Object.entries(bad)) {
    const put = () =>
      push(t, remote, (dir) => {
        fs.rmSync(file(dir), { recursive: true, force: true });
        fs.mkdirSync(path.dirname(file(dir)), { recursive: true });
        write(dir);
      });
    put();
    const listed = await at((now += 60), { elsewhere: "commands" });
    assert.equal(listed.legs.commands.signed.since, now, name);
    assert.equal(show(remote, "elsewhere/commands.json"), markerOf("commands", now), name);
    put();
    const back = await at((now += 60));
    assert.equal(back.legs.commands.signed.outcome, "signed", `${name}: not skipped as unchanged`);
    assert.ok(!filesAt(remote).some((f) => f.startsWith("elsewhere/")), `${name}: and it is gone`);
  }
  // a symbolic link is refused there as anywhere on data: a write through it would land outside
  const outside = scratch(t, "outside");
  push(t, remote, (dir) => fs.symlinkSync(outside, path.join(dir, "elsewhere")));
  for (const elsewhere of ["commands", ""]) {
    const r = await at((now += 60), { elsewhere });
    assert.equal(r.legs.commands.exit, 1);
    assert.ok(r.legs.commands.log.some((l) => l.includes("(E_DATA_SYMLINK at elsewhere)")));
  }
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a kind marked after the work job looked is not published over the marker; another kind's marker changes nothing", async (t) => {
  const { remote, at } = await signedOnce(t, "commands", "models");
  const now = NOW + RESIGN_AFTER;
  const mark = (kind) => () =>
    push(t, remote, (dir) => {
      fs.mkdirSync(path.join(dir, "elsewhere"), { recursive: true });
      fs.writeFileSync(path.join(dir, markerPath(kind)), `${markerOf(kind, now)}\n`);
    });
  const before = held(remote, "commands");
  // before the kind is prepared: the preparing job does not take the marker for one that `work` saw
  const early = await at(now, { beforePrepare: mark("commands"), door: serving(now, "commands") });
  assert.ok(early.legs.commands.log.includes("commands: not published (E_DATA_MOVED); the last signed documents stay"));
  assert.equal(held(remote, "commands"), before);
  push(t, remote, (dir) => fs.rmSync(path.join(dir, "elsewhere"), { recursive: true }));
  // and after
  const r = await at(now, { beforePublish: mark("commands") });
  assert.ok(r.legs.commands.log.includes("commands: not published (E_DATA_MOVED); the last signed documents stay"));
  assert.equal(held(remote, "commands"), before);
  assert.ok(filesAt(remote).includes("elsewhere/commands.json"));
  // models was prepared against the same data, before that commit, and its own pair and marker have not moved
  assert.equal(r.legs.models.signed.outcome, "signed");
  assert.equal(serialOf(remote, "models"), now);
});

test("a run between which the list was set and cleared again never saw it, and a marker does not loosen the serial", async (t) => {
  const { remote, trust, at } = await signedOnce(t, "commands");
  const start = tip(remote);
  // unset, or empty as `vars` gives a variable that does not exist: nothing is marked, nothing is signed again
  for (const elsewhere of [undefined, ""]) assert.equal((await at(NOW + 60, { elsewhere })).legs.commands.signed.outcome, "unchanged");
  assert.equal(tip(remote), start);

  await at(NOW + 120, { elsewhere: "commands" });
  const marked = tip(remote);
  const r = await runWorkflow(t, { remote, trust, now: NOW, door: serving(NOW, "commands") });
  assert.ok(r.legs.commands.log.includes("commands: not signed (E_SERIAL_BACK); the last signed documents stay"));
  assert.equal(tip(remote), marked);
});

test("a key job that did something for a kind left to another signer is refused", (t) => {
  const { trust } = throwawayTrust();
  const dir = scratch(t);
  const o = { kind: "packs", workDir: path.join(dir, "prepared"), signedDir: path.join(dir, "signed"), dataDir: path.join(dir, "data"), trust, everHeld: false, now: NOW };
  leaveOrder(o.workDir, "packs", "elsewhere");
  fs.mkdirSync(o.signedDir);
  fs.mkdirSync(o.dataDir);
  for (const outcome of ["unchanged", "closed", "refused"]) {
    fs.writeFileSync(path.join(o.signedDir, "result.json"), JSON.stringify({ schema: "astra.content.signer-result/1", kind: "packs", outcome }));
    assert.throws(() => verifyAndInstall(o), refusal("E_PREPARED"), outcome);
    assert.deepEqual(snapshot(o.dataDir), {});
  }
});

const OTHER_RUN = "E_OTHER_RUN: from another run or attempt; start a new run of Sign instead of re-running this one";

test("re-running the failed jobs of a run that fetched a kind does not sign it once it is left to another signer", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  // run A: the kind is not listed, `work` fetches it, and its preparing job is lost
  const a = await at(NOW + 60, { lost: "commands" });
  assert.deepEqual([a.kinds.commands, a.legs.commands.exit], ["fetched", 1]);
  // run B: the kind is listed and marked, and the other signer starts
  await at(NOW + 120, { elsewhere: "commands" });
  const marked = tip(remote);
  const again = a.legs.commands.rerun(["prepare", "sign", "publish"], { run: { id: a.run.id, attempt: "2" }, now: NOW + 180 });
  assert.deepEqual([again.exit, again.failedAt, again.signed.outcome], [1, "prepare", "not-prepared"], "red, not green");
  assert.ok(again.log.includes(`commands: not signed (${OTHER_RUN}); the last signed documents stay`));
  assert.equal(JSON.parse(again.line).sig, undefined, "and no signature was made");
  assert.equal(tip(remote), marked);
});

test("re-running a publishing job does not sign a kind that was listed again under the marker its run saw", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  await at(NOW + 60, { elsewhere: "commands" });
  const marked = tip(remote);
  // run A: off the list, signed, and the push fails
  const hook = path.join(remote, "hooks", "pre-receive");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const a = await at(NOW + 120);
  assert.equal(a.legs.commands.failedAt, "publish");
  fs.rmSync(hook);
  // listed again: the marker is still there, so `data` looks to run A exactly as it did
  assert.equal((await at(NOW + 180, { elsewhere: "commands" })).todo, "false");
  const again = a.legs.commands.rerun(["publish"], { run: { id: a.run.id, attempt: "2" }, now: NOW + 240 });
  assert.deepEqual([again.exit, again.failedAt], [1, "verify"]);
  assert.ok(again.log.includes(`commands: not published (${OTHER_RUN}); the last signed documents stay`));
  assert.equal(tip(remote), marked);
});

test("the key job signs no order of another attempt or run, a re-run of all jobs signs nothing, and a new run signs", async (t) => {
  const { remote, at } = await signedOnce(t, "commands");
  const now = NOW + RESIGN_AFTER;
  const hook = path.join(remote, "hooks", "pre-receive");
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const a = await at(now);
  assert.equal(a.legs.commands.exit, 1);
  fs.rmSync(hook);
  for (const run of [{ id: a.run.id, attempt: "2" }, { id: `${a.run.id}0`, attempt: "1" }, null]) {
    const again = a.legs.commands.rerun(["sign"], { run, now: now + 60 });
    assert.deepEqual(JSON.parse(again.line), { schema: "astra.content.signer-result/1", kind: "commands", outcome: "refused", code: "E_OTHER_RUN" });
  }
  // all jobs again: `work` itself refuses, because GitHub might hand it the variable of the first attempt
  const before = tip(remote);
  await assert.rejects(at(now + 90, { run: { id: a.run.id, attempt: "2" } }), refusal("E_RERUN"));
  assert.equal(tip(remote), before);
  const fresh = await at(now + 120);
  assert.deepEqual([fresh.legs.commands.exit, fresh.legs.commands.signed.outcome], [0, "signed"]);
  assert.equal(serialOf(remote, "commands"), now + 120);
});

test("a job knows its run from GitHub's own variables; by hand there is none, and the two do not mix", () => {
  const run = { id: "17", attempt: "2" };
  assert.deepEqual(runOf({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2" }), run);
  assert.equal(runOf({}), null);
  for (const env of [{ GITHUB_ACTIONS: "true" }, { GITHUB_RUN_ID: "17" }, { GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "" }, { GITHUB_RUN_ID: "x", GITHUB_RUN_ATTEMPT: "1" }]) {
    assert.throws(() => runOf(env), refusal("E_RUN"));
  }
  assertRun(run, { ...run });
  assertRun(null, null);
  assertRun(undefined, null);
  for (const [left, mine] of [[null, run], [undefined, run], [run, null], [{ ...run, attempt: "1" }, run], [{ ...run, id: "18" }, run], [{ id: 17, attempt: 2 }, run]]) {
    assert.throws(() => assertRun(left, mine), refusal("E_OTHER_RUN"));
  }
});

test("a file with the name of the markers' directory: a listed kind is refused by name, the others are signed", async (t) => {
  const { remote, at } = await signedOnce(t, "commands", "models");
  push(t, remote, (dir) => {
    fs.writeFileSync(path.join(dir, "elsewhere"), "x");
    assert.equal(markerState(dir, "commands"), "absent", "no kind has a marker in a file");
  });
  const now = NOW + RESIGN_AFTER;
  const r = await at(now, { elsewhere: "commands" });
  assert.deepEqual([r.kinds.commands, r.todo, r.legs.commands.failedAt], ["elsewhere", "true", "verify"]);
  assert.ok(r.legs.commands.log.includes("commands: not published (E_MARKER_PLACE at elsewhere: a file on data has this directory's name; remove it); the last signed documents stay"));
  assert.equal(r.legs.models.signed.outcome, "signed");
  assert.equal(r.legs.models.exit, 0);
});

test("a directory of data whose last file went is committed as gone", (t) => {
  const remote = bare(t);
  push(t, remote, (dir) => {
    for (const d of ["elsewhere", "state"]) {
      fs.mkdirSync(path.join(dir, d));
      fs.writeFileSync(path.join(dir, d, "packs.json"), "{}\n");
    }
  });
  const dir = scratch(t, "clone");
  openData({ remote, dir });
  fs.rmSync(path.join(dir, "elsewhere"), { recursive: true });
  assert.equal(publishData({ dir, message: "gone" }).pushed, true);
  assert.deepEqual(filesAt(remote), ["state/packs.json"]);
});
