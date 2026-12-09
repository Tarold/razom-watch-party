# videoSync (Разом)

## Testing

- Server: `cd server && npm test` (unit), `npm run test:integration` (real server over WebSocket), `npm run lint && npm run typecheck`.
- Extension units: `node --test tests/extension/*.test.cjs`.
- End to end, no manual testing: `cd e2e && npm test` runs real Chromium users with the
  extension against the real server and a test video site. Read `e2e/README.md` before writing
  or debugging a scenario; on failure start from the printed artifacts folder's `timeline.log`.
  After changing sync, connection or player code, run the e2e suite (or the affected file) and
  add a scenario for the behaviour you changed.
- Node 22 is required (`export PATH=~/.nvm/versions/node/v22.23.5/bin:$PATH` on the dev machine).
