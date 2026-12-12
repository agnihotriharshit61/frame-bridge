#!/usr/bin/env node
// Frame Bridge — MCP server. Talks to the Figma plugin over a local, paired link.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { bridge } from "./bridge.js";
import { dataDir, loadLocalKey } from "./local-key.js";
import { GUIDE, TOPICS, precheck } from "./guide.js";
import { compareImages, decode, layersFor } from "./compare.js";
import { resolveRead, resolveWrite } from "./paths.js";
import { loadImages, saveUniqueAsset } from "./assets.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = homedir();
// User data lives in ~/.frame-bridge so it survives npx cache clears and package updates.
const DATA_DIR = dataDir;
const LIB_DIR = join(DATA_DIR, "library");
const PLUGIN_DIR = join(DATA_DIR, "plugin");

// Keep a stable copy of the Figma plugin in ~/.frame-bridge/plugin, so users import it from
// one place and get updates when the package updates. Older checkouts kept catalogs in ./library.
function setupDataDir() {
  try {
    mkdirSync(PLUGIN_DIR, { recursive: true, mode: 0o700 });
    const channel = readFileSync(join(ROOT, "dist", "channel-browser.js"), "utf8");
    const key = loadLocalKey();
    for (const f of ["manifest.json", "code.js", "ui.html"]) {
      const src = join(ROOT, "plugin", f), dst = join(PLUGIN_DIR, f);
      const data = f === "ui.html"
        ? Buffer.from(readFileSync(src, "utf8").replace("/* FRAME_BRIDGE_CHANNEL */", () => channel)
          .replace('"FRAME_BRIDGE_INSTALLATION_KEY"', JSON.stringify(key)))
        : readFileSync(src);
      if (!existsSync(dst) || !readFileSync(dst).equals(data)) writeFileSync(dst, data, { mode: 0o600 });
    }
    const oldLib = join(ROOT, "library");
    if (existsSync(oldLib) && !existsSync(LIB_DIR)) cpSync(oldLib, LIB_DIR, { recursive: true });
  } catch (e) {
    throw new Error(`Could not set up Frame Bridge in ${DATA_DIR}`, { cause: e });
  }
}
setupDataDir();

// `npx frame-bridge plugin` prints where to import the Figma plugin from, then exits.
if (process.argv[2] === "plugin") {
  console.log(`Figma plugin folder: ${PLUGIN_DIR}\nIn Figma: Plugins → Development → Import plugin from manifest… → ${join(PLUGIN_DIR, "manifest.json")}`);
  process.exit(0);
}
// Paths: relative → the frame-bridge folder, else home if it only exists there (see paths.ts).
const abs = (p: string, base = ROOT) => resolveRead(p, base, HOME);
const absOut = (p: string, base = ROOT) => resolveWrite(p, base, HOME);

const server = new McpServer(
  { name: "frame-bridge", version: "0.2.1" },
  {
    instructions: `Frame Bridge drives Figma through a local plugin, with no rate limits.
- No setup calls needed: the link starts on the first command. If a tool says the plugin isn't paired, ask the user for the code shown in the plugin window and call pair.
- Prefer build_tree / build_from_file to create whole designs in one call, and execute_code for anything else the Plugin API can do.
- Use export_image to look at results, and read warnings / missingFonts in replies.
- Call guide (topics: overview, build_tree, auto_layout, text, components, styles, plugin_api, figjam, design_to_code, prototype) when unsure; read guide('plugin_api') before execute_code.
- Several files can be open at once: list_files / use_file pick which one commands go to.`,
  }
);

// ---------- tool sets ----------
// Core tools are always on. Extra groups are off by default to keep the tool list small:
// turn them on with the \`tools\` tool, or at start with FRAME_BRIDGE_TOOLS=all | styles,library,...
const GROUPS: Record<string, string[]> = {
  edit: ["select", "replace_text", "list_fonts", "export_assets"],
  components: ["create_components", "get_instance", "copy_overrides"],
  styles: ["list_styles", "create_style", "apply_style", "list_variables", "create_variables", "bind_variable"],
  organise: ["create_section", "get_annotations", "set_annotations", "get_prototype", "link_prototype"],
  figjam: ["figjam_board"],
  motion: ["motion_context", "animate", "edit_keyframes", "copy_motion", "edit_motion_style", "set_timeline", "remove_motion"],
  library: ["catalog_library", "list_libraries", "search_library", "insert_library_component", "apply_library_style", "list_enabled_library_variables"],
};
const registered: Record<string, any> = Object.create(null);
const tool: typeof server.tool = ((...args: any[]) => { const t = (server.tool as any)(...args); registered[args[0]] = t; return t; }) as any;
const groupOn: Record<string, boolean> = {};
function setGroup(g: string, on: boolean) {
  for (const name of GROUPS[g]) { const t = registered[name]; if (t) on ? t.enable() : t.disable(); }
  groupOn[g] = on;
}

