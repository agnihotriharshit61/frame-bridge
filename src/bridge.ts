// Local link between this MCP server and the Figma plugin.
//
// - Starts lazily on the first command and listens on 127.0.0.1 only.
// - The plugin connects to us (it retries every 2s while open).
// - The local installation key authenticates and encrypts the channel.
// - The plugin shows a short confirmation code before accepting its first command.
// - Several Figma files can be connected at once; commands go to the active one.

import { WebSocketServer, WebSocket } from "ws";
import { randomBytes, randomUUID, timingSafeEqual, webcrypto } from "node:crypto";
import { createChannel } from "../plugin/channel.js";
import { loadLocalKey, pairingToken } from "./local-key.js";

export const PORTS = [3055, 3056, 3057, 3058];
const ALLOWED_ORIGINS = new Set(["null", "https://www.figma.com", "https://figma.com"]);

export type FileInfo = { name: string; key: string | null; editorType: string; page?: string };

type Conn = {
  id: string;
  ws: WebSocket;
  file: FileInfo;
  send: (message: unknown) => Promise<void>;
  paired: boolean;
  pairCode: string | null;
  connectedAt: number;
  lastActive: number;
};

type Pending = {
  connId: string;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  timeoutMs: number;
};

const log = (msg: string) => process.stderr.write(`[frame-bridge] ${msg}\n`);

class Bridge {
  private wss: WebSocketServer | null = null;
  private starting: Promise<void> | null = null;
  private key = loadLocalKey();
  private secret = pairingToken(this.key);
  private conns = new Map<string, Conn>();
  private pending = new Map<string, Pending>();
  private activeId: string | null = null;
  port: number | null = null;
  rejected: string[] = [];

  // ---------- startup ----------
  start(): Promise<void> {
    if (this.wss) return Promise.resolve();
    if (!this.starting) this.starting = this.doStart().finally(() => (this.starting = null));
    return this.starting;
  }

