export * as LeanAnswered from "./answered.js"

/** Travels with a reply to a permission question that no person gave. It only changes the word in the log. */
export const HEADER = "x-vaxon-answered"

// [SOT:seam:answered] tells the log that an approval was automatic, in the same request as the reply
export const headers = () => ({ [HEADER]: "automatic" })
