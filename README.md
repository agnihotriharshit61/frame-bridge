# Frame Bridge


<sub>Built by Claude with `build_tree`: real frames, auto layout, live text and native shapes.</sub>

[![npm](https://img.shields.io/npm/v/figma-frame-bridge)](https://www.npmjs.com/package/figma-frame-bridge) · Listed on the [official MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.agnihotriharshit61/frame-bridge)

A local bridge between Claude (or any MCP client) and Figma. It runs on your machine, so there are no rate limits.

- **Whole designs in one call.** `build_tree` turns a JSON layer tree into real frames, live text in your fonts, gradients, effects, SVG and clipped images.
- **Full Plugin API.** `execute_code` runs any plugin-API JavaScript in the open file and returns the result and logs.
- **Auto layout.** Rows, columns, wrap, padding, alignment, hug/fill and absolute children, in `build_tree`, `update_node` and a Shift+A-style `auto_layout` tool.
- **Local components and batch edits.** Insert components with a chosen variant and properties, make components or variant sets, copy overrides between instances, edit many layers at once, and find-and-replace text without losing mixed styling.
- **Design to code.** One call gives the layer tree with Figma's own Dev Mode CSS, styles, variables, components, assets and a screenshot. `export_assets` saves images and SVGs.
- **Motion.** Build and animate a screen in the same `build_tree` call, or animate an existing one on Figma's Motion timeline: presets (fade, slide, pop…), custom keyframes for position, scale, rotation, opacity, colour and effects, Figma's animation styles, and staggered timing. Then fine-tune: move, retime or re-ease single keyframes, copy motion between layers, and adjust styles and the timeline length.
- **Styles, variables, sections, annotations, prototype links and FigJam boards.**
- **Built-in guidance.** `guide` has tested recipes, and scripts are checked for syntax and API misuse before they run.
- **One undo per action.** Every command is a single Ctrl+Z, and `undo` takes back Claude's last steps.
- **Visual comparison.** `compare_visual` checks a frame against a reference image or another frame and points to the layers that differ.
- **Library components.** Catalog a library once, then search it and insert components, variants and styles into any file.
- **Several files at once.** Every file with the plugin open shows up. Click into a plugin window to make that file active.
- **Secure by default.** The link listens on 127.0.0.1 only and authenticates and encrypts the local connection. A code shown in Figma confirms the first pairing.
- **Local connection.** There is no analytics, and the plugin can only reach localhost. The MCP server can fetch image URLs you explicitly supply.

## Setup

You need [Node.js](https://nodejs.org) 18 or newer and the Figma desktop app to import the development plugin.

### 1. Add Frame Bridge to your MCP client

**Claude Desktop (one click).** Download `frame-bridge.mcpb` from the [latest release](https://github.com/agnihotriharshit61/frame-bridge/releases) and open it, or drag it onto **Settings → Extensions**.

**Claude Desktop (config file).** Open **Settings → Developer → Edit Config** and add:

```json
{
  "mcpServers": {
    "FrameBridge": { "command": "npx", "args": ["-y", "figma-frame-bridge"] }
  }
}
```

**Claude Code.**

```bash
claude mcp add frame-bridge -- npx -y figma-frame-bridge
```

On Windows, use `claude mcp add frame-bridge -- cmd /c npx -y figma-frame-bridge`.

**Cursor.** Add the same `mcpServers` entry as Claude Desktop to `~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project).

**Codex (published package).**

```sh
codex mcp add frame-bridge -- npx -y figma-frame-bridge
```

Restart the client after adding it.

### 2. Import the Figma plugin (once)

When Frame Bridge first starts, it puts the Figma plugin in a folder in your home directory:

- macOS / Linux: `~/.frame-bridge/plugin/manifest.json`
- Windows: `%USERPROFILE%\.frame-bridge\plugin\manifest.json`

Run `npx -y figma-frame-bridge plugin` to print the exact path. In Figma, go to **Plugins → Development → Import plugin from manifest…** and pick that `manifest.json`. The folder is updated when Frame Bridge starts, so you only import it once. On macOS, use **Cmd+Shift+G** in the file picker to navigate to the hidden folder. Open an editable Figma draft before importing.

### 3. Run the plugin and pair

Open a file, run **Plugins → Development → Frame Bridge**, and ask Claude something about the file, for example "What's selected in Figma?". The plugin window has a **Copy** button with a ready-made prompt.

The first time, the plugin shows a code like `HR7-FE2`. Tell Claude "pair HR7-FE2" (or use the Copy button). The pairing is remembered, so you won't be asked again on this computer.

There's no server to start and no channel to join. The link opens the first time Claude uses Figma, and the plugin connects by itself. Keep the plugin window open while Claude works; with several files open, click into a plugin window to make that file the active one.

## Tools

| Area | Tools |
|---|---|
| Link | `status`, `pair`, `list_files`, `use_file` |
| Read | `get_document`, `get_selection`, `get_nodes`, `find_nodes`, `export_image`, `list_fonts` |
| Build and edit | `build_tree`, `build_from_file`, `update_node`, `auto_layout`, `create_svg`, `clone_nodes`, `delete_nodes`, `select` |
| Batch | `update_nodes`, `replace_text` |
| Local components | `list_components`, `create_instance`, `create_components`, `set_instance_props`, `get_instance`, `copy_overrides` |
| Styles and variables | `list_styles`, `create_style`, `apply_style`, `list_variables`, `create_variables`, `bind_variable` |
| Organise | `create_section`, `get_annotations`, `set_annotations`, `get_prototype`, `link_prototype` |
| Design to code | `design_context`, `export_assets` |
| FigJam | `figjam_board` |
| Motion | `motion_context`, `animate`, `edit_keyframes`, `copy_motion`, `edit_motion_style`, `set_timeline`, `remove_motion` |
| Code | `execute_code` (inline or a `.js` file, checked for mistakes before it's sent) |
| Check and undo | `compare_visual`, `undo` |
| Help | `guide` |
| Libraries | `catalog_library`, `list_libraries`, `search_library`, `insert_library_component`, `apply_library_style`, `list_enabled_library_variables` |

Image imports accept local files, data URIs, and HTTP(S) URLs. Each command allows up to 64 MiB of image data and gives network downloads a shared 30-second deadline. When exported assets share a name, the server adds numeric suffixes and returns the actual output paths.

### Core and extra tools

To keep Claude's context small, only the core tools are on at start (link, read, build and edit, local instances, design to code, code, compare, undo, guide). The other groups switch on when needed:

| Group | Tools |
|---|---|
| `edit` | `select`, `replace_text`, `list_fonts`, `export_assets` |
| `components` | `create_components`, `get_instance`, `copy_overrides` |
| `styles` | styles and variables tools |
| `organise` | sections, annotations, prototype links |
| `figjam` | `figjam_board` |
| `motion` | `motion_context`, `animate`, `edit_keyframes`, `copy_motion`, `edit_motion_style`, `set_timeline`, `remove_motion` (Figma Motion timelines) |
| `library` | all library tools |

Claude reaches them through the `tools` tool, which works in every client with no restart:

- `tools({describe: "styles"})` lists a group's tools and their arguments (or pass one tool's name).
- `tools({call: "figjam_board", args: {...}})` runs any extra tool directly.

To show groups as real tools from the start, set `FRAME_BRIDGE_TOOLS` to a list like `styles,figjam` (or `all`). In a config file, add `"env": { "FRAME_BRIDGE_TOOLS": "styles,figjam" }` to the server entry; in the Claude Desktop extension, use the **Extra tool groups** setting.

## Troubleshooting

**Upgrading from 0.2.x.** 0.3.0 encrypts the link with a key on your computer, so older plugin windows can't connect. Restart your MCP client, close and reopen the Frame Bridge plugin in Figma, and pair once more.

**The plugin says "Not connected yet".** That's normal until Claude uses Figma in a chat. Ask Claude something about the file (or paste the plugin's copied prompt). If it stays that way, check that Frame Bridge is listed in your client's MCP servers or extensions, and that the plugin window is open in the file.

**The plugin asks for a pairing code.** Give Claude the code shown in the plugin (`pair ABC-DEF`). If pairing keeps failing, press **Unpair this computer** in the plugin and pair again. To reset pairing completely, close the plugin, stop all local Frame Bridge processes, remove `~/.frame-bridge/channel-key`, then restart Frame Bridge and reopen the generated plugin.

**Claude says all ports are busy.** Frame Bridge uses ports 3055–3058 on 127.0.0.1. Another program, or several MCP clients using Figma at once, can take them. Close the other clients, or quit the program using those ports.

**Restarting the server.** Restart your MCP client (in Claude Desktop, quit it fully from the tray or menu bar, then reopen it). The plugin reconnects on its own the next time Claude uses Figma; you don't need to reopen it.

**A tool is missing.** Only the core tools are shown at start. Ask Claude to use the `tools` tool, or turn the group on with `FRAME_BRIDGE_TOOLS`.

## Development

```bash
bun install
bun run check   # typecheck
bun test        # tests
bun run build   # plugin/code.js and dist/server.js
npm run test:integration  # Pairing and tool routing with a local plugin fixture
bun run start   # run the server from source
```

- Plugin sources live in `plugin/src/`. `bun run build:plugin` rebuilds `plugin/code.js`. `plugin/ui.html` is a template into which the server inserts the local channel implementation and installation key.
- To run your checkout in a client, point it at `node /path/to/frame-bridge/dist/server.js` (after `bun run build`) or run `bun run start` from this checkout.
- `bun run pack:mcpb` builds the Claude Desktop extension from `mcpb/`. Keep its version in step with `package.json`.
- Library catalogs (`catalog_library`) are saved in `~/.frame-bridge/library/`.

### Running a source checkout in Codex

To register a source checkout, build it with Bun and Node.js 22:

```sh
bun install --frozen-lockfile
bun run build
node dist/server.js plugin
codex mcp add frame-bridge -- "$(command -v node)" "$PWD/dist/server.js"
```

Restart Codex. Open a Figma Design draft you can edit in Figma desktop, then import the manifest printed by the `plugin` command via **Plugins → Development → Import plugin from manifest…**. Run **Frame Bridge** from that menu, ask Codex to call Frame Bridge's `status`, and pair using the code shown in the plugin. Verify by asking for the current selection. This uses Figma's local Plugin API and respects the open file's Figma permissions.

The generated plugin is for local development. It contains a machine-local channel key, so keep `~/.frame-bridge` private and distribute the source checkout instead of the generated plugin.

## License

MIT © 2026 Harshit Agnihotri
