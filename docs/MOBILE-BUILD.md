# Building the phone app

How to get the AgentDeck app for Android and for iOS with one command each: what the machine needs, which commands to run and where the result lands.

🇷🇺 [Русская версия](MOBILE-BUILD.ru.md) · 📱 [Phone access](REMOTE.md) · 🔧 [Setup](SETUP.md) · 🛠 [Troubleshooting](TROUBLESHOOTING.md)

---

The app lives in `apps/mobile` and runs on `npm`, not `pnpm` (it has its own `node_modules`). So the
first preparation is a separate command, run once:

```bash
npm --prefix apps/mobile install
```

Do not run `pnpm -C apps/mobile …` in that folder: `pnpm` starts reinstalling the dependencies its own
way and breaks the working `node_modules`. Call the tools through `npm --prefix apps/mobile exec …` or
`node apps/mobile/node_modules/expo/bin/cli …`.

## Android: a ready APK

**What the machine needs**

- Node 22.12 or newer, `pnpm` (as for the whole repository);
- JDK 17 and the Android SDK (Android Studio installs both);
- the `apps/mobile/android` folder, created on the first `pnpm mobile` run (that is `expo prebuild`).
  Without it the build stops with a clear message.

**Command**

```bash
pnpm mobile:apk
```

**Where the result lands.** The file `agentdeck.apk` in the repository root. There is exactly one and
its name never changes: the previous one is deleted before the build, so the phone always gets the
latest build. The first build takes about ten minutes, later ones are faster. The phone needs
Android 12 or newer.

Good to know:

- **Panel address in the build.** To have the address field in the app already filled in, set
  `MOBILE_DEFAULT_URL` or put the address into `apps/mobile/.panel-url` (outside git). The token never
  goes into the build.
- **Push.** Notifications with the app closed need two values from the account owner:
  `AGENTDECK_EAS_PROJECT_ID` (the project id on expo.dev) and `AGENTDECK_GOOGLE_SERVICES` (the path to
  `google-services.json` from Firebase). Without them the app works, but no notifications arrive while
  it is closed.
- **Signing.** The APK is signed with the debug key from the Expo template. That is enough to install
  it yourself; a store needs its own key. Update the app on the phone in place (`adb install -r
  agentdeck.apk`, or just open the file). **Do not uninstall before updating**: the paired panels and
  the signing keys live inside the app and would be lost.
- **Disk.** Gradle leaves intermediates, about 10 GB per build; `pnpm mobile:apk` wipes them itself once
  the APK is copied. By hand: `pnpm mobile:clean`. On Windows the build runs from a short copy,
  `C:\adapk\<clone tag>` (long paths break `ninja`); `AGENTDECK_APK_DIR` moves it.
- **Checking without USB.** It is a release build: JavaScript inside, no Metro, no `adb reverse`. That
  is how any phone work is accepted: cable unplugged, app installed from the file.

## iOS: a cloud build on Expo (EAS)

No Mac is needed: Expo's cloud does the build. You need:

- an **Expo account** (the free one is enough for the build queue);
- an **Apple Developer Program account** (paid, yearly): without it the app cannot be signed for a
  real iPhone, TestFlight or the App Store. A simulator build needs no signing;
- an APNs key in the EAS credentials if you want notifications while the app is closed (see below).

**Once:**

```bash
cd apps/mobile
npx eas-cli login          # Expo account
npx eas-cli init           # creates the project on expo.dev and prints its id
```

The app configuration is dynamic (`app.config.js`) and the repository is public, so the id is not
written to any file: take it from the `eas init` output and store it in the variable
`AGENTDECK_EAS_PROJECT_ID`, both in your shell and in the project's build environment variables on
expo.dev (the Environment variables section or `eas env:create`). `MOBILE_DEFAULT_URL` is set the same
way if you want a pre-filled address.

**Profiles** are in `apps/mobile/eas.json`; there are no credentials in them:

| Profile      | What it builds                                     | What for                                                   |
| ------------ | -------------------------------------------------- | ---------------------------------------------------------- |
| `preview`    | iOS for the simulator; Android APK                 | a quick check; the simulator runs only on a Mac with Xcode |
| `device`     | iOS for registered iPhones (internal distribution) | install on your own phone without a store                  |
| `production` | iOS and Android for the stores                     | TestFlight and the App Store                               |

**Commands**

```bash
npx eas-cli build -p ios --profile preview      # simulator
npx eas-cli build -p ios --profile device       # your iPhone (offers to register the device)
npx eas-cli build -p ios --profile production   # TestFlight / App Store
npx eas-cli submit -p ios                       # send the finished build to App Store Connect
```

EAS creates the signing itself on the first run: it asks you to sign in to your Apple account and
creates the certificate and the profile. The APNs key: `npx eas-cli credentials`.

**Where the result lands.** A cloud build puts no file into the repository: the link to the finished
file is printed in the terminal and stays on the build page on expo.dev. For the simulator it is an
archive with the `.app` (drag it onto the simulator window); for `device` it is an install page for the
iPhone. A build on your own machine (`eas build --local`) works only on macOS and Linux, and its file
goes where `--output` says.

## How iOS differs from Android

- **On iOS the app cannot announce the end of a run while it is in the background.** iOS freezes the
  JavaScript of a backgrounded app within seconds, and the local notification is created by exactly
  that code. For a closed or backgrounded app only the remote path remains (Expo Push → APNs): it needs
  an EAS project and an APNs key from the Apple account. While the app is on screen or was just
  backgrounded, the notification shows just as on Android. This is a system limit, not a bug.
- **Plain `http` to the panel is allowed on iOS only on the local network** (an IP address, a `.local`
  name): the system blocks other `http`. Over the internet the panel is reached by `https` (the
  tunnel). The app asks for local network access; if it is denied, an address like `192.168.…` will not
  open.
- **Permission prompts** (camera, microphone, speech recognition, photos, local network) are English by
  default and appear in Russian on a phone whose system language is Russian
  (`apps/mobile/locales/ru.json`).
- **Secure storage** (`SecureStore`): the token and the signing key are tied to this phone and readable
  after the first unlock.
- **Voice.** The phone's system recognises speech. If the system recogniser is unavailable, the app
  says so instead of staying silent.

## What is not verified here

From Windows, with no Mac and no Apple account, this was verified: the resulting iOS configuration
(`expo config --type introspect`), the JavaScript bundle for iOS (`expo export --platform ios`), the
native iOS project from `expo prebuild --platform ios` (in a Linux container, on a copy of the folder),
the tests and the type check. Not verified, waiting for the account owner:

- the EAS build itself and installing on an iPhone or in the simulator;
- how EAS picks the package manager in this repository (`apps/mobile` has a `package-lock.json`, the
  root uses `pnpm`);
- the permission prompts, local network access, the keychain behaviour and the date picker on a real
  iPhone;
- notifications through APNs.

All of it is checked by the first `preview` or `device` build on your account.
