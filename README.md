# ComfyUI Image Viewer

Fast image and video viewer for Windows, made for sorting ComfyUI outputs. Built with Tauri; the workflow view comes from [comfyui_workflow_reader](https://github.com/dchatel/comfyui_workflow_reader) (git submodule in `src/reader`).

## Features

- Opens on the file you launched it with, and lists every image and video of its folder. The window reopens on the screen, position and size it was closed in (maximized the first time).
- The folder is watched: new outputs appear live. When you are on the newest file, the viewer follows new ones.
- The title bar shows the dimensions and, for files named with a `%date:yyyy-MM-dd hh-mm-ss%` prefix, the estimated generation time: from queuing (name) to saving (file date), queue wait included.
- Videos and animations (mp4, webm, mov, animated webp/png, gif) play in a loop. Videos get a control bar (play, seek, mute) on hover or when paused.
- **Del** toggles a deletion mark (red border). Marked files go to the Recycle Bin when you close the viewer or open another folder, after a confirmation. Marks are saved, so a crash does not lose them.
- **Workflow** shows the ComfyUI workflow embedded in the file. In dual view it shows both workflows side by side and compares them: changed values, nodes and links are marked, and both graphs move, zoom and open subgraphs together.
- **Dual view** (`D`) shows two files side by side from the same folder. Each pane has its own file and zoom; the active pane (outlined, switch with Tab or a click) receives the keys. Ctrl+click a thumbnail to show it in the other pane. **Sync** (`S`) links zoom and position, matching displayed sizes so an upscale lines up with its source, and keeps two videos playing in step.
- **Thumbnails** (`T`) shows a strip of the folder, using the Windows thumbnail cache (videos included). Its filters — All, Kept, Marked — also apply to ←/→: the Marked filter is a final review before files go to the Recycle Bin. The sort order, filter and strip are remembered.

## Keys

| Key | Action |
| --- | --- |
| ← / → / Home / End | Previous / next / first / last file |
| PageUp / PageDown | 10 files back / forward |
| Wheel, drag | Zoom at the cursor, pan |
| Double-click, `0`, `1` | Toggle fit / 100 %, fit (fills the pane, small images included), 100 % |
| `L` | Lock zoom and position when changing file |
| Del | Toggle the deletion mark |
| `W` | Show / hide the workflow (←/→ keep working and update it) |
| `C`, `N` / Shift+N | In dual view: dim what did not change, next / previous change |
| `T` | Show / hide the thumbnail strip |
| `F` | Cycle the filter: All, Kept, Marked |
| `D`, Tab, `S` | Dual view, switch the active pane, sync zoom and position |
| Ctrl+click a thumbnail | Show it in the other pane |
| Space, `M` | Play/pause (both videos when synced), mute |
| F11 | Fullscreen |
| Esc | Close the workflow, leave fullscreen, or close the viewer |
| Ctrl+O | Open a file (or drop one on the window) |

## Download

Installers are on the [Releases](https://github.com/dchatel/comfyui_image_viewer/releases) page. Once installed, the viewer checks for a new release at startup and shows an **Update** button in the title bar.

## Release

Push a version tag; GitHub Actions builds and signs the installer and publishes the release, using the tag as the version. Updates are signed with the key in the `TAURI_SIGNING_PRIVATE_KEY` repository secret (a local `npx tauri build` needs that variable too).

```bash
git tag v0.2.0
git push origin v0.2.0
```

## Build

```bash
git clone --recursive https://github.com/dchatel/comfyui_image_viewer.git
npm install
npx tauri build
```

The installer registers the viewer for images and videos; choose it as the default app in Windows settings.
