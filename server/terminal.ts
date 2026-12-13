import { Router, Request, Response } from "express";
import type { Server as HttpServer } from "node:http";
import { spawn, ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { AuthPayload, verifyToken, requireSuperuser } from "./auth";
import { readRootDependencies, syncCustomPackagesDiff } from "./packages";

export const terminalRouter = Router();

terminalRouter.get("/info", requireSuperuser, (_req: Request, res: Response) => {
  res.json({
    cwd: process.cwd(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    shell:
      process.platform === "win32"
        ? process.env.ComSpec || "cmd.exe"
        : process.env.SHELL || "/bin/sh",
  });
});

interface TerminalSession {
  id: string;
  ws: WebSocket;
  auth: AuthPayload;
  cwd: string;
  prevCwd: string;
  env: Record<string, string>;
  activeChild: ChildProcess | null;
}

let terminalWss: WebSocketServer | null = null;
const activeSessions = new Map<string, TerminalSession>();

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing sockets
    }
  }
}

function killProcessTree(child: ChildProcess, signal: "SIGINT" | "SIGKILL" = "SIGINT") {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    }
  } catch {
    // Process may have already exited
  }
}

function hasShellOperators(cmd: string): boolean {
  // Check for chaining/redirection operators outside quotes
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<") {
        return true;
      }
    }
  }
  return false;
}

