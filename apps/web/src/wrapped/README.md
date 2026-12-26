# OpenManager Wrapped 2026

A one-off page at `/wrapped`, to be deleted after it has been looked at.

The slides, their styles and the numbers behind them are T3 Code's own
([pingdotgg/t3code](https://github.com/pingdotgg/t3code), `apps/web/src/components/wrapped`
at `3c5f650`, MIT, see `LICENSE-T3-CODE`), kept close to the original. Ours are `WrappedPage.tsx`,
`useWrapped.ts`, `combine.ts`, `types.ts`, `gt.tsx`, `ui.tsx` and `extraSlides.tsx`. "Top X%" compares with
people in T3 Code, whose cutoffs ship in `everyone.ts`; nothing is sent anywhere.

To remove it:

1. Delete this folder, `routes/wrapped.tsx`, `apps/server/src/wrapped` and
   `apps/server/tests/wrapped.test.ts`.
2. Remove what mentions `wrapped` in `components/sidebar-dock.tsx`, `components/app-shell.tsx`
   and `apps/server/src/server.ts`.
