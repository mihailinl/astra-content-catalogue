// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Minice — https://minice.ai
//
// Kinds that another signer signs with the same keys, and that this
// repository therefore leaves alone (README, "Leaving a kind to another
// signer").
//
// The repository variable CONTENT_KINDS_SIGNED_ELSEWHERE lists them. The
// `work` job reads it, once per run, and hands every later job its decision as
// the kind's status `elsewhere`, so that one run cannot see two values. The
// same job says whether a kind had a marker, and no later job accepts either
// from another run or attempt (lib/workdir.mjs, assertRun).
//
// elsewhere/<kind>.json on `data`, the marker, says that a run left the kind
// out:
//
//   { "schema": "astra.content.signer-elsewhere/1", "kind": K,
//     "since": the second the publishing job wrote it }
//
// It is there for the way back. Clients refuse a pair whose serial is older
// than one they have seen, and once another signer has signed the kind, the
// pair on `data` is such a pair. So while a marker exists the kind is never
// `unchanged` (lib/state.mjs): the first run that finds the kind off the list
// signs it, however fresh its last signature here is, and the commit that
// signs it removes the marker.
//
// Only a marker's being there counts for that: one that cannot be read still
// means "sign". Whether it can be read decides one thing, that a kind which is
// still listed has it written again.

import fs from "node:fs";
import path from "node:path";

import { KINDS, markerPath, Refused } from "./kinds.mjs";
import { writeJson } from "./workdir.mjs";

export const ELSEWHERE_VARIABLE = "CONTENT_KINDS_SIGNED_ELSEWHERE";
export const ELSEWHERE_SCHEMA = "astra.content.signer-elsewhere/1";

/**
 * The kinds a value of the variable names: kind names separated by commas
 * and/or white space. Unset or empty names none.
 * @returns {string[]}
 * @throws {Refused} for a name that is not a kind's, or is there twice: a
 *   misspelt kind would go on being signed here beside the other signer.
 */
export function parseElsewhere(value) {
  const listed = [];
  for (const name of (value ?? "").split(/[,\s]+/).filter(Boolean)) {
    if (!KINDS.includes(name)) throw new Refused("E_ELSEWHERE_UNKNOWN", `${ELSEWHERE_VARIABLE} names something that is not one of ${KINDS.join(", ")}`, name);
    if (listed.includes(name)) throw new Refused("E_ELSEWHERE_REPEATED", `${ELSEWHERE_VARIABLE} names a kind twice`, name);
    listed.push(name);
  }
  return listed;
}

/**
 * When the kind was left, by its marker: null when there is none, a Unix
 * second, or NaN when something is in its place that cannot be read as one.
 */
export function markedSince(dataDir, kind) {
  const file = path.join(dataDir, markerPath(kind));
  try {
    if (!fs.lstatSync(file).isFile()) return NaN;
  } catch (e) {
    // ENOTDIR: something that is not a directory has the directory's name, so no kind has a marker
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    return m?.schema === ELSEWHERE_SCHEMA && m.kind === kind && Number.isSafeInteger(m.since) ? m.since : NaN;
  } catch {
    return NaN;
  }
}

/** What `data` holds in the marker's place. @returns {"absent"|"unreadable"|"readable"} */
export function markerState(dataDir, kind) {
  const since = markedSince(dataDir, kind);
  return since === null ? "absent" : Number.isNaN(since) ? "unreadable" : "readable";
}

/** Remove whatever is in the marker's place. The caller has refused symbolic links (lib/state.mjs). */
export function removeMarker(dataDir, kind) {
  // Node 22's rmSync throws ENOTDIR, `force` or not, when a file has the name of the markers' directory
  if (markerState(dataDir, kind) !== "absent") fs.rmSync(path.join(dataDir, markerPath(kind)), { recursive: true, force: true });
}

/**
 * Write the kind's marker, over whatever is in its place. The caller has refused symbolic links.
 * @throws {Refused} when a file has the name of the directory the markers are in
 */
export function writeMarker(dataDir, kind, now) {
  const file = path.join(dataDir, markerPath(kind));
  const dir = path.dirname(file);
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
    throw new Refused("E_MARKER_PLACE", "a file on the data branch has the name of the markers' directory", path.relative(dataDir, dir), "a file on data has this directory's name; remove it");
  }
  removeMarker(dataDir, kind);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(file, { schema: ELSEWHERE_SCHEMA, kind, since: now });
}
