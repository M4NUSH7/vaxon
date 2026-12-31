export function freeSlots(open, bookings, minutes) {
  const free = []
  let cursor = open.start
  for (const booking of bookings.sort((a, b) => a.start - b.start)) {
    if (booking.start - cursor > minutes) free.push({ start: cursor, end: booking.start })
    cursor = booking.end
  }
  if (open.end - cursor > minutes) free.push({ start: cursor, end: open.end })
  return free
}