// ---------- helpers ----------
const safe = (n: string) => n.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "file";
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
async function run(fn: () => Promise<unknown>) {
  try { return text(await fn()); } catch (e) { return fail(e); }
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

const color = z.union([z.string(), z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number().optional() })]);
const paint = z.object({
  type: z.enum(["SOLID", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND", "IMAGE"]),
  color: color.optional(), opacity: z.number().optional(),
  stops: z.array(z.object({ position: z.number(), color })).optional(),
  transform: z.array(z.array(z.number())).optional(),
  image: z.string().optional(), scaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).optional(),
}).passthrough();

// ---------- connection ----------
// The link starts on first use and the plugin retries every 2s, so give it a moment to connect
async function startAndWait() {
  await bridge.start();
  for (let i = 0; i < 12 && !bridge.files().length; i++) await new Promise((r) => setTimeout(r, 250));
}

tool("status", "Show the Figma link: port, connected files, which one is active, and any rejected connections.", {}, async () =>
  run(async () => { await startAndWait(); return { port: bridge.port, files: bridge.files(), rejectedConnections: bridge.rejected, pluginManifest: join(PLUGIN_DIR, "manifest.json") }; }));

tool("pair", "Pair the Figma plugin once, using the short code shown in the plugin window (the user reads it to you). Remembered afterwards.", {
  code: z.string(),
}, async ({ code }) => run(async () => ({ paired: await bridge.pair(code) })));

tool("list_files", "List Figma files that have the plugin open.", {}, async () => run(async () => { await startAndWait(); return bridge.files(); }));

tool("use_file", "Send following commands to this Figma file (by name or id from list_files).", {
  file: z.string(),
}, async ({ file }) => run(async () => ({ active: bridge.useFile(file) })));

// ---------- reading ----------
tool("get_document", "Pages of the open file and the top-level layers of the current page.", {}, async () =>
  run(() => bridge.send("get_document")));

tool("get_selection", "The currently selected layers.", { depth: z.number().optional() }, async (a) =>
  run(() => bridge.send("get_selection", a)));

tool("get_nodes", "Details of layers by id, with children to the given depth (default 1).", {
  ids: z.array(z.string()), depth: z.number().optional(),
}, async (a) => run(() => bridge.send("get_nodes", a)));

tool("find_nodes", "Find layers on the current page (or inside a layer) by name text and/or type.", {
  name: z.string().optional(), type: z.string().optional().describe("e.g. FRAME, TEXT, COMPONENT, INSTANCE"),
  within: z.string().optional(), limit: z.number().optional(),
}, async (a) => run(() => bridge.send("find_nodes", a)));

tool("export_image", "Render a layer to an image and show it (PNG/JPG), or export SVG/PDF to a file.", {
  nodeId: z.string(), format: z.enum(["PNG", "JPG", "SVG", "PDF"]).optional(), scale: z.number().optional(),
  savePath: z.string().optional().describe("Also save to this path on this computer"),
}, async ({ nodeId, format = "PNG", scale = 1, savePath }) => {
  try {
    const r: any = await bridge.send("export_image", { nodeId, format, scale }, 120000);
    const out = savePath ? absOut(savePath) : undefined;
    if (out) { await mkdir(dirname(out), { recursive: true }); await writeFile(out, Buffer.from(r.base64, "base64")); }
    if (format === "PNG" || format === "JPG") {
      return { content: [
        { type: "image" as const, data: r.base64, mimeType: format === "PNG" ? "image/png" : "image/jpeg" },
        { type: "text" as const, text: `${r.width}×${r.height}${savePath ? ` · saved ${out}` : ""}` },
      ] };
    }
    return text(out ? { saved: out, bytes: Buffer.from(r.base64, "base64").length } : { base64: r.base64.slice(0, 2000) + "…" });
  } catch (e) { return fail(e); }
});

tool("list_fonts", "Fonts available in Figma (filter by family name).", { family: z.string().optional() }, async (a) =>
  run(() => bridge.send("list_fonts", a)));

// ---------- building ----------
const treeDoc = `Node: {type FRAME|RECT|ELLIPSE|LINE|TEXT|SVG|CLONE, name, x, y, width, height, rotation, opacity, fills, strokes, strokeWeight,
strokeSides [t,r,b,l], strokeAlign, dashPattern, cornerRadius | radii [tl,tr,br,bl], clipsContent, effects, children,
layout {mode row|column, gap, counterGap, wrap, padding n|[v,h]|[t,r,b,l], align start|center|end|between, crossAlign start|center|end|baseline},
sizing {w,h: fixed|hug|fill}, absolute: true, min/maxWidth, min/maxHeight}. Auto layout children ignore x/y unless absolute.
TEXT: characters, fontFamily, fontWeight, italic, fontSize, lineHeight(px), letterSpacing(px), textAlign, textCase, ranges [{start,end,...}],
lines [strings] for exact line breaks, singleLine: true (auto width, anchored by textAlign). SVG: svg (icons, logos, paths only; use FRAME/RECT/ELLIPSE for shapes). CLONE: sourceId (+ recolor, fit contain|cover).
Image paint {type:"IMAGE", image:"<key>"} + images map. motion on any layer below the top frame: {preset|tracks|style, delay} (as in animate; motionStagger staggers them). More: guide('build_tree').`;

tool("build_tree", `Build a whole design in ONE call from a node tree. ${treeDoc}`, {
  tree: z.any(), images: z.record(z.string(), z.string()).optional().describe("image key → file path, URL or data URI"),
  parentId: z.string().optional(), x: z.number().optional(), y: z.number().optional(), focus: z.boolean().optional(),
  motionStagger: z.number().optional().describe("Seconds between layers that have motion"),
}, async ({ tree, images, parentId, x, y, focus, motionStagger }) =>
  run(async () => bridge.send("build_tree", { tree, images: await loadImages(images, ROOT), parentId, x, y, focus, motionStagger }, 300000)));

tool("build_from_file", "Build a design from a spec JSON on this computer ({tree, images, x, y}). Image paths resolve next to the spec.", {
  specPath: z.string(), parentId: z.string().optional(), x: z.number().optional(), y: z.number().optional(), focus: z.boolean().optional(),
}, async ({ specPath, parentId, x, y, focus }) => run(async () => {
  const full = abs(specPath);
  const spec = JSON.parse(await readFile(full, "utf8"));
  const images = await loadImages(spec.images, dirname(full));
  return bridge.send("build_tree", { tree: spec.tree, images, parentId, x: x ?? spec.x, y: y ?? spec.y, focus, motionStagger: spec.motionStagger }, 300000);
}));

tool("update_node", "Change any properties of a layer in one call: the build_tree node props (layout with mode 'none' removes it, sizing, fills, text…) plus visible, locked, parentId, index.", {
  nodeId: z.string(), props: z.record(z.string(), z.any()), images: z.record(z.string(), z.string()).optional(),
}, async ({ nodeId, props, images }) => run(async () => bridge.send("update_node", { nodeId, props, images: await loadImages(images, ROOT) })));

tool("auto_layout", "Like Shift+A: wrap layers in a new auto layout frame (keeps their order and spacing), or add auto layout to a single frame in place.", {
  ids: z.array(z.string()),
  layout: z.object({
    mode: z.string().optional(), gap: z.number().optional(), counterGap: z.number().optional(), wrap: z.boolean().optional(),
    padding: z.any().optional(), align: z.string().optional(), crossAlign: z.string().optional(),
  }).optional(),
  sizing: z.any().optional().describe('{w,h: fixed|hug|fill} for the frame'),
  wrap: z.boolean().optional().describe("Force a new wrapper frame even for a single frame"),
  name: z.string().optional(),
}, async (a) => run(() => bridge.send("auto_layout", a)));

tool("undo", "Undo the last Frame Bridge action(s); each command is one undo step. A later user edit is undone first.", {
  steps: z.number().optional().describe("How many actions to undo (default 1)"),
}, async (a) => run(() => bridge.send("undo", a)));

tool("compare_visual", "Compare a Figma frame with a reference image (file path, URL, data URI) or another frame. Returns similarity %, differing areas with their layers (frame coordinates), and a reference | Figma | diff picture when it matters.", {
  nodeId: z.string(),
  reference: z.string().optional().describe("Image path, URL or data URI (PNG/JPEG)"),
  referenceNodeId: z.string().optional().describe("…or compare against another frame"),
  threshold: z.number().optional().describe("Colour difference that counts (0-1, default 0.1). Raise it to ignore anti-aliasing"),
  picture: z.boolean().optional().describe("Attach the comparison picture. Default: unless similarity ≥ 99.5% with no strong differences"),
}, async ({ nodeId, reference, referenceNodeId, threshold, picture }) => {
  try {
    let refBuf: Buffer;
    if (referenceNodeId) {
      refBuf = Buffer.from((await bridge.send("export_image", { nodeId: referenceNodeId, format: "PNG", scale: 1 }, 120000)).base64, "base64");
    } else if (reference) {
      refBuf = Buffer.from(Object.values(await loadImages({ r: reference }, ROOT))[0], "base64");
    } else throw new Error("Give reference or referenceNodeId");
    const ref = decode(refBuf);
    const boxes: any = await bridge.send("layer_boxes", { nodeId }, 60000);
    const scale = Math.min(4, Math.max(0.1, ref.width / boxes.width));
    const fig = decode(Buffer.from((await bridge.send("export_image", { nodeId, format: "PNG", scale }, 120000)).base64, "base64"));
    const r = compareImages(ref, fig, { threshold });
    const toFrame = boxes.width / r.width; // working pixels → frame units
    const regions = r.regions.map((g) => {
      const box = { x: Math.round(g.x * toFrame), y: Math.round(g.y * toFrame), width: Math.round(g.width * toFrame), height: Math.round(g.height * toFrame), severity: g.severity };
      return { ...box, layers: layersFor(box, boxes.layers) };
    });
    const summary: any = { similarity: `${r.similarity}%`, differingAreas: regions.length, regions: regions.slice(0, 12) };
    if (r.aspectMismatch) summary.aspectMismatch = r.aspectMismatch;
    if (regions.length > 12) summary.moreAreas = regions.length - 12;
    const content: any[] = [{ type: "text" as const, text: JSON.stringify(summary) }];
    if (picture ?? (r.similarity < 99.5 || regions.some((g) => g.severity >= 0.3))) content.unshift({ type: "image" as const, data: r.picture.toString("base64"), mimeType: "image/png" });
    return { content };
  } catch (e) { return fail(e); }
});

tool("create_svg", "Import SVG markup as editable vector layers (text stays live text). For icons, logos and paths only. Build rectangles, ellipses and frames with build_tree, which makes real shapes.", {
  svg: z.string(), parentId: z.string().optional(), x: z.number().optional(), y: z.number().optional(),
  width: z.number().optional(), height: z.number().optional(), name: z.string().optional(),
}, async (a) => run(() => bridge.send("create_svg", a)));

tool("clone_nodes", "Duplicate layers, optionally into another parent and/or at an offset.", {
  ids: z.array(z.string()), parentId: z.string().optional(), dx: z.number().optional(), dy: z.number().optional(),
}, async (a) => run(() => bridge.send("clone_nodes", a)));

tool("delete_nodes", "Delete layers by id.", { ids: z.array(z.string()) }, async (a) => run(() => bridge.send("delete_nodes", a)));

tool("select", "Select layers and optionally zoom to them.", { ids: z.array(z.string()), zoom: z.boolean().optional() }, async (a) =>
  run(() => bridge.send("select", a)));

// ---------- batch ----------
tool("update_nodes", "Edit many layers in one call. Each edit takes the same props as update_node (position, size, fills, text, auto layout…). Keeps going past errors and reports each.", {
  edits: z.array(z.object({ nodeId: z.string(), props: z.record(z.string(), z.any()) })),
  images: z.record(z.string(), z.string()).optional(),
}, async ({ edits, images }) => run(async () => bridge.send("update_nodes", { edits, images: await loadImages(images, ROOT) }, 300000)));

tool("replace_text", "Find and replace text across the current page or inside a layer. Keeps mixed styling. Use dryRun to preview.", {
  find: z.string(), replace: z.string(), within: z.string().optional(),
  regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), dryRun: z.boolean().optional(),
}, async (a) => run(() => bridge.send("replace_text", a, 300000)));

