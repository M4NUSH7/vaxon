import path from "node:path"
import { VAXON_CHANNEL } from "./version"

export function databasePath(data: string) {
  const filename =
    process.env.VAXON_DB ??
    (["latest", "dev", "beta", "next", "prod"].includes(VAXON_CHANNEL) ||
    process.env.VAXON_DISABLE_CHANNEL_DB === "1" ||
    process.env.VAXON_DISABLE_CHANNEL_DB === "true"
      ? "vaxon.db"
      : `vaxon-${VAXON_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
  return filename === ":memory:" ? filename : path.resolve(data, filename)
}
