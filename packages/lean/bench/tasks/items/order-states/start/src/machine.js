export const transitions = {
  pay: { from: ["new"], to: "paid" },
  ship: { from: ["paid"], to: "shipped" },
  cancel: { from: ["new", "paid"], to: "cancelled" },
}
