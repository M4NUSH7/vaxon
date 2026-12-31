export function parseEnv(env) {
  const out = {}
  for (const [name, value] of Object.entries(env)) out[name.replace("APP_", "").toLowerCase()] = value
  return out
}
