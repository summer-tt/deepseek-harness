# Sign a local macOS Desktop build

Use [sign-local-mac.py](../scripts/sign-local-mac.py) on each destination Mac. The script signs a staged copy for local use. Distribution signing, notarization and the original DMG stay unchanged.

## Prepare the app

On the Apple Silicon build Mac, run `CI=true pnpm run package:desktop:mac:arm64:unsigned` in a prepared Core checkout. The input is `apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mac-arm64/DeepSeek Harness.app`. Distribute that original ad-hoc bundle and the script to each Mac over a trusted channel, preserving symlinks, modes and the bundle structure. Keep each private key on its own Mac. An ad-hoc signature alone cannot identify the builder.

Each destination needs Python 3.9+, the macOS command line tools, system LibreSSL, `security`, `codesign`, `ditto` and an unlocked login keychain in the user's keychain search list. The receiving Mac can run the script without Node, pnpm or a checkout. Use the same login account on subsequent upgrades.

## Initialize and stage

Set `SIGNER` to the absolute script path and `APP` to the absolute path of the original ad-hoc bundle. Run the first command once on each machine. If macOS prompts for private key access, check the requesting program is `/usr/bin/codesign`.

```sh
/usr/bin/python3 "${SIGNER:?}" init || exit 1
```

`init` creates a ten-year RSA code-signing certificate and imports its private key as non-exportable. It pins the certificate fingerprint in `~/Library/Application Support/DSH-LocalSigning/identity.sha1`. Repeat initialization checks the same identity. Keep this file outside worktree cleanup. No system trust root is needed.

For every upgrade, stage in a fresh directory on each Mac. On the builder, omitting `--source` uses the default input relative to the Core checkout root.

```sh
stage=$(mktemp -d) || exit 1
/usr/bin/python3 "${SIGNER:?}" stage "$stage/signed" --source "${APP:?}" || exit 1
codesign --verify --deep --strict "$stage/signed/DS.app" || exit 1
codesign -dr- "$stage/signed/DS.app"
```

Install only the verified staged `DS.app`. Keep the previous application for rollback. A failed stage may leave a partial copy. Stop on missing, ambiguous, expired or mismatched identities. Check the account, keychain and certificate against the previous known-good app. Restore a missing pin only after checking the original key and its uppercase 40-digit certificate fingerprint. If initialization failed with an empty pin, confirm no identity was imported before removing the empty file and retrying.

## Verify upgrades

After installation, repeat both checks on `/Applications/DS.app`. The designated requirement should retain the identifier `com.deepseek.harness` and the same leaf certificate fingerprint on that Mac even when CDHash changes. The first switch from ad-hoc signing or a key rotation may require fresh privacy grants. Check `AXIsProcessTrusted()` from the DS session after authorization and again after a later upgrade. A matching code requirement cannot establish that macOS retained privacy grants.

Run the [integration test](../scripts/test-sign-local-mac.py) beside the signer. It temporarily adds a disposable keychain to the user search list and checks restoration on exit. Avoid concurrent keychain list edits. The test compiles two small executables. With `DSH_TEST_ADHOC_APP` it also signs two distinct resource variants of the full bundle and checks entitlements and CDHashes.

```sh
DSH_TEST_ADHOC_APP="${APP:?}" /usr/bin/python3 -B "$(dirname "${SIGNER:?}")/test-sign-local-mac.py"
```
