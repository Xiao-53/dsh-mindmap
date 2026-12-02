import { test } from 'node:test'
import assert from 'node:assert/strict'
import { posix } from 'node:path'
import { Transactions } from '../../src/server/transaction.ts'
import type { TransactionPort, TextRecord, Mutation } from '../../src/server/transaction.ts'
import { recoverMap } from '../../src/server/recover-map.ts'
import { purgeMap } from '../../src/server/purge-map.ts'
import { commitEdit } from '../../src/server/edit-service.ts'
import { createHostFiles, readSnapshot } from '../../src/server/map-files.ts'
import { sampleMap } from '../support/maps.ts'
class Memory implements TransactionPort {
  files = new Map<string,TextRecord>()
  step=0; failAt=0; after=false; persistent=false; version=0
  hook?: (path:string)=>void
  boundary() { if(++this.step===this.failAt || (this.persistent && this.step>=this.failAt && this.failAt>0)) throw new Error('模拟磁盘满/权限撤销/进程停止') }
  async read(path:string) { this.boundary(); return this.files.get(path) ?? null }
  async put(path:string,text:string,expected:string|null) {
    this.hook?.(path)
    this.boundary()
    assert.equal(this.files.get(path)?.version ?? null,expected,'条件写入不覆盖外部版本')
    this.files.set(path,{text,version:String(++this.version)})
    if(this.after) this.boundary()
    return String(this.version)
  }
  async remove(path:string,expected:string) {
    this.boundary(); assert.equal(this.files.get(path)?.version,expected)
    this.files.delete(path); if(this.after) this.boundary()
  }
}
function setup() {
  const port=new Memory()
  port.files.set('map.json',{text:'before',version:'0'})
  port.files.set('notes/removed.md',{text:'old note',version:'0'})
  const changes:Mutation[]=[{path:'map.json',before:port.files.get('map.json')!,after:'after'},
    {path:'notes/new.md',before:null,after:'new note'},
    {path:'notes/removed.md',before:port.files.get('notes/removed.md')!,after:null}]
  return {port,changes}
}
const result={status:'success',fingerprint:'final-version'}
const verify=async()=>{}
test('成功、重复请求、同ID不同请求与提交结果重放',async()=>{
  const {port,changes}=setup(); const tx=new Transactions(port,'owner')
  assert.deepEqual(await tx.commit('op','request',changes,result,verify),result)
  assert.deepEqual(await tx.commit('op','request',changes,result,verify),result)
  await assert.rejects(tx.commit('op','different',changes,result,verify),{code:'operation_conflict'})
  assert.equal(port.files.has('.transactions/active.json'),false)
})
for(const after of [false,true]) for(const persistent of [false,true]) {
 test(`每个读写删除标记边界失败：写后=${after}，持续中断=${persistent}`,async()=>{
  // 每一注入点在独立存储执行，恢复用全新协调器模拟重启。
  let reached=0
  for(let failAt=1;failAt<=90;failAt++) {
    const {port,changes}=setup();port.after=after;port.persistent=persistent;port.failAt=failAt
    let success=false
    try { await new Transactions(port,'owner').commit('op','request',changes,result,verify);success=true } catch {}
    if(port.step>=failAt) reached++
    port.failAt=0;port.persistent=false;port.after=false
    await new Transactions(port,'new-owner').recover()
    const state=port.files.get('map.json')?.text
    assert.ok(state==='before'||state==='after')
    assert.equal(port.files.has('notes/new.md'),state==='after')
    assert.equal(port.files.has('notes/removed.md'),state==='before')
    if(success) assert.equal(state,'after')
    const replay=await new Transactions(port,'new-owner').replay('op','request')
    if(replay) {assert.deepEqual(replay,result);assert.equal(state,'after')}
    assert.equal(port.files.has('.transactions/active.json'),false)
  }
  assert.ok(reached>15)
 })
}
test('回退遇外部冲突保留恢复资料，禁止覆盖',async()=>{
 const {port,changes}=setup();let changed=false
 port.hook=path=>{if(path==='notes/new.md'&&!changed){changed=true;port.files.set('map.json',{text:'external',version:'outside'});throw new Error('并发变化')}}
 await assert.rejects(new Transactions(port,'owner').commit('op','request',changes,result,verify),{code:'recovery_required'})
 assert.equal(port.files.get('map.json')?.text,'external')
 assert.ok(port.files.has('.transactions/active.json'))
 port.hook=undefined
 await assert.rejects(new Transactions(port,'restart').recover(),{code:'recovery_required'})
 assert.equal(port.files.get('map.json')?.text,'external')
})
test('提交前校验失败完整回退，不覆盖未知文件',async()=>{
 const {port,changes}=setup();port.files.set('unknown.txt',{text:'keep',version:'unknown'})
 await assert.rejects(new Transactions(port,'owner').commit('op','request',changes,result,async()=>{throw new Error('版本冲突')}),{code:'failed_rolled_back'})
 assert.equal(port.files.get('map.json')?.text,'before');assert.equal(port.files.get('unknown.txt')?.text,'keep')
})

