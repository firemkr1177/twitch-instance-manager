# Twitch Instance Manager

Drive up to 12 of **your own** Twitch chat accounts from one screen. Stream on
the left, chat on the right, instant account switching by `Alt`+number or
`Alt`+arrow — without ever reloading the player.

Windows desktop app. No account, no server, no database. Everything lives on the
PC it is installed on.

## Why it is built this way

Twitch's chat posts as whatever account the *browser session* is logged into, and
it cannot be told "send this as account 3." So each slot gets its own **Electron
session partition** (`persist:tim-account-N`) with its own cookie jar. Twelve
partitions, twelve independent Twitch logins, one window.

That means Twitch itself is the auth system and the token store. This app never
sees a password, never holds an OAuth token, and has nothing to encrypt. Signing
in opens Twitch's real login page inside the slot's partition; the cookies stay
confined there.

Every slot's chat view stays alive and loaded. Switching only changes which one
is attached to the window, so nothing reconnects — that is what makes the switch
instant.

| Concern | Mechanism |
| --- | --- |
| Per-account identity | Electron session partition, one per slot |
| Chat | Twitch's own popout chat page, one view per slot |
| Watching | `player.twitch.tv` iframe, mounted once |
| Persistence | `config.json` in Electron's `userData` — channel, labels, slot list |

Nothing is shared between machines. Your friends install the same app and log
into their own accounts; there is no common backend, so their sessions and yours
never meet.

## Install

Grab `Twitch Instance Manager Setup <version>.exe` and run it. The installer is
unsigned, so SmartScreen will show "Windows protected your PC" — **More info →
Run anyway**.

## Using it

1. Click **Add Account**, or any empty `+` tile, to claim a slot.
2. Click **Sign In** on the account card and log into Twitch in the window that
   opens. Each slot is a separate browser session, so you do *not* need to log
   out of Twitch between accounts.
3. Click the channel at the top (`twitch.tv/…`) to set the streamer. Every slot
   watches and chats in that channel.
4. The account card's pencil renames a slot and its bin removes one
   (right-clicking a tile also removes it). Removing a slot clears its stored
   session.

### Keyboard

| Key | Action |
| --- | --- |
| `Alt`+`1`–`9`, `0`, `-`, `=` | Jump to slot 1–12 |
| `Alt`+`←` / `Alt`+`→` | Previous / next account |

Plain digits and arrows are deliberately *not* bound: focus sits inside Twitch's
real chat box, where they still have to type and move the caret.

## Building from source

```bash
npm install
npm run dev
```

`npm run dev` compiles TypeScript, copies the renderer assets, and launches
Electron. `Start Twitch Manager.bat` does the same on a double-click.

To produce the installer:

```bash
npm run dist
```

Output lands in `apps/desktop/release/`.

Two notes on the packaging config, both in `apps/desktop/package.json`:

- `electronVersion` is pinned explicitly because npm workspace hoisting puts
  `electron` in the root `node_modules`, where electron-builder cannot infer it.
- `npmRebuild: false` is required. With it on, electron-builder runs a
  production `npm install` in the workspace, which prunes every devDependency —
  including Electron — out from under the build.

If packaging fails with `Cannot create symbolic link : A required privilege is
not held by the client`, that is electron-builder unpacking its macOS signing
toolchain. Enable Windows Developer Mode, or pre-extract the archive skipping
symlinks:

```bash
node_modules/7zip-bin/win/x64/7za.exe x winCodeSign-2.6.0.7z -o"$LOCALAPPDATA/electron-builder/Cache/winCodeSign/winCodeSign-2.6.0" -xr!*.dylib
```

## Architecture

```
apps/desktop/src/main       BaseWindow, session partitions, view layout, IPC
apps/desktop/src/preload    contextBridge surface
apps/desktop/src/renderer   header, slot grid, settings/rename dialogs
apps/desktop/src/shared     types + layout constants shared across all three
```

The renderer draws only the header and the switcher rail. The stream and chat
are native `WebContentsView`s that the main process positions into the gaps —
which is why an overlay dialog has to raise the chrome view above them
(`overlay:set`).

## Operating limits

- 12 slots, hard cap.
- Twelve live Twitch chat pages is genuinely heavy. Expect real memory use with
  all slots configured.

## Scope, deliberately

Every message is typed by hand into one selected account's chat. There is no
broadcast-to-all, no scheduling, no automation, and only one player. That is not
an oversight — multi-accounting to manufacture chat volume or viewer counts
violates the [Twitch Terms of Service](https://www.twitch.tv/p/legal/terms-of-service/)
and risks every connected account, including the channel's. Keep it manual.
