/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { For, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { hiddenSnapshot, type Snapshot } from "./beads.js"
import { setupSidebarConfigLifecycle } from "./config.js"
import { epicSummaryLine, statisticLine, taskLine } from "./display.js"
import { createI18n } from "./i18n.js"
import { BeadsCurrent } from "./rpc.js"

export default Plugin.define({
  id: "beads_rust-sidebar-tui",
  setup(ctx) {
    const i18n = createI18n()
    const labelWidth = Math.max(...i18n.statuses.map((label) => label.length))
    const location = ctx.location ?? ctx.data.location.default()
    const [snapshot, setSnapshot] = createStore<Snapshot>(hiddenSnapshot())
    let disposed = false
    let sequence = 0
    const FAST_POLL_MS = 5000
    const SLOW_POLL_MS = 30000

    async function refresh() {
      const request = ++sequence
      try {
        const next = await ctx.client.rpc(BeadsCurrent).get({}, { location }) as Snapshot
        if (!disposed && request === sequence) setSnapshot(reconcile(next, { key: "id" }))
      } catch {
        if (!disposed && request === sequence) setSnapshot(reconcile(hiddenSnapshot(), { key: "id" }))
      }
    }

    const stopConfig = setupSidebarConfigLifecycle({
      location: { directory: location.directory },
      warn: (warning) =>
        ctx.ui.toast.show({ title: "beads_rust-stats-sidebar", message: warning, variant: "warning" }),
      // /reload does not rerun an unchanged TUI plugin, but it does emit location.shutdown.
      onLocationShutdown: (handler) => ctx.data.on("location.shutdown", handler),
      claim: (placement) => ctx.ui.slot({
        ...placement,
        render: () => (
          <Show when={snapshot.available}>
            <box flexDirection="column">
              <text fg={ctx.theme.text.base}><b>Beads</b></text>
              <text fg={ctx.theme.text.muted}>
                {statisticLine(i18n.statuses[0], snapshot.open, snapshot.total, labelWidth)}
              </text>
              <Show when={snapshot.inProgress > 0}>
                <text fg={ctx.theme.text.muted}>
                  {statisticLine(i18n.statuses[1], snapshot.inProgress, snapshot.total, labelWidth)}
                </text>
              </Show>
              <Show when={snapshot.blocked > 0}>
                <text fg={ctx.theme.text.muted}>
                  {statisticLine(i18n.statuses[2], snapshot.blocked, snapshot.total, labelWidth)}
                </text>
              </Show>
              <Show when={snapshot.deferred > 0}>
                <text fg={ctx.theme.text.muted}>
                  {statisticLine(i18n.statuses[3], snapshot.deferred, snapshot.total, labelWidth)}
                </text>
              </Show>
              <text fg={ctx.theme.text.muted}>
                {statisticLine(i18n.statuses[4], snapshot.closed, snapshot.total, labelWidth)}
              </text>
              <Show when={snapshot.epicsReady > 0}>
                <text fg={ctx.theme.text.muted}>{i18n.epicsReady(snapshot.epicsReady)}</text>
              </Show>
              <Show when={snapshot.plan}>
                {(plan) => (
                  <box flexDirection="column" paddingTop={1}>
                    <Show when={plan().kind === "epic"}>
                      <text fg={ctx.theme.text.muted}>{epicSummaryLine(plan().epicId ?? "", plan().done ?? 0, plan().total ?? 0)}</text>
                    </Show>
                    <For each={plan().tasks}>
                      {(task) => (
                        <text fg={ctx.theme.text.muted}>
                          {taskLine(task.status, task.title)}
                        </text>
                      )}
                    </For>
                  </box>
                )}
              </Show>
            </box>
          </Show>
        ),
      }),
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      await refresh()
      if (!disposed) {
        const interval = snapshot.available ? FAST_POLL_MS : SLOW_POLL_MS
        timer = setTimeout(() => void poll(), interval)
      }
    }
    void poll()
    return () => {
      disposed = true
      sequence++
      if (timer) clearTimeout(timer)
      stopConfig()
    }
  },
})