test('外部用相同内容替换新建图片后，回退保留外部版本和活动记录',async()=>{
  const port=new Memory()
  const image='assets/pixel.image.json'
  const changes:Mutation[]=[{path:image,before:null,after:'image'},{path:'notes/new.md',before:null,after:'![图]'}]
  port.hook=path=>{
    if(path==='notes/new.md'){
      port.files.set(image,{text:'image',version:'external'})
      throw new Error('正文写入失败')
    }
  }
  await assert.rejects(new Transactions(port,'owner').commit('asset','request',changes,result,verify),{code:'recovery_required'})
  assert.equal(port.files.get(image)?.version,'external')
  assert.ok(port.files.has('.transactions/active.json'))
})

function recoveryHost() {
  const files = new Map<string, { text: string; version: string }>()
  let rev = 0
  const missing = () => Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
  const setFile = (full: string, text: string, version?: string) => {
    const v = version ?? `v${++rev}`
    files.set(posix.normalize(full), { text, version: v })
    return v
  }
  const ctx: any = {
    fs: {
      resolve: async (p: string, o?: any) => ({
        targetKey: posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-rec'}/${p}`),
      }),
      contains: (a: any, b: any) => b.targetKey === a.targetKey || b.targetKey.startsWith(a.targetKey + '/'),
      lstat: async (p: string, o?: any) => {
        const full = posix.normalize(p.startsWith('/') ? p : `${o?.cwd ?? '/ws-rec'}/${p}`)
        return files.has(full) ? { type: 'file' } : undefined
      },
      stat: async (t: any) => {
        const f = files.get(t.targetKey)
        return f ? { type: 'file', version: f.version } : undefined
      },
      readText: async (t: any) => {
        const f = files.get(t.targetKey)
        if (!f) throw missing()
        return f.text
      },
      writeText: async (t: any, text: string, intent: any) => {
        const old = files.get(t.targetKey)
        if (intent.kind === 'createIfAbsent' ? !!old : old?.version !== intent.version) {
          throw Object.assign(new Error('guard conflict'), { code: 'version_conflict' })
        }
        return { version: setFile(t.targetKey, text) }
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
      list: async () => ({ entries: [{ name: 'map-a', type: 'directory' }], truncated: false }),
    },
  }
  const map = sampleMap()
  map.nodes[0].notePath = 'notes/a.md'
  const baseMapText = JSON.stringify(map, null, 2) + '\n'
  const mapV = setFile('/ws-rec/dsh-knowledge-maps/map-a/map.json', baseMapText)
  const noteV = setFile('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md', '原始正文')
  const scope = { workspaceRoot: '/ws-rec', sessionId: 's-rec' } as any
  const policy = { mode: 'workspace-write', workspaceRoot: '/ws-rec' } as any
  const signal = new AbortController().signal
  return { ctx, files, setFile, scope, policy, signal, map, baseMapText, mapV, noteV }
}

test('016 US3: recoverMap(safe) 自动回退 prepared、自动收尾 committed、清理孤立 purge 锁，且 purgeMap 遇合法锁自动解锁完成删除', async () => {
  // 1) prepared 中断锁 -> 自动无损回退
  {
    const h = recoveryHost()
    const editedMap = structuredClone(h.map)
    editedMap.nodes[0].title = '半成品标题'
    const afterMap = JSON.stringify(editedMap, null, 2) + '\n'
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/map.json', afterMap)
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', JSON.stringify({
      owner: 'crashed-host',
      operationId: 'op-prep',
      request: 'a'.repeat(64),
      state: 'prepared',
      changes: [
        { path: 'map.json', before: { text: h.baseMapText, version: h.mapV }, after: afterMap },
        { path: 'notes/a.md', before: { text: '原始正文', version: h.noteV }, after: '未写入正文' },
      ],
      result: { operationId: 'op-prep', noChange: false },
    }))
    const res = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'safe' }, h.policy, h.signal)
    assert.equal(res.outcome, 'rolled_back')
    assert.equal(res.snapshot?.map.nodes[0].title, '甲')
    assert.equal(res.snapshot?.notes.a, '原始正文')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)
  }

  // 2) committed 未清理锁 -> 自动补齐收尾并清锁
  {
    const h = recoveryHost()
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md', '已提交正文')
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', JSON.stringify({
      owner: 'crashed-host',
      operationId: 'op-done',
      request: 'b'.repeat(64),
      state: 'committed',
      changes: [
        { path: 'notes/a.md', before: { text: '原始正文', version: h.noteV }, after: '已提交正文' },
      ],
      result: { operationId: 'op-done', committedFingerprint: 'fp-done', noChange: false },
    }))
    const res = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'safe' }, h.policy, h.signal)
    assert.equal(res.outcome, 'finalized')
    assert.equal(res.snapshot?.notes.a, '已提交正文')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/op-done/result.json'), true)
  }

  // 3) 孤立 purge 锁 -> safe 自动解锁；并且 purgeMap 遇到合法未完结锁能自动恢复并顺利完成删除
  {
    const h = recoveryHost()
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', JSON.stringify({ kind: 'purge', mapId: 'map-a', owner: 'old' }))
    const res = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'safe' }, h.policy, h.signal)
    assert.equal(res.outcome, 'unlocked')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)

    // 再注入合法 prepared 锁后直接调用 purgeMap，应自动先回退再完成永久删除
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', JSON.stringify({
      owner: 'crashed-host',
      operationId: 'op-before-purge',
      request: 'c'.repeat(64),
      state: 'prepared',
      changes: [{ path: 'notes/a.md', before: { text: '原始正文', version: h.noteV }, after: '新正文' }],
      result: {},
    }))
    await purgeMap(h.ctx, h.scope, 'map-a', h.policy, h.signal)
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/map.json'), false)
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md'), false)
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)
  }
})

