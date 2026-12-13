import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Box,
  Group,
  Text,
  Badge,
  Button,
  ActionIcon,
  Tooltip,
  Paper,
  Stack,
  Code,
  useComputedColorScheme,
} from "@mantine/core";
import {
  IconTerminal,
  IconPlayerStop,
  IconTrash,
  IconRefresh,
  IconCopy,
  IconCheck,
  IconCornerDownLeft,
  IconFolder,
} from "@tabler/icons-react";
import { copyToClipboard } from "../../utils/clipboard";

interface TerminalLine {
  id: number;
  kind: "cmd" | "stdout" | "stderr" | "sys";
  text: string;
}

interface AnsiSegment {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
}

const ANSI_COLORS: Record<number, string> = {
  30: "#52525b",
  31: "#ef4444",
  32: "#10e57a",
  33: "#f59e0b",
  34: "#3b82f6",
  35: "#a855f7",
  36: "#06b6d4",
  37: "#e4e4e7",
  90: "#71717a",
  91: "#f87171",
  92: "#34d399",
  93: "#fbbf24",
  94: "#60a5fa",
  95: "#c084fc",
  96: "#22d3ee",
  97: "#ffffff",
};

// Strip cursor/erase ANSI sequences while preserving SGR (\x1b[...m) color codes
function sanitizeTerminalChunk(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[A-HJKSTfhlnsu]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function parseAnsiLine(line: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  const regex = /\x1b\[([0-9;]*)m/g;
  let lastIndex = 0;
  let currentColor: string | undefined;
  let bold = false;
  let dim = false;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: line.slice(lastIndex, match.index),
        color: currentColor,
        bold,
        dim,
      });
    }

    const codes = (match[1] || "0")
      .split(";")
      .map((c) => parseInt(c, 10) || 0);

    for (const code of codes) {
      if (code === 0) {
        currentColor = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        currentColor = undefined;
      } else if (ANSI_COLORS[code]) {
        currentColor = ANSI_COLORS[code];
      }
    }

    lastIndex = regex.lastIndex;
  }

  if (lastIndex < line.length) {
    segments.push({
      text: line.slice(lastIndex),
      color: currentColor,
      bold,
      dim,
    });
  }

  return segments.length > 0 ? segments : [{ text: line }];
}

const MAX_LINES = 2000;
const HISTORY_KEY = "alsabase_terminal_history";

const QUICK_COMMANDS = [
  { label: "npx playwright install", cmd: "npx playwright install" },
  { label: "npx playwright install chromium", cmd: "npx playwright install chromium" },
  { label: "npm list --depth=0", cmd: "npm list --depth=0" },
  { label: "node -v", cmd: "node -v" },
  { label: "npm run build", cmd: "npm run build" },
];

