import { posix } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { commitEdit, editStatus, migrateLegacyMap, readMapWithConditional, type EditRequest } from '../../src/server/edit-service.ts'
import { defaultRepositoryCache } from '../../src/server/map-repository.ts'
import { serializeMap } from '../../src/server/map-queue.ts'
import { AtlasError } from '../../src/server/workspace-fs.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'
import { digest, canonicalJson } from '../../src/shared/fingerprint.ts'
import type { MapLayout } from '../../src/shared/map-types.ts'
import { compileApplyProposal } from '../../src/server/tools/proposal-compiler.ts'
import { captureNoteGap } from '../../src/shared/note-position.ts'
import { EditSession } from '../../src/client/edit-session.ts'
import type { HostAdapter } from '../../src/client/host-adapter.ts'
import { createNodeAtlasEnv } from '../../src/mcp/node-storage.ts'
import { AtlasToolEngine, AtlasToolError } from '../../src/server/tools/engine.ts'
import { registerTools, DshAtlasToolError } from '../../src/server/tools/index.ts'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

function execution(workspace = '/one', mode = 'workspace-write', signal = new AbortController().signal) {
  return {
    agent: { id: 'session-' + workspace, session: { header: { cwd: workspace }, mode } },
    signal,
    callId: 'call',
  }
}

function decodeFailure(error: unknown) {
  assert.ok(error instanceof DshAtlasToolError)
  assert.ok(error instanceof HarnessError)
  assert.equal(error.name, 'AtlasToolError')
  assert.ok(error.cause instanceof AtlasToolError)
  assert.equal(error.code, error.cause.code)
  assert.equal(error.message, error.cause.message)
  const body = JSON.parse(error.message)
  assert.equal(body.status, error.code)
  assert.equal(typeof body.message, 'string')
  assert.ok(body.message.length > 0)
  assert.deepEqual(body.diagnostics, error.cause.diagnostics)
  for (const key of ['draftDir', 'draftFile', 'notesDir', 'expectedFingerprint', 'affectedIds', 'removals', 'previewToken'] as const) {
    assert.deepEqual(body[key], error.cause[key])
  }
  return body
}

function harness() {
  const files = new Map<string, { text: string; version: string }>()
  const dirs = new Set<string>()
  let revision = 0
  const tools = new Map<string, any>()
  let failPath = ''
  const missing = () => Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })

  const recordAncestors = (fullPath: string) => {
    let cur = posix.dirname(fullPath)
    while (cur && cur !== '/' && cur !== '.') {
      dirs.add(cur)
      const parent = posix.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  const setFile = (fullPath: string, text: string, version?: string) => {
    recordAncestors(fullPath)
    const v = version ?? String(++revision)
    files.set(fullPath, { text, version: v })
    return v
  }
  const hasDir = (fullPath: string) => {
    const clean = posix.normalize(fullPath)
    if (dirs.has(clean)) return true
    const prefix = clean.endsWith('/') ? clean : `${clean}/`
    for (const k of files.keys()) if (k.startsWith(prefix)) return true
    return false
  }
  const listDirect = (dirFull: string) => {
    const clean = posix.normalize(dirFull)
    const prefix = clean.endsWith('/') ? clean : `${clean}/`
    const entries = new Map<string, 'file' | 'directory'>()
    for (const k of files.keys()) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash < 0) entries.set(rest, 'file')
      else entries.set(rest.slice(0, slash), 'directory')
    }
    for (const d of dirs) {
      if (!d.startsWith(prefix)) continue
      const rest = d.slice(prefix.length)
      const slash = rest.indexOf('/')
      const name = slash < 0 ? rest : rest.slice(0, slash)
      if (name && !entries.has(name)) entries.set(name, 'directory')
    }
    return [...entries.entries()].map(([name, type]) => ({ name, type }))
  }

  const ctx: any = {
    tools: { register: (d: any) => tools.set(d.name, d) },
    sandboxPolicy: { resolve: ({ session }: any) => ({ mode: session.mode ?? 'workspace-write', workspaceRoot: session.header.cwd }) },
    fs: {
      resolve: async (path: string, options: any) => ({
        targetKey: posix.normalize(path.startsWith('/') ? path : `${options.cwd}/${path}`),
      }),
      contains: (a: any, b: any) => b.targetKey === a.targetKey || b.targetKey.startsWith(a.targetKey + '/'),
      lstat: async (path: string, o: any) => {
        const full = posix.normalize(path.startsWith('/') ? path : `${o.cwd}/${path}`)
        if (files.has(full)) return { type: 'file' }
        if (hasDir(full)) return { type: 'directory' }
        return undefined
      },
      stat: async (t: any) => {
        if (files.has(t.targetKey)) return { type: 'file', version: files.get(t.targetKey)!.version }
        if (hasDir(t.targetKey)) return { type: 'directory', version: 'dir' }
        return undefined
      },
      readText: async (t: any) => {
        if (!files.has(t.targetKey)) throw missing()
        return files.get(t.targetKey)!.text
      },
      writeText: async (t: any, text: string, intent: any) => {
        if (t.targetKey.endsWith(failPath) && failPath) {
          failPath = ''
          throw new Error('模拟正式笔记写入失败')
        }
        const old = files.get(t.targetKey)
        if (intent.kind === 'createIfAbsent' ? !!old : old?.version !== intent.version) throw new Error('guard conflict')
        const version = setFile(t.targetKey, text)
        return { version }
      },
      deleteFile: async (t: any, g: any) => {
        assert.equal(files.get(t.targetKey)?.version, g.version)
        files.delete(t.targetKey)
      },
    },
    workspaceFiles: {
      stat: async (s: any, p: string) => {
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        return { version: f.version }
      },
      readBytes: async (s: any, p: string, o: any) => {
        const f = files.get(posix.normalize(`${s.workspaceRoot}/${p}`))
        if (!f) throw missing()
        const all = new TextEncoder().encode(f.text)
        return {
          data: all.slice(o.range.offset, o.range.offset + o.range.length),
          version: f.version,
          eof: o.range.offset + o.range.length >= all.length,
        }
      },
      list: async (s: any, relPath = 'dsh-knowledge-maps') => ({
        entries: listDirect(`${s.workspaceRoot}/${relPath}`),
        truncated: false,
      }),
    },
  }
  registerTools(ctx)
  const run = async (name: string, args: object, exec: ReturnType<typeof execution>) => {
    try {
      return await tools.get(name).execute(args, exec)
    } catch (e) {
      if (e instanceof DshAtlasToolError) return decodeFailure(e)
      throw e
    }
  }
  const call = (name: string, args: object, workspace?: string, mode?: string) =>
    run(name, args, execution(workspace, mode))
  return {
    ctx,
    files,
    dirs,
    setFile,
    tools,
    run,
    call,
    fail: (path: string) => {
      failPath = path
    },
  }
}

const sampleDsl = [
  '# 系统架构',
  '',
  '## view root | 架构',
  '- api [layers, blue] 接口 | 请求入口',
].join('\n')

async function prepareDeletion(h: ReturnType<typeof harness>) {
  const created = await h.call('atlas_create', { dsl: sampleDsl + '\n- db [book] 数据库 | 存储' })
  assert.equal(created.status, 'success')
  const request = { mapId: created.mapId, expectedFingerprint: created.fingerprint, operationId: 'delete-db' }
  const preview = await h.call('atlas_apply', { ...request, dsl: sampleDsl })
  assert.equal(preview.status, 'preview_required')
  assert.equal(preview.expectedFingerprint, created.fingerprint)
  assert.ok(preview.affectedIds.includes('db'))
  assert.ok(preview.removals.includes('节点 db'))
  assert.ok(preview.previewToken && preview.draftFile)
  return { ...request, dslFile: preview.draftFile, previewToken: preview.previewToken }
}

test('无 approval 服务可正常注册并完成两步删除；执行前中止原样透传，普通业务失败保留错误码', async () => {
  const h = harness()
  assert.equal('approval' in h.ctx, false)
  const stopped = new AbortController()
  stopped.abort(new Error('执行前取消'))
  await assert.rejects(
    h.run('atlas_create', { dsl: sampleDsl }, execution('/one', 'workspace-write', stopped.signal)),
    (err: unknown) => err === stopped.signal.reason,
  )
  assert.equal(h.files.size, 0)

  const request = await prepareDeletion(h)
  // 业务失败即使伴随 signal.aborted 也保留原结构化错误码，不误判为取消
  const concurrent = new AbortController()
  const origResolve = h.ctx.sandboxPolicy.resolve
  h.ctx.sandboxPolicy.resolve = (arg: any) => {
    const res = origResolve(arg)
    if (!concurrent.signal.aborted) {
      concurrent.abort()
      return { ...res, mode: 'read-only' }
    }
    return res
  }
  const failure = await h.run('atlas_apply', request, execution('/one', 'workspace-write', concurrent.signal))
  h.ctx.sandboxPolicy.resolve = origResolve
  assert.equal(failure.status, 'permission_denied')

  // 无 approval 服务（等价于宿主 never 策略不走插件内部审批）时，凭有效 previewToken 即可提交删除
  const deleted = await h.call('atlas_apply', request)
  assert.equal(deleted.status, 'success')
})

function abortOnJournal(h: ReturnType<typeof harness>, state: 'prepared' | 'committed') {
  const controller = new AbortController()
  const write = h.ctx.fs.writeText
  h.ctx.fs.writeText = async (target: { targetKey: string }, text: string, ...args: unknown[]) => {
    const result = await write(target, text, ...args)
    if (target.targetKey.endsWith('/.transactions/active.json') && JSON.parse(text).state === state) {
      controller.abort(new Error(`事务 ${state} 时取消`))
    }
    return result
  }
  return execution('/one', 'workspace-write', controller.signal)
}

test('verifyCreate 和 verifyApply 中止后仅在安全回滚时还原原因，清理失败保留恢复资料', async () => {
  const h = harness()
  const create = { operationId: 'cancel-create', dsl: sampleDsl }
  const exec = abortOnJournal(h, 'prepared')
  await assert.rejects(h.run('atlas_create', create, exec), (err: unknown) => err === exec.signal.reason)
  assert.ok([...h.files.keys()].some(path => path.endsWith('/cancel-create/failed.json')))
  assert.ok(![...h.files.keys()].some(path => /\/(map|active|result|reservation)\.json$/.test(path)))

  for (const failCleanup of [false, true]) {
    const apply = harness()
    const { mapId, fingerprint } = await apply.call('atlas_create', { dsl: sampleDsl })
    const root = `/one/dsh-knowledge-maps/${mapId}`
    const active = `${root}/.transactions/active.json`
    const before = apply.files.get(`${root}/map.json`)
    const exec = abortOnJournal(apply, 'prepared')
    if (failCleanup) {
      const remove = apply.ctx.fs.deleteFile
      apply.ctx.fs.deleteFile = async (target: { targetKey: string }, guard: unknown) => {
        if (target.targetKey === active) throw new Error('活动记录无法清除')
        return remove(target, guard)
      }
    }
    const pending = apply.run('atlas_apply', {
      mapId, expectedFingerprint: fingerprint, operationId: 'cancel-apply', dsl: sampleDsl.replace('系统架构', '新标题'),
    }, exec)
    if (failCleanup) {
      const failure = await pending
      assert.equal(failure.status, 'recovery_required')
      assert.match(failure.message, /活动记录无法清除/)
      assert.equal(JSON.parse(apply.files.get(active)!.text).state, 'prepared')
    } else {
      await assert.rejects(pending, (err: unknown) => err === exec.signal.reason)
      assert.equal(apply.files.has(active), false)
    }
    assert.ok(exec.signal.aborted)
    assert.deepEqual(apply.files.get(`${root}/map.json`), before)
    assert.equal(apply.files.has(`${root}/.transactions/cancel-apply/result.json`), false)
  }
})

