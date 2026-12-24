// Templates mark code that only some features need:
//
//   // #if totp
//   ...
//   // #endif
//
// `|` means or, and `oauth-*` matches every feature that starts with `oauth-`.
// An older CLI does not know these lines and leaves the whole file in, which also works.

const IF = /^\s*\/\/ #if (.+)$/
const ENDIF = /^\s*\/\/ #endif\s*$/

export function stripFeatureBlocks(content: string, features: string[]): string {
  if (!/^\s*\/\/ #if /m.test(content)) return content
  content = content.replace(/\r\n/g, '\n') // a Windows checkout

  const matches = (condition: string) =>
    condition
      .split('|')
      .map(c => c.trim())
      .some(c =>
        c.endsWith('*') ? features.some(f => f.startsWith(c.slice(0, -1))) : features.includes(c),
      )

  const open: boolean[] = []
  const kept: string[] = []
  for (const line of content.split('\n')) {
    const condition = line.match(IF)?.[1]
    if (condition !== undefined) open.push(matches(condition))
    else if (ENDIF.test(line)) {
      if (open.pop() === undefined) throw new Error('Template has an #endif without an #if')
    } else if (open.every(Boolean)) kept.push(line)
  }
  if (open.length > 0) throw new Error('Template has an #if without an #endif')

  return dropUnusedImports(kept.join('\n').replace(/\n{3,}/g, '\n\n'))
}

// Files of unselected features are not installed, so an import left over from a removed block would not resolve.
function dropUnusedImports(content: string): string {
  const imports = /^import (type )?\{([^}]*)\} from (['"][^'"]+['"])\n/gm
  const code = content
    .replace(imports, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '')

  return content.replace(imports, (whole, type: string | undefined, list: string, from: string) => {
    const names = list
      .split(',')
      .map(n => n.trim())
      .filter(Boolean)
    const used = names.filter(n => new RegExp(`\\b${n.split(/\s+/).at(-1)}\\b`).test(code))
    if (used.length === names.length) return whole
    if (used.length === 0) return ''
    const line = `import ${type ?? ''}{ ${used.join(', ')} } from ${from}\n`
    return line.length <= 120
      ? line
      : `import ${type ?? ''}{\n  ${used.join(',\n  ')},\n} from ${from}\n`
  })
}
