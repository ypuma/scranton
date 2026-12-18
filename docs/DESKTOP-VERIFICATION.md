# Desktop verification

On 14 December 2026 the published [0.9.0](https://github.com/ypuma/scranton/releases/tag/v0.9.0) and [0.10.0](https://github.com/ypuma/scranton/releases/tag/v0.10.0) packages were checked on one Arch Linux x64 host running Hyprland and XWayland. The tests used private profiles and disposable Ubuntu filesystems. The host package database was untouched. [The development launcher](#linux-startup-without-a-documents-setting) was checked separately.

| Package | First launch and project | Update | Removal |
| --- | --- | --- | --- |
| Linux x64 AppImage | Passed twice from an executable copy in a writable directory using FUSE. Each fresh profile completed three Team milestones and two generated tests. | The built-in updater downloaded 0.10.0. The installed bytes matched the published digest. The second trial verified automatic restart and reopening the original run. | Removed both private executable copies after quitting. The registry, event journal and project files remained. |
| Linux x64 DEB | Installed with APT on Ubuntu 24.04.5. With XDG Documents configured, the GUI served HTTP 200. Team passed three milestones and two generated tests using the Scranton sandbox. | APT upgraded the installed package. The new GUI reopened the original project, chat and run. The same tests and five file hashes passed again after a second launch. | APT removed all 6,637 package files. The registry, chat, run journal and project survived. |
| Linux arm64 DEB, emulated | APT installed the package. The full ARM64 guest ran a sandboxed Team project through the packaged server. Three milestones and two tests passed. A separate GUI check served HTTP 200. | The upgraded server reopened the same project, chat and successful run. Both tests and seven file hashes passed. | APT removed all 6,635 package files. All seven hashes still matched. |
| Linux arm64 AppImage, emulated | Both releases mounted with FUSE. The bundled server ran a sandboxed Team project with three milestones and two passing tests. | Replacing the executable manually preserved the project, chat and successful run. Both tests passed again. Automatic update and restart remain unverified. | Both mounts closed cleanly. All seven hashes matched after deleting the executable. |
| macOS Apple Silicon | Both native jobs mounted the DMG, verified the app signature and detached it. Both GUI-launched servers returned HTTP 200. | The signed updater archives matched the apps in the DMGs. No installed project upgrade was observed. | Untested. |

## What the Linux checks covered

Each launch used an isolated home, data folder, credentials directory and empty import directory. A scripted provider supplied model turns. The GUI tests identified the Tauri window, its bundled Node child and that child's loopback listener. They created a project through the local control API and checked the run journal and generated tests using the bundled Node executable. This leaves some individual desktop controls outside the exercise. The [live engine comparison](guide/pipeline.md#three-small-tasks-with-a-chatgpt-subscription) was a separate test.

The x64 AppImage ran with the default update settings. The first test session ended its private D-Bus service when the original process exited. A separate launch verified the installed version and project. The second trial kept the session alive across the restart. The new server showed the original project, chat and successful run. SHA-256 checks matched for the original journal, `README.md`, `cli.js`, `todo.js` and `test/todo.test.js`. Adding, completing and listing an item also worked after updating. Both trials ended with the GUI and its server stopped.

The APT tests used [Ubuntu Base 24.04](https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/) with a private package database per environment. They checked the installed version, package files with `dpkg -V`, package consistency with `dpkg --audit` and `apt-get check`, and the absence of every listed package file or link after removal. The x64 guest used the host kernel. Neither Ubuntu GUI required a WebKit renderer override. An earlier check of the extracted x64 DEB on Arch encountered a GBM buffer error and needed `WEBKIT_DISABLE_DMABUF_RENDERER=1`.

The arm64 checks used two forms of QEMU emulation. In user mode the DEB GUI started but Bubblewrap could not create a namespace. A separate scripted demo passed and the upgraded GUI showed both results. Headless checks of both formats booted the Ubuntu arm64 kernel `6.8.0-155-generic` with only loopback networking. Bubblewrap created user, PID and network namespaces there. The packaged servers ran with the normal Team sandbox. The seven hashes cover the four project files, run journal, project registry and chat metadata.

The arm64 AppImage check used `--appimage-mount` to run the bundled server from each FUSE mount. The minimal guest needed Ubuntu's usual `/dev/fuse` permissions and `/etc/mtab` link to `/proc/self/mounts`. The test stopped the server and mount process and verified the mount was gone before replacing or removing the executable. It did not exercise the arm64 AppImage GUI.

## Linux startup without a Documents setting

On Ubuntu, both published DEBs reported **Scranton startup failed** with **unknown path** when XDG had no Documents entry. The 0.10.0 failure recurred even when the directory existed. Restoring `XDG_DOCUMENTS_DIR="$HOME/Documents"` in the test profile’s `.config/user-dirs.dirs` restored startup.

The local release-mode build of the desktop shell reproduced the failure against the published 0.10.0 sidecar. With the Linux fallback in place, the same blank profile launched, completed a sandboxed Team project and reopened it after restart. Legacy project import used `~/Documents/Scranton/workspace` with a missing or disabled Documents entry and preserved a configured path containing spaces and Unicode. This source fix has no published installer result.

On Arch, the first isolated launches crashed inside `libatk-bridge` while trying to use an inaccessible accessibility socket from a previous test session. Starting a private AT-SPI bus and passing its address to the guest let the rebuilt shell and current checkout run with accessibility enabled. A sandboxed Team project passed all three milestones and both tests, then reopened with the same five hashes. GTK selected software rendering. No host accessibility or renderer setting changed.

## Desktop status during fast runs

The Ubuntu desktop briefly showed **Exited** and two of three milestones even though the saved run had passed all three. This happened with the published 0.10.0 sidecar and again with the checkout's server and UI. In one instrumented run the server sent the last event (144) while the WebKit view stayed at event 135. The view caught up at the next heartbeat, about ten seconds later. The same delay could hide a pending human decision.

The [server](../src/server/visualizer-server.js) now sends two extra SSE comments at 900 and 1,800 ms of silence after a burst. It leaves the connection open. The [control response](CONTROL.md) also reports the final saved event number for the matching run. While the stream is behind that number, the dashboard waits for the recorded result. The [stream test](../test/server/visualizer-server.test.js) covers a human decision, a failed result and the next run on one connection. The [dashboard test](../test/visualizer/control.test.js) checks that a delayed result stays distinct from a missing result.

With the saved event number available, 34 consecutive runs in one chat produced no false exit. Two copies of that chat then ran the same request ten more times each. With one extra heartbeat, the median time from sending `run_finished` to observing the result in the window was 4.2 seconds and the longest was 12.3 seconds. With two heartbeats the median was 3.7 seconds and the longest was 4.4 seconds. The probe sampled the rendered view every 400 ms and recorded each **Exited** render. Timings include the cost of rendering the long chat on this machine.

The desktop check used a local copy of the release resources with the rebuilt shell, checkout server and UI, and temporary timing probes. With a scripted planner failure, the desktop showed the **Human input required** panel after about 1.2 seconds in each of two trials. Both abort decisions ended the run. In a separate trial, killing the running test child during planning triggered recovery and the journal and desktop both reported **Aborted**. These checks cover the development build.

## Release integrity and native build logs

Both tags matched their staging receipts and native build commits. Ten non-Windows files per release matched the recorded size and SHA-256. The [updater verifier](../scripts/release-updater.mjs) accepted both Linux AppImages and the macOS updater archive for each release. All six checks rejected an incorrect version. For each Mac release the DMG and updater app trees matched on all 6,565 regular files by path, SHA-256 and owner execute bit, including the code signature.

| Native jobs | What both releases recorded |
| --- | --- |
| macOS arm64 [0.9.0](https://github.com/ypuma/scranton/actions/runs/45334572282/job/138243540208) · [0.10.0](https://github.com/ypuma/scranton/actions/runs/45428956248/job/138568680553) | DMG mount, signature and detach passed. The archive passed 32 native file checks, Pipeline runtime checks and both server and GUI HTTP checks. |
| Linux arm64 [0.9.0](https://github.com/ypuma/scranton/actions/runs/45334572282/job/138243540309) · [0.10.0](https://github.com/ypuma/scranton/actions/runs/45428956248/job/138568680308) | Each DEB passed 32 native file checks and each AppImage passed 212. Both formats passed the Pipeline runtime and packaged server HTTP checks. The best-effort GUI step warned that it did not observe HTTP 200. |
| Linux x64 [0.9.0](https://github.com/ypuma/scranton/actions/runs/45334572282/job/138243540193) · [0.10.0](https://github.com/ypuma/scranton/actions/runs/45428956248/job/138568680160) | The same native file counts, runtime checks, HTTP results and GUI warning as Linux arm64. |

These are existing job logs. They leave the full project, update and removal sequence open on native Apple Silicon and Linux arm64. The Linux logs do not establish the cause of the GUI warning.

## Repeat the packaged server check

Use two trusted, checksum-verified releases on the corresponding platform and architecture. From the repository root with Node 24 and Git, point the [smoke script](../scripts/desktop-package-smoke.mjs) at the two expanded package roots. Each Linux root contains `usr/bin` and `usr/lib/Scranton/app`. Each macOS root is `Scranton.app`. On macOS the script also runs `codesign --verify --deep --strict` on both apps.

```sh
node scripts/desktop-package-smoke.mjs --upgrade "<older root>" "<newer root>"
```

The default checks a private sample and an empty registered project. If the **older** build predates demo isolation, append `--legacy-project-demo` to check for its four delivered files in the original project instead. The location is chosen before launching the older build and must match after restart. A missing sample never triggers a fallback to the project. The four checked files are `README.md`, `cli.js`, `todo.js` and `test/todo.test.js`.

The check requires a version increase. It creates a private profile in `.scratch/desktop-upgrade/`, runs the older bundled app server, completes a scripted demo and executes the generated tests. After clean shutdown, the newer server must show the same project, chat, run and file hashes. Its bundled Node must pass the tests again. This passed for both Linux x64 package formats and the emulated arm64 AppImages. The ordinary packaged server smoke check also repeats the project check on a same-version restart. Neither server check installs packages or exercises the GUI updater.

## Native host checklist

1. Record OS, architecture, desktop environment, package format, old and new versions and release digests. Start with a fresh test account and a disposable project.
2. Follow the [installation instructions](guide/desktop-and-updates.md#install). Start the installed copy. Check that the dashboard renders and the packaged server responds. Record any launch workaround.
3. Run a small project, check its milestone results, then execute the delivered tests independently. Record the project, chat and run IDs and file hashes privately.
4. Use the [update path for that package](guide/desktop-and-updates.md#automatic-updates). Confirm the newer executable version, preserved project and run history, unchanged files and a passing test rerun. Record the automatic restart separately from any manual relaunch.
5. Quit, check that the server exited, and remove only the test installation through the matching mechanism. Check that the test project and retained data survived. Report each phase separately, with the first failing step and any workaround.
