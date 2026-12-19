import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import {
  loadSidebarConfig,
  parseSidebarConfig,
  selectSidebarConfig,
  setupSidebarConfigLifecycle,
  sidebarConfigFileName,
  sidebarPlacement,
} from "./config.ts"

interface Fixture {
  root: string
  project: string
  home: string
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "beads-sidebar-config-"))
  const project = join(root, "project")
  const home = join(root, "home")
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  return { root, project, home }
}

function cleanup(f: Fixture) {
  rmSync(f.root, { recursive: true, force: true })
}

function projectConfigPath(f: Fixture): string {
  return join(f.project, ".opencode", sidebarConfigFileName)
}

function homeConfigPath(f: Fixture): string {
  return join(f.home, ".config", "opencode", sidebarConfigFileName)
}

function writeProjectConfig(f: Fixture, text: string) {
  mkdirSync(join(f.project, ".opencode"), { recursive: true })
  writeFileSync(projectConfigPath(f), text)
}

function writeHomeConfig(f: Fixture, text: string) {
  mkdirSync(join(f.home, ".config", "opencode"), { recursive: true })
  writeFileSync(homeConfigPath(f), text)
}

describe("sidebar config selection", () => {
  test("selects nothing when neither config file exists", () => {
    const f = fixture()
    try {
      assert.equal(selectSidebarConfig({ directory: f.project, env: {}, home: f.home }), undefined)
    } finally {
      cleanup(f)
    }
  })

  test("selects the project config before the global config", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, "{}")
      writeHomeConfig(f, "{}")
      assert.deepEqual(selectSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        path: projectConfigPath(f),
        scope: "project",
      })
    } finally {
      cleanup(f)
    }
  })

  test("selects the global config when the project config is absent", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, "{}")
      assert.deepEqual(selectSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        path: homeConfigPath(f),
        scope: "global",
      })
    } finally {
      cleanup(f)
    }
  })

  test("uses XDG_CONFIG_HOME for the global config", () => {
    const f = fixture()
    try {
      const xdg = join(f.root, "xdg")
      mkdirSync(join(xdg, "opencode"), { recursive: true })
      writeFileSync(join(xdg, "opencode", sidebarConfigFileName), "{}")
      writeHomeConfig(f, "{}")
      assert.deepEqual(selectSidebarConfig({ directory: f.project, env: { XDG_CONFIG_HOME: xdg }, home: f.home }), {
        path: join(xdg, "opencode", sidebarConfigFileName),
        scope: "global",
      })
    } finally {
      cleanup(f)
    }
  })

  test("falls back to the home config directory when XDG_CONFIG_HOME is unset or empty", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, "{}")
      for (const env of [{}, { XDG_CONFIG_HOME: "" }]) {
        assert.deepEqual(selectSidebarConfig({ directory: f.project, env, home: f.home }), {
          path: homeConfigPath(f),
          scope: "global",
        })
      }
    } finally {
      cleanup(f)
    }
  })
})

describe("sidebar config parsing", () => {
  test("parses boolean renderAfterSidebar values and defaults a missing property to false", () => {
    assert.deepEqual(parseSidebarConfig('{"renderAfterSidebar": true}'), { settings: { renderAfterSidebar: true } })
    assert.deepEqual(parseSidebarConfig('{"renderAfterSidebar": false}'), { settings: { renderAfterSidebar: false } })
    assert.deepEqual(parseSidebarConfig("{}"), { settings: { renderAfterSidebar: false } })
  })

  test("reports malformed JSON", () => {
    const parsed = parseSidebarConfig("{ nope")
    assert.deepEqual(parsed.settings, { renderAfterSidebar: false })
    assert.match(parsed.problem ?? "", /invalid JSON/)
  })

  test("reports null, array, and scalar roots", () => {
    for (const text of ["null", "[]", "[1]", '"text"', "42", "true"]) {
      const parsed = parseSidebarConfig(text)
      assert.deepEqual(parsed.settings, { renderAfterSidebar: false })
      assert.match(parsed.problem ?? "", /must be an object/)
    }
  })

  test("reports a non-boolean renderAfterSidebar property", () => {
    for (const text of ['{"renderAfterSidebar": "true"}', '{"renderAfterSidebar": 1}', '{"renderAfterSidebar": null}']) {
      const parsed = parseSidebarConfig(text)
      assert.deepEqual(parsed.settings, { renderAfterSidebar: false })
      assert.match(parsed.problem ?? "", /"renderAfterSidebar" must be a boolean/)
    }
  })

  test("ignores unknown keys", () => {
    assert.deepEqual(parseSidebarConfig('{"unknown": true}'), { settings: { renderAfterSidebar: false } })
    assert.deepEqual(parseSidebarConfig('{"unknown": [1], "renderAfterSidebar": true}'), { settings: { renderAfterSidebar: true } })
  })
})

