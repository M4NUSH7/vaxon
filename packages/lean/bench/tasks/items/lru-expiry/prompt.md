The cache in `src/cache.js` misbehaves in production. Fix it.

`createCache({ limit, ttlMs, now })` keeps at most `limit` live entries. `now()` returns the time in milliseconds. An entry lives `ttlMs` after it was last written; at exactly that age it is gone. Reading or writing an entry makes it the most recently used one, but reading does not extend its life. When there is no room, expired entries are dropped first, then the least recently used live one. `size()` counts live entries only, and `has` does not change the order.
