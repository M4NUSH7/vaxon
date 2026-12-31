const thirtyDays = 30 * 24 * 60 * 60 * 1000
const last = (order, action) => order.history.findLast((entry) => entry.action === action)

export const transitions = {
  pay: { from: ["new"], to: "paid" },
  ship: { from: ["paid"], to: "shipped" },
  cancel: { from: ["new", "paid"], to: "cancelled", refunds: (order) => order.status === "paid" },
  deliver: { from: ["shipped"], to: "delivered" },
  requestReturn: {
    from: ["delivered"],
    to: "returning",
    allowed: (order, { at, reason }) =>
      Boolean(reason?.trim()) && !last(order, "requestReturn") && at - last(order, "deliver").at <= thirtyDays,
  },
  acceptReturn: { from: ["returning"], to: "refunded", refunds: () => true },
  rejectReturn: { from: ["returning"], to: "delivered" },
}