test('标记已提交后取消仍完成回执，显式复用同一 operationId 只重放原结果', async () => {
  const h = harness()
  const request = { operationId: 'committed-create', dsl: sampleDsl }
  const exec = abortOnJournal(h, 'committed')
  const result = await h.run('atlas_create', request, exec)
  assert.ok(exec.signal.aborted)
  assert.equal(result.status, 'success')
  assert.equal(result.operationId, request.operationId)
  const tx = `/one/dsh-knowledge-maps/${result.mapId}/.transactions`
  assert.equal(h.files.has(`${tx}/active.json`), false)
  assert.deepEqual(JSON.parse(h.files.get(`${tx}/${request.operationId}/result.json`)!.text).result, result)
  const before = new Map(h.files)
  assert.deepEqual(await h.call('atlas_create', request), result)
  assert.deepEqual(h.files, before)
})

for (const status of ['workspace_changed', 'permission_denied']) {
  const changePolicy = ({ agent: { session } }: ReturnType<typeof execution>) => {
    if (status === 'workspace_changed') session.header.cwd = '/two'
    else session.mode = 'read-only'
  }
  const message = status === 'workspace_changed' ? '会话工作目录已变更，请刷新切换至当前工作目录' : '当前会话为只读'

  test(`工具排队、提交前或清理取锁前发生 ${status}，拦截行内草稿、删除和未完成创建清理`, async () => {
    const h = harness()
    const deletion = await prepareDeletion(h)
    h.fail('/map.json')
    const failed = await h.call('atlas_create', { operationId: 'incomplete', dsl: sampleDsl })
    assert.equal(failed.status, 'failed_rolled_back')
    const [{ mapId, operationId }] = (await h.call('atlas_list', {})).incompleteCreates
    const cleanup = { mapId, operationId }
    const before = new Map(h.files)
    const dirs = new Set(h.dirs)

    for (const [name, lockId, args] of [
      ['atlas_create', '__auto_create__', { dsl: sampleDsl }],
      ['atlas_apply', deletion.mapId, {
        mapId: deletion.mapId, expectedFingerprint: deletion.expectedFingerprint,
        dsl: sampleDsl.replace('系统架构', '新标题') + '\n- db [book] 数据库 | 存储',
      }],
      ['atlas_cleanup_create', mapId, cleanup],
    ] as const) {
      const exec = execution()
      const blocker = serializeMap(`/one\0${lockId}`, async () => {
        await setImmediate()
        changePolicy(exec)
      })
      const pending = h.run(name, args, exec)
      await blocker
      const failure = await pending
      assert.equal(failure.status, status, name)
      assert.equal(failure.message, message)
      assert.deepEqual(h.files, before)
      assert.deepEqual(h.dirs, dirs)
    }

    // 提交前（verifyApply 写入 active.json 之后）或清理取锁前发生目录/权限变化同样被拦截并安全回滚
    const applyExec = execution()
    const origWrite = h.ctx.fs.writeText
    h.ctx.fs.writeText = async (target: { targetKey: string }, text: string, ...rest: unknown[]) => {
      const res = await origWrite(target, text, ...rest)
      if (target.targetKey.endsWith('/.transactions/active.json')) changePolicy(applyExec)
      return res
    }
    const applyFailure = await h.run('atlas_apply', deletion, applyExec)
    h.ctx.fs.writeText = origWrite
    assert.equal(applyFailure.status, 'failed_rolled_back')
    assert.match(applyFailure.message, new RegExp(message))
    assert.deepEqual(h.files, before)

    const cleanupExec = execution()
    const origRead = h.ctx.fs.readText
    let flipped = false
    h.ctx.fs.readText = async (target: { targetKey: string }, ...rest: unknown[]) => {
      const res = await origRead(target, ...rest)
      if (!flipped && target.targetKey.endsWith(`/${operationId}/failed.json`)) {
        flipped = true
        changePolicy(cleanupExec)
      }
      return res
    }
    const cleanupFailure = await h.run('atlas_cleanup_create', cleanup, cleanupExec)
    h.ctx.fs.readText = origRead
    assert.equal(cleanupFailure.status, status)
    assert.equal(cleanupFailure.message, message)
    assert.deepEqual(h.files, before)
  })
}

test('删除令牌过期、失配或跨目录均不提交，刷新令牌后正常完成删除', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const h = harness()
  const request = await prepareDeletion(h)
  const before = new Map(h.files)

  // 跨目录调用旧令牌被拒绝
  const wrongWs = await h.call('atlas_apply', request, '/two')
  assert.notEqual(wrongWs.status, 'success')
  assert.deepEqual(h.files, before)

  // 超过 15 分钟有效期后拒绝旧令牌并签发新令牌
  now += 15 * 60 * 1000 + 1
  const expired = await h.call('atlas_apply', request)
  assert.equal(expired.status, 'preview_required')
  assert.ok(expired.previewToken && expired.previewToken !== request.previewToken)
  assert.equal(expired.expectedFingerprint, request.expectedFingerprint)
  assert.deepEqual(h.files, before)

  // 使用新令牌提交成功
  const retry = await h.call('atlas_apply', { ...request, previewToken: expired.previewToken })
  assert.equal(retry.status, 'success')
})

test('统一 7 工具契约：atlas_guide 按需读手册、dsl 自动建草稿、报错 draftFile 局部重试、notesDir、幂等与跨工作区隔离', async () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()].sort(), [
    'atlas_apply',
    'atlas_cleanup_create',
    'atlas_create',
    'atlas_guide',
    'atlas_list',
    'atlas_preview',
    'atlas_read',
  ])

  const guide = await h.call('atlas_guide', { topics: ['create', 'plots'] })
  assert.equal(guide.status, 'success')
  assert.deepEqual(guide.topics, ['create', 'plots'])
  assert.equal(guide.guides.length, 2)
  assert.match(guide.guides[0].content, /新建思维导图手册/)
  assert.match(guide.guides[1].content, /dsh-plot/)

  // 1. 故意传坏 DSL：自动落盘草稿并返回 draftFile，正式目录零写入
  const badCreate = await h.call('atlas_create', {
    operationId: 'create-retry',
    dsl: '# 坏草图\n## view root | 总览\n- api [layers] 接口 | 摘要\n### edges\n- api -> ghost\n',
  })
  assert.equal(badCreate.status, 'invalid_data')
  assert.ok(badCreate.draftDir?.startsWith('dsh-knowledge-maps/.drafts/'))
  assert.equal(badCreate.draftFile, `${badCreate.draftDir}/map.atlas.md`)
  assert.equal(badCreate.notesDir, `${badCreate.draftDir}/notes`)
  assert.equal((await h.call('atlas_list', {})).maps.length, 0)

  // 局部修正草稿文件后以同一 operationId 用 dslFile 重试成功
  h.setFile(`/one/${badCreate.draftFile}`, sampleDsl)
  const fixedCreate = await h.call('atlas_create', { operationId: 'create-retry', dslFile: badCreate.draftFile })
  assert.equal(fixedCreate.status, 'success', JSON.stringify(fixedCreate))

  // 2. 正常 dsl 创建、同请求幂等重放与跨工作区隔离
  const req = { operationId: 'create-a', dsl: sampleDsl }
  const a = await h.call('atlas_create', req)
  assert.equal(a.status, 'success', JSON.stringify(a))
  assert.ok(a.draftDir.startsWith('dsh-knowledge-maps/.drafts/'))
  assert.deepEqual(await h.call('atlas_create', req), a)
  const b = await h.call('atlas_create', req, '/two')
  assert.equal(b.status, 'success')

  // 3. atlas_read 返回紧凑 dsl 与 suggestedDraftDir，不写入草稿
  const read = await h.call('atlas_read', { mapId: a.mapId })
  assert.equal(read.status, 'success')
  assert.match(read.dsl, /# 系统架构/)
  assert.ok(read.suggestedDraftDir.startsWith('dsh-knowledge-maps/.drafts/'))

  // 4. 通过 notesDir 写入正文，验证仅改笔记不碰 map.json 版本（先首次写入设置 notePath，二次修改保持 map.json 版本）
  h.setFile(`/one/${a.notesDir}/api.md`, '## 接口约束\n原始笔记')
  const firstNote = await h.call('atlas_apply', {
    mapId: a.mapId,
    operationId: 'set-note-1',
    expectedFingerprint: read.fingerprint,
    notesDir: a.notesDir,
  })
  assert.equal(firstNote.status, 'success', JSON.stringify(firstNote))
  const mapPath = `/one/dsh-knowledge-maps/${a.mapId}/map.json`
  const mapBefore = h.files.get(mapPath)!.version

  h.setFile(`/one/${a.notesDir}/api.md`, '更新')
  const op = {
    mapId: a.mapId,
    operationId: 'modify-note',
    expectedFingerprint: firstNote.fingerprint,
    notesDir: a.notesDir,
  }
  const update = await h.call('atlas_apply', op)
  assert.equal(update.status, 'success', JSON.stringify(update))
  assert.equal(h.files.get(mapPath)!.version, mapBefore)
  assert.deepEqual(await h.call('atlas_apply', op), update)
  assert.equal((await h.call('atlas_read', { mapId: b.mapId }, '/two')).notes.api, '')

  // 5. 版本冲突、旧内联字段（content/notes/changes）拒绝、空 md 文件拒绝
  const conflict = await h.call('atlas_apply', { ...op, operationId: 'stale' })
  assert.equal(conflict.status, 'version_conflict')
  const legacyInline = await h.call('atlas_create', { operationId: 'bad', content: {}, notes: {} })
  assert.equal(legacyInline.status, 'invalid_data')

  h.setFile(`/one/${a.notesDir}/api.md`, '   \n')
  const emptyRejected = await h.call('atlas_apply', {
    mapId: a.mapId,
    operationId: 'empty-md',
    expectedFingerprint: update.fingerprint,
    notesDir: a.notesDir,
  })
  assert.equal(emptyRejected.status, 'invalid_data')
})

test('实际内容写入故障完整回退，活动锁清除，路径和未涉及文件保持', async () => {
  const h = harness()
  const a = await h.call('atlas_create', { operationId: 'new', dsl: sampleDsl })
  const read0 = await h.call('atlas_read', { mapId: a.mapId })
  h.setFile(`/one/${a.notesDir}/api.md`, 'old')
  const withNote = await h.call('atlas_apply', {
    mapId: a.mapId,
    operationId: 'init-note',
    expectedFingerprint: read0.fingerprint,
    notesDir: a.notesDir,
  })
  const before = await h.call('atlas_read', { mapId: a.mapId })
  h.setFile(`/one/${a.notesDir}/api.md`, 'new')
  h.fail('notes/api.md')
  const result = await h.call('atlas_apply', {
    mapId: a.mapId,
    operationId: 'failed',
    expectedFingerprint: before.fingerprint,
    dsl: sampleDsl.replace('# 系统架构', '# 不能留下半更新'),
    notesDir: a.notesDir,
  })
  assert.equal(result.status, 'failed_rolled_back', JSON.stringify(result))
  const after = await h.call('atlas_read', { mapId: a.mapId })
  assert.equal(after.title, '系统架构')
  assert.equal(after.notes.api, 'old')
  assert.equal([...h.files.keys()].some(p => p.endsWith('active.json')), false)
  assert.equal(withNote.status, 'success')
})

