// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Minice — https://minice.ai
//
// Kinds that another signer signs with the same keys, and that this
// repository therefore leaves alone (README, "Leaving a kind to another
// signer").
//
// The repository variable CONTENT_KINDS_SIGNED_ELSEWHERE lists them. The
// `work` job reads it, once per run, and hands every later job its decision as
// the kind's status `elsewhere`, so that one run cannot see two values.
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

/** What `data` holds in the marker's place. @returns {"absent"|"unreadable"|"readable"} */
export function markerState(dataDir, kind) {
  const file = path.join(dataDir, markerPath(kind));
  try {
    if (!fs.lstatSync(file).isFile()) return "unreadable";
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return "absent";
    throw e;
  }
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    return m?.schema === ELSEWHERE_SCHEMA && m.kind === kind && Number.isSafeInteger(m.since) ? "readable" : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Remove whatever is in the marker's place. The caller has refused symbolic links (lib/state.mjs). */
export const removeMarker = (dataDir, kind) => fs.rmSync(path.join(dataDir, markerPath(kind)), { recursive: true, force: true });

/** Write the kind's marker, over whatever is in its place. The caller has refused symbolic links. */
export function writeMarker(dataDir, kind, now) {
  removeMarker(dataDir, kind);
  const file = path.join(dataDir, markerPath(kind));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, { schema: ELSEWHERE_SCHEMA, kind, since: now });
}
