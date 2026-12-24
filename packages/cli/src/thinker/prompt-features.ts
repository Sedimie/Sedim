import type { DetectedContext, ModuleManifest } from '../planning/types'
import * as ui from '../showbaby/index'

function formatLabel(value: string): string {
  return value
    .split(/[-_]/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

/**
 * Generic feature selection runner that builds CLI prompts dynamically
 * from the module manifest without hardcoding any module-specific identifiers.
 */
export async function promptModuleFeatures(
  manifest: ModuleManifest,
  ctx: DetectedContext,
  options: { defaultUI?: string } = {},
): Promise<string[]> {
  const selectedFeatures: string[] = []
  const featureMeta = manifest.featureMeta
  const features = manifest.features as Record<string, string[] | undefined>

  // If the manifest provides featureMeta, use the rich metadata to drive prompts
  if (featureMeta && Object.keys(featureMeta).length > 0) {
    for (const [category, meta] of Object.entries(featureMeta)) {
      const categoryOptions = features[category]
      if (!categoryOptions || categoryOptions.length === 0) continue

      let promptMsg = meta.prompt || `Which ${category}?`
      if (category === 'ui' && ctx.framework.value !== 'nextjs') {
        promptMsg += ' (requires Next.js OR a React app alongside Express/Hono)'
      }

      const choices = categoryOptions.map(optKey => {
        const optMeta = meta.options?.[optKey]
        return {
          value: optKey,
          label: optMeta?.label ?? formatLabel(optKey),
          hint: optMeta?.hint,
        }
      })

      if (meta.type === 'multiselect') {
        const picked = await ui.multiselect(promptMsg, choices)
        selectedFeatures.push(...picked)
      } else {
        // Single select
        const finalChoices = meta.allowNone
          ? [{ value: 'none', label: 'None', hint: 'skip — add it later' }, ...choices]
          : choices

        const initialVal =
          category === 'ui' && options.defaultUI && categoryOptions.includes(options.defaultUI)
            ? options.defaultUI
            : undefined

        const picked = await ui.select(promptMsg, finalChoices, initialVal)
        if (picked !== 'none') {
          selectedFeatures.push(picked)

          // Check for sub-prompts (e.g. themed UI triggering themeVariant)
          const subPromptMeta = meta.subPrompts?.[picked]
          if (subPromptMeta?.options) {
            const subChoices = Object.entries(subPromptMeta.options).map(([subKey, subOpt]) => ({
              value: subKey,
              label: subOpt.label,
              hint: subOpt.hint,
            }))
            const subPicked = await ui.select(subPromptMeta.prompt, subChoices)
            if (subPicked && subPicked !== 'none') {
              selectedFeatures.push(subPicked)
            }
          }
        }
      }
    }
    return Array.from(new Set(selectedFeatures))
  }

  // Fallback for modules without explicit featureMeta: dynamically prompt based on manifest.features
  for (const [category, values] of Object.entries(features)) {
    if (!Array.isArray(values) || values.length === 0) continue

    const promptMsg = `Select ${formatLabel(category)}:`
    const choices = values.map(v => ({
      value: v,
      label: formatLabel(v),
    }))

    const picked = await ui.multiselect(promptMsg, choices, false)
    selectedFeatures.push(...picked)
  }

  return Array.from(new Set(selectedFeatures))
}

/**
 * Checks features given on the command line, and fills in the rest: what is installed stays,
 * then the configured UI style, then the first option of a question with one answer.
 */
export function resolveRequestedFeatures(
  manifest: ModuleManifest,
  requested: string[],
  installed: string[] = [],
  defaultUI?: string,
): string[] {
  const features = manifest.features as Record<string, string[] | undefined>
  const selected = [...new Set(requested)]
  const known = getAllManifestFeatures(manifest)
  const choices = Object.entries(features)
    .map(([group, options]) => `  ${group}: ${options?.join(', ')}`)
    .join('\n')

  const unknown = selected.filter(f => !known.includes(f))
  if (unknown.length > 0) {
    throw new Error(
      `${manifest.name} has no feature "${unknown.join('", "')}". Choose from:\n${choices}`,
    )
  }

  for (const [group, meta] of Object.entries(manifest.featureMeta ?? {})) {
    const options = features[group] ?? []
    const subs = Object.entries(meta.subPrompts ?? {})
    // a variant such as "minimal" also answers the question it belongs to
    for (const [parent, sub] of subs) {
      const names = Object.keys(sub.options ?? {})
      if (selected.some(f => names.includes(f)) && !selected.includes(parent)) selected.push(parent)
    }

    const picked = options.filter(o => selected.includes(o))
    const has = picked.length > 0 || options.some(o => installed.includes(o))
    if (meta.type === 'multiselect') {
      if (!has) throw new Error(`Say what to install with --with, separated by commas:\n${choices}`)
      continue
    }
    if (picked.length > 1) throw new Error(`Choose one ${group}, not ${picked.join(' and ')}.`)
    if (has || meta.allowNone) continue
    const choice =
      group === 'ui' && defaultUI && options.includes(defaultUI) ? defaultUI : options[0]
    if (choice) selected.push(choice)
  }

  for (const meta of Object.values(manifest.featureMeta ?? {})) {
    for (const [parent, sub] of Object.entries(meta.subPrompts ?? {})) {
      const names = Object.keys(sub.options ?? {})
      const answered = names.some(n => selected.includes(n) || installed.includes(n))
      if (selected.includes(parent) && !answered && names[0]) selected.push(names[0])
    }
  }
  return selected
}

/**
 * Generically flattens all features declared in a module manifest.
 * Used by the `plan` command to generate an exhaustive plan of all capabilities.
 */
export function getAllManifestFeatures(manifest: ModuleManifest): string[] {
  const result: string[] = []
  const features = manifest.features as Record<string, unknown>

  for (const val of Object.values(features)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          result.push(item)
        }
      }
    }
  }

  if (manifest.featureMeta) {
    for (const cat of Object.values(manifest.featureMeta)) {
      if (cat.subPrompts) {
        for (const sub of Object.values(cat.subPrompts)) {
          if (sub.options) {
            result.push(...Object.keys(sub.options))
          }
        }
      }
    }
  }

  return Array.from(new Set(result))
}
