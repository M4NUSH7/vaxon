// Loads the interface named as argument, then prints where OpenTUI keeps its grammars.
await import(process.argv[2]!)
const { getDataPaths } = await import("@opentui/core")
console.log(getDataPaths().globalDataPath)
process.exit(0)
