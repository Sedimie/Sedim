import { describe, expect, it } from 'vitest'
import { stripFeatureBlocks } from '../../src/thinker/feature-blocks'

const template = `import { a, type B } from './core/a.js'
import { c } from './core/c.js'
import { keep } from 'package'
// c is only mentioned here
export const x: B = 1
// #if totp
export const t = a()
// #if oauth-* | magic-link
export const both = c()
// #endif
// #endif
export const y = 2
`

describe('stripFeatureBlocks', () => {
  it('keeps only the blocks of selected features, and drops the imports nobody uses then', () => {
    expect(stripFeatureBlocks(template, [])).toBe(`import { type B } from './core/a.js'
import { keep } from 'package'
// c is only mentioned here
export const x: B = 1
export const y = 2
`.replace("import { keep } from 'package'\n", ''))
  })

  it('understands nesting, "or" and prefixes', () => {
    expect(stripFeatureBlocks(template, ['totp'])).toContain('const t =')
    expect(stripFeatureBlocks(template, ['totp'])).not.toContain('both')
    expect(stripFeatureBlocks(template, ['totp', 'oauth-github'])).toContain('both')
    expect(stripFeatureBlocks(template, ['oauth-github'])).not.toContain('both')
    expect(stripFeatureBlocks(template, ['totp', 'magic-link'])).not.toContain('#')
  })

  it('works on a Windows checkout', () => {
    const windows = template.replace(/\n/g, '\r\n')
    expect(stripFeatureBlocks(windows, ['totp'])).toBe(stripFeatureBlocks(template, ['totp']))
  })

  it('leaves files without blocks alone', () => {
    const plain = `import { unused } from './x'\n\n\n\nexport {}\n`
    expect(stripFeatureBlocks(plain, [])).toBe(plain)
  })

  it('refuses a template with an unclosed block', () => {
    expect(() => stripFeatureBlocks('// #if totp\nx', [])).toThrow('without an #endif')
    expect(() => stripFeatureBlocks('// #if totp\n// #endif\n// #endif', [])).toThrow('without an #if')
  })
})
