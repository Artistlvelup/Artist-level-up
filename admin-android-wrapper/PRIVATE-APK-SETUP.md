# Private V101 Admin APK release setup

This workflow builds a release APK with the existing package ID `com.artistlevelup.admin`, signs it with a persistent keystore, and uploads it to the private Cloudflare R2 bucket through the V101 Worker. It does not create a GitHub Release or upload a public Actions artifact.

## Required GitHub Actions configuration

Add these repository **Actions secrets** (never commit them or paste them into chat):

- `ALU_ADMIN_ANDROID_KEYSTORE_BASE64`: base64-encoded permanent Android release keystore.
- `ALU_ADMIN_ANDROID_KEYSTORE_PASSWORD`: keystore password.
- `ALU_ADMIN_ANDROID_KEY_ALIAS`: key alias.
- `ALU_ADMIN_ANDROID_KEY_PASSWORD`: key password.
- `ALU_ADMIN_APK_UPLOAD_TOKEN`: random secret of at least 40 URL-safe characters; the same value must be stored as the Cloudflare Worker secret `ADMIN_APK_UPLOAD_TOKEN`.

Add this Actions **variable** after the Worker route is deployed:

- `ALU_ADMIN_APK_UPLOAD_URL`: `https://artistlevelup.com.ng/api/internal/admin-apk/upload`

Generate the keystore once using Android `keytool` on a trusted computer. Keep an offline backup. Never regenerate it for later releases: Android will reject updates signed with a different key. To prepare the base64 value, use `base64 -w 0 admin-release.keystore` on Linux/macOS or the equivalent base64 encoding command on your system.

## Private download

After the Worker route and R2 binding are deployed, the authenticated owner can download from `/api/admin/android/apk` using the existing V101 session bearer token. The route fails closed unless the session is an active admin whose verified email exactly matches `OWNER_EMAIL`.

## Important

- This workflow is manual-only and never publishes the APK to GitHub Releases or Actions artifacts.
- The Worker upload route accepts only the configured secret token; the download route requires the verified owner session.
- The private bucket must remain without an R2 public development URL or public custom domain.
- Permanent signing preserves app update identity; it does not guarantee that Google Play Protect will never show a warning.