test('删除预览、宿主授权、只读零落盘、insertNote 锚点插入及默认静默旧格式升级', async () => {
  const h = harness()
  // 只读模式禁止创建且不落盘任何 .drafts 文件
  assert.equal((await h.call('atlas_create', { operationId: 'readonly-create', dsl: sampleDsl }, '/one', 'read-only')).status, 'permission_denied')
  assert.equal(h.files.size, 0)

  const a = await h.call('atlas_create', { operationId: 'new', dsl: sampleDsl })
  const read0 = await h.call('atlas_read', { mapId: a.mapId })
  h.setFile(`/one/${a.notesDir}/api.md`, 'old')
  const initNote = await h.call('atlas_apply', {
    mapId: a.mapId,
    operationId: 'set-old',
    expectedFingerprint: read0.fingerprint,
    notesDir: a.notesDir,
  })
  const before = await h.call('atlas_read', { mapId: a.mapId })

  // 1. 删除节点走 preview_required -> draftFile -> atlas_preview(dslFile) -> atlas_apply(dslFile, previewToken)
  const emptyDsl = '# 系统架构\n\n## view root | 架构\n'
  const noPreview = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'no-preview',
    dsl: emptyDsl,
  })
  assert.equal(noPreview.status, 'preview_required')
  assert.ok(noPreview.draftFile?.startsWith('dsh-knowledge-maps/.drafts/'))

  const preview = await h.call('atlas_preview', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    dslFile: noPreview.draftFile,
  })
  assert.equal(preview.status, 'preview')
  assert.ok(preview.removals.length > 0)

  const badToken = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'delete-bad-token',
    dslFile: noPreview.draftFile,
    previewToken: 'invalid-token',
  })
  assert.equal(badToken.status, 'preview_required')
  assert.equal(
    (
      await h.call(
        'atlas_apply',
        {
          mapId: a.mapId,
          expectedFingerprint: before.fingerprint,
          operationId: 'readonly',
          dslFile: noPreview.draftFile,
          previewToken: preview.previewToken,
        },
        '/one',
        'read-only',
      )
    ).status,
    'permission_denied',
  )

  // 2. removeNoteIds 需预览保护
  const rmNoPreview = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'rm-note-1',
    removeNoteIds: ['api'],
  })
  assert.equal(rmNoPreview.status, 'preview_required')

  // 3. insertNote 定点锚点插入（以及互斥校验）
  const gap = await captureNoteGap('old', a.mapId, 'api', 1)
  assert.ok(gap)
  const badMix = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'bad-mix',
    dsl: sampleDsl,
    insertNote: {
      nodeId: 'api',
      anchor: gap.anchor,
      kind: 'display_formula',
      markdown: '$$E=mc^2$$',
    },
  })
  assert.equal(badMix.status, 'invalid_data')

  const inserted = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'insert-formula',
    insertNote: {
      nodeId: 'api',
      anchor: gap.anchor,
      kind: 'display_formula',
      markdown: '$$E=mc^2$$',
    },
  })
  assert.equal(inserted.status, 'success', JSON.stringify(inserted))
  assert.match((await h.call('atlas_read', { mapId: a.mapId })).notes.api, /E=mc\^2/)

  // 4. 缺失资源拦截
  const latest = await h.call('atlas_read', { mapId: a.mapId })
  h.setFile(`/one/${a.notesDir}/api.md`, '![missing](../assets/no.png)')
  const invalid = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: latest.fingerprint,
    operationId: 'asset',
    notesDir: a.notesDir,
  })
  assert.notEqual(invalid.status, 'success')
  assert.match((await h.call('atlas_read', { mapId: a.mapId })).notes.api, /E=mc\^2/)

  // 5. 默认静默旧格式升级（v1 layout.json -> v2 且保留手动坐标）
  h.setFile(
    `/one/dsh-knowledge-maps/${a.mapId}/layout.json`,
    JSON.stringify({
      schemaVersion: 1,
      mapId: a.mapId,
      views: [{ viewId: 'root', nodes: [{ nodeId: 'api', x: 111, y: 222, width: 220, manual: true }], groups: [] }],
    }),
  )
  const legacyRead = await h.call('atlas_read', { mapId: a.mapId })
  const migrated = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: legacyRead.fingerprint,
    operationId: 'silent-migrate',
    dsl: sampleDsl,
  })
  assert.equal(migrated.status, 'success', JSON.stringify(migrated))
  const savedLayout = JSON.parse(h.files.get(`/one/dsh-knowledge-maps/${a.mapId}/layout.json`)!.text)
  assert.equal(savedLayout.schemaVersion, 2)
  assert.equal(savedLayout.views[0].nodes[0].x, 111)
  assert.equal(savedLayout.views[0].nodes[0].y, 222)
  assert.equal(initNote.status, 'success')
})

const layoutDsl = [
  '# 服务架构',
  '## view root | 总览',
  '### group services | 1. 服务 [blue]',
  '- api [layers] 接口 -> sub:detail | 接收请求',
  '- db [book] 数据库 | 持久化',
  '- cache [atom] 缓存 | 加速读取',
  '### edges',
  '- [flow] api -> db',
  '## view detail | 接口详情',
  '### group input | 1. 输入 [blue]',
  '- request [book] 请求 | 请求参数',
  '### group output | 2. 输出 [sage]',
  '- response [book] 响应 | 返回数据',
].join('\n')

async function layoutApplyHarness(pins: string[]) {
  const h = harness()
  const created = await h.call('atlas_create', { dsl: layoutDsl })
  assert.equal(created.status, 'success', JSON.stringify(created))
  const mapId: string = created.mapId
  const layoutPath = `/one/dsh-knowledge-maps/${mapId}/layout.json`
  const layout: MapLayout = {
    schemaVersion: 2, mapId,
    views: [
      {
        viewId: 'root', mode: 'grid',
        nodes: ['api', 'db', 'cache'].map((nodeId, i) => ({
          nodeId, x: -110 + 300 * i, y: 175, width: 240, manual: pins.includes(nodeId),
        })),
        groups: [{ groupId: 'services', x: -140, y: 100, width: 900, height: 260 }],
      },
      {
        viewId: 'detail', mode: 'grid',
        nodes: [
          { nodeId: 'request', x: 60, y: 120, width: 236, manual: false },
          { nodeId: 'response', x: 620, y: 120, width: 280, manual: true },
        ],
        groups: [
          { groupId: 'input', x: 25, y: 40, width: 320, height: 260 },
          { groupId: 'output', x: 580, y: 40, width: 340, height: 260 },
        ],
      },
    ],
  }
  h.setFile(layoutPath, JSON.stringify(layout))
  const scope = { workspaceRoot: '/one', sessionId: 'session-/one' } as Parameters<typeof commitEdit>[1]
  const snapshot = await readSnapshot(createHostFiles(h.ctx, scope, new AbortController().signal), mapId, false)
  const request = { mapId, expectedFingerprint: snapshot.fingerprint }
  const saved = () => h.files.get(layoutPath)!
  return { h, request, layout, snapshot, saved, notesDir: created.notesDir }
}

test('atlas_apply 新增节点省略无固定节点的视图，未受影响的历史 grid 布局完整保留', async () => {
  const { h, request, layout, saved } = await layoutApplyHarness([])
  const dsl = layoutDsl.replace('### edges', '- queue [book] 队列 | 异步处理\n### edges')
  const applied = await h.call('atlas_apply', { ...request, dsl })
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.deepEqual(JSON.parse(saved().text), { ...layout, views: [layout.views[1]] })
})

test('atlas_apply 删除预览与草稿确认的 previewRequestHash 一致，只保留存活的固定节点并清空组框', async () => {
  const { h, request, layout, snapshot, saved } = await layoutApplyHarness(['api', 'cache'])
  const dsl = layoutDsl.replace('- cache [atom] 缓存 | 加速读取\n', '')
  const before = saved()
  const preview = await h.call('atlas_apply', { ...request, dsl })
  assert.equal(preview.status, 'preview_required', JSON.stringify(preview))
  assert.ok(preview.removals.includes('节点 cache'))
  assert.deepEqual(saved(), before)
  const draft = h.files.get(`/one/${preview.draftFile}`)!
  const compile = (dslText: string) => compileApplyProposal({ snapshot, dslText, hasNotesDir: false })
  const inline = await compile(dsl)
  const confirmed = await compile(draft.text)
  assert.equal(confirmed.previewRequestHash, inline.previewRequestHash)
  const applied = await h.call('atlas_apply', {
    ...request, dslFile: preview.draftFile, previewToken: preview.previewToken,
  })
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.equal(saved().text, inline.files.get('layout.json'))
  assert.deepEqual(JSON.parse(saved().text), {
    ...layout,
    views: [
      { viewId: 'root', mode: 'vertical', nodes: [layout.views[0].nodes[0]], groups: [] },
      layout.views[1],
    ],
  })
})

for (const [change, edge, pinned] of [['端点', 'api -> cache', false], ['类型', 'api ..> db', true]] as const) {
  test(`atlas_apply 保持关系 ID，仅修改关系${change}时只失效使用该关系的视图`, async () => {
    const { h, request, layout, saved } = await layoutApplyHarness(pinned ? ['db'] : [])
    const dsl = layoutDsl.replace('[flow] api -> db', `[flow] ${edge}`)
    const applied = await h.call('atlas_apply', { ...request, dsl })
    assert.equal(applied.status, 'success', JSON.stringify(applied))
    const [root, detail] = layout.views
    const views = pinned
      ? [{ viewId: 'root', mode: 'vertical', nodes: [root.nodes[1]], groups: [] }, detail]
      : [detail]
    assert.deepEqual(JSON.parse(saved().text), { ...layout, views })
  })
}

test('atlas_apply 仅改正文时不写 layout.json，历史 grid 与自动位置均不变', async () => {
  const { h, request, notesDir, saved } = await layoutApplyHarness(['api'])
  const before = saved()
  h.setFile(`/one/${notesDir}/api.md`, '仅修改接口正文')
  const applied = await h.call('atlas_apply', { ...request, notesDir })
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.equal(applied.notesWrittenCount, 1)
  assert.deepEqual(saved(), before)
})

