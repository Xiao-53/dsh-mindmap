import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const katexCssPath = require.resolve('katex/dist/katex.min.css')
const upstreamCss = await readFile(katexCssPath, 'utf8')
const katexLicense = await readFile(resolve(dirname(katexCssPath), '../LICENSE'), 'utf8')
const css = upstreamCss.replace(/([^{}]+)\{([^{}]*)\}/g, (_rule, selector, declarations) => {
  if (selector.trim() === '@font-face') {
    const woff2 = /url\([^)]+\.woff2\)\s*format\(\s*["']?woff2["']?\s*\)/i.exec(declarations)?.[0]
    if (!woff2) throw new Error('KaTeX 字体样式缺少 WOFF2 格式声明')
    return '@font-face{' + declarations.replace(/src:[^;]+/, 'src:' + woff2) + '}'
  }
  return selector.split(',').map(part => '.dsh-atlas ' + part.trim()).join(',') + '{' + declarations + '}'
})
const mathStyles = await build({
  stdin: { contents: css, loader: 'css', resolveDir: dirname(katexCssPath) },
  bundle: true, minify: true, write: false, loader: { '.woff2': 'dataurl' },
})
const mathCss = '/*! KaTeX\n' + katexLicense + '\n*/\n' +
  mathStyles.outputFiles[0].text.replaceAll('KaTeX_', 'DSHAtlasKaTeX_')
for (const target of mathCss.matchAll(/url\(([^)]+)\)/g)) {
  if (!/^["']?data:/.test(target[1])) throw new Error('KaTeX 样式存在未内嵌资源')
}
const offline = await build({
  entryPoints: ['src/client/offline.tsx'], bundle: true, write: false,
  platform: 'browser', format: 'iife', target: 'es2023', jsx: 'automatic', minify: true,
  define: { '__NOTE_MATH_CSS__': JSON.stringify(mathCss), 'process.env.NODE_ENV': '"production"', '__OFFLINE_VIEWER__': '""' },
  loader: { '.css': 'text' },
})

export async function buildPlugin(name, outdir = 'lib') {
  const packageName = JSON.stringify(name)
  const skillDir = new URL('../src/server/prompts/mindmap/', import.meta.url)
  const skillBundle = {
    router: await readFile(new URL('SKILL.md', skillDir), 'utf8'),
    guides: {
      create: await readFile(new URL('references/create.md', skillDir), 'utf8'),
      edit: await readFile(new URL('references/edit.md', skillDir), 'utf8'),
      plots: await readFile(new URL('references/plots.md', skillDir), 'utf8'),
    },
  }
  const define = {
    __DSH_MINDMAP_PACKAGE_NAME__: packageName,
    __MINDMAP_SKILL_BUNDLE__: JSON.stringify(skillBundle),
  }
  await build({
    entryPoints: {
      index: 'src/index.ts',
      typert: 'src/typert.ts',
    },
    outdir,
    bundle: true,
    packages: 'external',
    platform: 'neutral',
    format: 'esm',
    target: 'es2023',
    jsx: 'automatic',
    define,
    loader: { '.css': 'text' },
  })

  // DSH 0.3.0-rc.2+ 的 /plugins 路由装载闭包工厂与托管样式元数据，不装载普通 ESM。
  // 依据官方 packages/client/web/src/platform.ts：宿主提供的共享模块保持 external，
  // 样式表通过 meta().stylesheets 交由宿主 DocumentStyles 按模块生命周期托管。
  const atlasCss = await readFile(new URL('../src/client/styles/atlas.css', import.meta.url), 'utf8')
  const darkCss = await readFile(new URL('../src/client/styles/dark.css', import.meta.url), 'utf8')
  const stylesheetsMeta =
    `meta: () => ({ stylesheets: { ` +
    `"src/client/styles/atlas.css": { text: () => ${JSON.stringify(atlasCss)} }, ` +
    `"src/client/styles/dark.css": { text: () => ${JSON.stringify(darkCss)} }, ` +
    `"src/client/styles/katex-math.css": { text: () => ${JSON.stringify(mathCss)} } ` +
    `} })`

  await build({
    entryPoints: ['src/client/index.tsx'],
    outfile: join(outdir, 'client.js'),
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2023',
    jsx: 'automatic',
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-client-store',
      'zod',
    ],
    define: {
      ...define,
      'process.env.NODE_ENV': '"production"',
      __OFFLINE_VIEWER__: JSON.stringify(offline.outputFiles[0].text),
    },
    loader: { '.css': 'text' },
    banner: { js: `window.__ModuleLoader__.load({ id: ${packageName}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;` },
    footer: { js: `return module.exports; }, ${stylesheetsMeta} });` },
  })
}

if (import.meta.main) {
  const { name } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  await buildPlugin(name)
}
