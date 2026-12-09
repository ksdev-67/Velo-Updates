# Velo-Updates

Updates for **Velo Messenger** and **Velo Business** come from the **Releases** of this repository.
The page https://ksveloupdates.pages.dev (the files `index.html`, `404.html`, `_headers` here) shows them for you; the phone apps read the same releases.

## Publish an update

1. Build the new APK in the app's repository: **Actions > Velo ... APK > Run workflow**, and type the new version in **app_version** (for example `4.0.1`).
   The version must be higher than the one on the phones (`4.0.0` -> `4.0.1` -> `4.0.2` -> `4.1.0` ...).
2. Here: **Releases > Draft a new release**.
   * **Tag**: `Business-4.0.1` or `Messenger-4.0.1` (GitHub allows each tag only once, so the version goes in the tag).
     The word `Business` / `Messenger` in the tag, the title or the APK file name tells the apps which one the release is for.
   * **Title**: the version, `4.0.1`.
   * **Description**: the **New Things** (a short list is best). The apps and the page show it.
   * **Attach** the APK (the `Velo-Business-v4.0.1-release.apk` / `Velo-Messenger-v4.0.1-release.apk` from step 1).
   * Do not tick "pre-release" (pre-releases and drafts are ignored by the apps - use that to prepare one quietly).
   * One release can also hold both APKs (`Velo-Messenger-...apk` and `Velo-Business-...apk`) when the tag does not name an app, for example `4.0.1`.
3. Publish. Within 12 hours (or at once with **Settings > App Updates > Refresh**) the apps see it, download the APK on Wi-Fi and install it after
   the app was not used for 2 minutes. Android may ask for one tap on **Install** (and, the first time, to allow Velo to install updates).

The apps check that the APK is for the same app, signed with the same key and newer than the installed one, so a wrong file is never installed.
If something is wrong, App Updates shows the reason (for example "the APK says it is still version 4.0.0").

## Cloudflare Pages (the page)

`index.html` is the whole page; it reads this repository's releases with GitHub's public API. Framework: none, build command: empty, output directory: `/`.
(If you upload the files by hand instead of linking the repository, upload `index.html`, `404.html` and `_headers` again after they change.)