async function editHarness() {
  const h = harness()
  const created = await h.call('atlas_create', { operationId: 'edit-fixture', dsl: sampleDsl })
  assert.equal(created.status, 'success', JSON.stringify(created))
  h.setFile(`/one/${created.notesDir}/api.md`, '原始正文')
  const withNote = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'edit-fixture-note',
    notesDir: created.notesDir,
  })
  assert.equal(withNote.status, 'success', JSON.stringify(withNote))
  const scope = { workspaceRoot: '/one', sessionId: 'edit-session' } as Parameters<typeof commitEdit>[1]
  const policy = { mode: 'workspace-write', workspaceRoot: '/one' } as Parameters<typeof commitEdit>[3]
  const signal = new AbortController().signal
  const read = (allowMissing = false) => readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, allowMissing)
  const baseline = await read()
  const request = (operationId: string, edit: EditRequest['edit'], expectedFingerprint = baseline.fingerprint): EditRequest => ({
    op: 'commitEdit',
    mapId: created.mapId,
    expectedWorkspaceKey: scope.workspaceRoot,
    expectedFingerprint,
    operationId,
    edit,
  })
  const commit = (req: EditRequest) => commitEdit(h.ctx, scope, req, policy, signal)
  const status = async (req: EditRequest) =>
    editStatus(
      h.ctx,
      scope,
      {
        op: 'editStatus',
        mapId: req.mapId,
        expectedWorkspaceKey: req.expectedWorkspaceKey,
        operationId: req.operationId,
        requestDigest: await digest(canonicalJson(req)),
      },
      signal,
    )
  const unsupported = () => { throw new Error('编辑测试不应调用图库操作或监听') }
  const host: HostAdapter = {
    read: () => read(), commitEdit: commit,
    purge: unsupported, rename: unsupported, create: unsupported,
    saveLibrary: unsupported, list: unsupported, watch: unsupported,
  }
  return { ...h, scope, policy, read, baseline, request, commit, status, host }
}

test('手动详情和排版保存，回执查询只读，外部更新后拒绝重放', async () => {
  const h = await editHarness()
  const req = h.request('manual-details', { kind: 'details', nodeId: 'api', title: '新标题', summary: '新摘要', markdown: '新正文', images: [] })
  const saved = await h.commit(req)
  assert.equal(saved.snapshot.map.nodes[0].title, '新标题')
  assert.equal((await h.read()).notes.api, '新正文')
  const versions = [...h.files.entries()]
  assert.equal((await h.status(req)).state, 'committed')
  await assert.rejects(h.status({ ...req, edit: { ...req.edit, markdown: '不同请求' } } as EditRequest), { code: 'operation_conflict' })
  assert.deepEqual([...h.files.entries()], versions)
  const moved = await h.commit(
    h.request(
      'manual-position',
      {
        kind: 'layout',
        viewId: 'root',
        layout: {
          viewId: 'root',
          mode: 'vertical',
          nodes: [{ nodeId: 'api', x: 30, y: 40, width: 236, manual: true }],
          groups: [],
        },
      },
      saved.committedFingerprint,
    ),
  )
  assert.equal(moved.snapshot.layout?.schemaVersion, 2)
  assert.equal((await h.read()).layout?.views[0].nodes[0].x, 30)
  await assert.rejects(h.status(req), { code: 'version_conflict' })
})

test('正文写入失败回退已创建的图片，重试后图片可读且丢失资源只读降级', async () => {
  const h = await editHarness()
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV2QAAAAASUVORK5CYII='
  const bytes = Buffer.from(data, 'base64')
  const image = { schemaVersion: 1, kind: 'image', id: 'pixel', mimeType: 'image/png', encoding: 'base64', byteLength: bytes.length, sha256: await digest(bytes), data } as const
  const req = h.request('add-image', { kind: 'details', nodeId: 'api', title: '接口', summary: '请求入口', markdown: '![图](../assets/pixel.image.json)', images: [image] })
  h.fail('notes/api.md')
  await assert.rejects(h.commit(req), { code: 'failed_rolled_back' })
  assert.equal((await h.read()).notes.api, '原始正文')
  assert.equal([...h.files.keys()].some(path => path.endsWith('pixel.image.json')), false)
  const retried = h.request('retry-image', req.edit, (await h.read()).fingerprint)
  const saved = await h.commit(retried)
  assert.equal(saved.snapshot.resources['api:../assets/pixel.image.json'], 'data:image/png;base64,' + data)
  h.files.delete([...h.files.keys()].find(path => path.endsWith('pixel.image.json'))!)
  assert.equal((await h.read(true)).writable, false)
  await assert.rejects(h.read())
})

test('保存响应丢失后撤销，先查回执再写当前净差异', async () => {
  const h = await editHarness()
  const events: string[] = []
  let lost = true
  const host: HostAdapter = {
    ...h.host,
    commitEdit: async (req: EditRequest) => {
      events.push('write')
      const result = await h.commit(req)
      if (lost) {
        lost = false
        throw new Error('响应丢失')
      }
      return result
    },
    editStatus: async (req: Parameters<NonNullable<HostAdapter['editStatus']>>[0]) => {
      events.push('receipt')
      return editStatus(h.ctx, { workspaceRoot: '/one', sessionId: 'edit-session' } as Parameters<typeof editStatus>[1], req, new AbortController().signal)
    },
  }
  const session = new EditSession(host, h.baseline)
  try {
    session.input({ ...session.details('api'), markdown: '新正文' }, 'root')
    await session.save()
    assert.equal(session.status, 'failed')
    assert.equal((await h.read()).notes.api, '新正文')
    assert.ok(session.travel())
    assert.equal(session.working.notes.api, '原始正文')
    assert.equal(await session.flush(), true)
    assert.deepEqual(events, ['write', 'receipt', 'write'])
    assert.equal((await h.read()).notes.api, '原始正文')
  } finally {
    session.dispose()
  }
})

test('确定回退后保留编辑，复核恢复后的文件版本并重试保存', async () => {
  const h = await editHarness()
  const session = new EditSession(h.host, h.baseline)
  try {
    h.fail('notes/api.md')
    session.input({ ...session.details('api'), title: '新标题', markdown: '新正文' }, 'root')
    await session.save()
    assert.equal(session.status, 'failed')
    assert.equal((await h.read()).map.nodes[0].title, '接口')
    assert.equal(session.working.map.nodes[0].title, '新标题')
    assert.equal(await session.flush(), true)
    assert.equal((await h.read()).notes.api, '新正文')
  } finally {
    session.dispose()
  }
})

test('输入法组字期间不写入，输入结束后停顿触发自动保存', async () => {
  const h = await editHarness()
  let publish!: () => void
  const committed = new Promise<void>(resolve => {
    publish = resolve
  })
  const session = new EditSession(
    {
      ...h.host,
      commitEdit: async (req: EditRequest) => {
        const result = await h.commit(req)
        publish()
        return result
      },
    },
    h.baseline,
  )
  try {
    session.input({ ...session.details('api'), markdown: '组字中' }, 'root', true)
    await session.save()
    assert.equal((await h.read()).notes.api, '原始正文')
    session.input({ ...session.details('api'), markdown: '组字完成' }, 'root')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('800ms 批次未触发保存')), 4000)
      void committed.then(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    assert.equal((await h.read()).notes.api, '组字完成')
  } finally {
    session.dispose()
  }
})

test('认领后取消多文件保存，回退已写入的正文和结构', async () => {
  const h = await editHarness()
  const cancel = new AbortController()
  const write = h.ctx.fs.writeText
  h.ctx.fs.writeText = async (target: any, ...args: any[]) => {
    const outcome = await write(target, ...args)
    if (target.targetKey.endsWith('notes/api.md')) cancel.abort()
    return outcome
  }
  const req = h.request('cancel-edit', { kind: 'details', nodeId: 'api', title: '新标题', summary: '请求入口', markdown: '新正文', images: [] })
  await assert.rejects(commitEdit(h.ctx, h.scope, req, h.policy, cancel.signal), { code: 'failed_rolled_back' })
  const restored = await h.read()
  assert.equal(restored.map.nodes[0].title, '接口')
  assert.equal(restored.notes.api, '原始正文')
  assert.equal((await h.status(req)).state, 'absent')
})

test('DSH 包装环境和执行错误，MCP 引擎保留 AtlasToolError，作废创建不可复活', async () => {
  const h = harness()
  await assert.rejects(
    h.tools.get('atlas_list').execute({}, { ...execution(), agent: undefined }),
    (err: unknown) => decodeFailure(err).status === 'session_unavailable',
  )
  await assert.rejects(
    h.tools.get('atlas_read').execute({ mapId: 'missing-map' }, execution()),
    (err: unknown) => decodeFailure(err).status === 'FS_NOT_FOUND',
  )
  await assert.rejects(
    new AtlasToolEngine().execute('atlas_create', { dsl: sampleDsl }, createNodeAtlasEnv(process.cwd(), { readOnly: true })),
    (err: unknown) => err instanceof AtlasToolError && !(err instanceof HarnessError) && err.code === 'permission_denied',
  )
  assert.equal(typeof ToolExecutionPipeline, 'function')
  const hashId = await digest(new TextEncoder().encode(JSON.stringify({ operationId: 'op-retired' })))
  const mapId = 'map-' + hashId.slice(0, 32)
  h.setFile(
    '/one/dsh-knowledge-maps/library.json',
    JSON.stringify({ schemaVersion: 1, folders: [], mapFolders: {}, retiredCreateIds: [mapId] }),
  )
  const blocked = await h.call('atlas_create', { operationId: 'op-retired', dsl: sampleDsl })
  assert.equal(blocked.status, 'create_discarded')
})

