# OuranaMail Release Checklist

Follow these steps when publishing a new release (e.g. `v0.1.3`):

1. **Bump versions & CHANGELOG:**
   - Verify `version` matches across `package.json`, `apps/server/package.json`, `apps/web/package.json`, `scripts/install.sh`, and `scripts/install.ps1`.
   - Confirm `CHANGELOG.md` has an entry for the release.

2. **Run full verification (build before test, including the fresh-install smoke test):**
   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
   - `npm test` runs `apps/server/src/fresh-install.test.ts`, which statically verifies that `scripts/*.mjs` only use Node built-ins (no `node_modules` needed to launch) and executes a real `git archive HEAD` fresh-install smoke test (`launch.mjs` -> `/api/health` -> `launch.mjs stop`). You can also run it standalone with `npm run test:fresh-install` — **this step is required before tagging any release** (commit changes first so `git archive HEAD` tests the exact release tree).

3. **Tag and push the release commit on GitHub:**
   ```bash
   git tag -a v0.1.3 -m "OuranaMail v0.1.3"
   git push origin main
   git push origin v0.1.3
   ```

4. **Build the release archive & compute SHA-256:**
   ```bash
   git archive --format=zip --prefix=ouranamail-0.1.3/ -o ouranamail-v0.1.3.zip v0.1.3
   sha256sum ouranamail-v0.1.3.zip
   ```

5. **Create the GitHub Release (independent trust anchor):**
   - Go to **GitHub -> Releases -> Draft a new release** (or run `gh release create v0.1.3 ouranamail-v0.1.3.zip`).
   - Select tag `v0.1.3`, attach `ouranamail-v0.1.3.zip`, and **paste the exact SHA-256 hash into the GitHub Release Notes** so users installing from `mail.aicqd.com` can independently cross-check `checksums.txt`.

6. **Update & deploy `mail.aicqd.com` (`site/`):**
   - Replace `site/download/ouranamail-v0.1.3.zip` and `site/download/checksums.txt`, copy `scripts/install.sh` & `scripts/install.ps1` to `site/`, update the version/size/hash in `site/index.html`, and deploy to Azure Static Web Apps.
