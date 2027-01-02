# Private V101 Admin APK release setup

The manual-only workflow builds the existing Admin app identity `com.artistlevelup.admin`, signs it with one permanent Android key, and stores both the encrypted PKCS12 keystore and APK in the private Cloudflare R2 bucket. It does not create a GitHub Release or Actions artifact.

## One-time GitHub configuration

Add these repository Actions secrets (never paste their values into chat):

- `ALU_ADMIN_SIGNING_PASSWORD`: choose a long, unique password. It protects the permanent Android signing keystore.
- `ALU_ADMIN_APK_UPLOAD_TOKEN`: random secret of at least 40 URL-safe characters; configure the exact same value as the Cloudflare Worker secret `ADMIN_APK_UPLOAD_TOKEN`.

Add this Actions variable after the Worker route is deployed:

- `ALU_ADMIN_APK_UPLOAD_URL`: `https://artistlevelup.com.ng/api/internal/admin-apk/upload`

## Permanent signing key lifecycle

On the first manual workflow run, GitHub Actions generates a PKCS12 Android release key, protects it with `ALU_ADMIN_SIGNING_PASSWORD`, and stores it in the private R2 object `admin-control-room/signing/admin-release.p12`. Later runs retrieve and verify that same key before signing. Workflow concurrency prevents two builds from trying to initialize the key at the same time.

The keystore is never written to the repository, GitHub artifacts, or public releases. Keep the signing password safe: losing it prevents future releases from using the stored key. Do not delete or replace the private R2 signing object. The same key must sign every update or Android may reject the update.

## Private download

The Admin app download route remains owner-only: it requires a valid V101 session, admin role, verified email, and exact match with `OWNER_EMAIL`. The APK bucket must remain private, with no public R2 development URL or custom domain.

## Important

- This workflow is manual-only.
- The upload and keystore restore endpoints require the separate long random upload token.
- Signing does not guarantee Google Play Protect will never show a warning.
