10. `snapshot.js`: `save(queue)` returns a text and `restore(text, { now, leaseMs })` a queue that goes on exactly where the other was: ids, order, delays, attempts, leases, keys and dead jobs.