test('016 US1 & US4: 45 节点单文件快速路径仅写盘 1 次、热缓存零全图 readBytes、拖拽在途 Undo 准确、50 次连续操作零目录堆积且多文件失败完整回退', async () => {
  const h = harness()
  const nodeLines = Array.from({ length: 45 }, (_, i) => `- n${i} [layers, blue] 节点${i} | 摘要${i}`).join('\n')
  const bigDsl = `# 大型架构图\n\n## view root | 总览\n${nodeLines}\n`
  const created = await h.call('atlas_create', { operationId: 'big-45', dsl: bigDsl })
  assert.equal(created.status, 'success', JSON.stringify(created))
  for (let i = 0; i < 45; i++) h.setFile(`/one/${created.notesDir}/n${i}.md`, `节点 ${i} 初始正文`)
  const seeded = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'big-45-notes',
    notesDir: created.notesDir,
  })
  assert.equal(seeded.status, 'success', JSON.stringify(seeded))

  let writeTextCalls = 0
  let readBytesCalls = 0
  const origWriteText = h.ctx.fs.writeText
  const origReadBytes = h.ctx.workspaceFiles.readBytes
  h.ctx.fs.writeText = async (...args: any[]) => {
    writeTextCalls++
    return origWriteText(...args)
  }
  h.ctx.workspaceFiles.readBytes = async (...args: any[]) => {
    readBytesCalls++
    return origReadBytes(...args)
  }

  const scope = { workspaceRoot: '/one', sessionId: 'fast-session' } as Parameters<typeof commitEdit>[1]
  const policy = { mode: 'workspace-write', workspaceRoot: '/one' } as Parameters<typeof commitEdit>[3]
  const signal = new AbortController().signal
  const baseSnap = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
  const makeLayout = (xOffset: number) => ({
    viewId: 'root',
    mode: 'vertical' as const,
    nodes: Array.from({ length: 45 }, (_, i) => ({
      nodeId: `n${i}`,
      x: i === 0 ? 100 + xOffset : 100 + i * 10,
      y: 80 + i * 20,
      width: 236,
      manual: i === 0,
    })),
    groups: [],
  })

  // 第一次保存会建立 VerifiedSnapshotEntry 缓存，第二次纯 layout.json 拖拽应走热缓存 + 单次 writeText
  const firstDrag = await commitEdit(h.ctx, scope, {
    op: 'commitEdit',
    mapId: created.mapId,
    expectedWorkspaceKey: '/one',
    expectedFingerprint: baseSnap.fingerprint,
    operationId: 'drag-1',
    omitResources: true,
    edit: { kind: 'layout', viewId: 'root', layout: makeLayout(10) },
  }, policy, signal)

  writeTextCalls = 0
  readBytesCalls = 0
  const dragReq: EditRequest = {
    op: 'commitEdit',
    mapId: created.mapId,
    expectedWorkspaceKey: '/one',
    expectedFingerprint: firstDrag.committedFingerprint,
    operationId: 'drag-2',
    omitResources: true,
    edit: { kind: 'layout', viewId: 'root', layout: makeLayout(25) },
  }
  const secondDrag = await commitEdit(h.ctx, scope, dragReq, policy, signal)
  assert.equal(writeTextCalls, 2, '纯 layout.json 拖拽应仅执行 2 次 writeText（1 次 active.json 互斥守卫 + 1 次 layout.json，零 result.json）')
  assert.equal(readBytesCalls, 0, '热缓存命中时不应执行任何 readBytes')

  // editStatus 命中进程内 MemoryReceiptEntry，且不同请求摘要抛 operation_conflict
  const { omitResources: _omit, ...canonicalDrag } = dragReq
  const dragDigest = await digest(canonicalJson(canonicalDrag))
  const statusRes = await editStatus(h.ctx, scope, {
    op: 'editStatus',
    mapId: created.mapId,
    expectedWorkspaceKey: '/one',
    operationId: 'drag-2',
    requestDigest: dragDigest,
    omitResources: true,
  }, signal)
  assert.equal(statusRes.state, 'committed')
  await assert.rejects(
    editStatus(h.ctx, scope, {
      op: 'editStatus',
      mapId: created.mapId,
      expectedWorkspaceKey: '/one',
      operationId: 'drag-2',
      requestDigest: 'f'.repeat(64),
      omitResources: true,
    }, signal),
    { code: 'operation_conflict' },
  )

  // 纯更新既有笔记也走单文件快速路径：仅 1 次 writeText、0 次 readBytes
  writeTextCalls = 0
  readBytesCalls = 0
  const noteEdit = await commitEdit(h.ctx, scope, {
    op: 'commitEdit',
    mapId: created.mapId,
    expectedWorkspaceKey: '/one',
    expectedFingerprint: secondDrag.committedFingerprint,
    operationId: 'note-fast-1',
    omitResources: true,
    edit: { kind: 'details', nodeId: 'n0', title: '节点0', summary: '摘要0', markdown: '快速更新正文', images: [] },
  }, policy, signal)
  assert.equal(writeTextCalls, 2, '纯更新既有 .md 应仅执行 2 次 writeText（1 次 active.json 互斥守卫 + 1 次目标笔记，零 result.json）')
  assert.equal(readBytesCalls, 0, '热缓存命中时纯正文更新不应执行 readBytes')

  // 连续 50 次拖拽与正文修改：.transactions/ 下不新增单文件操作目录
  const txFilesBefore = [...h.files.keys()].filter(k => k.includes(`/${created.mapId}/.transactions/`))
  let fp = noteEdit.committedFingerprint
  for (let i = 0; i < 50; i++) {
    const res = i % 2 === 0
      ? await commitEdit(h.ctx, scope, {
          op: 'commitEdit',
          mapId: created.mapId,
          expectedWorkspaceKey: '/one',
          expectedFingerprint: fp,
          operationId: `steady-drag-${i}`,
          omitResources: true,
          edit: { kind: 'layout', viewId: 'root', layout: makeLayout(30 + i) },
        }, policy, signal)
      : await commitEdit(h.ctx, scope, {
          op: 'commitEdit',
          mapId: created.mapId,
          expectedWorkspaceKey: '/one',
          expectedFingerprint: fp,
          operationId: `steady-note-${i}`,
          omitResources: true,
          edit: { kind: 'details', nodeId: 'n0', title: '节点0', summary: '摘要0', markdown: `第 ${i} 次正文`, images: [] },
        }, policy, signal)
    fp = res.committedFingerprint
  }
  const txFilesAfter = [...h.files.keys()].filter(k => k.includes(`/${created.mapId}/.transactions/`))
  assert.equal(txFilesAfter.length, txFilesBefore.length, '50 次单文件高频保存不得在 .transactions/ 堆积新目录或回执文件')

  // 拖拽后台保存尚未结束时立刻 Undo，最终磁盘位置必须与撤销后一致
  const latestSnap = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
  let releaseFirstSave!: () => void
  const firstSaveGate = new Promise<void>(resolve => { releaseFirstSave = resolve })
  let gateArmed = true
  const hostForUndo = {
    read: () => readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true }),
    commitEdit: async (req: EditRequest) => {
      if (gateArmed) {
        gateArmed = false
        await firstSaveGate
      }
      return commitEdit(h.ctx, scope, req, policy, signal)
    },
  } as unknown as HostAdapter
  const undoSession = new EditSession(hostForUndo, latestSnap)
  try {
    const origView = latestSnap.layout!.views[0]
    const origX = origView.nodes.find(n => n.nodeId === 'n0')!.x
    const movedView = structuredClone(origView)
    movedView.nodes.find(n => n.nodeId === 'n0')!.x = origX + 180
    undoSession.setLayout(movedView, origView, 'move')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(undoSession.status, 'saving')
    // 后台保存仍在途时立刻按 Undo
    const undone = undoSession.travel(false)
    assert.ok(undone)
    assert.equal(undoSession.working.layout!.views[0].nodes.find(n => n.nodeId === 'n0')!.x, origX)
    releaseFirstSave()
    assert.equal(await undoSession.flush(), true)
    const diskAfterUndo = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
    assert.equal(diskAfterUndo.layout!.views[0].nodes.find(n => n.nodeId === 'n0')!.x, origX)
  } finally {
    undoSession.dispose()
  }

  // 多文件变更（标题 + 正文 + 新增图片）写入中途失败仍严格走完整 Transactions 回退
  const preMulti = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
  const pixelData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV2QAAAAASUVORK5CYII='
  const pixelBytes = Buffer.from(pixelData, 'base64')
  const imgAsset = { schemaVersion: 1 as const, kind: 'image' as const, id: 'steady-img', mimeType: 'image/png' as const, encoding: 'base64' as const, byteLength: pixelBytes.length, sha256: await digest(pixelBytes), data: pixelData }
  h.fail('notes/n0.md')
  await assert.rejects(
    commitEdit(h.ctx, scope, {
      op: 'commitEdit',
      mapId: created.mapId,
      expectedWorkspaceKey: '/one',
      expectedFingerprint: preMulti.fingerprint,
      operationId: 'multi-fail-rollback',
      omitResources: true,
      edit: { kind: 'details', nodeId: 'n0', title: '不能残留的标题', summary: '摘要0', markdown: '![新图](../assets/steady-img.image.json)', images: [imgAsset] },
    }, policy, signal),
    { code: 'failed_rolled_back' },
  )
  const afterRollback = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
  assert.equal(afterRollback.map.nodes[0].title, '节点0')
  assert.equal([...h.files.keys()].some(p => p.endsWith('steady-img.image.json')), false)
})

test('016 US2: 暂时性失败/只读切回可写后重试保存真实成功；残余 pending 与冲突下 discardLatest 100% 恢复干净可继续保存', async () => {
  const h = await editHarness()
  // 1) 模拟 permission_denied 后恢复可写 -> save(true) 真实重发并成功
  let denyOnce = true
  const retryHost = {
    read: () => h.read(),
    commitEdit: async (req: EditRequest) => {
      if (denyOnce) {
        denyOnce = false
        throw Object.assign(new Error('当前会话为只读'), { code: 'permission_denied' })
      }
      return h.commit(req)
    },
  } as unknown as HostAdapter
  const s1 = new EditSession(retryHost, h.baseline)
  try {
    s1.input({ ...s1.details('api'), markdown: '只读后重试正文' }, 'root')
    await s1.save()
    assert.equal(s1.status, 'failed')
    assert.equal(s1.errorCode, 'permission_denied')
    await s1.save(true)
    assert.equal(s1.status, 'clean')
    assert.equal(s1.errorCode, '')
    assert.equal((await h.read()).notes.api, '只读后重试正文')
  } finally {
    s1.dispose()
  }

  // 2) 残余 pending + editStatus 抛非 version_conflict 错误（如 operation_conflict / 网络断连）-> discardLatest 仍必能恢复 clean 且后续保存成功
  const snap2 = await h.read()
  let failCommit = true
  const stuckHost = {
    read: () => h.read(),
    commitEdit: async (req: EditRequest) => {
      if (failCommit) {
        failCommit = false
        throw new Error('网络中断导致回执不明')
      }
      return h.commit(req)
    },
    editStatus: async () => {
      throw Object.assign(new Error('回执冲突'), { code: 'operation_conflict' })
    },
  } as unknown as HostAdapter
  const s2 = new EditSession(stuckHost, snap2)
  try {
    s2.input({ ...s2.details('api'), markdown: '卡住的草稿' }, 'root')
    await s2.save()
    assert.equal(s2.status, 'failed')
    assert.equal(s2.uncertain, true)
    const discarded = await s2.discardLatest()
    assert.equal(discarded, true)
    assert.equal(s2.status, 'clean')
    assert.equal(s2.errorCode, '')
    assert.equal(s2.uncertain, false)
    assert.equal(s2.working.notes.api, '只读后重试正文')

    // 放弃并重载后必须能够继续正常编辑与保存
    s2.input({ ...s2.details('api'), markdown: '逃生后正常保存' }, 'root')
    assert.equal(await s2.flush(), true)
    assert.equal(s2.status, 'clean')
    assert.equal((await h.read()).notes.api, '逃生后正常保存')
  } finally {
    s2.dispose()
  }
})

