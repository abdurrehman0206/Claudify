<p align="center">
  <img src="assets/logo.svg" width="128" height="128" alt="">
</p>

<h1 align="center">Claudify</h1>

<p align="center">
  Run several Claude Desktop accounts side by side, on macOS and Windows.
</p>

---

A personal account and a work one, or one per client — each in its own window,
signed in at the same time.

Claude Desktop keeps its session in a single user-data directory, so it holds
one signed-in account at a time. Claudify gives each profile its own directory
and launches the Claude you already have installed against it. The result is
genuinely separate instances: separate sign-ins, separate settings, separate
MCP servers.

---

## How it works

Claude Desktop is an Electron app, and Electron accepts a `--user-data-dir`
switch that relocates everything session-related. Two facts make this usable:

1. **The single-instance lock lives inside the user-data directory.** A
   different directory means a real second process, not a second window of the
   one that is already running.
2. **Auth tokens live inside that directory too.** They are encrypted with the
   OS keystore, but the ciphertext sits in the profile folder — so separate
   folders mean separate sessions.

How the switch gets there differs by platform:

- **Windows** — Claudify spawns Claude's executable directly, so the switch
  arrives verbatim rather than through the shell.
- **macOS** — the launch goes through LaunchServices (`open -n -a Claude.app
  --args --user-data-dir=…`). macOS decides file access — Documents, Desktop,
  Downloads — against a process's *responsible* process, which a child inherits
  from whatever spawned it. Spawned directly, every instance asked for access
  under Claudify's identity instead of Claude's, and a Code session under
  `~/Documents` failed with "macOS blocked Claude Code from reading this
  folder". Opened through LaunchServices, each instance is responsible for
  itself, exactly as if it had been started from the Dock.

### What Claudify deliberately does not do

- **It never touches the Claude app.** No copying the bundle, no editing
  `Info.plist`, no re-signing, no patching. Claude's code signature and its
  auto-updates keep working exactly as before.
