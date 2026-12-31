#!/usr/bin/env node
import { spawnSync } from 'node:child_process'

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(result.stderr || `${command} ${args.join(' ')} failed`)
  }
  return result.stdout.trimEnd()
}

async function github(path, method = 'GET', body) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  if (response.status === 404 && method === 'GET') return null
  if (!response.ok) throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${text}`)
  return text ? JSON.parse(text) : null
}

async function getReference(tag) {
  return github(`/git/ref/tags/${encodeURIComponent(tag)}`)
}

async function resolveCommit(reference) {
  if (reference.object.type === 'commit') return reference.object.sha
  if (reference.object.type !== 'tag') throw new Error(`Unexpected object type for tag ${reference.ref}: ${reference.object.type}`)
  const tagObject = await github(`/git/tags/${reference.object.sha}`)
  if (tagObject.object.type !== 'commit') throw new Error(`Tag ${reference.ref} does not point to a commit`)
  return tagObject.object.sha
}

function parseAnnotatedTag(tag, sha) {
  const raw = run('git', ['cat-file', '-p', sha])
  const separator = raw.indexOf('\n\n')
  if (separator < 0) throw new Error(`Malformed annotated tag: ${tag}`)

  const headers = raw.slice(0, separator).split('\n')
  const object = headers.find((line) => line.startsWith('object '))?.slice(7)
  const type = headers.find((line) => line.startsWith('type '))?.slice(5)
  const tagName = headers.find((line) => line.startsWith('tag '))?.slice(4)
  const tagger = headers.find((line) => line.startsWith('tagger '))?.slice(7)
  const match = /^(.*) <([^>]+)> (\d+) [+-]\d{4}$/.exec(tagger ?? '')
  if (!object || type !== 'commit' || tagName !== tag || !match) {
    throw new Error(`Malformed annotated tag metadata: ${tag}`)
  }

  return {
    tag,
    message: raw.slice(separator + 2),
    object,
    type,
    tagger: {
      name: match[1],
      email: match[2],
      date: new Date(Number(match[3]) * 1000).toISOString(),
    },
  }
}

async function createReference(tag, sha) {
  const existing = await getReference(tag)
  if (existing) {
    const target = await resolveCommit(existing)
    const expected = run('git', ['rev-parse', `${tag}^{commit}`])
    if (target !== expected) throw new Error(`Tag ${tag} already points to ${target}, expected ${expected}`)
    console.log(`Tag ${tag} already exists, skipping.`)
    return
  }

  const type = run('git', ['cat-file', '-t', sha])
  let refSha = sha
  if (type === 'tag') {
    const tagObject = await github('/git/tags', 'POST', parseAnnotatedTag(tag, sha))
    refSha = tagObject.sha
  } else if (type !== 'commit') {
    throw new Error(`Unexpected object type for tag ${tag}: ${type}`)
  }

  try {
    await github('/git/refs', 'POST', { ref: `refs/tags/${tag}`, sha: refSha })
  } catch (error) {
    // Another release retry may have created this ref between the GET and POST.
    const raced = await getReference(tag)
    if (!raced || (await resolveCommit(raced)) !== run('git', ['rev-parse', `${tag}^{commit}`])) throw error
  }
  console.log(`Created tag ${tag} through the GitHub API.`)
}

async function main() {
  const previous = new Set(run('git', ['tag', '--list']).split('\n').filter(Boolean))
  run('pnpm', ['exec', 'changeset', 'git-tag'])
  const created = run('git', ['tag', '--list']).split('\n').filter((tag) => tag && !previous.has(tag))
  for (const tag of created) {
    const sha = run('git', ['rev-parse', tag])
    await createReference(tag, sha)
  }
  if (created.length === 0) console.log('No new release tags to create.')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main()
}
