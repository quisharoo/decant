# Cursor editor fixtures

`User/` mirrors the Cursor editor's `User` directory. Each `state.sql` holds
the rows of the `state.vscdb` beside it: `globalStorage/state.sql` has one chat
in the current layout, with its messages in separate `bubbleId:` rows, and one
in the pre-3.0 layout, with its messages inline. The workspace under
`workspaceStorage/` names the older chat's project. All of it is invented.
SQLite files are not committed, so `test/cursor-desktop-fixture.ts` builds each
`state.vscdb` from its `state.sql` when a test or `scripts/regen-goldens.ts`
stages the directory.
