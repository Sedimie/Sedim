import path from 'node:path'
import type { DetectedContext } from '../planning/types'
import { exists } from '../shared/fs'
import { loadPlanConfig } from '../thinker/load-plan-config'
import { resolveTemplate } from '../thinker/resolve-template'
import { editedFilesNote, installedFeatures, installedModules } from '../writer/stamped'
import { writeFile } from '../writer/write-file'

/** Connects the other installed modules with the one that was just added. Returns what it did, for the report. */
export async function refreshLinks(ctx: DetectedContext, added: string): Promise<string[]> {
  const root = ctx.projectRoot
  const notes: string[] = []
  for (const name of Object.keys(await installedModules(root))) {
    if (name === added) continue
    const features = await installedFeatures(root, name)
    const { templates } = await loadPlanConfig(name, ctx, features)
    const files = templates
      .filter(t => t.links)
      .map(t => ({ ...t, path: t.outputPath(ctx), overwriteStrategy: 'skip' as const }))
    if (!files[0]) continue
    if (!(await exists(path.join(root, files[0].path)))) {
      notes.push(`${name} has no ${files[0].path}, so it is not connected to other modules. sedim upgrade ${name} brings it`)
      continue
    }
    let isChanged = false
    for (const file of files) {
      const content = await resolveTemplate(file.templateKey, ctx, [...features, ...(file.links ?? [])])
      const result = await writeFile(root, { ...file, content })
      if (result === 'kept-edited') notes.push(editedFilesNote([file.path]))
      else if (result !== 'skipped') isChanged = true
    }
    if (isChanged) notes.push(`${name} is now connected with ${added}, in ${files[0].path}`)
  }
  return notes
}