- **It never passes anything but `--user-data-dir`** (plus, when handing over a
  session, Claude's own `claude://resume` link). Claude refuses to start if
  its command line contains any of a set of debugging or network-override
  switches. Claudify keeps that list and validates every launch against it, so a
  bug here can't produce a command line Claude rejects — or one that weakens it.
- **It never hard-deletes.** Removing a profile moves its data to the Trash /
  Recycle Bin, so a mistake is always recoverable.
- **It strips its own runtime from the child environment.** Launching an
  Electron app from an Electron app would otherwise leak `NODE_OPTIONS` and
  `ELECTRON_RUN_AS_NODE` into Claude and break it.
- **It does not trust its own UI with these promises.** Every id and path the
  window sends is checked in the main process before it reaches the disk: a
  profile's folder must sit inside Claudify's profiles folder, the existing
  Claude install is refused as the target of an MCP copy or a delete, a session
  file Claudify edits must be inside that profile's own session folder, and the
  only thing it changes inside a settings file is the one key that turns the
  Cowork VM off.

### The isolation check

Twenty seconds after a launch, Claudify checks that the instance is really
using the profile folder it was given. Chromium hands every helper process the
user-data directory it *actually resolved*, so the check reads the process list
and looks for one of Claude's helpers running against that folder. If none is,
and Claude has written nothing into the folder since the launch either, the
switch was ignored and the profile is flagged in the UI.

"Is the folder non-empty" is not enough, which is what this check used to ask:
a profile folder is non-empty on every launch after the first, and from the
very first one if an MCP config was copied in.

This exists because the mechanism is unsupported. If a future Claude build stops
honouring `--user-data-dir`, you will see a warning instead of silently running
two windows signed in to the same account.

---

## Install

Grab the build for your platform from the
[Releases page](../../releases/latest). Claudify is built on Electron 45, which
no longer supports macOS 12 or earlier.

| Platform | Download | Notes |
|---|---|---|
| macOS (Apple Silicon) | `Claudify-*-mac-arm64.dmg` | Open it, drag to Applications |
| macOS (Intel) | `Claudify-*-mac-x64.zip` | Unzip, move `Claudify.app` to Applications |
| Windows | `Claudify-*-win-x64-setup.exe` | Installer |
| Windows (no install) | `Claudify-*-win-x64-portable.exe` | Run in place |

Intel Macs get a `.zip` rather than a `.dmg`: the release runners are Apple
Silicon, and `hdiutil` cannot build an Intel DMG from one. The `.app` inside is
the same build.

### The builds are unsigned

Code-signing certificates cost money per year, so the released binaries are not
signed. Both systems will warn you the first time. If you would rather not work
around that, build it yourself from source below — the result is identical.

**macOS** — the first open is blocked, so either right-click the app and choose
*Open* (then *Open* again in the dialog), or clear the quarantine flag:

```bash
xattr -cr /Applications/Claudify.app
```

If macOS says **"Claudify is damaged and can't be opened"**, that is the same
problem wearing a scarier hat — it is not a corrupt download. Apple Silicon
refuses to run a binary whose signature does not check out, and reports it that
way. The command above fixes it. Builds from v1.0.1 onward are ad-hoc signed,
which downgrades this to the ordinary "unidentified developer" prompt.

**Windows** — SmartScreen shows "Windows protected your PC". Click *More info*,
then *Run anyway*.

## Build from source

You need [Node.js](https://nodejs.org) 22.12 or newer.

```bash
npm install
npm start
```

```bash
npm test       # node --test, against a throwaway directory
npm run lint   # eslint
```

The tests never touch your real Claude data: they point Claudify's data folder,
the "existing Claude install" and the transcript store at a temporary directory
and stub Electron out, so they run under plain Node with no display. Both run
in CI on every pull request, on macOS and Windows.

That runs it directly. To produce installers:

```bash
npm run dist:mac   # .dmg + .zip, arm64 and x64
npm run dist:win   # NSIS installer + portable .exe
```

They land in `release/`. Build on the platform you are targeting — packaging is
far less fussy natively than cross-compiled.

The app icon is generated from `assets/logo.svg`. If you change the mark, run
`npm run icons` to regenerate `build/icon.png`, which electron-builder converts
to `.icns` and `.ico`.

### First run

The Claude you already have is listed first, as **Main**, tagged *main
install*. You do not sign in again for it — it is the same install and the same
account you were already using, and if it is already open Claudify shows it as
running. Rename and recolour it like any other profile.

Then, for each additional account:

1. Click **New Profile**, give it a name and a colour.
2. Click **Open**. Claude launches signed out.
3. Sign in with the account you want that profile to hold.

Main is deliberately not deletable, and cannot be the target of an MCP config
copy. It is synthesised at runtime and never stored in `profiles.json`, which is
what makes that structural rather than a check someone can forget.

### Changing which account is the main one

"Main" is not a setting Claude has. It is simply whatever sits in Claude's
default data folder — what Claude opens when it is started from the Dock, from a
`claude://` link, or by anything else that does not go through Claudify. If the
account you now use every day lives in a profile, *Make this the main install…*
in that profile's menu trades the two folders: the profile becomes the main
install, and the old main install becomes an ordinary profile. Names and colours
follow the data.

Nothing is deleted or signed out, and doing it again puts everything back. It is
three renames on one volume, so it takes no time however large the folders are,
and if the second one fails the first is undone. Both instances have to be
closed first, Cowork VM included.

One thing does not travel: Claude keeps a list of installed plugins that names
its own folder by absolute path. Expect Claude to rebuild it on the next start;
if a plugin is missing after a swap, reinstalling it is the fix.

---

## Notes and limits

**Each profile is a full Claude instance.** Expect several hundred MB of RAM
for an idle one and several GB for one that is working. The figure on each card
is what quitting that instance would give back, and is the same measure Activity
Monitor shows as "Memory" (physical footprint — resident size, which is what
`ps` reports, counts a virtual machine as almost nothing). It adds up three
things, and the card names the last two when they are there:

- **Claude** — the app's own helper processes, and the Claude Code processes it
  runs, which live inside the profile folder rather than in `Claude.app`.
- **Started by Code sessions** — whatever those went on to launch: dev servers,
  test runs, MCP servers. Found by following each process up through its
  parents to the instance that began it.
- **Cowork VM** — the virtual machine Cowork runs in. It belongs to a system
  process that names no profile, so it is matched by the disk image it holds
  open. It is routinely larger than everything else combined.

**Each profile is also a full Claude data directory.** A fresh one is small, but
a profile that has used Cowork holds its own copy of the VM image, which alone
runs past 10 GB. The size is shown on each card, and hovering it says how much
is the VM image and how much is cache. A profile's menu gives space back in two
ways, both by moving things to the Trash:

- *Clear cache* moves the browser caches — the folders Chromium rebuilds on
  demand, and nothing else. Refused while that profile is running.
- *Turn off Cowork VM…* stops Claude keeping the virtual machine at all, and
  moves the image it has to the Trash.

**The Cowork VM is a setting, not a clean-up.** Moving the image to the Trash
does not last by itself. The folder still holds what tells Claude that this
profile uses the VM — the disk your Cowork sessions wrote to (`sessiondata.*`)
and a marker file — so Claude downloads the whole image again, usually the next
time the profile opens.

What stops it is Claude's own preference for the VM, `secureVmFeaturesEnabled`
in the profile's `claude_desktop_config.json`. With it `false`, Claude neither
downloads nor starts the VM. *Turn off Cowork VM…* writes that one key and
*Turn on Cowork VM…* removes it again; the file as it was is kept beside it as
a timestamped `.bak` first, and a file that is not valid JSON is refused rather
than touched. While it is off the card says
*Cowork VM off*, and Cowork tasks on this computer do not run in that profile.
Chats, Code sessions and the sign-in are not affected.

Claude reads the setting once, at startup, and writes its whole preferences
block back from memory whenever any preference changes. So it can only be
changed while that profile is closed; if it is open, Claudify says so and offers
to quit it first.

Once the VM is off, *Clear Cowork VM image…* appears for anything still there.
The session disk is kept either way, and what counts as "the image" is taken
from Claude Desktop's own rule for that folder, not guessed from file sizes.

All of this is offered for the main install as well. The VM setting is the only
thing Claudify writes into the main install's settings file.

**MCP servers are per profile — but Claudify can copy them for you.** Claude
reads `claude_desktop_config.json` from inside the user-data directory, so a new
profile starts with no servers. This is different from logging out and back in
on a normal install, where the directory never changes and your servers survive.

So the New Profile dialog offers to copy them across, defaulting to your main
Claude install, and the row menu has *Copy MCP config from…* to do it later or
from another profile. *Edit MCP config* opens a profile's file directly.

Only `claude_desktop_config.json` is ever copied — never Local Storage, cookies,
or anything else holding a session, because copying those would put the same
account in two profiles and undo the isolation. The profile's previous file is
kept beside it as a timestamped `.bak`, and a source that is not valid JSON is
refused rather than half-written.

**Code sessions are already shared — the Sessions tab just surfaces them.**
Claude Code keeps its transcripts in `~/.claude/projects`, which sits in your
home directory rather than inside any profile's user-data directory. Every
profile therefore sees every session, whether it was started in the terminal or
in the app's Code mode.

The Sessions tab lists them with their working directory, branch, title and
size, and *Open in…* hands one to a chosen profile. A session's size counts the
folder beside its transcript too — where its subagents, workflows and saved
tool results go — which is usually most of it. Sessions can be grouped by
profile or by project (worktrees are folded into the project they were cut
from) and sorted by most recent, largest or oldest; every group shows its total. That is done with Claude's
own `claude://resume?session=<id>` deep link, passed to that specific profile's
instance, so Claude performs the import itself. Claudify only ever reads the
transcript store; it never writes into Claude's session storage, and the session
stays available to every other profile afterwards.

Each row shows which profiles already hold that session, so the ones tagged
**not in any profile** stand out — those are the sessions stranded by an account
switch, present on disk but in nobody's list. The filter narrows to just those.

Two limits worth knowing. Sessions that are currently running somewhere are
refused by Claude's own ownership check, so close one before moving it. And this
covers Code sessions, not Cowork/agent-mode sessions, which live inside the
profile and do not appear here.

### The 30-day catch

Claude Code deletes transcripts older than `cleanupPeriodDays`, which defaults
to **30**. That, not profile switching, is what actually loses history for good:
once a transcript is pruned there is nothing left for any profile to import, and
no feature here can bring it back.

The Sessions tab shows the current window and warns on rows with under two weeks
left. To keep more, set it in `~/.claude/settings.json`:

```json
{ "cleanupPeriodDays": 365 }
```

It only affects future pruning — anything already deleted is gone.

**Token usage is read from the same transcripts.** The Usage tab adds up what
Claude Code used over the last 7 days, the last 30, and all time — output,
input, cache writes and cache reads — and breaks each period down by model and
by project. It covers Claude Code only: ordinary chats and Cowork leave no
transcript on this computer to count.

Three things about how it counts. A response is logged several times as it
streams, and a forked subagent's transcript begins with a copy of its parent's,
so usage is keyed by message id across every file; on a real store, 1.8 million
usage lines came down to 330 thousand messages. The first read of a large store
takes about a minute and happens once, in the background; after that only
appended bytes are read. And the result is kept in Claudify's own
`usage-index.tsv`, so a message counted once stays counted after Claude prunes
its transcript — "all time" starts the first time Claudify looked, not 30 days
ago. These are token counts, not a bill: what they cost depends on your plan.

**Deep links pick a winner.** `claude://` links route to whichever instance
grabs them first, which may not be the profile you expected.

**Focus needs one permission on macOS.** Bringing a specific instance to the
front uses System Events, so macOS asks for Automation permission the first
time. Decline it and everything still works — the Focus button just does
nothing.

**Global shortcuts can collide.** Multiple instances may compete for Claude's
quick-entry hotkey.

**This is unsupported.** Nothing here patches or circumvents Claude, but
`--user-data-dir` is not a documented feature of Claude Desktop and could change
in any update. The isolation check above is there to tell you if it does. Using
several accounts you legitimately hold — personal and work, say — is ordinary;
using this to work around usage limits is not, and is a good way to have the
accounts actioned.

---

## Layout

```
src/
  main/
    main.js          Electron entry, window, tray, IPC, polling
    launcher.js      starts Claude, tracks instances, isolation check
    processes.js     which process belongs to which profile, and its memory
    locator.js       finds Claude on macOS and Windows
    guard.js         refused-switch list, path and environment validation
    store.js         profiles.json, Trash-based deletion
    paths.js         every path Claudify owns
    mcpConfig.js     copying claude_desktop_config.json between profiles
    coworkVm.js      Claude's Cowork VM setting: the one key Claudify writes
    codeSessions.js  the Sessions tab: transcripts, owners, archived
    diskUsage.js     profile size; what counts as cache and as VM image
    tokenUsage.js    token usage index built from Claude Code transcripts
    icon.js          tray/app icons, drawn at runtime
  preload/           the narrow bridge exposed to the UI
  renderer/          the interface
test/                node --test suites, sandboxed
```

### Where things live

| | macOS | Windows |
|---|---|---|
| Claudify's data | `~/Library/Application Support/Claudify` | `%APPDATA%\Claudify` |
| A profile | `…/Claudify/Profiles/<id>` | `…\Claudify\Profiles\<id>` |
| Usage index | `…/Claudify/usage-index.tsv` | `…\Claudify\usage-index.tsv` |

---

## Troubleshooting

**"Claude Desktop was not found."** Open Settings and point Claudify at it.
Claudify looks in `/Applications` and `~/Applications` on macOS, and at both the
standard installer location and the Store (MSIX) package on Windows.

**A profile is flagged "Claude is not using this profile folder."** Claude
started but ignored the switch. Check whether Claude updated recently, and open
an issue — that is the signal the mechanism has changed.

**Profiles show as not running when they are.** Claudify re-attaches to running
instances by reading their command lines — every five seconds while its window
is open, every thirty while it is only in the tray. If that fails, the instance
still works; Claudify just won't show it as running until you relaunch it from
here.

---

## Licence

MIT.
