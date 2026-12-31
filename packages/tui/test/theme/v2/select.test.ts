import { expect, test } from "bun:test"
import { selectTheme, selectThemeMode, supportsThemeMode, themeModes } from "@vaxon/theme/tui"
import { getVaxonClassicTheme } from "../../../src/theme"

test("selects complete light and dark themes independently", () => {
  const light = selectTheme(getVaxonClassicTheme(), "light")
  const dark = selectTheme(getVaxonClassicTheme(), "dark")
  expect(selectTheme(getVaxonClassicTheme())).toEqual(light)
  expect(light.hue).toEqual(getVaxonClassicTheme().light.hue)
  expect(dark.text).toEqual(getVaxonClassicTheme().base.text)
  expect(dark.hue).toEqual(getVaxonClassicTheme().dark.hue)
  expect(selectThemeMode(getVaxonClassicTheme(), "dark")).toEqual({ theme: dark, mode: "dark" })
})

test("selects the available mode when the requested mode is missing", () => {
  const lightOnly = { base: getVaxonClassicTheme().base, light: getVaxonClassicTheme().light } as const
  const darkOnly = { base: getVaxonClassicTheme().base, dark: getVaxonClassicTheme().dark } as const

  expect(themeModes(lightOnly)).toEqual(["light"])
  expect(themeModes(darkOnly)).toEqual(["dark"])
  expect(supportsThemeMode(lightOnly, "light")).toBeTrue()
  expect(supportsThemeMode(lightOnly, "dark")).toBeFalse()
  expect(selectThemeMode(lightOnly, "dark")).toEqual({ theme: selectTheme(getVaxonClassicTheme(), "light"), mode: "light" })
  expect(selectThemeMode(darkOnly, "light")).toEqual({ theme: selectTheme(getVaxonClassicTheme(), "dark"), mode: "dark" })
})