test('016 US3: 损坏/外部冲突 active.json 不改正式文件并返回 manual_unlock_required，force_unlock 仅删锁并恢复正常读写', async () => {
  // A) 损坏 JSON 锁
  {
    const h = recoveryHost()
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', '{corrupted-json')
    const safeRes = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'safe' }, h.policy, h.signal)
    assert.equal(safeRes.outcome, 'manual_unlock_required')
    assert.equal(safeRes.canForceUnlock, true)
    assert.deepEqual(safeRes.affectedPaths, ['.transactions/active.json'])
    assert.equal(h.files.get('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md')?.text, '原始正文')

    const unlocked = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'force_unlock' }, h.policy, h.signal)
    assert.equal(unlocked.outcome, 'unlocked')
    assert.equal(unlocked.snapshot?.notes.a, '原始正文')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)

    // 解锁后导图恢复完全可编辑保存
    const saved = await commitEdit(h.ctx, h.scope, {
      op: 'commitEdit',
      mapId: 'map-a',
      expectedWorkspaceKey: '/ws-rec',
      expectedFingerprint: unlocked.snapshot!.fingerprint,
      operationId: 'edit-after-unlock',
      edit: { kind: 'details', nodeId: 'a', title: '入口', summary: '起点', markdown: '解锁后新正文', images: [] },
    }, h.policy, h.signal)
    assert.equal(saved.snapshot.notes.a, '解锁后新正文')
  }

  // B) 外部叠加修改冲突锁
  {
    const h = recoveryHost()
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md', '用户外部改过的最新正文')
    h.setFile('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json', JSON.stringify({
      owner: 'crashed-host',
      operationId: 'op-conflict',
      request: 'd'.repeat(64),
      state: 'prepared',
      changes: [{ path: 'notes/a.md', before: { text: '原始正文', version: h.noteV }, after: '旧尝试正文' }],
      result: {},
    }))
    const safeRes = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'safe' }, h.policy, h.signal)
    assert.equal(safeRes.outcome, 'manual_unlock_required')
    assert.equal(safeRes.canForceUnlock, true)
    assert.deepEqual(safeRes.affectedPaths, ['notes/a.md'])
    assert.equal(h.files.get('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md')?.text, '用户外部改过的最新正文')

    const unlocked = await recoverMap(h.ctx, h.scope, { op: 'recoverMap', mapId: 'map-a', expectedWorkspaceKey: '/ws-rec', mode: 'force_unlock' }, h.policy, h.signal)
    assert.equal(unlocked.outcome, 'unlocked')
    assert.equal(unlocked.snapshot?.notes.a, '用户外部改过的最新正文')
    const fresh = await readSnapshot(createHostFiles(h.ctx, h.scope, h.signal), 'map-a')
    assert.equal(fresh.notes.a, '用户外部改过的最新正文')
  }
})

