// Shared launch sequence for commands that put a working instance on its
// feet (task.mjs, cmux.mjs): resolve the warm snapshot, start a TTL'd
// instance, catch the clone up to origin/main on a sandbox branch, inject
// per-run secrets, and start the dev server. Secrets touch only the
// instance's ephemeral disk - never a snapshot layer (ADR-0006).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEV_PORT,
  DEV_SESSION,
  DONE_SIGNAL,
  PROJECT,
  REPO_PATH,
  ageInDays,
  execStep,
  latestWarmSnapshot,
  shellQuote,
} from "./client.mjs";
import { SKILLS_METADATA_KEY, collectSkillFiles, skillsDigest } from "./global-skills.mjs";

export function requireGitToken() {
  const token = process.env.MORPH_GIT_TOKEN;
  if (!token) {
    console.error("MORPH_GIT_TOKEN is not set (fine-grained PAT for this repo). Add it to ~/.zshenv.");
    process.exit(1);
  }
  return token;
}

export function readOpencodeAuth() {
  const dir = join(homedir(), ".local", "share", "opencode");
  let auth;
  try {
    auth = readFileSync(join(dir, "auth.json"), "utf8");
  } catch {
    console.error(`No opencode credentials at ${join(dir, "auth.json")} - run \`opencode auth login\` first.`);
    process.exit(1);
  }
  // account.json carries the account/model entitlements; without it the box
  // may pick a model the credentials can't actually use ("Unknown model").
  let account;
  try {
    account = readFileSync(join(dir, "account.json"), "utf8");
  } catch {
    account = undefined;
  }
  return { auth, account };
}

/** Sanitize a user-picked name into a slug usable as branch suffix and metadata. */
export function taskSlug(text) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug || slug === "main") {
    console.error(`"${text}" does not reduce to a usable name.`);
    process.exit(1);
  }
  return slug;
}

/** The generated prompt for --issue N: the box has gh, so the agent self-serves. */
export function issuePrompt(issueNumber) {
  return (
    `Work on GitHub issue #${issueNumber} in this repository. ` +
    `Start with \`gh issue view ${issueNumber} --comments\` to read the issue and its discussion, ` +
    `then implement what it asks, respecting any acceptance criteria it lists. ` +
    `When you are done, add a short comment to the issue summarizing what you changed.`
  );
}

/**
 * Finishing instructions appended to every task prompt. The agent - not a
 * script - commits, pushes, and opens the draft PR, working like a normal
 * developer; touching DONE_SIGNAL is its last action and is what marks the
 * box reapable, so it must come after the push (issue #16).
 */
export function finishInstructions({ branch, instanceId, issue }) {
  return (
    `\n\nWhen the task is complete, finish like a developer would, logging each step:\n` +
    `1. Commit all your work (run \`git status\` to verify nothing is left uncommitted).\n` +
    `2. Push the branch: \`git push -u origin ${branch}\`.\n` +
    `3. Open a draft PR against main with \`gh pr create --draft\`. Mention instance ` +
    `\`${instanceId}\` in the body${issue ? ` and include "Refs #${issue}"` : ""}.\n` +
    `4. Only after the push and PR succeeded, run \`touch ${DONE_SIGNAL}\` - this marks the ` +
    `box as done and safe to clean up. If you could not push, do NOT touch that file.`
  );
}

export async function resolveSnapshot(client, snapshotId) {
  const snapshot = snapshotId ? await client.snapshots.get({ snapshotId }) : await latestWarmSnapshot(client);
  if (!snapshot) {
    console.error('No warm snapshot found - run "npm run morph:warm" first.');
    process.exit(1);
  }
  const age = ageInDays(snapshot.created);
  console.log(
    `Warm snapshot: ${snapshot.id}${age !== undefined ? ` (${age} days old${age > 30 ? " - consider npm run morph:warm" : ""})` : ""}`,
  );
  const skills = collectSkillFiles();
  const localSkills = skills.length ? skillsDigest(skills) : "none";
  if ((snapshot.metadata?.[SKILLS_METADATA_KEY] ?? "none") !== localSkills) {
    console.log("Global skills changed since this snapshot was built - npm run morph:warm bakes them in.");
  }
  return snapshot;
}

export async function startInstance(client, { snapshot, role, slug, ttlMinutes }) {
  console.log("Starting instance...");
  const instance = await client.instances.start({
    snapshotId: snapshot.id,
    metadata: { project: PROJECT, role, task: slug, name: slug },
    ttlSeconds: ttlMinutes * 60,
    ttlAction: "pause",
  });
  await instance.waitUntilReady();
  console.log(`Instance ${instance.id} ready (TTL ${ttlMinutes} min, then pause).`);
  return instance;
}

export async function catchUp(instance, branch) {
  await execStep(
    instance,
    "catch-up",
    [
      `cd ${REPO_PATH}`,
      "git fetch origin main",
      // The warm snapshot may carry npm-install churn in its working tree
      // (the box's npm major differs from the lockfile author's); a dirty
      // tree makes the branch switch abort. Nothing on the box is precious
      // before the agent starts, so reset unconditionally.
      "git reset --hard",
      `git checkout -B ${shellQuote(branch)} origin/main`,
      "npm install",
      // Same churn again, post-install; discard so it can't reach a commit.
      "git checkout -- package-lock.json",
    ].join(" && "),
  );
}

/**
 * Write per-run secrets and any extra files, 0600/0700, root-only. The PAT
 * doubles as GITHUB_TOKEN (git credential helper, curl) and GH_TOKEN (gh).
 * Git identity and the credential helper are configured here so both the
 * scripted runner and interactive sessions can push.
 */
export async function injectSecrets(instance, { gitToken, opencodeAuth, extraFiles = {} }) {
  const lines = [
    "umask 077",
    `printf 'export GITHUB_TOKEN=%s\\nexport GH_TOKEN=%s\\n' ${shellQuote(gitToken)} ${shellQuote(gitToken)} > /root/.task-env`,
    "mkdir -p /root/.local/share/opencode",
    `cat > /root/.local/share/opencode/auth.json <<'EOF_AUTH'\n${opencodeAuth.auth}\nEOF_AUTH`,
    ...(opencodeAuth.account
      ? [`cat > /root/.local/share/opencode/account.json <<'EOF_ACCOUNT'\n${opencodeAuth.account}\nEOF_ACCOUNT`]
      : []),
    `cd ${REPO_PATH}`,
    'git config user.name "opencode agent"',
    `git config user.email "agent@${PROJECT}"`,
    `git config credential.helper '!f() { echo "username=x-access-token"; echo "password=\${GITHUB_TOKEN}"; }; f'`,
  ];
  Object.entries(extraFiles).forEach(([path, { content, executable }], index) => {
    lines.push(`cat > ${path} <<'EOF_FILE_${index}'\n${content}\nEOF_FILE_${index}`);
    if (executable) lines.push(`chmod 700 ${path}`);
  });
  await execStep(instance, "inject-secrets", lines.join("\n"));
}

export async function startDevServer(instance) {
  await execStep(
    instance,
    "start-dev-server",
    `tmux new-session -d -s ${DEV_SESSION} ${shellQuote(`cd ${REPO_PATH} && npm run dev -- --host`)}`,
  );
  return await instance.exposeHttpService("dev", DEV_PORT);
}