test('017 US2: atlas_create/preview/apply 返回非阻塞 P0/P1 warnings、合规图省略 warnings 且同 operationId 重放一致', async () => {
  const h = harness()

  // 1) 完全合规导图：不附带 warnings 或 warningsTruncated
  const cleanDsl = [
    '# 合规导图',
    '',
    '## view overview | 总览',
    '### group g1 | 1. 输入解析 [blue]',
    '- parse [book] 词法解析 | 将输入文本切分为标准词法单元并检查括号匹配边界。',
    '- check [check] 规则校验 | 校验字段枚举与引用完整性，异常时输出行号诊断。',
    '### edges',
    '- parse -> check',
  ].join('\n')
  const cleanRes = await h.call('atlas_create', { operationId: '017-clean-1', dsl: cleanDsl })
  assert.equal(cleanRes.status, 'success', JSON.stringify(cleanRes))
  assert.equal('warnings' in cleanRes, false)
  assert.equal('warningsTruncated' in cleanRes, false)

  // 无变更预览与提交也不附带 warnings
  const cleanRead = await h.call('atlas_read', { mapId: cleanRes.mapId })
  const noChangePreview = await h.call('atlas_preview', {
    mapId: cleanRes.mapId,
    expectedFingerprint: cleanRead.fingerprint,
    dsl: cleanDsl,
  })
  assert.equal(noChangePreview.noChange, true)
  assert.equal('warnings' in noChangePreview, false)

  // 2) 含 P0（缩进 dsh-plot + 坏公式）与 P1（浅子图 + 零连线卡片墙）的非阻塞创建与重放一致
  const draftNotes = 'dsh-knowledge-maps/.drafts/20261201-warn-test/notes'
  h.setFile(
    `/one/${draftNotes}/p1.md`,
    [
      '## 节点正文',
      '',
      '- 列表中的缩进图块：',
      '  ```dsh-plot',
      '  {"version":1,"id":"bad-indent","kind":"function","series":[{"expression":"x^2"}]}',
      '  ```',
    ].join('\n'),
  )
  const warnDsl = [
    '# 软告警测试导图',
    '',
    '## view overview | 总览',
    '### group g1 | 1. 核心模块 [blue]',
    '- p1 [layers] 坏公式 $\\frac{1}{$ 节点 -> sub:sub-shallow | 负责协调五项子步骤的调度入口。',
    '- n2 [book] 节点二 | 负责第二步骤的数据预处理与边界检查工作。',
    '- n3 [book] 节点三 | 负责第三步骤的状态校验与异常日志输出。',
    '- n4 [book] 节点四 | 负责第四步骤的持久化准备与版本比对。',
    '- n5 [book] 节点五 | 负责第五步骤的收尾确认与结果返回。',
    '',
    '## view sub-shallow | 浅子图',
    '- s1 [book] 孤立子卡 | 仅有一张卡的浅子图触发结构提示。',
  ].join('\n')

  const createReq = { operationId: '017-warn-create', dsl: warnDsl, notesDir: draftNotes }
  const created = await h.call('atlas_create', createReq)
  assert.equal(created.status, 'success', JSON.stringify(created))
  assert.ok(Array.isArray(created.warnings) && created.warnings.length >= 4)
  const plotWarn = created.warnings.find((w: any) => w.code === 'indented_dsh_plot' && w.scope === 'node:p1')
  assert.ok(plotWarn && plotWarn.severity === 'P0')
  assert.equal(plotWarn.location, 'notes/p1.md:4')
  const katexWarn = created.warnings.find((w: any) => w.code === 'invalid_katex_syntax' && w.scope === 'node:p1')
  assert.ok(katexWarn && katexWarn.severity === 'P0')
  assert.equal(katexWarn.location, 'node:p1.title')
  assert.match(katexWarn.message, /node:p1\.title/)
  assert.ok(created.warnings.some((w: any) => w.code === 'shallow_subgraph' && w.severity === 'P1' && w.scope === 'view:sub-shallow'))
  assert.ok(created.warnings.some((w: any) => w.code === 'zero_edge_or_spaghetti' && w.severity === 'P1' && w.scope === 'view:overview'))

  // 同 operationId 重放返回完全一致的 warnings
  const replayed = await h.call('atlas_create', createReq)
  assert.deepEqual(replayed, created)

  // 3) atlas_preview 与 atlas_apply（删除 + 扩充浅子图触发 previewToken 流程）同样返回增量 warnings 且重放一致
  const readWarn = await h.call('atlas_read', { mapId: created.mapId })
  const removeLeafDsl = [
    '# 软告警测试导图',
    '',
    '## view overview | 总览',
    '### group g1 | 1. 核心模块 [blue]',
    '- p1 [layers] 坏公式 $\\frac{1}{$ 节点 -> sub:sub-shallow | 负责协调五项子步骤的调度入口。',
    '- n2 [book] 节点二 | 负责第二步骤的数据预处理与边界检查工作。',
    '- n3 [book] 节点三 | 负责第三步骤的状态校验与异常日志输出。',
    '- n4 [book] 节点四 | 负责第四步骤的持久化准备与版本比对。',
    '',
    '## view sub-shallow | 浅子图',
    '- s1 [book] 孤立子卡 | 仅有一张卡的浅子图触发结构提示。',
    '- s2 [book] 补充子卡 | 仍只有两张卡的浅子图继续触发结构提示。',
  ].join('\n')
  const preview = await h.call('atlas_preview', {
    mapId: created.mapId,
    expectedFingerprint: readWarn.fingerprint,
    dsl: removeLeafDsl,
  })
  assert.equal(preview.status, 'preview')
  assert.ok(Array.isArray(preview.warnings))
  assert.ok(preview.warnings.some((w: any) => w.code === 'shallow_subgraph'))

  const applyReq = {
    mapId: created.mapId,
    expectedFingerprint: readWarn.fingerprint,
    operationId: '017-warn-apply',
    dsl: removeLeafDsl,
    previewToken: preview.previewToken,
  }
  const applied = await h.call('atlas_apply', applyReq)
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.deepEqual(applied.warnings, preview.warnings)
  assert.deepEqual(await h.call('atlas_apply', applyReq), applied)
})

test('017 US3: 两步建图豁免与第二步兜底、历史旧图局部微调不刷屏及 >12 条截断', async () => {
  const h = harness()

  // 1) 两步建图第一步（仅传 dsl）：豁免 subgraph_parent_missing_note
  const twoStepDsl = [
    '# 两步建图图谱',
    '',
    '## view overview | 总览',
    '### group g1 | 1. 主干模块 [blue]',
    '- p1 [layers] 模块一 -> sub:s1 | 负责第一子系统调度与边界约束校验。',
    '- p2 [layers] 模块二 -> sub:s2 | 负责第二子系统事务协调与状态回滚。',
    '- leaf [book] 独立节点 | 负责补充校验输出与日志追踪。',
    '### edges',
    '- p1 -> p2',
    '- p2 -> leaf',
    '',
    '## view s1 | 子图一',
    '- a1 [book] 子卡一 | 子系统一内部核心校验组件说明。',
    '- a2 [book] 子卡二 | 子系统一内部状态流转组件说明。',
    '- a3 [book] 子卡三 | 子系统一内部异常处理组件说明。',
    '- a4 [book] 子卡四 | 子系统一内部持久化输出组件说明。',
    '',
    '## view s2 | 子图二',
    '- b1 [book] 子卡五 | 子系统二内部核心校验组件说明。',
    '- b2 [book] 子卡六 | 子系统二内部状态流转组件说明。',
    '- b3 [book] 子卡七 | 子系统二内部异常处理组件说明。',
    '- b4 [book] 子卡八 | 子系统二内部持久化输出组件说明。',
  ].join('\n')

  const step1 = await h.call('atlas_create', { operationId: '017-2step-1', dsl: twoStepDsl })
  assert.equal(step1.status, 'success', JSON.stringify(step1))
  assert.equal('warnings' in step1, false, `第一步不应误报缺正文：${JSON.stringify(step1.warnings)}`)

  // 第二步批量提交正文时漏掉 p2.md -> 精准兜底告警 node:p2（不误报已写的 node:p1）
  h.setFile(`/one/${step1.notesDir}/p1.md`, '## 模块一总览\n完整契约说明。')
  h.setFile(`/one/${step1.notesDir}/leaf.md`, '## 独立节点\n补充说明。')
  const read1 = await h.call('atlas_read', { mapId: step1.mapId })
  const step2 = await h.call('atlas_apply', {
    mapId: step1.mapId,
    expectedFingerprint: read1.fingerprint,
    operationId: '017-2step-2',
    notesDir: step1.notesDir,
  })
  assert.equal(step2.status, 'success', JSON.stringify(step2))
  assert.ok(Array.isArray(step2.warnings))
  assert.equal(step2.warnings.length, 1)
  assert.equal(step2.warnings[0].code, 'subgraph_parent_missing_note')
  assert.equal(step2.warnings[0].scope, 'node:p2')

  // 2) 历史旧图存量缺陷（old-bad 坏公式正文、overview 零连线、p-missing 缺正文）下，局部修改 clean-node 不刷屏历史缺陷
  const legacyBadNotes = 'dsh-knowledge-maps/.drafts/20261201-legacy-bad/notes'
  h.setFile(`/one/${legacyBadNotes}/old-bad.md`, '坏公式 $\\frac{1}{\\left( x}$ 存量')
  h.setFile(`/one/${legacyBadNotes}/clean-node.md`, '## 初始正常正文\n合法公式 $x^2 + y^2 = r^2$。')
  const legacyDsl = [
    '# 历史旧图',
    '',
    '## view overview | 总览',
    '- old-bad [book] 历史坏公式卡 | 已有存量缺陷的旧节点摘要说明。',
    '- clean-node [book] 正常节点 | 本次将局部微调的正文节点说明。',
    '- p-missing [layers] 历史父节点 -> sub:sub-old | 历史缺少正文的父节点说明。',
    '- x4 [book] 节点四 | 构成五节点无边卡片墙的历史节点。',
    '- x5 [book] 节点五 | 构成五节点无边卡片墙的历史节点。',
    '',
    '## view sub-old | 旧子图',
    '- o1 [book] 浅旧卡 | 历史浅子图节点说明。',
  ].join('\n')
  const legacyCreated = await h.call('atlas_create', {
    operationId: '017-legacy-base',
    dsl: legacyDsl,
    notesDir: legacyBadNotes,
  })
  assert.equal(legacyCreated.status, 'success')
  assert.ok(legacyCreated.warnings.length >= 4)

  // 单节点正文微调 clean-node（改为另一段合法正文）：零告警，绝不对 old-bad / p-missing / overview / sub-old 刷屏
  const singleNotesDir = 'dsh-knowledge-maps/.drafts/20261201-single-tweak/notes'
  h.setFile(`/one/${singleNotesDir}/clean-node.md`, '## 更新后正文\n合法公式 $\\nabla L(\\theta)$。')
  const legacyRead = await h.call('atlas_read', { mapId: legacyCreated.mapId })
  const singleUpdate = await h.call('atlas_apply', {
    mapId: legacyCreated.mapId,
    expectedFingerprint: legacyRead.fingerprint,
    operationId: '017-single-note',
    notesDir: singleNotesDir,
  })
  assert.equal(singleUpdate.status, 'success', JSON.stringify(singleUpdate))
  assert.equal('warnings' in singleUpdate, false, `单节点修改不应刷屏历史缺陷：${JSON.stringify(singleUpdate.warnings)}`)

  // 定点插入（insertNote）合法公式到 clean-node：同样零告警
  const afterSingleRead = await h.call('atlas_read', { mapId: legacyCreated.mapId })
  const gap = await captureNoteGap(afterSingleRead.notes['clean-node'], legacyCreated.mapId, 'clean-node', 1)
  assert.ok(gap)
  const inserted = await h.call('atlas_apply', {
    mapId: legacyCreated.mapId,
    expectedFingerprint: afterSingleRead.fingerprint,
    operationId: '017-insert-note',
    insertNote: {
      nodeId: 'clean-node',
      anchor: gap.anchor,
      kind: 'inline_formula',
      markdown: '\\(O(n \\log n)\\)',
    },
  })
  assert.equal(inserted.status, 'success', JSON.stringify(inserted))
  assert.equal('warnings' in inserted, false)

  // 3) 超大导图触发 > 12 条软告警：按 P0 -> P1 -> P2 排序截断并附带 warningsTruncated
  const hugeNotes = 'dsh-knowledge-maps/.drafts/20261201-huge/notes'
  h.setFile(`/one/${hugeNotes}/n0.md`, '- list\n  ```dsh-plot\n  {"version":1,"id":"p","kind":"function","series":[{"expression":"x"}]}\n  ```')
  const hugeDslLines = [
    '# 超量告警导图',
    '',
    '## view overview | 总览',
    ...Array.from({ length: 22 }, (_, i) =>
      i === 0
        ? `- n0 [layers] 坏公式 $\\frac{1}{$ -> sub:sub0 | 极短`
        : `- n${i} [layers] 标题过长用于触发节点文案失衡告警超过十六个字${i} -> sub:sub${i} | 摘要`,
    ),
    ...Array.from({ length: 22 }, (_, i) => `\n## view sub${i} | 子图${i}\n- s${i} [book] 浅卡${i} | 单卡浅子图`),
  ]
  const hugeCreated = await h.call('atlas_create', {
    operationId: '017-huge-map',
    dsl: hugeDslLines.join('\n'),
    notesDir: hugeNotes,
  })
  assert.equal(hugeCreated.status, 'success', JSON.stringify(hugeCreated))
  assert.equal(hugeCreated.warnings.length, 12)
  assert.equal(hugeCreated.warnings[0].severity, 'P0')
  assert.equal(hugeCreated.warnings[1].severity, 'P0')
  assert.ok(typeof hugeCreated.warningsTruncated === 'number' && hugeCreated.warningsTruncated > 0)
})

