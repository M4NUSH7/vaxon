export const available = true

export async function resolveBinary() {
  return process.env.VAXON_PTY_BIN || "opencode-pty"
}
