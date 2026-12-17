# Artist Level Up Admin Control Room Android

This is a separate Capacitor Android app for the existing V101 Owner Control Room.

- App name: Artist Level Up Admin
- Android application ID: `com.artistlevelup.admin`
- Admin UI: `https://artist-level-up-admin-v101.otunbacashmonnie1.workers.dev`
- API and authentication: the existing V101 Cloudflare API at `https://artistlevelup.com.ng`
- Build workflow: `.github/workflows/build-admin-control-room-apk.yml`

The app does not grant administrative privileges by installation. The existing Cloudflare owner login and `/api/admin/session` authorization check remain required.
