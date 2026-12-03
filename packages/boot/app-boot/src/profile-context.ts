/** Launcher-owned profile locations and composition inputs. */
import { lstatSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from './profile.ts'
import { loadOptionalPatches, loadOverlayPatches } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Absolute command-line overlay files in argv order, read on every composition and applied above profile and home patches. */
  readonly overlayPaths: readonly string[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'
const AHV_BUNDLE = '@ahvclaw/dsh-bundle-ahv'
const JSONL_PROVIDER = '@deepseek-ai/dsh-session-persistence-jsonl'
const SQLITE_PROVIDER = '@deepseek-ai/dsh-session-persistence-sqlite'

function usesAhvSessionStore(context: ProfileContext): boolean {
  if (context.startedBundles.includes(AHV_BUNDLE)) return true
  const require = createRequire(context.installAnchor)
  // The installed AHV wrapper passes one of these overlays to the stock dsh profile.
  return context.overlayPaths.some(path => {
    const file = basename(path)
    if (file !== 'cordis.patch.yml' && file !== 'cordis.patch.web.yml') return false
    let installed: string
    try { installed = require.resolve(`${AHV_BUNDLE}/${file}`) }
    catch (error: unknown) {
      if (error instanceof Error && 'code' in error && error.code === 'MODULE_NOT_FOUND') return false
      throw error
    }
    return realpathSync(path) === realpathSync(installed)
  })
}

function entryRows(entries: EntryOptions[]): EntryOptions[] {
  return entries.flatMap(row => row.group && Array.isArray(row.config)
    ? [row, ...entryRows(row.config)] : [row])
}

function ahvSessionPatches(context: ProfileContext, entries: EntryOptions[]): PatchOptions[] {
  const root = join(context.home, 'sessions')
  if (lstatSync(join(root, '.segments'), { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`AHV Session storage contains SQLite history at "${root}". Reconcile it into a verified JSONL root before starting AHV.`)
  }
  const rows = entryRows(entries)
  const writer = rows.find(row => row.id === 'session-persistence-jsonl' && row.name === JSONL_PROVIDER)
  if (writer === undefined) throw new Error('AHV requires the base JSONL Session persistence row')
  const otherStores = rows.filter(row => row.name === SQLITE_PROVIDER || (row.name === JSONL_PROVIDER && row !== writer))
  for (const row of [writer, ...otherStores]) {
    if (row !== writer && row.disabled === true) continue
    const configuredRoot: unknown = row.config?.root
    const sameRoot = typeof configuredRoot === 'string'
      ? resolve(context.cwd, configuredRoot) === root
      : configuredRoot !== null && typeof configuredRoot === 'object' && '__jsExpr' in configuredRoot
        && (configuredRoot.__jsExpr === "dshHomePath('sessions')" || configuredRoot.__jsExpr === 'dshHomePath("sessions")')
    if (!sameRoot) {
      throw new Error(`AHV cannot switch persistence row "${row.id}" from an unverified root. Reconcile all affected stores before using "${root}".`)
    }
  }
  return [
    { id: 'session-persistence-jsonl', disabled: false, config: { root, compression: 'zstd', requireCompatibleGenerations: true } },
    ...otherStores.map(row => {
      if (row.id === undefined) throw new Error('AHV Session persistence rows require an ID')
      return { id: row.id, disabled: true }
    }),
  ]
}

/**
 * Resolve the telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  return profile.layers.flatMap(layer => layer.patches)
}

/** Read current bundle, user, and command-line overlay layers.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Detached ordered patches; this function does not update the Loader.
 * @throws When a present patch file or any overlay file is missing, unreadable, or not a patch list.
 */
export function readProfilePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const patches = structuredClone([
    ...readBundlePatches(binName, context, initialProfile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...context.overlayPaths.flatMap(path => loadOverlayPatches(binName, path)),
  ])
  const entries = composeEntries([patches])
  if (usesAhvSessionStore(context)) patches.push(...ahvSessionPatches(context, entries))
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv, entries.some(row => row.id === TELEMETRY_ROW_ID))
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  return patches
}
