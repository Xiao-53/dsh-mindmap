import { access, readdir, readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeTier1Metrics, computeTier3BatchReport } from '../src/shared/map-quality.ts'

function printUsage() {
  console.error(
    '用法: node --experimental-strip-types scripts/eval-mindmap.mjs <导图目录或工作区根目录...> [--json]',
  )
}

async function exists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function discoverMapDirs(inputPath) {
  const abs = resolve(inputPath)
  if (await exists(join(abs, 'map.json'))) {
    return [abs]
  }
  const nestedMapsRoot = join(abs, 'dsh-knowledge-maps')
  const scanRoot = (await exists(nestedMapsRoot)) ? nestedMapsRoot : abs
  const entries = await readdir(scanRoot, { withFileTypes: true })
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.')) continue
    const candidate = join(scanRoot, entry.name)
    if (await exists(join(candidate, 'map.json'))) {
      found.push(candidate)
    }
  }
  return found.sort()
}

async function loadMapEntry(mapDir) {
  const map = JSON.parse(await readFile(join(mapDir, 'map.json'), 'utf8'))
  const notes = {}
  for (const node of map.nodes ?? []) {
    if (!node.notePath) continue
    const noteAbs = join(mapDir, node.notePath)
    if (await exists(noteAbs)) {
      notes[node.id] = await readFile(noteAbs, 'utf8')
    }
  }
  // 兼容扫描 notes/<nodeId>.md（即使 map.json 暂未记录或补充校验）
  const notesDir = join(mapDir, 'notes')
  if (await exists(notesDir)) {
    for (const entry of await readdir(notesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const nodeId = basename(entry.name, '.md')
      if (!(nodeId in notes)) {
        notes[nodeId] = await readFile(join(notesDir, entry.name), 'utf8')
      }
    }
  }
  return { mapDir, map, notes }
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`
}

async function main() {
  const rawArgs = process.argv.slice(2)
  let jsonMode = false
  const targets = []
  for (const arg of rawArgs) {
    if (arg === '--json') jsonMode = true
    else if (arg === '--help' || arg === '-h') {
      printUsage()
      process.exit(0)
    } else if (arg.startsWith('-')) {
      console.error(`未知参数: ${arg}`)
      printUsage()
      process.exit(1)
    } else {
      targets.push(arg)
    }
  }

  if (targets.length === 0) {
    printUsage()
    process.exit(1)
  }

  const mapDirSet = new Set()
  for (const target of targets) {
    for (const dir of await discoverMapDirs(target)) {
      mapDirSet.add(dir)
    }
  }
  const mapDirs = [...mapDirSet]
  if (mapDirs.length === 0) {
    console.error('未找到任何包含 map.json 的导图目录。')
    process.exit(1)
  }

  const loaded = []
  for (const dir of mapDirs) {
    loaded.push(await loadMapEntry(dir))
  }

  const tier1 = loaded.map(({ mapDir, map, notes }) => ({
    mapDir,
    ...computeTier1Metrics(map, notes),
  }))
  const tier3 = computeTier3BatchReport(loaded.map(({ map, notes }) => ({ map, notes })))

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({ maps: tier1, tier3 }, null, 2)}\n`)
    return
  }

  console.log(`=== Tier 1 单图确定性质量体检（共 ${tier1.length} 张）===`)
  for (const m of tier1) {
    console.log(
      `\n[${m.mapId}] ${m.title} (${m.nodeCount} 节点 / ${m.viewCount} 视图 / ${m.groupCount} 分组 / ${m.relationCount} 连线)`,
    )
    console.log(
      `  静默坏图块=${m.silentBadPlots}  坏公式=${m.invalidKatexCount}  零边视图=${m.zeroEdgeViews}  超载节点=${m.overloadedNodes}`,
    )
    console.log(
      `  视图健康率=${pct(m.healthyViewRatio)}  分组健康率=${pct(m.healthyGroupRatio)}  窄卡适配=${pct(m.cardFitRatio)}  短标签适配=${pct(m.edgeLabelFitRatio)}`,
    )
    console.log(
      `  非单色视图=${pct(m.nonMonochromeViewRatio)}  图标种类=${m.distinctIconCount}  父节点正文覆盖=${pct(m.parentNoteCoverage)}`,
    )
    if (m.warnings.length === 0) {
      console.log('  软告警: 无')
    } else {
      console.log(`  软告警 (${m.warnings.length}):`)
      for (const w of m.warnings) {
        console.log(`    - [${w.severity}] ${w.code} (${w.scope}): ${w.message}`)
      }
    }
  }

  console.log('\n=== Tier 3 跨题材反模板与拓扑离散度汇总 ===')
  console.log(`  样本数=${tier3.mapCount}`)
  console.log(`  分组标题套壳率=${pct(tier3.boilerplateHeadingRate)}`)
  console.log(`  7维 Z-score 跨图平均欧氏距离=${tier3.crossGenreDispersion.toFixed(3)}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