test('工具层护栏：硬拦截未绑定子图、批量诊断视图/分组误用笔记名并返回正文落盘回执', async () => {
  const h = harness()

  // 1) atlas_create 存在未绑定入口节点的非根子图：硬拒且零正式写入，返回草稿路径与行号诊断
  const orphanCreate = await h.call('atlas_create', {
    operationId: 'guard-orphan-create',
    dsl: [
      '# 高并发秒杀',
      '## view overview | 总览',
      '### group entry | 1. 入口 [blue]',
      '- gw [arrows] 网关限流 | 令牌桶限流保护后端服务',
      '- lua [formula] 原子扣减 | 单脚本判重并原子扣减库存',
      '### edges',
      '- gw -> lua',
      '',
      '## view lua-detail | 扣减子图',
      '### group g1 | 1. 扣减细则 [sage]',
      '- s1 [book] 细则一 | 校验参数合法性与签名',
      '- s2 [book] 细则二 | 读取库存键并执行扣减',
      '- s3 [book] 细则三 | 写入已购集合防止复购',
      '- s4 [book] 细则四 | 投递异步消息返回结果',
      '### edges',
      '- s1 -> s2',
      '- s2 -> s3',
      '- s3 -> s4',
    ].join('\n'),
  })
  assert.equal(orphanCreate.status, 'invalid_data')
  assert.match(orphanCreate.message, /lua-detail/)
  assert.ok(orphanCreate.diagnostics.some((d: any) => d.code === 'unbound_subgraph' && d.path === 'dsl:9'))
  assert.ok(orphanCreate.draftFile)

  // 修正绑定后重试创建成功，且返回明确的正文落盘回执（0 篇正文）
  const fixedDsl = [
    '# 高并发秒杀',
    '## view overview | 总览',
    '### group entry | 1. 入口 [blue]',
    '- gw [arrows] 网关限流 | 令牌桶限流保护后端服务',
    '- lua [formula] 原子扣减 -> sub:lua-detail | 单脚本判重并原子扣减库存',
    '### edges',
    '- gw -> lua',
    '',
    '## view lua-detail | 扣减子图',
    '### group g1 | 1. 扣减细则 [sage]',
    '- s1 [book] 细则一 | 校验参数合法性与签名',
    '- s2 [book] 细则二 | 读取库存键并执行扣减',
    '- s3 [book] 细则三 | 写入已购集合防止复购',
    '- s4 [book] 细则四 | 投递异步消息返回结果',
    '### edges',
    '- s1 -> s2',
    '- s2 -> s3',
    '- s3 -> s4',
  ].join('\n')
  h.setFile(`/one/${orphanCreate.draftFile}`, fixedDsl)
  const created = await h.call('atlas_create', {
    operationId: 'guard-orphan-create',
    dslFile: orphanCreate.draftFile,
  })
  assert.equal(created.status, 'success', JSON.stringify(created))
  assert.equal(created.nodeCount, 6)
  assert.equal(created.notesCount, 0)
  assert.equal(created.notesWrittenCount, undefined)
  assert.match(created.summary, /共 6 节点，暂未提交正文/)

  // 2) atlas_apply 新增未绑定非根子图：同样硬拒并给出行号诊断
  const addOrphan = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'guard-add-orphan-view',
    dsl: `${fixedDsl}\n\n## view extra-orphan | 孤儿新子图\n- x1 [book] 节点一 | 说明\n`,
  })
  assert.equal(addOrphan.status, 'invalid_data')
  assert.match(addOrphan.message, /extra-orphan/)
  assert.ok(addOrphan.diagnostics.some((d: any) => d.code === 'unbound_subgraph'))

  // 3) notesDir 同时误放视图 ID、分组 ID 与不存在节点名：一次性全部报出并指明角色
  const badNotesDir = 'dsh-knowledge-maps/.drafts/20261201-bad-notes/notes'
  h.setFile(`/one/${badNotesDir}/overview.md`, '# 误写成视图 ID')
  h.setFile(`/one/${badNotesDir}/entry.md`, '# 误写成分组 ID')
  h.setFile(`/one/${badNotesDir}/ghost.md`, '# 不存在节点')
  const badNotesRes = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'guard-bad-notes',
    notesDir: badNotesDir,
  })
  assert.equal(badNotesRes.status, 'invalid_data')
  assert.match(badNotesRes.message, /overview（视图 ID/)
  assert.match(badNotesRes.message, /entry（分组 ID/)
  assert.match(badNotesRes.message, /ghost（不存在的节点 ID/)
  assert.equal(badNotesRes.diagnostics.length, 3)

  // 4) 正确提交 2 篇正文：返回明确的正文写入与覆盖计数回执
  const goodNotesDir = 'dsh-knowledge-maps/.drafts/20261201-good-notes/notes'
  h.setFile(`/one/${goodNotesDir}/gw.md`, '# 网关限流\n\n令牌桶参数与降级阈值。')
  h.setFile(`/one/${goodNotesDir}/lua.md`, '# 原子扣减总览\n\n子图涵盖签名校验到消息投递全过程。')
  const applied = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'guard-good-notes',
    notesDir: goodNotesDir,
  })
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.equal(applied.nodeCount, 6)
  assert.equal(applied.notesCount, 2)
  assert.equal(applied.notesWrittenCount, 2)
  assert.match(applied.summary, /本次写入 2 篇正文，当前共 2\/6 节点含正文/)
})

test('专题C #7: atlas_list 仅读 map.json 头部不读笔记与图片、工具写入自动逐出仓储缓存、migrateLegacyMap 单趟读取', async () => {
  const h = harness()
  const created = await h.call('atlas_create', { operationId: 'repo-opt-1', dsl: sampleDsl })
  assert.equal(created.status, 'success', JSON.stringify(created))
  h.setFile(`/one/${created.notesDir}/api.md`, '![架构图](../assets/a.png)\n\n接口入口说明正文。')
  h.setFile(`/one/dsh-knowledge-maps/${created.mapId}/assets/a.png`, 'png-payload')
  const seeded = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: created.fingerprint,
    operationId: 'repo-opt-seed',
    notesDir: created.notesDir,
  })
  assert.equal(seeded.status, 'success', JSON.stringify(seeded))

  // 1) atlas_list 绝不读取 notes/*.md 或 assets/* 字节
  const readPaths: string[] = []
  const origReadBytes = h.ctx.workspaceFiles.readBytes
  h.ctx.workspaceFiles.readBytes = async (s: any, p: string, o: any) => {
    readPaths.push(p)
    return origReadBytes(s, p, o)
  }
  const listed = await h.call('atlas_list', {})
  assert.equal(listed.status, 'success')
  assert.deepEqual(listed.maps, [{ id: created.mapId, title: '系统架构' }])
  assert.equal(
    readPaths.some((p) => p.includes('/notes/') || p.includes('/assets/') || p.endsWith('/layout.json')),
    false,
    `atlas_list 不应读取 notes/assets/layout，实际读取：${readPaths.join(', ')}`,
  )

  // 2) 暖缓存后通过 atlas_apply 修改导图，仓储共享缓存必须自动失效，后续 readMapWithConditional 立即可见最新版本
  const scope = { workspaceRoot: '/one', sessionId: 'cache-check' } as any
  const policy = { mode: 'workspace-write', workspaceRoot: '/one' } as any
  const signal = new AbortController().signal
  const warmRead = await readMapWithConditional(
    createHostFiles(h.ctx, scope, signal),
    scope.workspaceRoot,
    created.mapId,
    { omitResources: true },
  )
  assert.equal('notModified' in warmRead, false)
  if ('notModified' in warmRead) throw new Error('unexpected')
  assert.equal(defaultRepositoryCache.hasCachedSnapshot('/one', created.mapId), true)

  const updated = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: warmRead.fingerprint,
    operationId: 'repo-opt-evict',
    dsl: sampleDsl.replace('# 系统架构', '# 工具修改后标题'),
  })
  assert.equal(updated.status, 'success', JSON.stringify(updated))
  assert.equal(
    defaultRepositoryCache.hasCachedSnapshot('/one', created.mapId),
    false,
    'atlas_apply 提交后必须自动逐出 MapRepository 共享缓存',
  )

  const afterToolRead = await readMapWithConditional(
    createHostFiles(h.ctx, scope, signal),
    scope.workspaceRoot,
    created.mapId,
    { omitResources: true, ifNoneMatch: warmRead.fingerprint },
  )
  assert.equal('notModified' in afterToolRead, false, '工具写入后旧指纹绝不能命中缓存返回 notModified')
  if ('notModified' in afterToolRead) throw new Error('unexpected')
  assert.equal(afterToolRead.map.title, '工具修改后标题')

  // 3) migrateLegacyMap 单趟读取：写入 v1 旧布局与旧版 dsh-plot 并清缓存后迁移，单文件仅读 1 次 readBytes（彻底告别 5 次重读全图）
  h.setFile(
    `/one/dsh-knowledge-maps/${created.mapId}/notes/api.md`,
    '![架构图](../assets/a.png)\n\n```dsh-plot\n{"id":"f1","type":"function","expr":"x^2","xRange":[0,4],"yRange":[0,16]}\n```\n',
  )
  h.setFile(
    `/one/dsh-knowledge-maps/${created.mapId}/layout.json`,
    JSON.stringify({
      schemaVersion: 1,
      mapId: created.mapId,
      views: [{ viewId: 'root', nodes: [{ nodeId: 'api', x: 145, y: 260, width: 220, manual: true }], groups: [] }],
    }),
  )
  defaultRepositoryCache.evictMap('/one', created.mapId, { includeReceipts: true })
  const beforeMigSnap = await readSnapshot(createHostFiles(h.ctx, scope, signal), created.mapId, false, { omitResources: true })
  defaultRepositoryCache.evictMap('/one', created.mapId, { includeReceipts: true })

  readPaths.length = 0
  const migRes = await migrateLegacyMap(
    h.ctx,
    scope,
    {
      op: 'migrateLegacy',
      mapId: created.mapId,
      expectedWorkspaceKey: '/one',
      expectedFingerprint: beforeMigSnap.fingerprint,
      operationId: 'single-pass-migrate',
      omitResources: true,
    },
    policy,
    signal,
  )
  assert.equal(migRes.migrated, true)
  assert.equal(migRes.snapshot.layout?.schemaVersion, 2)
  assert.equal(migRes.snapshot.layout?.views[0].nodes[0].x, 145)
  assert.equal(migRes.snapshot.layout?.views[0].nodes[0].y, 260)
  const mapJsonReads = readPaths.filter((p) => p.endsWith('/map.json')).length
  const noteReads = readPaths.filter((p) => p.endsWith('/notes/api.md')).length
  assert.equal(mapJsonReads, 1, `migrateLegacyMap 冷缓存下 map.json 应仅单趟读取 1 次，实际=${mapJsonReads}`)
  assert.equal(noteReads, 1, `migrateLegacyMap 冷缓存下 notes/api.md 应仅单趟读取 1 次，实际=${noteReads}`)
})

