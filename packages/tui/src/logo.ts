// VAXON in the block letters of the original logo; "_", "^" and "~" are shaded cells.
export const logo = [
  "                        ",
  "█  █ █▀▀█ █  █ █▀▀█ █▀▀▄",
  "█__█ █^^█ ▄▀▀▄ █__█ █__█",
  " ▀▀  ▀~~▀ ▀  ▀ ▀▀▀▀ ▀~~▀",
]

/** The V alone, for places too narrow for the word. */
export const mark = logo.map((line) => line.slice(0, 4))

export const go = {
  left: ["    ", "█▀▀▀", "█_^█", "▀▀▀▀"],
  right: ["    ", "█▀▀█", "█__█", "▀▀▀▀"],
}
