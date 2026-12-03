import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LOCAL_CATALOG_FILE, MAX_LOCAL_ARTIFACTS, isCatalogPath, rememberLocalArtifact, rememberSharedThread } from '../catalog.js'

const readCatalog = async (cwd) => JSON.parse(await readFile(path.join(cwd, '.grotta', LOCAL_CATALOG_FILE), 'utf8'))
async function workspace(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'ab-catalog-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

test('catalog serializes concurrent changes, deduplicates and keeps only recent per-workspace records', async (t) => {
  const cwd = await workspace(t)
  const other = await workspace(t)
  await Promise.all(Array.from({ length: MAX_LOCAL_ARTIFACTS + 8 }, (_, n) => rememberLocalArtifact(cwd, { path: `pages/${n}.html`, title: `Page ${n}` })))
  const first = await readCatalog(cwd)
  assert.equal(first.version, 1)
  assert.equal(first.artifacts.length, MAX_LOCAL_ARTIFACTS)
  assert.equal(new Set(first.artifacts.map((item) => item.path)).size, MAX_LOCAL_ARTIFACTS)
  const firstPath = first.artifacts.at(-1).path
  await rememberLocalArtifact(cwd, { path: firstPath, title: 'Custom title' })
  await rememberLocalArtifact(cwd, { path: firstPath, title: 'Unwanted default' }, { preserveTitle: true })
  const final = await readCatalog(cwd)
  assert.equal(final.artifacts[0].path, firstPath)
  assert.equal(final.artifacts[0].title, 'Custom title')
  assert.equal(final.artifacts.filter((item) => item.path === firstPath).length, 1)
  assert.equal(new Date(final.artifacts[0].updatedAt).toISOString(), final.artifacts[0].updatedAt)
  await rememberLocalArtifact(other, { path: 'unique', title: 'Folder', kind: 'folder' })
  assert.deepEqual((await readCatalog(other)).artifacts[0], { path: 'unique', title: 'Folder', kind: 'folder', updatedAt: (await readCatalog(other)).artifacts[0].updatedAt })
  assert.ok(!final.artifacts.some((item) => item.path === 'unique'))
})

test('catalog rejects unsafe and shared paths and repairs corrupt or oversized cache data', async (t) => {
  const cwd = await workspace(t)
  const invalid = ['.grotta/shared/copy.html', '.GROTTA/x.html', '../x.html', '/x.html', 'x/./a.html', 'x\\a.html', 'c:x.html', 'bad\0x.html']
  assert.ok(invalid.every((x) => !isCatalogPath(x)))
  await mkdir(path.join(cwd, '.grotta'))
  const cache = path.join(cwd, '.grotta', LOCAL_CATALOG_FILE)
  for (const bad of ['{invalid JSON', 'x'.repeat(513 * 1024)]) {
    await writeFile(cache, bad)
    await rememberLocalArtifact(cwd, { path: 'ok.html', title: '  Demo\0 title  ' })
    const { artifacts } = await readCatalog(cwd)
    assert.equal(artifacts.length, 1)
    assert.equal(artifacts[0].title, 'Demo  title')
  }
  for (const p of invalid) await rememberLocalArtifact(cwd, { path: p })
  assert.equal((await readCatalog(cwd)).artifacts.length, 1)
})

test('catalog keeps first linked chats and keeps shared links local to each workspace', async (t) => {
  const cwd = await workspace(t)
  const other = await workspace(t)
  const id = 'aABCDEFGHIJKLMNOP'
  await rememberLocalArtifact(cwd, { path: 'board.html' })
  await rememberLocalArtifact(cwd, { path: 'board.html' }, { sessionId: 'chat-original' })
  await rememberLocalArtifact(cwd, { path: 'board.html' }, { sessionId: 'chat-new' })
  await Promise.all([
    rememberSharedThread(cwd, id, { sessionId: 'chat-new', sourcePath: 'board.html' }),
    rememberLocalArtifact(cwd, { path: 'second.html' }, { sessionId: 'chat-2' }),
  ])
  await rememberSharedThread(cwd, id, { sessionId: 'chat-later' })
  await rememberSharedThread(other, id, { sessionId: 'chat-recipient' })
  await rememberSharedThread(cwd, 'aQRSTUVWXYZabcdef', { sessionId: 'chat-bogus\n' })
  const catalog = await readCatalog(cwd)
  assert.equal(catalog.artifacts.find((row) => row.path === 'board.html').sessionId, 'chat-original')
  assert.deepEqual(catalog.sharedThreads, { [id]: 'chat-original' })
  assert.deepEqual((await readCatalog(other)).sharedThreads, { [id]: 'chat-recipient' })
})

test('catalog refuses symlinked cache directories and files', async (t) => {
  const cwd = await workspace(t)
  const other = await workspace(t)
  const outside = path.join(other, LOCAL_CATALOG_FILE)
  await writeFile(outside, 'untouched')
  const cache = path.join(cwd, '.grotta')
  await symlink(other, cache)
  await assert.rejects(rememberLocalArtifact(cwd, { path: 'page.html' }), /unsafe/)
  await rm(cache)
  await mkdir(cache)
  await symlink(outside, path.join(cache, LOCAL_CATALOG_FILE))
  await assert.rejects(rememberLocalArtifact(cwd, { path: 'page.html' }), /unsafe/)
  assert.equal(await readFile(outside, 'utf8'), 'untouched')
})
