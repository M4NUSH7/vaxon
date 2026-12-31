import { renameSync, writeFileSync } from "node:fs"

// Writes what this program really got of the variables of the test, and nothing of the PC it runs on.
const file = process.argv[2]
const own = Object.entries(process.env).filter(([name]) => /^(?:EXAMPLE|HOUSE|INTERFACE|MISTRAL)_/.test(name))
writeFileSync(`${file}.part`, JSON.stringify(Object.fromEntries(own)))
// Renamed, so that the file is complete as soon as it is there.
renameSync(`${file}.part`, file)