describe("sidebar config loading", () => {
  test("defaults to append when no config files exist", () => {
    const f = fixture()
    try {
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: false },
        scope: "default",
      })
    } finally {
      cleanup(f)
    }
  })

  test("loads the project config", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, '{"renderAfterSidebar": false}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: false },
        scope: "project",
        path: projectConfigPath(f),
      })
      writeProjectConfig(f, '{"renderAfterSidebar": true}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: true },
        scope: "project",
        path: projectConfigPath(f),
      })
    } finally {
      cleanup(f)
    }
  })

  test("loads the global config when the project config is absent", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, '{"renderAfterSidebar": false}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: false },
        scope: "global",
        path: homeConfigPath(f),
      })
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: true },
        scope: "global",
        path: homeConfigPath(f),
      })
    } finally {
      cleanup(f)
    }
  })

  test("replaces the global config with the project config instead of merging", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, '{"renderAfterSidebar": false}')
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: false },
        scope: "project",
        path: projectConfigPath(f),
      })
      writeProjectConfig(f, '{"renderAfterSidebar": true}')
      writeHomeConfig(f, '{"renderAfterSidebar": false}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: true },
        scope: "project",
        path: projectConfigPath(f),
      })
    } finally {
      cleanup(f)
    }
  })

  test("treats a project config without renderAfterSidebar as false and still overrides the global config", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, '{"unrelated": true}')
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      assert.deepEqual(loadSidebarConfig({ directory: f.project, env: {}, home: f.home }), {
        settings: { renderAfterSidebar: false },
        scope: "project",
        path: projectConfigPath(f),
      })
    } finally {
      cleanup(f)
    }
  })

  test("warns and falls back to append for malformed project JSON", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, "{ nope")
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.equal(result.path, projectConfigPath(f))
      assert.match(result.warning ?? "", /invalid JSON/)
      assert.ok(result.warning?.includes(projectConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("warns and falls back to append for an invalid global config", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, '[{"renderAfterSidebar": true}]')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "global")
      assert.equal(result.path, homeConfigPath(f))
      assert.match(result.warning ?? "", /must be an object/)
      assert.ok(result.warning?.includes(homeConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("never falls back to the global config when the project config is invalid", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, "{ nope")
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.ok(result.warning)
    } finally {
      cleanup(f)
    }
  })

  test("never falls back to the global config when the project config is unreadable", () => {
    const f = fixture()
    try {
      mkdirSync(projectConfigPath(f), { recursive: true })
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.equal(result.path, projectConfigPath(f))
      assert.match(result.warning ?? "", /Failed to read/)
      assert.ok(result.warning?.includes(projectConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("warns and never applies the global config when the project config path cannot be searched", () => {
    const f = fixture()
    try {
      writeFileSync(join(f.project, ".opencode"), "not a directory")
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.equal(result.path, projectConfigPath(f))
      assert.match(result.warning ?? "", /Failed to read/)
      assert.ok(result.warning?.includes(projectConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("warns and never applies the global config when the project config is not a regular file", () => {
    const f = fixture()
    try {
      mkdirSync(join(f.project, ".opencode"), { recursive: true })
      symlinkSync("/dev/null", projectConfigPath(f))
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.equal(result.path, projectConfigPath(f))
      assert.match(result.warning ?? "", /not a regular file/)
      assert.ok(result.warning?.includes(projectConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("warns and never applies the global config when the project config is too large", () => {
    const f = fixture()
    try {
      writeProjectConfig(f, `{"renderAfterSidebar": true}${" ".repeat(64 * 1024)}`)
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "project")
      assert.equal(result.path, projectConfigPath(f))
      assert.match(result.warning ?? "", /file is too large/)
      assert.ok(result.warning?.includes(projectConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })

  test("warns instead of silently defaulting when the global config path cannot be searched", () => {
    const f = fixture()
    try {
      writeFileSync(join(f.home, ".config"), "not a directory")
      const result = loadSidebarConfig({ directory: f.project, env: {}, home: f.home })
      assert.equal(result.settings.renderAfterSidebar, false)
      assert.equal(result.scope, "global")
      assert.equal(result.path, homeConfigPath(f))
      assert.match(result.warning ?? "", /Failed to read/)
      assert.ok(result.warning?.includes(homeConfigPath(f)))
    } finally {
      cleanup(f)
    }
  })
})

describe("sidebar placement mapping", () => {
  test("maps renderAfterSidebar to the slot placement", () => {
    assert.deepEqual(sidebarPlacement(false), { append: "sidebar.content" })
    assert.deepEqual(sidebarPlacement(true), { after: "sidebar.content" })
  })
})

type TestPlacement = ReturnType<typeof sidebarPlacement>
type ShutdownEvent = { location?: { directory: string } }

function configLifecycle(f: Fixture) {
  const handlers = new Set<(event: ShutdownEvent) => void>()
  const claims: Array<{ placement: TestPlacement; active: boolean }> = []
  const warnings: string[] = []
  const stop = setupSidebarConfigLifecycle({
    location: { directory: f.project, env: {}, home: f.home },
    claim: (placement) => {
      const claim = { placement, active: true }
      claims.push(claim)
      return () => {
        claim.active = false
      }
    },
    warn: (warning) => warnings.push(warning),
    onLocationShutdown: (handler) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  })
  return {
    claims,
    warnings,
    activePlacements: () => claims.filter((claim) => claim.active).map((claim) => claim.placement),
    listenerCount: () => handlers.size,
    reload(directory = f.project) {
      for (const handler of [...handlers]) handler({ location: { directory } })
    },
    stop,
  }
}

describe("sidebar config reload lifecycle", () => {
  test("applies successive same-process config transitions and disposes replaced claims", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      const lifecycle = configLifecycle(f)
      try {
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(true)])

        writeProjectConfig(f, '{"renderAfterSidebar": false}')
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])

        writeProjectConfig(f, '{"renderAfterSidebar": true}')
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(true)])

        rmSync(projectConfigPath(f))
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(true)])

        writeHomeConfig(f, '{"renderAfterSidebar": false}')
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])

        rmSync(homeConfigPath(f))
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])
        assert.deepEqual(lifecycle.warnings, [])

        writeHomeConfig(f, '{"renderAfterSidebar": true}')
        writeProjectConfig(f, "{ nope")
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])
        assert.match(lifecycle.warnings[0] ?? "", /invalid JSON/)
        assert.ok(lifecycle.warnings[0]?.includes(projectConfigPath(f)))

        writeProjectConfig(f, '{"renderAfterSidebar": true}')
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(true)])

        rmSync(projectConfigPath(f))
        writeHomeConfig(f, "{ nope")
        lifecycle.reload()
        assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])
        assert.match(lifecycle.warnings[1] ?? "", /invalid JSON/)
        assert.ok(lifecycle.warnings[1]?.includes(homeConfigPath(f)))

        assert.equal(lifecycle.claims.length, 9)
        assert.equal(lifecycle.claims.filter((claim) => !claim.active).length, 8)
      } finally {
        lifecycle.stop()
      }
    } finally {
      cleanup(f)
    }
  })

  test("warns during setup, ignores other locations, and cleans up the listener and claim", () => {
    const f = fixture()
    try {
      writeHomeConfig(f, '{"renderAfterSidebar": true}')
      writeProjectConfig(f, "{ nope")
      const lifecycle = configLifecycle(f)
      assert.deepEqual(lifecycle.activePlacements(), [sidebarPlacement(false)])
      assert.equal(lifecycle.warnings.length, 1)
      assert.ok(lifecycle.warnings[0]?.includes(projectConfigPath(f)))

      lifecycle.reload(join(f.root, "other"))
      assert.equal(lifecycle.claims.length, 1)
      assert.equal(lifecycle.warnings.length, 1)

      lifecycle.stop()
      assert.deepEqual(lifecycle.activePlacements(), [])
      assert.equal(lifecycle.listenerCount(), 0)
      lifecycle.reload()
      assert.equal(lifecycle.claims.length, 1)
    } finally {
      cleanup(f)
    }
  })
})
