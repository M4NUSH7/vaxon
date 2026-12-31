Build the job queue in `src/`. Work through the steps in order; later steps change what earlier ones built. Nothing uses real timers: time is what `now()` returns, in milliseconds.

1. `queue.js`: `createQueue({ now })` with `add(payload, options)`, which returns an id counting from 1, and `take()`, which hands out the next job as `{ id, payload, attempt }` or `undefined`. `ack(id)` finishes a taken job. `ack` of a job that is not taken throws.
