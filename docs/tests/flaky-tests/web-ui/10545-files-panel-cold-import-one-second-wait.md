# Files panel placeholder case runs out of its one-second wait

- **ID:** 10545
- **Status:** open
- **Date observed:** 2026-12-22
- **Test:** `features loaded on demand (3003, LA-7) > the files panel shows its placeholder while cold, then the panel`
- **File:** `apps/web/src/components/layout/shell-lazy-features.test.tsx:40`
- **Branch and base:** `agents-md-split-5dde1314e957-r1` at `34ca40a90`, base
  `fd9782517`. The branch changes no files panel code.
- **Original command:** `mise run test:files -- ./apps/web/src/components/layout/shell-lazy-features.test.tsx`
  on Linux (12 CPUs) with a load average of about 27 from other work.
- **Failure:** the `waitFor` at line 48 gave up after 1206.85 ms with the
  loading placeholder still shown. 5 of 6 cases passed.
- **Isolated rerun:** the same command passed on the next two runs, and the
  file passed once beside three other files.
- **Hypothesis (unconfirmed):** the case waits for the cold import of the files
  panel chunk with the default one-second limit, which a busy host exceeds.
- **Next evidence:** the import's duration when the wait gives up.
