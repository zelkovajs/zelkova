# 0012. The desktop sign-in app

- Issue: #814
- Date: 2026-12-18
- Status: proposed. The record needs two things before it is a decision. The user
  does the manual check of the part "The manual check" and writes its results into
  the tables. Then the user accepts the record, or changes it.

## Question

#811 asks for a desktop sign-in app. A person without a terminal then can sign in to
a browser connection from the console. The review of #811 found open questions.
This record answers them before #815 builds the app.

1. **The framework of the app:** its size, its update path and its security record.
2. **The browser of the sign-in:** the Chromium of Playwright, or the Chrome on the
   computer. The automation flags of each, and if Google accepts a sign-in in each.
3. **DBSC:** must the sign-in browser turn off Device Bound Session Credentials for
   Google, and with which flag.
4. **The trust model:** how the app sends a session only to an instance that the
   person trusts. The comment of 2026-12-17 on #814 lists eight threats.
5. **The code signature and the builds:** the operating systems, a macOS Developer
   ID with notarization and a Windows signature. Also the cost and the owner of each
   certificate.
6. **The update path,** and how the app checks the signature of each update.
7. **The upload code in the link:** keep the one-time code with its 10-minute
   limit, or use a different exchange.

The record also holds one manual check: a sign-in to YouTube Studio with a test
Google account in each browser option. The user does this check. Tests do not use a
real site or a real account.

## Result

| Question | Recommendation |
| --- | --- |
| 1. Framework | **Electron**, built with electron-builder. The app runs the login code of `@zelkovajs/adapter-browser` in its main process. Tauri and a Node.js single executable are rejected. |
| 2. Browser | **Not decided.** The manual check decides. Option A, the Chromium of Playwright, comes first if Google accepts it. Option B, the Chrome on the computer, is the fallback. The app does not hide automation signals. |
| 3. DBSC | **Turn it off in the sign-in browser only,** with `--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials`. The manual check confirms the effect. The user decides if this is acceptable under the rule "No stealth". |
| 4. Trust model | **A list of trusted instances in the app.** The person adds an instance only by hand in the app. The app refuses a link to an unknown instance. A confirmation before each sign-in shows the instance, the connection and each cookie origin. |
| 5. Signature and builds | **macOS, Windows and Linux on x64 and arm64.** A Developer ID with notarization for macOS. An Authenticode signature for Windows. The owner of each certificate is a decision for the user. |
| 6. Update path | **electron-updater.** It checks the Authenticode publisher on Windows and the code signature on macOS. On Linux, it checks a signed update manifest. |
| 7. Upload code | **Keep the one-time code in the link,** with its 10-minute limit and its binding to one connection. A stolen code gives one upload or one read on one connection, for 10 minutes. |
| The manual check | **Not done.** The tables in the part "The manual check" are empty. |

## Versions

The record names these versions. No trial ran. Each value comes from the source in
the last column on 2026-12-18.