// ---------- local components ----------
tool("list_components", "Components and component sets in this file (all pages by default), with ids, variant options and properties.", {
  name: z.string().optional(), allPages: z.boolean().optional(), limit: z.number().optional(),
}, async (a) => run(() => bridge.send("list_components", a, 120000)));

tool("create_instance", "Insert an instance of a local component by id or name; pick a variant and set properties (text, boolean, variant) in the same call.", {
  componentId: z.string().optional(), name: z.string().optional(),
  variant: z.record(z.string(), z.string()).optional().describe('For a component set, e.g. {"Size":"Large"}'),
  properties: z.record(z.string(), z.any()).optional().describe('Component properties by name, e.g. {"Label":"Buy now","Icon":true}'),
  parentId: z.string().optional(), index: z.number().optional(), x: z.number().optional(), y: z.number().optional(),
  layerName: z.string().optional().describe("Layer name for the new instance"), sizing: z.any().optional(),
}, async (a) => run(() => bridge.send("create_instance", a)));

tool("create_components", "Turn layers into components, or combine them into one variant set (combineAsVariants). Name variants like 'Size=Large, State=Hover' first.", {
  ids: z.array(z.string()), combineAsVariants: z.boolean().optional(), name: z.string().optional(),
}, async (a) => run(() => bridge.send("create_components", a)));