  private async doStart() {
    for (const port of PORTS) {
      const ok = await new Promise<boolean>((res) => {
        const wss = new WebSocketServer({ host: "127.0.0.1", port, maxPayload: 128 * 1024 * 1024 + 16 });
        wss.once("listening", () => { this.wss = wss; this.port = port; res(true); });
        wss.once("error", () => { try { wss.close(); } catch {} res(false); });
      });
      if (ok) break;
    }
    if (!this.wss) throw new Error(`Ports ${PORTS.join(", ")} are all busy, so the Figma link can't start.`);
    log(`listening on 127.0.0.1:${this.port}`);
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req.headers.origin));
  }

  // ---------- connections ----------
  private onConnection(ws: WebSocket, origin: string | undefined) {
    ws.on("error", () => ws.terminate());
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
      this.rejected.push(`${new Date().toISOString()} origin ${origin}`);
      this.rejected = this.rejected.slice(-10);
      ws.close(4003, "origin not allowed");
      return;
    }
    const id = randomUUID();
    const serverNonce = randomBytes(16);
    let conn: Conn | null = null;
    let channel: Awaited<ReturnType<typeof createChannel>> | null = null;
    let incoming = Promise.resolve();
    let outgoing = Promise.resolve();
    const helloTimer = setTimeout(() => { if (!conn) ws.terminate(); }, 10000);
    const send = (message: unknown) => {
      outgoing = outgoing.then(async () => {
        const payload = await channel!.seal(message);
        await new Promise<void>((resolve, reject) => {
          ws.send(payload, (error) => { if (error) reject(error); else resolve(); });
        });
      });
      return outgoing;
    };
    ws.send(serverNonce, (error) => { if (error) ws.terminate(); });

    ws.on("message", (raw, binary) => {
      incoming = incoming.then(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!binary || !Buffer.isBuffer(raw)) throw new Error("Invalid Frame Bridge message");
        if (!channel) {
          channel = await createChannel(this.key, serverNonce, raw, true, webcrypto as typeof globalThis.crypto);
          await send({ type: "ready" });
          return;
        }
        const msg = await channel.open(raw);
        if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return;
        await handleMessage(msg);
      }).catch(() => { ws.terminate(); });
    });

    const handleMessage = async (msg: any) => {
      if (msg.type === "hello" && !conn) {
        clearTimeout(helloTimer);
        const paired = !!msg.token && this.tokenOk(msg.token);
        conn = {
          id, ws, send, paired,
          file: { name: String(msg.file?.name ?? "Untitled"), key: msg.file?.key ?? null, editorType: String(msg.file?.editorType ?? "figma"), page: msg.file?.page },
          pairCode: paired ? null : (typeof msg.pairCode === "string" ? msg.pairCode.toUpperCase() : null),
          connectedAt: Date.now(), lastActive: Date.now(),
        };
        this.conns.set(id, conn);
        if (!paired) this.trimUnpaired();
        await send({ type: "welcome", paired });
        if (paired && (!this.activeId || !this.conns.get(this.activeId)?.paired)) this.activeId = id;
        log(`${paired ? "paired" : "unpaired"} plugin connected: ${conn.file.name}`);
        return;
      }
      if (!conn) return;

      if (msg.type === "file") { // page / file name changed
        conn.file = { ...conn.file, ...msg.file };
        return;
      }
      if (msg.type === "focus" && conn.paired) { // user focused this file's plugin
        this.activeId = conn.id;
        return;
      }
      if (!conn.paired) return; // unpaired clients can't answer anything

      const p = msg.id ? this.pending.get(msg.id) : undefined;
      if (!p || p.connId !== id) return;
      if (msg.type === "progress") {
        clearTimeout(p.timer);
        p.timer = setTimeout(() => this.fail(msg.id, new Error("Figma stopped responding")), p.timeoutMs);
        return;
      }
      if (msg.type === "res") {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        conn.lastActive = Date.now();
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || "Figma reported an error"));
      }
    };

    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.conns.delete(id);
      for (const [pendingId, pending] of this.pending) {
        if (pending.connId === id) this.fail(pendingId, new Error("Figma disconnected"));
      }
      if (this.activeId === id) {
        const next = [...this.conns.values()].filter((c) => c.paired).sort((a, b) => b.lastActive - a.lastActive)[0];
        this.activeId = next ? next.id : null;
      }
    });
  }

  // Unpaired links can't do anything, but don't let them pile up: keep the newest 5, drop any older than 15 min
  private trimUnpaired() {
    const unpaired = [...this.conns.values()].filter((c) => !c.paired).sort((a, b) => b.connectedAt - a.connectedAt);
    unpaired.forEach((c, i) => {
      if (i >= 5 || Date.now() - c.connectedAt > 15 * 60 * 1000) { try { c.ws.close(4002, "not paired"); } catch {} this.conns.delete(c.id); }
    });
  }

  private tokenOk(token: string) {
    const a = Buffer.from(String(token));
    const b = Buffer.from(this.secret);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private fail(id: string, err: Error) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.reject(err);
  }

  // ---------- public API ----------
  async pair(code: string) {
    await this.start();
    const want = code.replace(/\s+/g, "").toUpperCase();
    this.trimUnpaired();
    const matches = [...this.conns.values()].filter((c) => !c.paired && c.ws.readyState === WebSocket.OPEN &&
      c.pairCode && c.pairCode.replace(/-/g, "") === want.replace(/-/g, ""));
    if (matches.length > 1) throw new Error("Several plugins show that code. Reopen the target plugin for a fresh code.");
    const [conn] = matches;
    if (!conn) throw new Error("No open plugin is showing that code. Check the code in the Figma plugin window.");
    conn.paired = true;
    conn.pairCode = null;
    await conn.send({ type: "paired", token: this.secret });
    this.activeId = conn.id;
    return conn.file;
  }

  files() {
    return [...this.conns.values()].map((c) => ({
      id: c.id, name: c.file.name, page: c.file.page, editorType: c.file.editorType,
      paired: c.paired, active: c.id === this.activeId,
    }));
  }

  useFile(nameOrId: string) {
    const q = nameOrId.toLowerCase();
    const hit = [...this.conns.values()].find((c) => c.paired && (c.id === nameOrId || c.file.name.toLowerCase() === q))
      ?? [...this.conns.values()].find((c) => c.paired && c.file.name.toLowerCase().includes(q));
    if (!hit) throw new Error(`No paired Figma file matches "${nameOrId}"`);
    this.activeId = hit.id;
    return hit.file;
  }

  private async target(waitMs = 8000): Promise<Conn> {
    await this.start();
    const t0 = Date.now();
    while (true) {
      const active = this.activeId ? this.conns.get(this.activeId) : undefined;
      if (active?.paired && active.ws.readyState === WebSocket.OPEN) return active;
      const anyPaired = [...this.conns.values()].find((c) => c.paired && c.ws.readyState === WebSocket.OPEN);
      if (anyPaired) { this.activeId = anyPaired.id; return anyPaired; }
      if (Date.now() - t0 > waitMs) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if ([...this.conns.values()].some((c) => !c.paired))
      throw new Error("The Figma plugin is open but not paired yet. Ask the user for the code shown in the plugin window, then call pair(code).");
    throw new Error("The Figma plugin isn't open. Ask the user to open the file in Figma and run the Frame Bridge plugin (Plugins → Development).");
  }

  async send(cmd: string, params: Record<string, unknown> = {}, timeoutMs = 60000): Promise<any> {
    const conn = await this.target();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(id, new Error(`Figma didn't answer "${cmd}" within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      this.pending.set(id, { connId: conn.id, resolve, reject, timer, timeoutMs });
      conn.send({ type: "cmd", id, cmd, params }).catch((error) => {
        this.fail(id, error);
        conn.ws.terminate();
      });
    });
  }
}

export const bridge = new Bridge();