| Part | Version | Source |
| --- | --- | --- |
| `playwright-core` | 1.65.1, as in `@zelkovajs/adapter-browser` | `packages/adapter-browser/package.json` |
| Electron | 45.8.1, the latest stable release on 2026-12-17 | [GitHub releases of electron/electron](https://github.com/electron/electron/releases/tag/v45.8.1) |
| Tauri | 2.13.1, the latest stable 2.x release on 2026-12-12 | [GitHub releases of tauri-apps/tauri](https://github.com/tauri-apps/tauri/releases) |
| Chromium source for the DBSC defaults | `main` on 2026-12-18 | the files in the part "Question 3" |

## Sources

The agent of #814 read each source on 2026-12-18.

- Google Account Help, "Couldn't sign in", the list of browsers that Google can
  refuse: <https://support.google.com/accounts/answer/7675428>
- Google, "Protecting cookies with Device Bound Session Credentials", 2026-04-09:
  <https://blog.google/security/protecting-cookies-with-device-bound-session-credentials/>
- Chromium, `net/base/features.cc`:
  <https://chromium.googlesource.com/chromium/src/+/main/net/base/features.cc>
- Chromium, `components/signin/public/base/signin_switches.cc`:
  <https://chromium.googlesource.com/chromium/src/+/main/components/signin/public/base/signin_switches.cc>
- Chromium, `components/signin/features.gni`:
  <https://chromium.googlesource.com/chromium/src/+/main/components/signin/features.gni>
- Chrome for Developers, "Changes to remote debugging switches", 2025-03-17:
  <https://developer.chrome.com/blog/remote-debugging-port>
- Chromium Extensions group, "PSA: Removing `--load-extension` flag in Chrome
  branded builds", 2025-04-04:
  <https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY>
- Playwright, `chromiumSwitches.ts` and `chromium.ts` at the tag `v1.65.1`:
  <https://github.com/microsoft/playwright/blob/v1.65.1/packages/playwright-core/src/server/chromium/chromiumSwitches.ts>
  and
  <https://github.com/microsoft/playwright/blob/v1.65.1/packages/playwright-core/src/server/chromium/chromium.ts>
- Playwright, commit `4b1b9d681f`, "chore: remove cdp port from launch options
  (#40190)", 2026-04-14:
  <https://github.com/microsoft/playwright/commit/4b1b9d681f>
- Playwright, `BrowserType` API: <https://playwright.dev/docs/api/class-browsertype>
- Electron, "Launching your app from a URL in another app":
  <https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app>
- Electron, "Protocol handler vulnerability fix" (CVE-2018-1000006), 2018-01-22:
  <https://www.electronjs.org/blog/protocol-handler-fix>
- Electron, "Electron Fuses": <https://www.electronjs.org/docs/latest/tutorial/fuses>
- Electron, "Electron Releases" (the support timeline):
  <https://www.electronjs.org/docs/latest/tutorial/electron-timelines>
- Electron, `autoUpdater`: <https://www.electronjs.org/docs/latest/api/auto-updater>
- Electron, "Updating Applications":
  <https://www.electronjs.org/docs/latest/tutorial/updates>
- Electron, security advisories:
  <https://github.com/electron/electron/security/advisories>
- electron-builder, "Security": <https://www.electron.build/docs/features/security>
- GitHub advisory GHSA-9jxc-qjr9-vjxq (CVE-2024-39698), "electron-updater Code
  Signing Bypass on Windows", 2024-07-09: <https://osv.dev/vulnerability/GHSA-9jxc-qjr9-vjxq>
- Tauri, "What is Tauri?": <https://v2.tauri.app/start/>
- Tauri, "Updater": <https://v2.tauri.app/plugin/updater/>
- Tauri, "Deep Linking": <https://v2.tauri.app/plugin/deep-linking/>
- Tauri, "Node.js as a sidecar": <https://v2.tauri.app/learn/sidecar-nodejs/>
- Tauri, security advisories:
  <https://github.com/tauri-apps/tauri/security/advisories>
- Node.js, "Single executable applications" (v26.15.1 documentation):
  <https://nodejs.org/api/single-executable-applications.html>
- Apple, "Enrollment": <https://developer.apple.com/programs/enroll/>
- Apple, "Developer ID": <https://developer.apple.com/support/developer-id/>
- Microsoft, Artifact Signing quickstart, updated 2026-11-20:
  <https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart>
- Microsoft, Artifact Signing FAQ, updated 2026-11-20:
  <https://learn.microsoft.com/en-us/azure/artifact-signing/faq>
- Microsoft, Azure retail prices API, the product "Trusted Signing":
  <https://prices.azure.com/api/retail/prices?$filter=contains(productName,'Signing')>
- SignPath Foundation: <https://signpath.org/>

## Question 1: the framework

The app does what `zelkova-browser login` does now. It starts a browser, waits for
the sign-in, filters the session and sends it to the instance. That code is
TypeScript on `playwright-core` in `packages/adapter-browser/src/login.ts`. #815
requires that the app and the command share the login code.

| | Electron | Tauri 2 | Node.js single executable |
| --- | --- | --- | --- |
| Runs the login code of `playwright-core` | Yes, in the main process. Electron includes Node.js. | No. The core of Tauri is Rust. The Tauri guide adds Node.js as a separate sidecar binary, built with `@yao-pkg/pkg`. | Yes. |
| Size | The Electron runtime zip of 45.8.1: 121,166,780 bytes for macOS arm64, 124,249,652 bytes for Linux x64, 158,580,937 bytes for Windows x64. | Tauri states that a minimal app can be less than 600 KB, because it uses the web view of the system. The Node.js sidecar adds its own size. The record did not measure it. | The size of the `node` binary. The record did not measure it. |
| Window for the trust list and the confirmation | Yes, with `dialog` and a local page. | Yes. | No window. The app must show each prompt in the sign-in browser or in a terminal. |
| Deep link | `app.setAsDefaultProtocolClient`, the event `open-url` on macOS, and `second-instance` with `requestSingleInstanceLock` on Windows and Linux. | The deep-link plugin. macOS needs the scheme in the configuration. | No API. Each operating system needs its own registration by hand. |
| Update path | `autoUpdater` of Electron, or electron-updater. Question 6 states them. | The updater plugin. Its signature check cannot be turned off. | None. |
| Security record | 75 GitHub advisories, 55 of them published in 2026 (1 critical, 15 high). CVE-2018-1000006 was a defect of the protocol handler on Windows. Electron supports the latest three major versions, and a new major comes about every eight weeks. | 9 GitHub advisories in `tauri-apps/tauri`, 2 of them in 2026 (1 high). | Node.js states the feature as "Stability: 1.1 - Active development". |

The counts of advisories come from the GitHub API for each repository on
2026-12-18. A count is not a measure of risk. Electron includes Chromium, so it
also takes each Chromium fix.

**Recommendation: Electron.** The app runs the same TypeScript login code as the
command, in one process, with one runtime. Electron gives a deep-link API, a
native dialog and a documented update path on each operating system.

**Cost of the choice.**

- The app is large: about 120 to 160 MB before the browser of question 2.
- The app must follow the Electron releases. Three majors of about eight weeks
  each give each major a support period of about 24 weeks. So the project must
  release the app at least once every 24 weeks, about three times each year, only
  for Electron.
- #815 sets these Electron fuses. `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`
  and `EnableNodeCliInspectArguments` are off. `EnableEmbeddedAsarIntegrityValidation`
  and `OnlyLoadAppFromAsar` are on. `GrantFileProtocolExtraPrivileges` is off.
- The window of the app loads only the local pages of the app. It loads no page of
  the instance and no page of a site.

**Rejected.**

- **Tauri.** The login code needs Node.js. Tauri then ships two runtimes: the Rust
  core and a Node.js sidecar. A rewrite of the login code in Rust breaks the rule of
  #815 that the app and the command share the code.
- **A Node.js single executable.** It has no window for the trust list and no
  update path. Node.js marks the feature as active development.
- **The browser of Electron as the sign-in browser.** Google states that it can
  refuse a sign-in in a browser that is "embedded in a different application". The
  Electron window is such a browser. So the sign-in uses a separate browser
  (question 2).

## Question 2: the browser of the sign-in

`zelkova-browser login` calls `chromium.launch({ headless: false })` of
playwright-core 1.65.1. These are the facts of that call:

- playwright-core 1.65.1 does not add `--enable-automation`. Commit `4b1b9d681f`
  (#40190, 2026-04-14) removed it from `chromiumSwitches.ts`.
- It adds `--remote-debugging-pipe` and a new temporary `--user-data-dir`. The
  browser has no debug port.
- It adds the switches of `chromiumSwitches.ts`. These include `--disable-extensions`,
  `--disable-sync`, `--disable-component-update`, `--disable-field-trial-config`,
  `--password-store=basic`, `--use-mock-keychain` and one `--disable-features` list.
  That list holds no DBSC feature.
- It adds `--no-sandbox`, because the option `chromiumSandbox` has the default
  `false`. #830 fixes this for the command.

Google states that it can refuse a sign-in in a browser that is "controlled through
software automation rather than a human". The record has no source that states
which signal Google reads. Only the manual check can show if Google accepts a
sign-in in each option.

| Option | What starts | Automation signals |
| --- | --- | --- |
| A. The Chromium of Playwright | `chromium.launch` with the Chromium that playwright-core installs | `--remote-debugging-pipe` and the switches above. The value of `navigator.webdriver` is not known: the manual check records it. |
| B. The Chrome on the computer | `chromium.launch({ channel: 'chrome' })`, with a new temporary profile | The same switches as option A. The Chrome must be installed. |
| Baseline. The Chrome on the computer, with no automation | The person starts Chrome by hand with a new `--user-data-dir` | None. The app cannot read the session from it. This row shows only if Google refuses the account or the computer. |

**Recommendation.** Use option A if the manual check passes with it. Option A
needs no other browser on the computer, and it is the browser of the command now.
Use option B if only option B passes. Then the app requires Chrome. If neither
option passes, stop #815, and tell the user. Each option sets
`chromiumSandbox: true`.

**Rejected.**

- **To hide the automation signals,** for example with
  `--disable-blink-features=AutomationControlled` or `ignoreDefaultArgs`. That is a
  stealth measure, and SPECS.md, section "Browser connections", forbids it.
- **The real Chrome profile of the person.** It holds the other accounts of the
  person (threat 4). Since Chrome 136, Chrome also ignores the debug switches for
  the default data directory.
- **A Chrome extension that reads the cookies.** Chrome 137 removed
  `--load-extension` from branded builds. A manual install of an extension is a
  step that the person must do.
- **A debug port** (`--remote-debugging-port`). Another program on the computer can
  connect to it (threat 4). The pipe of Playwright does not open a port.

**Not checked.** How playwright-core checks the Chromium that it downloads. #815
must state it before the app downloads a browser (threat 3).

## Question 3: DBSC

DBSC binds a session to a key that cannot leave the device: the TPM on Windows and
the Secure Enclave on macOS. The bound cookies are short-lived. Only the device with
the key can get new cookies. So a session from a DBSC browser stops on the worker
soon after the upload. Google states that DBSC entered public availability for
Windows in Chrome 146, and that macOS follows.

These are the defaults in the Chromium source on `main` on 2026-12-18:

| Feature | File | Default |
| --- | --- | --- |
| `DeviceBoundSessions` (the standard protocol) | `net/base/features.cc` | On for Windows and macOS. Off on other platforms. |
| `EnableBoundSessionCredentials` (the binding of Google sessions) | `components/signin/public/base/signin_switches.cc` | On for Windows. Off on other platforms. The enterprise policy pref `BoundSessionCredentialsEnabled` takes precedence over the feature. |

`components/signin/features.gni` builds the Google binding for Linux, macOS and
Windows. Google can also turn a feature on with a field trial. So a default of "off"
does not prove that DBSC is off on a computer.

The current command does not turn off DBSC. The list `--disable-features` of
playwright-core 1.65.1 holds no DBSC feature.

**Recommendation.** The sign-in browser turns off both features:

    --disable-features=DeviceBoundSessions,EnableBoundSessionCredentials

- Playwright already passes its own `--disable-features` list. #815 must merge the
  two lists into one switch. Chromium possibly reads only one of two such switches.
  The manual check reads `chrome://version` to confirm the final command line.
- The flag applies only to the temporary profile of the sign-in. It does not change
  the Chrome of the person.
- The flag turns off a protection that Google built. The person then has a Google
  session that another device can use. That is the purpose of the upload, and threat
  8 already states the risk. The user decides if this measure is acceptable under
  the rule "No stealth" of SPECS.md. The record proposes that it is acceptable. The
  flag hides nothing from the site, and it only stops a binding to the computer of
  the person.

**Rejected.** No change to DBSC. On Windows, the session then stops on the worker
soon after the upload. The manual check confirms this with the rows "DBSC on".

**Marked for the manual check.** The record has no source that states how long
Google keeps an unbound session that a different device uses. The manual check
measures it.

## Question 4: the trust model

Each web page can open a link `zelkova://login?…`. The app cannot prove where a link
came from. So the app trusts an instance, not a link.

**Recommendation.**

1. **A list of trusted instances.** The app keeps the list in its user data folder.
   Each entry is the base URL of an instance, in the form of `instanceUrl()` in
   `login.ts`.
2. **The person adds an instance only by hand.** The person opens the app and
   pastes the instance URL. The app shows the origin and asks for a confirmation.
3. **A link to an unknown instance fails.** The app shows the origin of the link and
   states how to add an instance by hand. It offers no button that adds the
   instance. It sends no request to that instance.
4. **A confirmation before each sign-in.** The app first reads the connection with
   the upload code, as the command does now. It then shows the instance, the name of
   the connection, the origin of the `loginUrl` and each origin of the session. The
   person starts the sign-in, or stops it. The default button stops it.
5. **Checks of the reply.** The `loginUrl` uses `https` and is on an origin of the
   connection. Each origin uses `https`. The server already refuses a `loginUrl`
   that is not on an allowed origin. The app checks it again, because a fake
   instance does not obey that rule.
6. **The link.** The app reads only `zelkova://login` with exactly three
   parameters: `instance`, `connection` and `code`. Each parameter occurs once.
   The app refuses each other form. `instance` follows the rule of `instanceUrl()`:
   `https`, or `http` for a loopback address. `code` starts with `zbu_`.
   `connection` is a valid connection name.
7. **No value of a link reaches a shell or a command line.** The app gets the link
   from the Electron events `open-url` and `second-instance`. It parses it with the
   `URL` class. The browser opens the `loginUrl` with `page.goto`.

The first-use step of the console says: "Open the Zelkova sign-in app, and add this
instance: `<publicUrl>`." The console text comes from the instance. So a fake
instance can show the same text. The defense is the manual step itself: the person
types or pastes the URL into the app, not a link.

**Rejected.**

- **A confirmation dialog at the first use of an unknown instance.** One click
  then adds the instance of an attacker. A person who expects a sign-in clicks it.
- **A link that holds a signature of the instance.** A fake instance can sign its
  own links. The app has no key to check against before the first use.
- **A check of the `Origin` or the referrer of the link.** The operating system does
  not give the app the page that opened the link.

**The threats of the comment of 2026-12-17.**

| Threat | Answer |
| --- | --- |
| 1. A link to a fake instance | Items 1 to 5 above. |
| 2. A link that attacks the app | Items 6 and 7 above, and an Electron release after the fix of CVE-2018-1000006. |
| 3. A changed copy of the app | Question 5 and question 6. The console links only to the release page of the project. |
| 4. A leak of the session on the computer | A new temporary profile for each sign-in, a pipe and no debug port, `chromiumSandbox: true`, and no use of the real Chrome profile. The app deletes the profile after the upload. #815 states the code. |
| 5. The upload code in the link | Question 7. |
| 6. The wrong connection | Item 4 above. The server binds each code to one connection already. |
| 7. The credential of the identity proxy | The method of #813. The app sends the credential only to the origin of the instance, and keeps it only in memory. |
| 8. The stored session | The documentation of #815 states the risk. The record does not change it. |

## Question 5: the code signature and the builds

**Operating systems.** macOS (arm64 and x64), Windows (x64 and arm64) and Linux (x64
and arm64). Electron publishes a runtime for each of them. #815 can start with
fewer, but the user decides which.

**macOS.** A Developer ID Application certificate and notarization. Gatekeeper then
checks that the software holds no known malware, and that nobody changed it. Only the
Account Holder of an Apple Developer Program membership can create a Developer ID
certificate. The membership costs 99 USD for each membership year (Apple,
"Enrollment", read on 2026-12-18).

**Windows.** An Authenticode signature. These are the options:

| Option | Cost | Conditions |
| --- | --- | --- |
| Microsoft Artifact Signing, Basic | 9.99 USD each month, 5,000 signatures each month. Effective from 2024-06-01 in the Azure retail prices API, read on 2026-12-18. | A paid Azure subscription. An organization in the United States, Canada, the European Union, the United Kingdom, Australia, New Zealand, Japan, South Korea, Singapore, Switzerland, Norway or Israel. An individual developer only in the United States or Canada. Identity validation takes 1 to 30 business days. |
| SignPath Foundation | Free for open-source projects. | SignPath checks that the binary comes from the open-source repository. The page does not state whose name the certificate holds. Zelkova is open source under Apache-2.0. |
| A certificate from a commercial CA | Not researched. | |

**Linux.** No platform signature program exists. The app ships an AppImage and a
`.deb`. The update manifest has an Ed25519 signature (question 6). The release
also publishes a checksum file.

**The builds.** `.github/workflows/release.yml` runs on a `v*` tag on Ubuntu runners
now. The app needs a macOS runner and a Windows runner too. The signature keys stay
in a GitHub environment that needs an approval from the user. No CI runs on a pull
request, so only the release workflow builds the app.

**The owner: a decision for the user.** The name of the owner shows to each person
at the install. These are the choices:

- the user as an individual: an Apple membership in the name of the user. Artifact
  Signing accepts an individual only in the United States or Canada;
- a legal entity of the project: one Apple organization membership, and Artifact
  Signing as an organization;
- SignPath Foundation for Windows, with an Apple membership for macOS.

If the project has a legal entity, the record proposes that entity. Otherwise it
proposes the user for Apple and SignPath Foundation for Windows. The user decides.

## Question 6: the update path

**Recommendation: electron-updater,** the updater of electron-builder.

- **Windows.** electron-updater checks the Authenticode signature of each NSIS
  update against the publisher name in `app-update.yml`. It fails closed when no
  publisher name exists. CVE-2024-39698 was a bypass of this check on Windows.
  Version 6.3.0-alpha.6 has the fix. #815 uses a later version.
- **macOS.** Squirrel.Mac requires a signed app. The Electron documentation states
  that a delta update goes through the same code signature check as a full ZIP. electron-builder states that without a code
  signature, whoever controls the feed can serve an update.
- **Linux.** electron-builder states that the authenticity of a Linux update comes
  from a signed update manifest, with an Ed25519 key in the app. An AppImage has no
  package signature check. So #815 embeds the manifest key.
- **The feed.** GitHub Releases of `zelkovajs/zelkova`, over `https`.
  electron-updater refuses plain `http` except to a loopback host.

**Rejected.**

- **The `autoUpdater` of Electron with update.electronjs.org.** It is free for a
  public GitHub repository, but it supports only macOS and Windows. The Electron
  documentation states no signature check for a Windows update.
- **The updater of Tauri.** Nobody can turn off its signature check, which is
  good. Question 1 rejects Tauri for another reason.
- **No automatic update.** A person then keeps an old Electron with known
  Chromium defects.

## Question 7: the upload code in the link

**Recommendation: keep the one-time code in the link.** The code now:

- works once (`browser_upload_codes.used_at`);
- works for one connection only;
- expires after 10 minutes (`UPLOAD_CODE_TTL_MS` in `packages/core/src/browser/browser.ts`).

The app keeps the code only in memory. It writes no log line with the link. It
sends the code only in the header `Zelkova-Upload-Code` to a trusted instance.

The link goes through the operating system. A log or a program of the same user can
possibly see it. A program of the same user can also read the temporary profile,
so the code adds little risk.

The trust list does not protect a stolen code. A program that reads the link can
send the code to the real instance itself, before the app. It can then read the
connection, or store a session of its own choice in it, one time. The upload of
the person then fails, because the server used the code. The person then sees the
failure and creates a new code. The record proposes that this risk is acceptable,
because the attacker must already run a program as the person.

**Rejected.**

- **The person pastes the code into the app,** as in the command. The person then
  types again, and #811 asks for no typing.
- **A pairing with a key of the app,** in the manner of PKCE. The app sends a key
  to the instance, and the console confirms it. That needs a new API and a second
  step in the console. It removes the risk of a stolen code above. An attacker
  with a program of the same user can still read the temporary profile, so the
  gain is small. The user can choose this option at the acceptance.

## The manual check

The user does this check. It uses a test Google account with a test YouTube channel.
It does not use a personal account. Delete each session of the test after the
check: sign out of the test account on Google, and delete the connection session in
the console.

### Preparation

1. Create a test application with one browser connection, for example `youtube`.
   Give it the `loginUrl` `https://studio.youtube.com/` and the origins that the
   sign-in needs. The record does not state the list of origins. Write it in the
   table "The origins".
2. Run the instance with a browser worker, as for a normal deployment.
3. Use one computer. Write its operating system and its Chrome version in the table
   "The computer".

Option A works with `zelkova-browser login` as it is now. Option B and the rows
"DBSC off" need a launch option that the command does not have. A short trial
script must give them before the check. This record writes no code. #815, or a new
trial issue, adds the script.

### Steps for each row

1. Create an upload code on the Connections page.
2. Start the browser of the row. Open `chrome://version` in it, and copy the
   command line into the table "The command lines".
3. Open DevTools on a blank page. Type `navigator.webdriver`, and write the value.
4. Sign in to the test Google account at `https://studio.youtube.com/`.
5. Write if Google accepts the sign-in. If Google refuses it, write its message
   exactly.
6. Open the promotions page of YouTube Studio in the sign-in browser. Write if it
   opens.
7. Send the session. Write the status that the command or the trial script prints.
8. Run an operation of the test application that opens the promotions page on the
   worker. Do this at once, after one hour and after 24 hours. Write each result.

### The computer

| Field | Value |
| --- | --- |
| Operating system and version | |
| Chrome version | |
| Chromium version of playwright-core 1.65.1 | |
| Date of the check | |

### The origins

| Origin | Why the connection needs it |
| --- | --- |
| | |

### The results

| Row | `navigator.webdriver` | Google accepts the sign-in | Message of Google | Promotions page on the computer | Status after the upload | Worker at once | Worker after 1 hour | Worker after 24 hours |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline: Chrome by hand, DBSC on | | | | | not sent | not sent | not sent | not sent |
| A: Chromium of Playwright, DBSC on | | | | | | | | |
| A: Chromium of Playwright, DBSC off | | | | | | | | |
| B: Chrome on the computer, DBSC on | | | | | | | | |
| B: Chrome on the computer, DBSC off | | | | | | | | |

### The command lines

| Row | Command line from `chrome://version` |
| --- | --- |
| A, DBSC off | |
| B, DBSC off | |

### How the results change the record

- If the baseline fails, Google refuses the account or the computer. Use a
  different test account, and do the check again.
- If a row with DBSC on works on the worker after 24 hours, DBSC did not bind the
  session on that computer. Do the check on Windows too, because DBSC is on by
  default there.
- If the command line of a row "DBSC off" does not hold both DBSC features, the
  flag of question 3 did not apply. Fix the script, and do the row again.
- Question 2 chooses the first option with a pass in the columns "Google accepts
  the sign-in" and "Worker after 24 hours".

## Not checked

- Each row of the manual check.
- How long Google keeps an unbound session that a worker in a data center uses.
- How playwright-core checks the Chromium that it downloads.
- The size of the Chromium download of playwright-core, and of a Node.js sidecar.
- The price of a certificate from a commercial CA for Windows.
- The terms of SignPath Foundation, and the name on its certificate.
- The DBSC defaults in the Chromium version of playwright-core 1.65.1. The record
  read `main` only.

## Consequences

- #815 builds the app with Electron and electron-builder, and updates it with
  electron-updater. It shares the login code with `zelkova-browser login`.
- #815 builds the trust list, the link rules and the confirmation of question 4.
  Its test for an unknown instance checks that the app sends no request to it.
- #815 starts the sign-in browser with `chromiumSandbox: true` and the DBSC flag of
  question 3, after the user accepts it.
- #815 adds the macOS, Windows and Linux builds to the release workflow, with the
  certificates of the owner that the user chooses.
- #830 starts the browser of `zelkova-browser login` with the Chromium sandbox.
- The documentation of #815 states threat 8, the DBSC flag and the first-use step.