tool("set_instance_props", "On one or many instances: set component properties (variant, text, boolean, instance swap; names without the #id suffix) and/or swap to another component.", {
  ids: z.array(z.string()), properties: z.record(z.string(), z.any()).optional(),
  swapTo: z.object({ componentId: z.string().optional(), name: z.string().optional(), variant: z.record(z.string(), z.string()).optional() }).optional(),
}, async (a) => run(() => bridge.send("set_instance_props", a)));

tool("get_instance", "An instance's main component, property values and which layers are overridden.", { id: z.string() }, async (a) =>
  run(() => bridge.send("get_instance", a)));

tool("copy_overrides", "Copy everything changed on one instance (properties, text, fills, visibility…) onto other instances of the same component.", {
  sourceId: z.string(), targetIds: z.array(z.string()), swap: z.boolean().optional().describe("Swap targets to the source's component first (default true)"),
}, async (a) => run(() => bridge.send("copy_overrides", a, 300000)));

// ---------- styles & variables ----------
tool("list_styles", "Local colour, text, effect and grid styles in this file.", {}, async () => run(() => bridge.send("list_styles")));

tool("list_variables", "Local variable collections, modes and values (aliases shown as → name).", {}, async () =>
  run(() => bridge.send("list_variables", {}, 120000)));

