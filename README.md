# Velo-Updates

The update server for the Velo apps (served by Cloudflare Pages at https://ksveloupdates.pages.dev).
The apps never need a new APK for screen/feature changes: they look here every 12 hours (on Wi-Fi), download the next minor version quietly,
and start using it after the app has not been used for 2 minutes. A new APK is only needed when the Android part changes (major number, e.g. 5.0.0).

## Layout

```
velomsg/4.0.0/   Velo Messenger  (ks.dev.velomsg.app)
velobs/4.0.0/    Velo Business   (ks.dev.velobs.app)
   4.0.1/ 4.0.2/ ... 4.0.9/ -> 4.1.0/ ...      one folder per version, only the files that CHANGED + README.md
```

## Add another app to the page

Make a top-level folder named in lowercase letters (for example `recsnap/`) with an `app.json` inside: `{"name": "RecSnap"}`.
Put version folders in it (`recsnap/1.0.0/` holds ALL the app's web files with an `index.html`). The page lists it by itself after the "Update manifests" action runs.
Note: only apps that have the Velo updater built in (the Velo apps) download these updates; for other apps the page is a version list until they get the updater.

Each version folder gets `manifest.txt` and `manifest.json` (made automatically by the "Update manifests" action; the apps read these) and
`versions.json` at the top is the list the update page and the apps' "App Updates" screen show.

## Publish an update (from a computer with Node 18+)

1. Build the app's web files the usual way (`node shared/prepare-web.mjs --app .` in the app repo gives its `www/` folder).
2. `node tools/make-update.mjs --app velobs --from /path/to/www --minor --notes "What changed"`
   (`--app velomsg` for Messenger; `--version 4.0.1` to choose the number; without `--minor` it bumps the last digit; the folder only contains changed files).
3. Commit and push. Cloudflare Pages redeploys and the "Update manifests" action adds the manifests.
4. Open https://ksveloupdates.pages.dev — it shows "Connecting to Server...", "Pulling Repositories...", "Done" and the versions (oldest to newest). Tap a version to read its README.

The chain the apps follow: 4.0.0 -> 4.0.1 -> ... -> 4.0.9 -> 4.1.0 -> 4.1.1 ... (a version that is skipped breaks the chain: the page shows it in red).

## Cloudflare Pages settings

Framework: none · Build command: empty · Output directory: `/` (the repo root). Do not put `[skip ci]` in commit messages.
