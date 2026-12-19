import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const sidebarConfigFileName = "beads_rust-stats-sidebar.json"

export interface SidebarSettings {
  renderAfterSidebar: boolean
}

export interface SidebarConfigLocation {
  directory: string
  env?: Record<string, string | undefined>
  home?: string
}

export type SidebarConfigScope = "project" | "global"

export interface SidebarConfigSelection {
  path: string
  scope: SidebarConfigScope
}

export interface ParsedSidebarConfig {
  settings: SidebarSettings
  problem?: string
}

export interface SidebarConfigResult {
  settings: SidebarSettings
  scope: SidebarConfigScope | "default"
  path?: string
  warning?: string
}

const defaultSettings: SidebarSettings = { renderAfterSidebar: false }
const maxSidebarConfigBytes = 64 * 1024

export function globalConfigDirectory(location: SidebarConfigLocation): string {
  const xdg = (location.env ?? process.env).XDG_CONFIG_HOME
  if (xdg) return join(xdg, "opencode")
  return join(location.home ?? homedir(), ".config", "opencode")
}

export function selectSidebarConfig(location: SidebarConfigLocation): SidebarConfigSelection | undefined {
  const project = join(location.directory, ".opencode", sidebarConfigFileName)
  if (isPresent(project)) return { path: project, scope: "project" }
  const global = join(globalConfigDirectory(location), sidebarConfigFileName)
  if (isPresent(global)) return { path: global, scope: "global" }
  return undefined
}

export function parseSidebarConfig(text: string): ParsedSidebarConfig {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { settings: { ...defaultSettings }, problem: `invalid JSON: ${detail}` }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { settings: { ...defaultSettings }, problem: "the root value must be an object" }
  }
  const renderAfterSidebar = (value as Record<string, unknown>).renderAfterSidebar
  if (renderAfterSidebar === undefined) return { settings: { ...defaultSettings } }
  if (typeof renderAfterSidebar !== "boolean") {
    return { settings: { ...defaultSettings }, problem: '"renderAfterSidebar" must be a boolean' }
  }
  return { settings: { renderAfterSidebar } }
}

export function loadSidebarConfig(location: SidebarConfigLocation): SidebarConfigResult {
  const selection = selectSidebarConfig(location)
  if (!selection) return { settings: { ...defaultSettings }, scope: "default" }
  let text: string
  try {
    const info = statSync(selection.path)
    if (!info.isFile()) {
      return {
        settings: { ...defaultSettings },
        scope: selection.scope,
        path: selection.path,
        warning: `Failed to read ${selection.path}: not a regular file. Using the default sidebar placement.`,
      }
    }
    if (info.size > maxSidebarConfigBytes) {
      return {
        settings: { ...defaultSettings },
        scope: selection.scope,
        path: selection.path,
        warning: `Failed to read ${selection.path}: file is too large (maximum ${maxSidebarConfigBytes} bytes). Using the default sidebar placement.`,
      }
    }
    text = readFileSync(selection.path, "utf8")
  } catch (error) {
    if (isAbsent(error)) return { settings: { ...defaultSettings }, scope: "default" }
    const detail = error instanceof Error ? error.message : String(error)
    return {
      settings: { ...defaultSettings },
      scope: selection.scope,
      path: selection.path,
      warning: `Failed to read ${selection.path}: ${detail}. Using the default sidebar placement.`,
    }
  }
  const parsed = parseSidebarConfig(text)
  if (parsed.problem) {
    return {
      settings: parsed.settings,
      scope: selection.scope,
      path: selection.path,
      warning: `Ignoring ${selection.path}: ${parsed.problem}. Using the default sidebar placement.`,
    }
  }
  return { settings: parsed.settings, scope: selection.scope, path: selection.path }
}

export function sidebarPlacement(renderAfterSidebar: boolean): { append: "sidebar.content" } | { after: "sidebar.content" } {
  return renderAfterSidebar ? { after: "sidebar.content" } : { append: "sidebar.content" }
}

export interface SidebarConfigLifecycleOptions {
  location: SidebarConfigLocation
  claim: (placement: ReturnType<typeof sidebarPlacement>) => () => void
  warn: (warning: string) => void
  onLocationShutdown: (handler: (event: { location?: { directory: string } }) => void) => () => void
}

export function setupSidebarConfigLifecycle(options: SidebarConfigLifecycleOptions): () => void {
  let remove: (() => void) | undefined
  const apply = () => {
    const config = loadSidebarConfig(options.location)
    if (config.warning) options.warn(config.warning)
    remove?.()
    remove = options.claim(sidebarPlacement(config.settings.renderAfterSidebar))
  }
  apply()
  const stop = options.onLocationShutdown((event) => {
    if (event.location?.directory === options.location.directory) apply()
  })
  return () => {
    stop()
    remove?.()
    remove = undefined
  }
}

function isAbsent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
}

// A path that cannot be inspected (for example behind an unsearchable or
// non-directory parent) still counts as present so loading reports the
// error instead of silently falling through to the next config file.
function isPresent(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (error) {
    return !isAbsent(error)
  }
}
