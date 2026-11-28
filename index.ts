import { Plugin } from "@opencode/plugin"
import { createSnapshotReader } from "./beads.js"
import { BeadsCurrent } from "./rpc.js"

export default Plugin.define({
  id: "beads_rust-sidebar",
  async setup(ctx) {
    const readSnapshot = createSnapshotReader()
    const registration = await ctx.rpc.register(BeadsCurrent, {
      get: async (_input, context) => readSnapshot(ctx.location.directory, context.signal),
    })
    return () => registration.dispose()
  },
})
