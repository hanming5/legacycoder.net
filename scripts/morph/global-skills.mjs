// Global agent skills (~/.agents/skills on this machine) baked into the warm
// snapshot as its last layer (issue #18). opencode on the box loads them from
// /root/.agents/skills, beside the repo's own project skills.
//
// The layer is content-addressed like the SDK's setup() layers: its chain
// hash covers every file's path, mode and bytes, so morph:warm reuses it
// until a skill changes, and a change rebuilds only this layer. Files travel
// over SSH stdin rather than in a setup() command, because Linux caps a
// single command-line argument at 128 KiB.
//
// The warm snapshot carries no secrets (issue #11). Everything under the
// skills directory goes into it, so keep credentials out of global skills.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { Snapshot } from "morphcloud";
import { shellQuote } from "./client.mjs";

export const LOCAL_SKILLS_DIR = join(homedir(), ".agents", "skills");
export const REMOTE_SKILLS_DIR = "/root/.agents/skills";
// Snapshot metadata key holding the baked skills' digest ("none" if absent).
export const SKILLS_METADATA_KEY = "globalSkills";

const SKIPPED = new Set([".git", ".DS_Store", "node_modules"]);

/**
 * Every file under `dir`, sorted by POSIX path relative to it. Symlinks are
 * followed (skill installers often link skills in), broken ones skipped, each
 * real directory walked once. A missing `dir` yields no files.
 */
export function collectSkillFiles(dir = LOCAL_SKILLS_DIR) {
  if (!existsSync(dir)) return [];
  const files = [];
  const visited = new Set();
  const walk = (abs, rel) => {
    const real = realpathSync(abs);
    if (visited.has(real)) return;
    visited.add(real);
    for (const name of readdirSync(abs).sort()) {
      if (SKIPPED.has(name)) continue;
      const childAbs = join(abs, name);
      const childRel = rel ? posix.join(rel, name) : name;
      const stats = statSync(childAbs, { throwIfNoEntry: false }); // undefined: broken link
      if (stats?.isDirectory()) walk(childAbs, childRel);
      else if (stats?.isFile()) {
        files.push({ path: childRel, mode: stats.mode & 0o111 ? 0o755 : 0o644, data: readFileSync(childAbs) });
      }
    }
  };
  walk(dir, "");
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Stable digest of a skill set: same files, modes and bytes, same digest. */
export function skillsDigest(files) {
  const hash = createHash("sha256");
  for (const { path, mode, data } of files) {
    hash.update(`${path}\0${mode.toString(8)}\0${data.length}\0`);
    hash.update(data);
  }
  return hash.digest("hex");
}

/** Bash script, fed on stdin, that replaces `target` with exactly `files`. */
export function installScript(files, target = REMOTE_SKILLS_DIR) {
  const lines = ["set -euo pipefail", `rm -rf ${shellQuote(target)}`, `mkdir -p ${shellQuote(target)}`];
  for (const { path, mode, data } of files) {
    const dest = shellQuote(posix.join(target, path));
    const base64 = data.toString("base64").replace(/.{1,76}/g, "$&\n");
    lines.push(
      `mkdir -p ${shellQuote(posix.join(target, posix.dirname(path)))}`,
      `base64 -d > ${dest} <<'EOF_SKILL'\n${base64}EOF_SKILL`,
      `chmod ${mode.toString(8)} ${dest}`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Snapshot `parent` plus the skill files at REMOTE_SKILLS_DIR. Mirrors the
 * SDK's setup() cache: an existing snapshot with the same chain hash is
 * reused, otherwise a throwaway instance applies the layer and is stopped.
 */
export async function bakeGlobalSkills(client, parent, files) {
  const chainHash = Snapshot.computeChainHash(parent.digest || parent.id, `global-skills:${skillsDigest(files)}`);
  const [cached] = await client.snapshots.list({ digest: chainHash });
  if (cached) return cached;

  // The TTL only matters if this process dies before the finally block.
  const instance = await client.instances.start({ snapshotId: parent.id, ttlSeconds: 30 * 60, ttlAction: "stop" });
  try {
    await instance.waitUntilReady(300);
    const ssh = await instance.ssh();
    try {
      const result = await ssh.execCommand("bash -s", { stdin: installScript(files) });
      if (result.code !== 0) {
        throw new Error(`Installing global skills failed with exit code ${result.code}: ${result.stderr}`);
      }
    } finally {
      ssh.dispose();
    }
    return await instance.snapshot({ digest: chainHash });
  } finally {
    await instance.stop();
  }
}