export const TerminalView: React.FC = () => {
  const computedColorScheme = useComputedColorScheme("dark", {
    getInitialValueInEffect: true,
  });
  const isDark = computedColorScheme === "dark";

  const [lines, setLines] = useState<TerminalLine[]>([
    {
      id: 1,
      kind: "sys",
      text: "AlsaBase Web Terminal — Run shell commands, Playwright setup, and npm scripts directly on the server.",
    },
  ]);
  const [input, setInput] = useState("");
  const [cwd, setCwd] = useState<string>("");
  const [platformInfo, setPlatformInfo] = useState<{
    platform?: string;
    nodeVersion?: string;
  }>({});
  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected">(
    "connecting"
  );
  const [isRunning, setIsRunning] = useState(false);
  const [copiedCwd, setCopiedCwd] = useState(false);

  const [history, setHistory] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(HISTORY_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [historyIndex, setHistoryIndex] = useState<number>(-1);

  const wsRef = useRef<WebSocket | null>(null);
  const nextIdRef = useRef(2);
  const openLineKindRef = useRef<"stdout" | "stderr" | null>(null);
  const outputEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const appendOutputChunk = useCallback(
    (kind: "stdout" | "stderr", rawChunk: string) => {
      const cleaned = sanitizeTerminalChunk(rawChunk);
      if (!cleaned) return;

      // Normalize \r\n to \n, keep standalone \r for in-place line overwrites
      const normalized = cleaned.replace(/\r\n/g, "\n");
      const parts = normalized.split("\n");
      const endsWithNewline = normalized.endsWith("\n");

      setLines((prev) => {
        const next = [...prev];

        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          // Skip trailing empty string produced by trailing \n
          if (i === parts.length - 1 && part === "" && endsWithNewline) {
            openLineKindRef.current = null;
            continue;
          }

          // Handle \r overwrites within the line segment
          const crParts = part.split("\r");
          const resolvedPart = crParts[crParts.length - 1];
          const hasCarriageReturn = crParts.length > 1;

          if (
            i === 0 &&
            openLineKindRef.current === kind &&
            next.length > 0 &&
            next[next.length - 1].kind === kind
          ) {
            const last = next[next.length - 1];
            next[next.length - 1] = {
              ...last,
              text: hasCarriageReturn ? resolvedPart : last.text + resolvedPart,
            };
          } else {
            next.push({
              id: nextIdRef.current++,
              kind,
              text: resolvedPart,
            });
          }

          if (i < parts.length - 1) {
            openLineKindRef.current = null;
          } else if (!endsWithNewline) {
            openLineKindRef.current = kind;
          }
        }

        if (next.length > MAX_LINES) {
          return next.slice(next.length - MAX_LINES);
        }
        return next;
      });
    },
    []
  );

  const addSystemLine = useCallback((text: string, kind: "sys" | "cmd" | "stderr" = "sys") => {
    openLineKindRef.current = null;
    setLines((prev) => {
      const next = [...prev, { id: nextIdRef.current++, kind, text }];
      return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
    });
  }, []);

  const connect = useCallback(() => {
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }

    const token =
      localStorage.getItem("alsabase_token") ||
      localStorage.getItem("AlsaBase_token") ||
      "";
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/api/terminal/ws?token=${encodeURIComponent(token)}`;

    setStatus("connecting");
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus("connected");
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "ready") {
          setCwd(msg.cwd || "");
          setPlatformInfo({
            platform: msg.platform,
            nodeVersion: msg.nodeVersion,
          });
          setIsRunning(false);
        } else if (msg.type === "started") {
          setIsRunning(true);
        } else if (msg.type === "stdout") {
          appendOutputChunk("stdout", msg.data || "");
        } else if (msg.type === "stderr") {
          appendOutputChunk("stderr", msg.data || "");
        } else if (msg.type === "clear") {
          openLineKindRef.current = null;
          setLines([]);
        } else if (msg.type === "done") {
          openLineKindRef.current = null;
          setIsRunning(false);
          if (msg.cwd) setCwd(msg.cwd);
          if (typeof msg.code === "number" && msg.code !== 0) {
            addSystemLine(`[Process exited with code ${msg.code}]`, "stderr");
          }
        } else if (msg.type === "error") {
          addSystemLine(msg.message || "Terminal error", "stderr");
        }
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onclose = () => {
      setStatus("disconnected");
      setIsRunning(false);
    };

    ws.onerror = () => {
      setStatus("disconnected");
      setIsRunning(false);
    };
  }, [addSystemLine, appendOutputChunk]);

  useEffect(() => {
    connect();
    return () => {
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {}
        wsRef.current = null;
      }
    };
  }, [connect]);

  useEffect(() => {
    outputEndRef.current?.scrollIntoView({ behavior: "auto" });
  }, [lines]);

  const sendCommand = (cmdOverride?: string) => {
    const raw = cmdOverride !== undefined ? cmdOverride : input;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      addSystemLine("Not connected to terminal server. Click Reconnect.", "stderr");
      return;
    }

    if (isRunning) {
      // Forward line to stdin of the active process
      ws.send(JSON.stringify({ type: "stdin", data: `${raw}\n` }));
      addSystemLine(raw, "sys");
      setInput("");
      return;
    }

    const trimmed = raw.trim();
    if (!trimmed) return;

    const shortCwd = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : "~";
    addSystemLine(`${shortCwd} $ ${trimmed}`, "cmd");

    // Save to history
    setHistory((prev) => {
      const updated = [trimmed, ...prev.filter((h) => h !== trimmed)].slice(0, 50);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));
      } catch {}
      return updated;
    });
    setHistoryIndex(-1);
    setInput("");

    ws.send(JSON.stringify({ type: "exec", command: trimmed }));
  };

  const handleStop = () => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && isRunning) {
      ws.send(JSON.stringify({ type: "signal", signal: "SIGINT" }));
      addSystemLine("^C", "stderr");
    }
  };

  const handleClear = () => {
    openLineKindRef.current = null;
    setLines([]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendCommand();
    } else if (e.key === "c" && e.ctrlKey) {
      const selection = window.getSelection()?.toString();
      if (!selection && isRunning) {
        e.preventDefault();
        handleStop();
      }
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      handleClear();
    } else if (e.key === "ArrowUp" && !isRunning) {
      e.preventDefault();
      if (history.length === 0) return;
      const nextIdx = Math.min(historyIndex + 1, history.length - 1);
      setHistoryIndex(nextIdx);
      setInput(history[nextIdx]);
    } else if (e.key === "ArrowDown" && !isRunning) {
      e.preventDefault();
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setInput("");
      } else {
        const nextIdx = historyIndex - 1;
        setHistoryIndex(nextIdx);
        setInput(history[nextIdx]);
      }
    }
  };

  const handleCopyCwd = async () => {
    if (!cwd) return;
    await copyToClipboard(cwd);
    setCopiedCwd(true);
    setTimeout(() => setCopiedCwd(false), 1500);
  };

  const shortDir = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : "AlsaBase";

  return (
    <Stack
      gap={0}
      style={{
        height: "100%",
        width: "100%",
        overflow: "hidden",
        backgroundColor: "var(--color-bg-base)",
      }}
    >
      {/* Top Toolbar */}
      <Box
        px="md"
        py="sm"
        style={{
          borderBottom: "1px solid var(--color-border)",
          backgroundColor: "var(--color-bg-surface)",
          flexShrink: 0,
        }}
      >
        <Group justify="space-between" wrap="wrap" gap="sm">
          <Group gap="sm">
            <Box
              style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "var(--color-neon-dim)",
                border: "1px solid var(--color-border-glow)",
                color: "var(--color-neon-primary)",
              }}
            >
              <IconTerminal size={18} />
            </Box>
            <Box>
              <Group gap="xs">
                <Text fw={700} size="md">
                  Server Terminal
                </Text>
                <Badge
                  size="xs"
                  variant="dot"
                  color={
                    status === "connected"
                      ? isRunning
                        ? "yellow"
                        : "teal"
                      : status === "connecting"
                        ? "blue"
                        : "red"
                  }
                >
                  {status === "connected"
                    ? isRunning
                      ? "Running"
                      : "Connected"
                    : status === "connecting"
                      ? "Connecting"
                      : "Disconnected"}
                </Badge>
                {platformInfo.platform && (
                  <Badge size="xs" variant="outline" color="gray">
                    {platformInfo.platform} · {platformInfo.nodeVersion}
                  </Badge>
                )}
              </Group>
              {cwd && (
                <Group gap={4} mt={2}>
                  <IconFolder size={12} color="var(--color-text-dimmed)" />
                  <Text
                    size="xs"
                    c="dimmed"
                    style={{ fontFamily: "var(--font-mono)" }}
                  >
                    {cwd}
                  </Text>
                  <Tooltip label={copiedCwd ? "Copied" : "Copy path"} withArrow>
                    <ActionIcon
                      size={18}
                      variant="subtle"
                      color="gray"
                      onClick={handleCopyCwd}
                    >
                      {copiedCwd ? <IconCheck size={11} /> : <IconCopy size={11} />}
                    </ActionIcon>
                  </Tooltip>
                </Group>
              )}
            </Box>
          </Group>

          <Group gap="xs">
            {isRunning && (
              <Button
                size="xs"
                color="red"
                variant="light"
                leftSection={<IconPlayerStop size={14} />}
                onClick={handleStop}
              >
                Stop (Ctrl+C)
              </Button>
            )}
            <Button
              size="xs"
              variant="default"
              leftSection={<IconTrash size={14} />}
              onClick={handleClear}
            >
              Clear
            </Button>
            {status !== "connected" && (
              <Button
                size="xs"
                color="teal"
                variant="light"
                leftSection={<IconRefresh size={14} />}
                onClick={connect}
              >
                Reconnect
              </Button>
            )}
          </Group>
        </Group>

        {/* Quick Commands Bar */}
        <Group gap={6} mt="xs" wrap="wrap">
          <Text size="xs" c="dimmed" fw={600}>
            Quick commands:
          </Text>
          {QUICK_COMMANDS.map((item) => (
            <Code
              key={item.cmd}
              onClick={() => {
                setInput(item.cmd);
                inputRef.current?.focus();
              }}
              style={{
                cursor: "pointer",
                fontSize: "11px",
                padding: "2px 8px",
                backgroundColor: isDark ? "#1c1c21" : "#f1f3f5",
                border: "1px solid var(--color-border)",
                color: isDark ? "#d4d4d8" : "#27272a",
              }}
            >
              {item.label}
            </Code>
          ))}
        </Group>
      </Box>

      {/* Terminal Output Viewport */}
      <Paper
        radius={0}
        onClick={() => {
          const selection = window.getSelection()?.toString();
          if (!selection) {
            inputRef.current?.focus();
          }
        }}
        style={{
          flex: 1,
          overflowY: "auto",
          backgroundColor: "#0b0c0f",
          color: "#e4e4e7",
          fontFamily: "var(--font-mono), 'JetBrains Mono', 'Fira Code', monospace",
          fontSize: "13px",
          lineHeight: 1.55,
          padding: "14px 18px",
          cursor: "text",
        }}
      >
        {lines.map((line) => {
          if (line.kind === "cmd") {
            return (
              <Box
                key={line.id}
                style={{
                  color: "#10e57a",
                  fontWeight: 600,
                  marginTop: 6,
                  marginBottom: 2,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {line.text}
              </Box>
            );
          }

          if (line.kind === "sys") {
            return (
              <Box
                key={line.id}
                style={{
                  color: "#71717a",
                  fontStyle: "italic",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {line.text}
              </Box>
            );
          }

          const segments = parseAnsiLine(line.text);
          const defaultColor = line.kind === "stderr" ? "#f87171" : "#e4e4e7";

          return (
            <Box
              key={line.id}
              style={{
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                minHeight: "1.55em",
              }}
            >
              {segments.map((seg, idx) => (
                <span
                  key={idx}
                  style={{
                    color: seg.color || defaultColor,
                    fontWeight: seg.bold ? 700 : undefined,
                    opacity: seg.dim ? 0.65 : undefined,
                  }}
                >
                  {seg.text}
                </span>
              ))}
            </Box>
          );
        })}
        <div ref={outputEndRef} />
      </Paper>

      {/* Command Prompt Input */}
      <Box
        px="md"
        py="xs"
        style={{
          backgroundColor: "#111216",
          borderTop: "1px solid #27272a",
          flexShrink: 0,
        }}
      >
        <Group gap="xs" wrap="nowrap" align="center">
          <Text
            size="sm"
            fw={700}
            style={{
              fontFamily: "var(--font-mono)",
              color: isRunning ? "#fbbf24" : "#10e57a",
              whiteSpace: "nowrap",
              userSelect: "none",
            }}
          >
            {isRunning ? "[stdin] >" : `${shortDir} $`}
          </Text>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              isRunning
                ? "Type input for running process (or press Ctrl+C to stop)..."
                : "Enter command (e.g. npx playwright install)..."
            }
            autoFocus
            spellCheck={false}
            autoComplete="off"
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              color: "#f4f4f5",
              fontFamily: "var(--font-mono), 'JetBrains Mono', 'Fira Code', monospace",
              fontSize: "13px",
              padding: "4px 0",
            }}
          />
          <Tooltip label="Run (Enter)" withArrow>
            <ActionIcon
              variant="subtle"
              color="teal"
              onClick={() => sendCommand()}
              disabled={status !== "connected"}
            >
              <IconCornerDownLeft size={16} />
            </ActionIcon>
          </Tooltip>
        </Group>
      </Box>
    </Stack>
  );
};
