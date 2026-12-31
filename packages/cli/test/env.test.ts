import { expect, test } from "bun:test"
import { Env } from "../src/env"

test("session environment omits server credentials", () => {
  const previousPassword = process.env.VAXON_PASSWORD
  const previousLegacyPassword = process.env.VAXON_SERVER_PASSWORD
  const previousValue = process.env.VAXON_SESSION_ENV_TEST
  process.env.VAXON_PASSWORD = "password"
  process.env.VAXON_SERVER_PASSWORD = "legacy"
  process.env.VAXON_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.VAXON_PASSWORD
  else process.env.VAXON_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.VAXON_SERVER_PASSWORD
  else process.env.VAXON_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.VAXON_SESSION_ENV_TEST
  else process.env.VAXON_SESSION_ENV_TEST = previousValue

  expect(environment.VAXON_PASSWORD).toBeUndefined()
  expect(environment.VAXON_SERVER_PASSWORD).toBeUndefined()
  expect(environment.VAXON_SESSION_ENV_TEST).toBe("included")
})