tool("create_style", "Create a local style. paint: {paints}; text: {fontFamily, fontWeight, fontSize, lineHeight, letterSpacing, textCase}; effect: {effects}.", {
  kind: z.enum(["paint", "text", "effect"]), name: z.string(), description: z.string().optional(),
  paints: z.array(paint).optional(), effects: z.array(z.any()).optional(),
  fontFamily: z.string().optional(), fontWeight: z.number().optional(), fontStyle: z.string().optional(), italic: z.boolean().optional(),
  fontSize: z.number().optional(), lineHeight: z.union([z.number(), z.literal("auto")]).optional(), letterSpacing: z.number().optional(), textCase: z.string().optional(),
}, async (a) => run(() => bridge.send("create_style", a)));

tool("apply_style", "Apply a local style (by id or exact name) to layers.", {
  style: z.string(), nodeIds: z.array(z.string()), target: z.enum(["fill", "stroke", "text", "effect", "grid"]).optional(),
}, async (a) => run(() => bridge.send("apply_style", a)));

tool("create_variables", "Create variables in a collection (made if missing), with values per mode. Colours as hex; '→ other/name' makes an alias.", {
  collection: z.string(), modes: z.array(z.string()).optional().describe("Mode names, e.g. ['Light','Dark']"),
  variables: z.array(z.object({ name: z.string(), type: z.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"]).optional(), value: z.any().optional(), values: z.record(z.string(), z.any()).optional() })),
}, async (a) => run(() => bridge.send("create_variables", a)));

tool("bind_variable", "Bind a local variable (id or name) to layers: field 'fill' / 'stroke' for colours, or a number field like itemSpacing, paddingLeft, cornerRadius, width, height, opacity, fontSize.", {
  variable: z.string(), nodeIds: z.array(z.string()), field: z.string(),
}, async (a) => run(() => bridge.send("bind_variable", a)));

// ---------- sections, annotations, prototype ----------
tool("create_section", "Wrap layers in a section (they stay where they are), or make an empty one at x/y/width/height.", {
  ids: z.array(z.string()).optional(), name: z.string().optional(), padding: z.number().optional(),
  x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), fills: z.array(paint).optional(),
}, async (a) => run(() => bridge.send("create_section", a)));

tool("get_annotations", "Dev Mode annotations on the current page or inside a layer.", { within: z.string().optional() }, async (a) =>
  run(() => bridge.send("get_annotations", a)));

tool("set_annotations", "Add Dev Mode annotations: label (markdown), pinned properties (e.g. width, height, fills, itemSpacing, fontSize) and category. mode 'replace' clears existing ones first.", {
  items: z.array(z.object({ nodeId: z.string(), label: z.string().optional(), properties: z.array(z.string()).optional(), category: z.string().optional() })),
  mode: z.enum(["append", "replace"]).optional(),
}, async (a) => run(() => bridge.send("set_annotations", a)));

tool("get_prototype", "Prototype links on the current page (or inside a layer) and the flow starting points.", { within: z.string().optional() }, async (a) =>
  run(() => bridge.send("get_prototype", a)));

tool("link_prototype", "Add prototype links: trigger click|hover|press|drag|after_delay, to a frame (navigate|overlay|swap|scroll_to), back, or a URL; transition instant|dissolve|smart_animate|push_left|slide_in_right|move_in_top…; optional flow start.", {
  links: z.array(z.object({
    fromId: z.string(), toId: z.string().optional(), url: z.string().optional(), back: z.boolean().optional(),
    trigger: z.string().optional(), delay: z.number().optional(), navigation: z.string().optional(),
    transition: z.string().optional(), duration: z.number().optional(), easing: z.string().optional(), replace: z.boolean().optional(),
  })),
  flowStart: z.object({ nodeId: z.string(), name: z.string().optional() }).optional(),
}, async (a) => run(() => bridge.send("link_prototype", a)));

// ---------- design to code ----------
tool("design_context", "Everything needed to code a frame: layer tree with Figma's Dev Mode CSS per layer, auto layout, text styles and mixed-style segments, named styles, bound variables, component names, image fills and vectors to export, plus a screenshot.", {
  nodeId: z.string(), depth: z.number().optional(), css: z.boolean().optional(), maxNodes: z.number().optional(),
  includeHidden: z.boolean().optional(), screenshot: z.boolean().optional(),
}, async (a) => {
  try {
    const r: any = await bridge.send("design_context", a, 300000);
    const shot = r.screenshot; delete r.screenshot;
    const content: any[] = [{ type: "text", text: JSON.stringify(r) }];
    if (shot) content.unshift({ type: "image", data: shot, mimeType: "image/png" });
    return { content };
  } catch (e) { return fail(e); }
});

const sniff = (b: Buffer) => b[0] === 0x89 ? "png" : b[0] === 0xff ? "jpg" : b[0] === 0x47 ? "gif" : b.slice(0, 4).toString() === "RIFF" ? "webp" : b.slice(0, 5).toString().startsWith("<svg") || b.slice(0, 5).toString().startsWith("<?xml") ? "svg" : b.slice(0, 4).toString() === "%PDF" ? "pdf" : "bin";

tool("export_assets", "Save image fills (by imageHash from design_context, original quality) and layers (SVG/PNG/PDF) to a folder on this computer.", {
  folder: z.string(),
  items: z.array(z.object({ imageHash: z.string().optional(), nodeId: z.string().optional(), format: z.enum(["SVG", "PNG", "JPG", "PDF"]).optional(), scale: z.number().optional(), name: z.string().optional() })),
}, async ({ folder, items }) => run(async () => {
  const res: any[] = await bridge.send("export_assets", { items }, 300000);
  const dir = absOut(folder);
  await mkdir(dir, { recursive: true });
  const saved: any[] = [];
  for (const r of res) {
    if (r.error) { saved.push(r); continue; }
    const buf = Buffer.from(r.base64, "base64");
    const file = await saveUniqueAsset(dir, safe(r.name), sniff(buf), buf);
    saved.push({ file, bytes: buf.length });
  }
  return saved;
}));

// ---------- FigJam ----------
tool("figjam_board", "FigJam only: build a board in one call. items [{ref, type: sticky|shape|text|section, text, color (yellow, blue, green, pink, violet, orange, red, teal, gray or hex), shape (ROUNDED_RECTANGLE, ELLIPSE, DIAMOND, ENG_DATABASE…), x, y, width, height, wide, author}] (items on a section go inside it) (no x/y = grid), connections [{from, to (refs or ids), label, line: elbowed|straight|curved, arrow, both, dashed, color}].", {
  items: z.array(z.record(z.string(), z.any())), connections: z.array(z.record(z.string(), z.any())).optional(),
  x: z.number().optional(), y: z.number().optional(), columns: z.number().optional(), gap: z.number().optional(), cell: z.number().optional(), focus: z.boolean().optional(),
}, async (a) => run(() => bridge.send("figjam_board", a, 300000)));

// ---------- motion ----------
tool("motion_context", "Figma Motion: the timeline under a layer (or the selection): its duration, which layers are animated (tracks, animation styles), the playhead. keyframes: true adds every keyframe as {t, v, ease} per track plus style settings; styles: true lists Figma's animation styles and their props.", {
  nodeId: z.string().optional(), keyframes: z.boolean().optional(), styles: z.boolean().optional(), limit: z.number().optional(),
}, async (a) => run(() => bridge.send("motion_context", a)));

tool("animate", `Figma Motion: animate many layers in one call (layers inside a frame, not the top-level frame). Each item: {nodeId, preset?, tracks?, style?, delay?, duration?, distance?, ease?, replace?}.
preset: fadeIn, fadeOut, slideUp, slideDown, slideLeft, slideRight, scaleIn, pop, spin, pulse. tracks: {FIELD: [{t, v, ease}]} with t in seconds from the item's start.
Fields: OPACITY, TRANSLATION_X/Y (px, added to position), TRANSLATION_XY {x,y}, ROTATION (deg), SCALE_X/Y, SCALE_XY {x,y} (multipliers), WIDTH, HEIGHT, CORNER_RADIUS, STROKE_WEIGHT, STACK_SPACING, PATH_TRIM_START/END, fills.0 / strokes.0 ("#hex"), effects.0.RADIUS.
ease: EASE_OUT, EASE_IN, EASE_IN_AND_OUT, LINEAR, GENTLE, QUICK, BOUNCY, SLOW, HOLD, "spring:0.3", {bezier:[x1,y1,x2,y2]}. style: Figma style by id (Opacity, Position, Scale, Rotation, Size, Path, TextStagger) or {name, props}.
stagger (s) offsets each item; the timeline is extended to fit. More: guide('motion').`, {
  items: z.array(z.record(z.string(), z.any())), stagger: z.number().optional(), duration: z.number().optional(),
  distance: z.number().optional(), ease: z.any().optional(), extendTimeline: z.boolean().optional(),
}, async (a) => run(() => bridge.send("animate", a, 120000)));

tool("edit_keyframes", `Figma Motion: change existing keyframes without rewriting the track. edits: [{nodeId, field, remove?, move?, set?, ease?, shift?, scale?, add?}], applied in that order.
Pick a keyframe by its time in seconds (at: 0.5) or by position ({index: 0}, {index: -1} = last). remove: [0.5]; move: [{at:0.5, to:0.8}]; set: [{at:0.5, v:120}]; ease: [{at:0.8, ease:"spring:0.4"}];
shift: +0.2 moves every keyframe later (negative = earlier); scale: 2 makes the track twice as slow (from its first keyframe); add: [{t, v, ease}] adds or replaces the keyframe at t (also creates a new track).
Fields as in animate (OPACITY, TRANSLATION_Y, fills.0, effects.0.RADIUS…). Read times first with motion_context({keyframes:true}).`, {
  edits: z.array(z.record(z.string(), z.any())), extendTimeline: z.boolean().optional(),
}, async (a) => run(() => bridge.send("edit_keyframes", a)));

tool("copy_motion", "Figma Motion: copy one layer's keyframes and animation styles onto other layers. delay shifts the copy; stagger adds that much more per target; fields limits which tracks; styles: false skips styles; replace: true clears the targets' motion first.", {
  sourceId: z.string(), targetIds: z.array(z.string()), delay: z.number().optional(), stagger: z.number().optional(),
  fields: z.array(z.string()).optional(), styles: z.boolean().optional(), replace: z.boolean().optional(), extendTimeline: z.boolean().optional(),
}, async (a) => run(() => bridge.send("copy_motion", a)));

tool("edit_motion_style", "Figma Motion: change an animation style already on a layer (by its applied id or style name, e.g. TextStagger): duration, delay (start time), shift (move by seconds) and props (merged with the current ones).", {
  nodeId: z.string(), id: z.string().optional(), style: z.string().optional(), duration: z.number().optional(), delay: z.number().optional(),
  shift: z.number().optional(), props: z.record(z.string(), z.any()).optional(),
}, async (a) => run(() => bridge.send("edit_motion_style", a)));

tool("set_timeline", "Figma Motion: set the length (seconds) of the timeline that a layer's top-level frame owns. Shortening can cut off animation.", {
  nodeId: z.string(), duration: z.number(),
}, async (a) => run(() => bridge.send("set_timeline", a)));

tool("remove_motion", "Figma Motion: remove animation from layers. With no tracks/styles it removes everything; tracks: ['OPACITY', 'fills.0'] removes those tracks; styles: [appliedId] or true removes animation styles.", {
  ids: z.array(z.string()), tracks: z.array(z.string()).optional(), styles: z.any().optional(),
}, async (a) => run(() => bridge.send("remove_motion", a)));

// ---------- code ----------
tool("execute_code", `Run JavaScript in the plugin with the full Figma Plugin API. The code is an async function body: await freely and return a value.
In scope: figma, console/log (captured), params (args). Layers in the result come back as {id,name,type,x,y,width,height}.
Load fonts (await figma.loadFontAsync) before editing text. Only affects the open Figma file.`, {
  code: z.string().optional(), codePath: z.string().optional().describe(".js file on this computer to run instead"),
  args: z.record(z.string(), z.any()).optional(), timeoutMs: z.number().optional(),
  force: z.boolean().optional().describe("Skip the API-misuse checks (syntax is always checked)"),
}, async ({ code, codePath, args, timeoutMs, force }) => run(async () => {
  const src = code ?? (codePath ? await readFile(abs(codePath), "utf8") : null);
  if (!src) throw new Error("Give code or codePath");
  const check = precheck(src);
  const blocking = force ? check.errors.filter((e) => e.startsWith("Syntax error")) : check.errors;
  if (blocking.length) throw new Error("Not sent to Figma. Fix first:\n- " + blocking.join("\n- ") + "\n(see guide('plugin_api'))");
  const result = await bridge.send("execute_code", { code: src, args: args ?? {} }, Math.min(Math.max(timeoutMs ?? 120000, 1000), 600000));
  return check.warnings.length ? { ...result, warnings: check.warnings } : result;
}));

tool("guide", `Short, tested how-tos. Topics: ${TOPICS.join(", ")}. Read 'plugin_api' before writing execute_code, and 'build_tree' before big builds.`, {
  topic: z.string().optional(),
}, async ({ topic }) => text(GUIDE[topic ?? "overview"] ?? `Unknown topic. Topics: ${TOPICS.join(", ")}`));

// ---------- libraries ----------
async function catalogs(): Promise<any[]> {
  let files: string[] = [];
  try { files = (await readdir(LIB_DIR)).filter((f) => extname(f) === ".json"); } catch { return []; }
  const out = [];
  for (const f of files) { try { out.push(JSON.parse(await readFile(join(LIB_DIR, f), "utf8"))); } catch {} }
  return out;
}

tool("catalog_library", "With the plugin open in a LIBRARY file: save every component, variant, style and variable key to ~/.frame-bridge/library/<file>.json for searching and inserting elsewhere. Re-run when the library changes.", {}, async () =>
  run(async () => {
    const cat = await bridge.send("catalog_library", {}, 180000);
    await mkdir(LIB_DIR, { recursive: true });
    const file = join(LIB_DIR, safe(cat.library) + ".json");
    await writeFile(file, JSON.stringify(cat, null, 1));
    return { saved: file, library: cat.library, components: cat.components.length, styles: cat.styles.length, variables: cat.variables.length };
  }));

tool("list_libraries", "Library catalogs saved on this computer.", {}, async () =>
  run(async () => (await catalogs()).map((c) => ({ library: c.library, catalogedAt: c.catalogedAt, components: c.components?.length, styles: c.styles?.length, variables: c.variables?.length }))));

tool("search_library", "Search saved library catalogs (no Figma call). Returns keys for insert_library_component / apply_library_style.", {
  query: z.string(), kind: z.enum(["component", "componentSet", "style", "variable", "any"]).optional(),
  library: z.string().optional(), limit: z.number().optional(),
}, async ({ query, kind, library, limit }) => run(async () => {
  const cats = await catalogs();
  if (!cats.length) return { results: [], note: "No catalogs yet: open a library file with the plugin and call catalog_library." };
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: any[] = [];
  for (const c of cats) {
    if (library && !String(c.library).toLowerCase().includes(library.toLowerCase())) continue;
    const items = [...(c.components ?? []), ...(c.styles ?? []).map((s: any) => ({ ...s, styleKind: s.kind, kind: "style" })), ...(c.variables ?? []).map((v: any) => ({ ...v, kind: "variable" }))];
    for (const it of items) {
      if (kind && kind !== "any" && it.kind !== kind) continue;
      const name = String(it.name).toLowerCase();
      const hay = [name, it.description, it.page, it.collection, ...(it.variants ?? []).map((v: any) => v.name)].join(" ").toLowerCase();
      const score = words.reduce((s, w) => s + (name.includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
      if (!score) continue;
      const { variants, ...rest } = it;
      results.push({ score, library: c.library, ...rest, variantCount: variants?.length });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return { results: results.slice(0, limit ?? 25), total: results.length };
}));

tool("insert_library_component", "Insert a published library component, or a chosen variant of a component set, by key.", {
  key: z.string(), kind: z.enum(["component", "componentSet"]).optional(),
  variant: z.record(z.string(), z.string()).optional().describe('e.g. {"Size":"Large"}'),
  parentId: z.string().optional(), x: z.number().optional(), y: z.number().optional(), name: z.string().optional(),
}, async (a) => run(() => bridge.send("insert_library_component", a)));

tool("apply_library_style", "Import a library style by key and apply it to a layer.", {
  key: z.string(), nodeId: z.string(), target: z.enum(["fill", "stroke", "text", "effect", "grid"]).optional(),
}, async (a) => run(() => bridge.send("apply_library_style", a)));

tool("list_enabled_library_variables", "Variables from libraries enabled in the open file (live).", {}, async () =>
  run(() => bridge.send("list_enabled_library_variables", {}, 120000)));

// ---------- tool sets ----------
tool("tools", `Use the extra tools (off by default to save context). Groups: ${Object.entries(GROUPS).map(([g, t]) => `${g} (${t.join(", ")})`).join("; ")}.
describe: a group or tool name → its arguments. call + args: run any extra tool directly, e.g. {call:"figjam_board", args:{items:[...]}}. enable/disable: show groups as real tools (only in clients that refresh their tool list).`, {
  describe: z.string().optional(), call: z.string().optional(), args: z.record(z.string(), z.any()).optional(),
  enable: z.array(z.string()).optional(), disable: z.array(z.string()).optional(),
}, async ({ describe, call, args, enable, disable }, extra) => {
  try {
    if (call) {
      const t = registered[call];
      if (!t || call === "tools") throw new Error(`Unknown tool "${call}". Extra tools: ${Object.values(GROUPS).flat().join(", ")}`);
      let parsed: any = args ?? {};
      if (t.inputSchema) {
        const r = await (t.inputSchema as any).safeParseAsync(parsed);
        if (!r.success) throw new Error(`Bad args for ${call}: ${r.error.issues.map((i: any) => `${i.path.join(".") || "(args)"} ${i.message}`).join("; ")}. See tools({describe:"${call}"})`);
        parsed = r.data;
      }
      return await (t.handler as any)(parsed, extra);
    }
    if (describe) {
      const names = Object.hasOwn(GROUPS, describe) ? GROUPS[describe] : (registered[describe] ? [describe] : null);
      if (!names) throw new Error(`Unknown group or tool "${describe}". Groups: ${Object.keys(GROUPS).join(", ")}`);
      return text(names.map((n) => {
        const t = registered[n];
        const js = z.toJSONSchema(t.inputSchema ?? z.object({}), { io: "input" });
        const req = new Set(js.required ?? []);
        const argsOut: Record<string, unknown> = {};
        for (const [k, v] of Object.entries<any>(js.properties ?? {})) {
          const { additionalProperties, ...rest } = v;
          argsOut[req.has(k) ? k : k + "?"] = rest;
        }
        return { tool: n, description: t.description, args: argsOut };
      }));
    }
    const bad = [...(enable ?? []), ...(disable ?? [])].filter((g) => !Object.hasOwn(GROUPS, g) && g !== "all");
    if (bad.length) throw new Error(`Unknown group: ${bad.join(", ")}. Groups: ${Object.keys(GROUPS).join(", ")}, all`);
    const expand = (l?: string[]) => (l ?? []).flatMap((g) => (g === "all" ? Object.keys(GROUPS) : [g]));
    for (const g of expand(enable)) setGroup(g, true);
    for (const g of expand(disable)) setGroup(g, false);
    return text({ on: Object.keys(GROUPS).filter((g) => groupOn[g]), off: Object.keys(GROUPS).filter((g) => !groupOn[g]), note: "If the tools don't appear, use tools({call, args}) instead." });
  } catch (e) { return fail(e); }
});

{
  const want = (process.env.FRAME_BRIDGE_TOOLS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const all = want.includes("all");
  for (const g of Object.keys(GROUPS)) setGroup(g, all || want.includes(g));
}

// ---------- start ----------
await server.connect(new StdioServerTransport());
process.stderr.write("[frame-bridge] MCP server ready (Figma link starts on first use)\n");
