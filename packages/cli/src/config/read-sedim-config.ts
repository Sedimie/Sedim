import path from 'node:path'
import type { Node as MorphNode } from 'ts-morph'
import type { SedimConfig } from '../planning/types'
import { SEDIM_CONFIG_CACHE, SEDIM_CONFIG_FILE } from '../shared/constants'
import { DetectionError } from '../shared/errors'
import { exists, readJSON, readText } from '../shared/fs'
import { loadTsMorph } from '../shared/tsmorph'
import { validateSedimConfig } from './validate-sedim-config'

const DETECTED_KEYS = ['framework', 'orm', 'db', 'language', 'moduleSystem'] as const

// Reads sedim.config.ts itself, so edits to it count. Values the user changed since
// init are returned as overrides. The rest keep following detection, so an old config
// does not hide a framework or ORM that was added later.
export async function readSedimConfig(projectRoot: string): Promise<SedimConfig> {
  if (!(await isSedimInitialised(projectRoot))) {
    throw new DetectionError(
      `sedim.config.ts not found. Have you run sedim init?`,
      undefined,
      `Run \`sedim init\` to set up sedim in this project.`,
    )
  }

  const config = await parseConfig(await readText(path.join(projectRoot, SEDIM_CONFIG_FILE)))
  validateSedimConfig(config)

  // .sedim/config.json holds what init wrote. Without it every value counts as chosen.
  const written = await readJSON<Partial<SedimConfig>>(
    path.join(projectRoot, SEDIM_CONFIG_CACHE),
  ).catch((): Partial<SedimConfig> => ({}))

  const edited: Record<string, unknown> = {}
  for (const key of DETECTED_KEYS) {
    if (config[key] !== written[key] && config[key] !== 'unknown') edited[key] = config[key]
  }
  const { apiDir, ...structure } = config.sourceStructure
  const before = written.sourceStructure
  if (before && before.apiDir !== apiDir) edited['codeArchitecture'] = { apiDir }
  if (
    before &&
    (before.srcDir !== structure.srcDir ||
      JSON.stringify(before.routeEntrypoints) !== JSON.stringify(structure.routeEntrypoints))
  ) {
    edited['structure'] = structure
  }

  return { ...config, overrides: { ...edited, ...config.overrides } }
}

export async function isSedimInitialised(projectRoot: string): Promise<boolean> {
  return exists(path.join(projectRoot, SEDIM_CONFIG_FILE))
}

// Reads the default export without running the file.
async function parseConfig(source: string): Promise<unknown> {
  const { Project, Node } = await loadTsMorph()

  const evaluate = (node: MorphNode | undefined): unknown => {
    if (Node.isAsExpression(node) || Node.isSatisfiesExpression(node)) {
      return evaluate(node.getExpression())
    }
    if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
      return node.getLiteralValue()
    }
    if (Node.isTrueLiteral(node)) return true
    if (Node.isFalseLiteral(node)) return false
    if (Node.isNullLiteral(node)) return null
    if (Node.isNumericLiteral(node)) return node.getLiteralValue()
    if (Node.isArrayLiteralExpression(node)) return node.getElements().map(evaluate)
    if (Node.isObjectLiteralExpression(node)) {
      return Object.fromEntries(
        node.getProperties().map(prop => {
          if (!Node.isPropertyAssignment(prop)) throw unreadable(prop.getText())
          const name = prop.getNameNode()
          return [
            Node.isStringLiteral(name) ? name.getLiteralValue() : name.getText(),
            evaluate(prop.getInitializer()),
          ]
        }),
      )
    }
    throw unreadable(node?.getText() ?? 'an empty value')
  }

  const file = new Project({ useInMemoryFileSystem: true }).createSourceFile('config.ts', source)
  const exported = file.getExportAssignment(e => !e.isExportEquals())?.getExpression()
  if (!exported) {
    throw new DetectionError('sedim.config.ts has no default export', undefined, REINIT)
  }
  return evaluate(
    Node.isIdentifier(exported)
      ? file.getVariableDeclaration(exported.getText())?.getInitializer()
      : exported,
  )
}

const REINIT = 'Fix the file, or run `sedim init --force` to write a new one.'

function unreadable(text: string): DetectionError {
  return new DetectionError(
    `sedim.config.ts can only hold plain values, but found: ${text.slice(0, 80)}`,
    undefined,
    REINIT,
  )
}