test('专题C #7: 单文件快速路径受 .transactions/active.json 跨进程并发锁保护，不绕过锁脏写且写后失败完整回退', async () => {
  // 1) 外部进程已持有 .transactions/active.json 时，单文件快路径必须拒绝且零修改 notes/a.md
  {
    const h = recoveryHost()
    const baseSnap = await readSnapshot(createHostFiles(h.ctx, h.scope, h.signal), 'map-a')
    h.setFile(
      '/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json',
      JSON.stringify({
        owner: 'mcp-live-writer',
        operationId: 'mcp-in-flight',
        request: 'e'.repeat(64),
        state: 'prepared',
        changes: [{ path: 'notes/a.md', before: { text: '原始正文', version: h.noteV }, after: 'MCP写入' }],
        result: {},
      }),
    )
    await assert.rejects(
      commitEdit(
        h.ctx,
        h.scope,
        {
          op: 'commitEdit',
          mapId: 'map-a',
          expectedWorkspaceKey: '/ws-rec',
          expectedFingerprint: baseSnap.fingerprint,
          operationId: 'fast-blocked-by-existing-lock',
          edit: { kind: 'details', nodeId: 'a', title: '甲', summary: '起点', markdown: '绝不能落盘的快路径正文', images: [] },
        },
        h.policy,
        h.signal,
      ),
      { code: 'recovery_required' },
    )
    assert.equal(h.files.get('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md')?.text, '原始正文')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), true)
  }

  // 2) 并发竞态窗口：快路径即将认领 active.json 的瞬间，另一进程抢先写入 active.json -> 拒绝写入且零修改 layout.json
  {
    const h = recoveryHost()
    const baseSnap = await readSnapshot(createHostFiles(h.ctx, h.scope, h.signal), 'map-a')
    const origWriteText = h.ctx.fs.writeText
    let injected = false
    h.ctx.fs.writeText = async (target: any, text: string, intent: any) => {
      if (!injected && target.targetKey.endsWith('/.transactions/active.json')) {
        injected = true
        h.setFile(target.targetKey, JSON.stringify({ owner: 'mcp-racer', state: 'prepared' }))
      }
      return origWriteText(target, text, intent)
    }
    await assert.rejects(
      commitEdit(
        h.ctx,
        h.scope,
        {
          op: 'commitEdit',
          mapId: 'map-a',
          expectedWorkspaceKey: '/ws-rec',
          expectedFingerprint: baseSnap.fingerprint,
          operationId: 'fast-race-layout',
          edit: {
            kind: 'layout',
            viewId: 'root',
            layout: {
              viewId: 'root',
              mode: 'vertical',
              nodes: [
                { nodeId: 'a', x: 50, y: 60, width: 236, manual: true },
                { nodeId: 'b', x: 320, y: 60, width: 236, manual: false },
              ],
              groups: [],
            },
          },
        },
        h.policy,
        h.signal,
      ),
      { code: 'recovery_required' },
    )
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/layout.json'), false, '抢锁失败后绝不能先写 layout.json 再报错')
  }

  // 3) 快路径写入 notes/a.md 后复核阶段发现其他文件并发变动 -> 依托标准 Journal 完整回退并释放锁
  {
    const h = recoveryHost()
    const baseSnap = await readSnapshot(createHostFiles(h.ctx, h.scope, h.signal), 'map-a')
    const origWriteText = h.ctx.fs.writeText
    let tampered = false
    h.ctx.fs.writeText = async (target: any, text: string, intent: any) => {
      const written = await origWriteText(target, text, intent)
      if (!tampered && target.targetKey.endsWith('/notes/a.md')) {
        tampered = true
        // 模拟写入后 map.json 版本被外部篡改，触发 buildCommittedState 复核失败
        h.setFile('/ws-rec/dsh-knowledge-maps/map-a/map.json', h.baseMapText, 'v-external-bump')
      }
      return written
    }
    await assert.rejects(
      commitEdit(
        h.ctx,
        h.scope,
        {
          op: 'commitEdit',
          mapId: 'map-a',
          expectedWorkspaceKey: '/ws-rec',
          expectedFingerprint: baseSnap.fingerprint,
          operationId: 'fast-post-write-rollback',
          edit: { kind: 'details', nodeId: 'a', title: '甲', summary: '起点', markdown: '会被回退的快路径正文', images: [] },
        },
        h.policy,
        h.signal,
      ),
      { code: 'failed_rolled_back' },
    )
    assert.equal(h.files.get('/ws-rec/dsh-knowledge-maps/map-a/notes/a.md')?.text, '原始正文')
    assert.equal(h.files.has('/ws-rec/dsh-knowledge-maps/map-a/.transactions/active.json'), false)
  }
})
