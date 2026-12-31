export * as LeanCommands from "./index.js"

import type { Register } from "../tui.js"

/** Commands and the rows of the group in /settings. Both lists are read again whenever a setting changes. */
export const register: Register = () => ({ commands: () => [], settings: () => [] })
