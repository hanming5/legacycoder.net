import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSkillFiles, installScript, skillsDigest } from '../scripts/morph/global-skills.mjs'

const root = mkdtempSync(join(tmpdir(), 'global-skills-'))
try {
  const skills = join(root, 'skills')
  mkdirSync(join(skills, 'alpha', 'scripts'), { recursive: true })
  writeFileSync(join(skills, 'alpha', 'SKILL.md'), "---\nname: alpha\n---\nIt's $HOME, `not` expanded.\nEOF_SKILL\n")
  writeFileSync(join(skills, 'alpha', 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n')
  chmodSync(join(skills, 'alpha', 'scripts', 'run.sh'), 0o755)
  writeFileSync(join(skills, 'alpha', 'empty.txt'), '')
  writeFileSync(join(skills, 'alpha', 'blob.bin'), Buffer.from([0, 255, 10, 13, 39, 92]))
  mkdirSync(join(skills, '.git'))
  writeFileSync(join(skills, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  // Installers link skills in from elsewhere; the link's content is copied.
  const elsewhere = join(root, 'elsewhere', 'beta')
  mkdirSync(elsewhere, { recursive: true })
  writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: beta\n---\n')
  symlinkSync(elsewhere, join(skills, 'beta'))
  // A link back up the tree must not loop.
  symlinkSync(skills, join(skills, 'alpha', 'loop'))
  // A dangling link is skipped, not fatal.
  symlinkSync(join(root, 'gone'), join(skills, 'alpha', 'dangling'))

  const files = collectSkillFiles(skills)
  assert.deepEqual(
    files.map((f) => [f.path, f.mode.toString(8)]),
    [
      ['alpha/SKILL.md', '644'],
      ['alpha/blob.bin', '644'],
      ['alpha/empty.txt', '644'],
      ['alpha/scripts/run.sh', '755'],
      ['beta/SKILL.md', '644'],
    ],
  )
  assert.deepEqual(collectSkillFiles(join(root, 'missing')), [])

  // The digest keys the snapshot layer cache: stable, and sensitive to bytes and modes.
  const digest = skillsDigest(files)
  assert.equal(skillsDigest(collectSkillFiles(skills)), digest)
  chmodSync(join(skills, 'alpha', 'scripts', 'run.sh'), 0o644)
  assert.notEqual(skillsDigest(collectSkillFiles(skills)), digest)
  chmodSync(join(skills, 'alpha', 'scripts', 'run.sh'), 0o755)
  writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: beta2\n---\n')
  assert.notEqual(skillsDigest(collectSkillFiles(skills)), digest)

  // The install script reproduces the tree exactly and replaces stale content.
  const target = join(root, 'target with space')
  mkdirSync(join(target, 'stale'), { recursive: true })
  writeFileSync(join(target, 'stale', 'SKILL.md'), 'old')
  execFileSync('bash', ['-s'], { input: installScript(files, target) })
  for (const { path, mode, data } of files) {
    assert.deepEqual(readFileSync(join(target, path)), data, path)
    assert.equal((statSync(join(target, path)).mode & 0o777).toString(8), mode.toString(8), path)
  }
  assert.throws(() => statSync(join(target, 'stale')))
  assert.equal(collectSkillFiles(target).length, files.length)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('global-skills: ok')
