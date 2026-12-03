# openGym (forked & refined by mageman007)

Android build of [openGym](https://github.com/DuarteSantos8/openGym) (AGPL v3) — a personal gym & body weight tracker. All data stays on your phone.
Exercise data: hasaneyldrm/exercises-dataset (CC).

## Changes in this fork
- Removed "Self-host openGym" from Settings
- Removed the workout day reminder option
- Export backup now works: saves a `.json` of all data (routines, workout history, body weight, settings, custom exercises...) via the system "Save as" picker. Import backup restores it.
- New credits line and app icon

## Cloud sync (new)
Optional, offline-first sync between devices (and between friends) through a **private GitHub repository** — no server, no cost.
Tap the small cloud button (top right) to set it up:
1. Create a **private** repo, then a fine-grained token limited to that repo with **Contents: read & write**.
2. Enter `owner/repo` + token, then pick or create a profile name.
3. On your other device, connect with the same repo/token and choose **This is me** on your profile.

How it works: each profile is one file `p/<name>/gym.json` (workouts, routines, weight, settings). **Custom exercises are shared by everyone** in the repo through `shared/exercises.json`, merged per exercise (newest edit wins, deletes propagate), with their photos/GIFs in `media/`. Sync runs automatically (2 s after a change, on app open/close, every 60 s). Newest change wins; the replaced copy is kept and can be saved from the sync dialog. Other profiles can be viewed read-only. An unfinished workout stays on the device it was started on.
Security: everyone holding the token can read/write the whole repo — use it only with people you trust.
Tests (no network): `node tools/check_sync.js`.

## Build the APK
Push to GitHub, open **Actions → Build APK → Run workflow**, then download `openGym-apk` from the run's Artifacts.