test('专题A #2/#3: 视图级局部 DSL 读写、可选 operationId、两步删除确认与非阻塞 P0 精确行号告警', async () => {
  const h = harness()

  // 1) 省略 operationId 创建两张同名导图：自动生成互不冲突的 mapId（不覆盖已有同名地图）
  const multiViewDsl = [
    '# 分布式存储',
    '',
    '## view overview | 全局总览',
    '### group g-root | 1. 核心子系统 [blue]',
    '- wal [layers] 预写日志 $|L|$ -> sub:sub-wal | 保证崩溃恢复的顺序写日志模块。',
    '- mem [layers] 内存表 $\\|M\\|_2$ -> sub:sub-mem | 承接高频写入并周期刷盘。',
    '### edges',
    '- wal -> mem',
    '',
    '## view sub-wal | WAL 子图',
    '- seg [book] 日志分段 | 按固定大小切分便于顺序回收。',
    '- crc [check] 校验和 | 防止半页写坏导致恢复异常。',
    '### edges',
    '- seg -> crc',
    '',
    '## view sub-mem | 内存表子图',
    '- skip [atom] 跳表索引 | 有序插入与范围扫描结构。',
  ].join('\n')

  const auto1 = await h.call('atlas_create', { dsl: multiViewDsl })
  const auto2 = await h.call('atlas_create', { dsl: multiViewDsl })
  assert.equal(auto1.status, 'success', JSON.stringify(auto1))
  assert.equal(auto2.status, 'success', JSON.stringify(auto2))
  assert.notEqual(auto1.mapId, auto2.mapId, '省略 operationId 创建同名导图应分配独立 mapId')
  assert.ok(auto1.operationId && auto2.operationId)
  assert.notEqual(auto1.operationId, auto2.operationId)

  // 2) 视图级局部读取：仅返回 sub-wal 局部 DSL（dslScope: 'partial'），不回传 overview/sub-mem
  const fullRead = await h.call('atlas_read', { mapId: auto1.mapId })
  assert.equal(fullRead.dslScope, 'full')
  assert.deepEqual(fullRead.includedViewIds, ['overview', 'sub-wal', 'sub-mem'])

  const partialRead = await h.call('atlas_read', { mapId: auto1.mapId, viewIds: ['sub-wal'] })
  assert.equal(partialRead.status, 'success', JSON.stringify(partialRead))
  assert.equal(partialRead.dslScope, 'partial')
  assert.deepEqual(partialRead.includedViewIds, ['sub-wal'])
  assert.deepEqual(partialRead.allViewIds, ['overview', 'sub-wal', 'sub-mem'])
  assert.match(partialRead.dsl, /## view sub-wal/)
  assert.equal(partialRead.dsl.includes('## view overview'), false)
  assert.equal(partialRead.dsl.includes('## view sub-mem'), false)

  // 3) 视图级局部更新（同时省略 operationId）：仅更新 sub-wal，完全保留 overview 与 sub-mem
  const updatedSubWal = [
    '## view sub-wal | WAL 细节子图',
    '- seg [book, blue] 日志分段 | 按固定大小切分便于顺序回收。',
    '- crc [check, blue] 校验和 | 防止半页写坏导致恢复异常。',
    '- sync [arrows, sage] 批量刷盘 | 组提交合并 fsync 降低延迟。',
    '### edges',
    '- seg -> crc',
    '- crc -> sync',
  ].join('\n')

  const partialApplied = await h.call('atlas_apply', {
    mapId: auto1.mapId,
    expectedFingerprint: partialRead.fingerprint,
    viewIds: ['sub-wal'],
    dsl: updatedSubWal,
  })
  assert.equal(partialApplied.status, 'success', JSON.stringify(partialApplied))
  assert.equal(partialApplied.nodeCount, 6)

  const afterPartial = await h.call('atlas_read', { mapId: auto1.mapId })
  assert.match(afterPartial.dsl, /## view overview/)
  assert.match(afterPartial.dsl, /## view sub-mem/)
  assert.match(afterPartial.dsl, /skip \[atom, blue\] 跳表索引/)
  assert.match(afterPartial.dsl, /sync \[arrows, sage\] 批量刷盘/)

  // 4) 两步删除确认（无需中间调用 atlas_preview）：首次 atlas_apply 直接返回 preview_required + removals + previewToken
  const deleteSubWalNode = [
    '## view sub-wal | WAL 细节子图',
    '- seg [book, blue] 日志分段 | 按固定大小切分便于顺序回收。',
    '- crc [check, blue] 校验和 | 防止半页写坏导致恢复异常。',
    '### edges',
    '- seg -> crc',
  ].join('\n')

  const step1Delete = await h.call('atlas_apply', {
    mapId: auto1.mapId,
    expectedFingerprint: afterPartial.fingerprint,
    viewIds: ['sub-wal'],
    dsl: deleteSubWalNode,
  })
  assert.equal(step1Delete.status, 'preview_required')
  assert.ok(typeof step1Delete.previewToken === 'string' && step1Delete.previewToken.length > 0)
  assert.equal(step1Delete.expectedFingerprint, afterPartial.fingerprint)
  assert.ok(step1Delete.affectedIds.includes('sync'))
  assert.ok(Array.isArray(step1Delete.removals) && step1Delete.removals.includes('节点 sync'))
  assert.ok(step1Delete.draftFile?.startsWith('dsh-knowledge-maps/.drafts/'))

  // 直接携该 previewToken 二次调用 atlas_apply 即落盘（零 atlas_preview 往返）
  const step2Delete = await h.call('atlas_apply', {
    mapId: auto1.mapId,
    expectedFingerprint: step1Delete.expectedFingerprint,
    viewIds: ['sub-wal'],
    dslFile: step1Delete.draftFile,
    previewToken: step1Delete.previewToken,
  })
  assert.equal(step2Delete.status, 'success', JSON.stringify(step2Delete))
  assert.equal(step2Delete.nodeCount, 5)

  // 5) 非阻塞 P0 告警补齐精确文件与行号（缩进 dsh-svg + 多行笔记内坏 KaTeX）
  const p0NotesDir = `${afterPartial.suggestedDraftDir}/notes`
  h.setFile(
    `/one/${p0NotesDir}/seg.md`,
    [
      '## 分段结构',
      '',
      '正常段。',
      '',
      '坏公式 $\\frac{1}{\\left( x}$ 位于第 5 行。',
      '',
      '- 缩进的 dsh-svg 位于第 8 行：',
      '  ```dsh-svg id="seg-svg" title="分段"',
      '  <svg viewBox="0 0 100 40"><rect x="0" y="0" width="100" height="40"/></svg>',
      '  ```',
    ].join('\n'),
  )
  const p0Saved = await h.call('atlas_apply', {
    mapId: auto1.mapId,
    expectedFingerprint: step2Delete.fingerprint,
    notesDir: p0NotesDir,
  })
  assert.equal(p0Saved.status, 'success', JSON.stringify(p0Saved))
  const svgWarn = p0Saved.warnings?.find((w: any) => w.code === 'indented_dsh_plot')
  const katexWarn = p0Saved.warnings?.find((w: any) => w.code === 'invalid_katex_syntax')
  assert.ok(svgWarn && svgWarn.severity === 'P0' && svgWarn.location === 'notes/seg.md:8')
  assert.ok(katexWarn && katexWarn.severity === 'P0' && katexWarn.location === 'notes/seg.md:5')
})

test('atlas_apply 初始版本冲突零新建草稿目录；行内 dsl 优先复用 notesDir 同目录且不覆盖已有草稿、失败回执保留真实 notesDir', async () => {
  const h = harness()
  const created = await h.call('atlas_create', { dsl: sampleDsl })
  assert.equal(created.status, 'success')
  const read = await h.call('atlas_read', { mapId: created.mapId })
  const draftDir = read.suggestedDraftDir as string
  const notesDir = `${draftDir}/notes`
  h.setFile(`/one/${notesDir}/api.md`, '更新后的接口说明')
  const draftFilesBefore = [...h.files.keys()].filter(p => p.includes('/.drafts/'))

  // 1) 初始 version_conflict：不新建草稿目录，保留调用方传入的真实 notesDir
  const conflict = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: 'stale-fingerprint',
    dsl: sampleDsl.replace('系统架构', '冲突标题'),
    notesDir,
  })
  assert.equal(conflict.status, 'version_conflict')
  assert.equal(conflict.draftDir, draftDir)
  assert.equal(conflict.draftFile, undefined)
  assert.equal(conflict.notesDir, notesDir)
  assert.deepEqual(
    [...h.files.keys()].filter(p => p.includes('/.drafts/')),
    draftFilesBefore,
  )

  // 2) 版本匹配 + 同目录无 map.atlas.md：复用同一草稿目录落盘，不另建 -2
  const applied = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: read.fingerprint,
    dsl: sampleDsl.replace('系统架构', '同目录复用'),
    notesDir,
  })
  assert.equal(applied.status, 'success', JSON.stringify(applied))
  assert.equal(applied.draftDir, draftDir)
  assert.equal(applied.notesDir, notesDir)
  assert.equal(h.files.has(`/one/${draftDir}/map.atlas.md`), true)
  const originalDraftText = h.files.get(`/one/${draftDir}/map.atlas.md`)!.text

  // 3) 同目录已有 map.atlas.md 时绝不覆盖，另分配新目录保存 dsl，但校验失败回执仍保留真实 notesDir
  const badApply = await h.call('atlas_apply', {
    mapId: created.mapId,
    expectedFingerprint: applied.fingerprint,
    dsl: '# 坏结构\n## view root | 总览\n- api [layers] 接口 | 摘要\n### edges\n- api -> missing\n',
    notesDir,
  })
  assert.equal(badApply.status, 'invalid_data')
  assert.equal(h.files.get(`/one/${draftDir}/map.atlas.md`)!.text, originalDraftText)
  assert.notEqual(badApply.draftDir, draftDir)
  assert.equal(badApply.draftFile, `${badApply.draftDir}/map.atlas.md`)
  assert.equal(badApply.notesDir, notesDir)
})