function stripQuotes(str: string): string {
  const trimmed = str.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function handleBuiltinCommand(session: TerminalSession, rawCommand: string): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    sendJson(session.ws, { type: "done", code: 0, cwd: session.cwd });
    return true;
  }

  if (hasShellOperators(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();

  // Clear screen
  if (lower === "clear" || lower === "cls") {
    sendJson(session.ws, { type: "clear" });
    sendJson(session.ws, { type: "done", code: 0, cwd: session.cwd });
    return true;
  }

  // Change directory
  if (lower === "cd" || lower.startsWith("cd ") || lower.startsWith("cd\t")) {
    let target = trimmed.slice(2).trim();
    if (target.toLowerCase().startsWith("/d ")) {
      target = target.slice(3).trim();
    }
    target = stripQuotes(target);

    let nextDir: string;
    if (!target || target === "~") {
      nextDir = target === "~" ? os.homedir() : process.cwd();
    } else if (target === "-") {
      nextDir = session.prevCwd || session.cwd;
    } else if (target.startsWith("~/") || target.startsWith("~\\")) {
      nextDir = path.resolve(os.homedir(), target.slice(2));
    } else {
      nextDir = path.resolve(session.cwd, target);
    }

    try {
      if (fs.existsSync(nextDir) && fs.statSync(nextDir).isDirectory()) {
        session.prevCwd = session.cwd;
        session.cwd = nextDir;
        sendJson(session.ws, { type: "done", code: 0, cwd: session.cwd });
      } else {
        sendJson(session.ws, {
          type: "stderr",
          data: `cd: no such directory: ${target || nextDir}\n`,
        });
        sendJson(session.ws, { type: "done", code: 1, cwd: session.cwd });
      }
    } catch (err: any) {
      sendJson(session.ws, {
        type: "stderr",
        data: `cd: ${err.message}\n`,
      });
      sendJson(session.ws, { type: "done", code: 1, cwd: session.cwd });
    }
    return true;
  }

  // Standalone environment variable assignment: export KEY=VAL or set KEY=VAL
  const exportMatch = trimmed.match(/^(?:export|set)\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i);
  if (exportMatch) {
    const key = exportMatch[1];
    const val = stripQuotes(exportMatch[2]);
    session.env[key] = val;
    sendJson(session.ws, { type: "done", code: 0, cwd: session.cwd });
    return true;
  }

  return false;
}

function executeCommand(session: TerminalSession, command: string) {
  if (session.activeChild) {
    sendJson(session.ws, {
      type: "error",
      message: "A command is already running. Press Ctrl+C or Stop before running another.",
    });
    return;
  }

  if (handleBuiltinCommand(session, command)) {
    return;
  }

  const tracksPackageChanges = /\b(npm|pnpm|yarn)\b/i.test(command);
  const beforeDeps = tracksPackageChanges ? readRootDependencies() : null;

  const child = spawn(command, {
    shell: true,
    cwd: session.cwd,
    detached: process.platform !== "win32",
    windowsHide: true,
    env: {
      ...process.env,
      ...session.env,
      FORCE_COLOR: "1",
      CLICOLOR_FORCE: "1",
      TERM: "xterm-256color",
    },
  });

  session.activeChild = child;

  sendJson(session.ws, {
    type: "started",
    command,
    pid: child.pid,
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    sendJson(session.ws, {
      type: "stdout",
      data: chunk.toString("utf8"),
    });
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    sendJson(session.ws, {
      type: "stderr",
      data: chunk.toString("utf8"),
    });
  });

  child.on("error", (err) => {
    sendJson(session.ws, {
      type: "stderr",
      data: `${err.message}\n`,
    });
  });

  child.on("close", (code, signal) => {
    if (session.activeChild === child) {
      session.activeChild = null;
    }
    if (beforeDeps && code === 0) {
      syncCustomPackagesDiff(beforeDeps);
    }
    sendJson(session.ws, {
      type: "done",
      code: code ?? (signal ? 130 : 0),
      signal: signal || undefined,
      cwd: session.cwd,
    });
  });
}

export function initTerminalServer(server: HttpServer) {
  if (terminalWss) return terminalWss;

  terminalWss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const rawUrl = request.url || "";
    const pathname = rawUrl.split("?")[0];

    if (pathname === "/api/terminal/ws") {
      terminalWss!.handleUpgrade(request, socket, head, (ws) => {
        terminalWss!.emit("connection", ws, request);
      });
    }
  });

  // Periodic WebSocket keepalive ping
  const keepalive = setInterval(() => {
    for (const session of activeSessions.values()) {
      if (session.ws.readyState === WebSocket.OPEN) {
        try {
          session.ws.ping();
        } catch {
          // Ignore ping failure
        }
      }
    }
  }, 25000);
  if (keepalive.unref) {
    keepalive.unref();
  }

  terminalWss.on("connection", (ws: WebSocket, req) => {
    let auth: AuthPayload | null = null;
    try {
      const urlObj = new URL(req.url || "/", "http://localhost");
      const tokenParam = urlObj.searchParams.get("token");
      const authHeader = req.headers.authorization;
      const rawToken =
        tokenParam ||
        (authHeader && authHeader.startsWith("Bearer ")
          ? authHeader.slice(7).trim()
          : authHeader);
      if (rawToken) {
        auth = verifyToken(rawToken);
      }
    } catch {
      auth = null;
    }

    if (!auth || !auth.isSuperuser) {
      sendJson(ws, {
        type: "error",
        message: "Unauthorized: Superuser access required for terminal.",
      });
      ws.close(4001, "Unauthorized");
      return;
    }

    const sessionId = crypto.randomUUID();
    const session: TerminalSession = {
      id: sessionId,
      ws,
      auth,
      cwd: process.cwd(),
      prevCwd: process.cwd(),
      env: {},
      activeChild: null,
    };

    activeSessions.set(sessionId, session);

    sendJson(ws, {
      type: "ready",
      sessionId,
      cwd: session.cwd,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      shell:
        process.platform === "win32"
          ? process.env.ComSpec || "cmd.exe"
          : process.env.SHELL || "/bin/sh",
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "exec" && typeof msg.command === "string") {
          executeCommand(session, msg.command);
        } else if (msg.type === "stdin" && typeof msg.data === "string") {
          if (
            session.activeChild &&
            session.activeChild.stdin &&
            !session.activeChild.stdin.destroyed
          ) {
            session.activeChild.stdin.write(msg.data);
          }
        } else if (msg.type === "signal") {
          if (session.activeChild) {
            const sig = msg.signal === "SIGKILL" ? "SIGKILL" : "SIGINT";
            killProcessTree(session.activeChild, sig);
          }
        }
      } catch {
        // Ignore malformed JSON frames
      }
    });

    ws.on("close", () => {
      if (session.activeChild) {
        killProcessTree(session.activeChild, "SIGKILL");
        session.activeChild = null;
      }
      activeSessions.delete(sessionId);
    });
  });

  return terminalWss;
}
