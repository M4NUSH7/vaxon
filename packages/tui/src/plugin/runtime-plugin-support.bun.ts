import { ensurePluginRuntime, provides } from "@vaxon/plugin/runtime"
import { Plugin, PluginContextProvider, usePlugin } from "@vaxon/plugin/tui"
import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"

const tui = { Plugin, PluginContextProvider, usePlugin }
ensurePluginRuntime()
ensureRuntimePluginSupport({
  // Plugins written for the stock tool import its scope and get the same copy.
  additional: { "@vaxon/plugin/tui": tui, "@opencode/plugin/tui": tui },
  preserve: provides,
})
