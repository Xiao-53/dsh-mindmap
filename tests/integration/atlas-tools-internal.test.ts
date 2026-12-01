import { posix } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { commitEdit, editStatus, type EditRequest } from '../../src/server/edit-service.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'
import { digest, canonicalJson } from '../../src/shared/fingerprint.ts'
import { captureNoteGap } from '../../src/shared/note-position.ts'
import { EditSession } from '../../src/client/edit-session.ts'
import type { HostAdapter } from '../../src/client/host-adapter.ts'
import { registerTools, AtlasToolError } from '../../src/server/tools/index.ts'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'

function harness() {
  const files = new Map<string, { text: string; version: string }>()
  const dirs = new Set<string>()
  let revision = 0
  const tools = new Map<string, any>()
  let failPath = ''
  let approve = 'allowed-once'
  let approvals = 0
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
    approval: {
      request: async () => {
        approvals++
        return approve
      },
    },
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
  const call = async (name: string, args: any, workspace = '/one', mode = 'workspace-write') => {
    try {
      return await tools.get(name).execute(args, {
        agent: { id: 'session-' + workspace, session: { header: { cwd: workspace }, mode } },
        signal: new AbortController().signal,
        callId: 'call',
      })
    } catch (e) {
      if (e instanceof AtlasToolError) return JSON.parse(e.message)
      throw e
    }
  }
  return {
    ctx,
    files,
    dirs,
    setFile,
    tools,
    call,
    fail: (path: string) => {
      failPath = path
    },
    deny: () => {
      approve = 'rejected'
    },
    approvals: () => approvals,
  }
}

const sampleDsl = [
  '# 系统架构',
  '',
  '## view root | 架构',
  '- api [layers, blue] 接口 | 请求入口',
].join('\n')

test('统一 6 工具契约：dsl 自动建草稿、报错 draftFile 局部重试、notesDir、幂等与跨工作区隔离', async () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()].sort(), [
    'atlas_apply',
    'atlas_cleanup_create',
    'atlas_create',
    'atlas_list',
    'atlas_preview',
    'atlas_read',
  ])

  // 1. 故意传坏 DSL：自动落盘草稿并返回 draftFile，正式目录零写入
  const badCreate = await h.call('atlas_create', {
    operationId: 'create-retry',
    dsl: '# 坏草图\n## view root | 总览\n- api [layers] 接口 | 摘要\n### edges\n- api -> ghost\n',
  })
  assert.equal(badCreate.status, 'invalid_data')
  assert.ok(badCreate.draftFile?.startsWith('dsh-knowledge-maps/.drafts/'))
  assert.ok(badCreate.notesDir?.endsWith('/notes'))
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

  h.deny()
  const denied = await h.call('atlas_apply', {
    mapId: a.mapId,
    expectedFingerprint: before.fingerprint,
    operationId: 'delete',
    dslFile: noPreview.draftFile,
    previewToken: preview.previewToken,
  })
  assert.equal(denied.status, 'approval_required')
  assert.equal(h.approvals(), 1)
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
  return { ...h, scope, policy, read, baseline, request, commit, status }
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
  const host = {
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
  } as HostAdapter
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
  const session = new EditSession({ read: () => h.read(), commitEdit: h.commit } as HostAdapter, h.baseline)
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
      read: () => h.read(),
      commitEdit: async (req: EditRequest) => {
        const result = await h.commit(req)
        publish()
        return result
      },
    } as HostAdapter,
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

test('AtlasToolError 触发 dsh-tools isError: true 与 retiredCreateIds 防复活', async () => {
  const h = harness()
  await assert.rejects(
    () =>
      h.tools.get('atlas_read').execute(
        { mapId: 'missing-map' },
        { agent: { id: 's1', session: { header: { cwd: '/one' }, mode: 'workspace-write' } }, signal: new AbortController().signal, callId: 'c1' },
      ),
    (err: unknown) => err instanceof AtlasToolError && ['FS_NOT_FOUND', 'workspace-file/not-found'].includes(err.status),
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
  assert.equal(writeTextCalls, 1, '纯 layout.json 拖拽必须仅执行 1 次 writeText（零 active.json / result.json）')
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
  assert.equal(writeTextCalls, 1, '纯更新既有 .md 必须仅执行 1 次 writeText')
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
