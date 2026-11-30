// Build (or refresh) the warm snapshot: toolchain + repo clone + node_modules
// + global agent skills, nothing else. The dev server starts per task, not
// here, and no secret ever enters a layer - snapshots must stay shareable
// (issue #11).
//
//   npm run morph:warm
//   npm run morph:warm -- --vcpus 4 --memory 8192 --disk 32768
//
// Each setup() layer is cached by a chain hash: re-running after a failure
// resumes from the last completed layer instead of rebuilding. Rebuilds are
// manual and create a new snapshot; morph:task always picks the latest ready
// one (metadata purpose=warm-dev). npm run morph:sweep deletes superseded warm
// snapshots and all purpose-less setup layers - so a swept account rebuilds
// from scratch, and sweeping mid-build eats the unfinished layers.

import { parseArgs } from "node:util";
import { PROJECT, REPO_PATH, REPO_URL, WARM_PURPOSE, createClient } from "./client.mjs";
import {
  LOCAL_SKILLS_DIR,
  SKILLS_METADATA_KEY,
  bakeGlobalSkills,
  collectSkillFiles,
  skillsDigest,
} from "./global-skills.mjs";

const { values: flags } = parseArgs({
  options: {
    vcpus: { type: "string", default: "2" },
    memory: { type: "string", default: "4096" },
    disk: { type: "string", default: "16384" },
    image: { type: "string", default: "morphvm-minimal" },
  },
});

const client = createClient();

console.log(`Creating base snapshot from ${flags.image} (${flags.vcpus} vCPU, ${flags.memory} MB, ${flags.disk} MB disk)...`);
const base = await client.snapshots.create({
  imageId: flags.image,
  vcpus: Number(flags.vcpus),
  memory: Number(flags.memory),
  diskSize: Number(flags.disk),
});

function commandBlock(lines) {
  return ["set -euo pipefail", ...lines].join("\n");
}

console.log("Layer 1/4: node LTS, git, tmux, opencode (slowest layer)...");
const provisioned = await base.setup(
  commandBlock([
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update",
    "apt-get install -y --no-install-recommends git curl ca-certificates tmux",
    "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
    "apt-get install -y nodejs",
    "node --version && npm --version",
    // gh so agents can read/manage PRs and issues; it auths via the GH_TOKEN
    // env var injected per run - no login, no credential in this layer.
    "mkdir -p -m 755 /etc/apt/keyrings",
    "curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg",
    "chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg",
    'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list',
    "apt-get update",
    "apt-get install -y gh",
    "gh --version",
    "npm install -g opencode-ai",
    "opencode --version",
  ]),
);
console.log(`  -> ${provisioned.id}`);

console.log("Layer 2/4: clone repo (public, no credentials)...");
const cloned = await provisioned.setup(
  commandBlock([`rm -rf ${REPO_PATH}`, `git clone ${REPO_URL} ${REPO_PATH}`]),
);
console.log(`  -> ${cloned.id}`);

console.log("Layer 3/4: npm install...");
// Discard any lockfile churn from the box's npm so the snapshot bakes a
// clean working tree - a dirty tree breaks catch-up's branch switch.
const installed = await cloned.setup(
  commandBlock([`cd ${REPO_PATH}`, "npm install", "git checkout -- package-lock.json"]),
);
console.log(`  -> ${installed.id}`);

// Last, so a skill edit rebuilds only this layer.
const skills = collectSkillFiles();
let warm = installed;
if (skills.length) {
  console.log(`Layer 4/4: global skills (${skills.length} files from ${LOCAL_SKILLS_DIR})...`);
  warm = await bakeGlobalSkills(client, installed, skills);
  console.log(`  -> ${warm.id}`);
} else {
  console.log(`Layer 4/4: skipped, no global skills in ${LOCAL_SKILLS_DIR}.`);
}

// Merge, never replace: setup() keeps its chain hash in metadata, and
// clobbering it would break layer-cache resume for the next rebuild.
await warm.setMetadata({
  ...warm.metadata,
  project: PROJECT,
  purpose: WARM_PURPOSE,
  [SKILLS_METADATA_KEY]: skills.length ? skillsDigest(skills) : "none",
});

console.log(`\nWarm snapshot ready: ${warm.id}`);
console.log(`morph:task will pick it up automatically (latest ready ${WARM_PURPOSE} for ${PROJECT}).`);
