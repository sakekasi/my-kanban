import type { IncomingMessage, Server, ServerResponse } from "http";
import { ATTACHMENT_FILES, FeedbackStore } from "./store";
import { captureOnDemand } from "./screenshot";
import { FeedbackComment } from "./types";

/**
 * A minimal MCP server (JSON-RPC over Streamable HTTP, JSON responses only, no SSE) exposing the
 * board's Claude column to Claude Code:
 *
 *   claude mcp add --transport http kanban-feedback http://127.0.0.1:<port>/mcp
 */

export const DEFAULT_MCP_PORT = 4824;
const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_WAIT_SECONDS = 300;
const MAX_WAIT_SECONDS = 1800;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

const idSchema = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
};

const TOOLS = [
  {
    name: "wait_for_comment",
    description:
      "Block until the user leaves a feedback comment on a running My Kanban board, then return it with its " +
      "anchor (card, column or UI element), a snapshot and screenshots. Open comments not yet delivered by this " +
      'tool are returned immediately. Returns "no comment" on timeout, and the connection drops if Obsidian ' +
      "reloads the plugin; in both cases just call it again. Call start_comment when you begin and " +
      "resolve_comment when done.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: {
          type: "number",
          description: `How long to wait (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}).`,
        },
      },
    },
  },
  {
    name: "list_comments",
    description:
      "List feedback comments (summaries only). Use get_comment for full context.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "doing", "done"] },
      },
    },
  },
  {
    name: "get_comment",
    description:
      "Get one feedback comment with its snapshot and screenshots, plus file paths for its attachments.",
    inputSchema: idSchema,
  },
  {
    name: "start_comment",
    description:
      "Move a comment's card to Doing in the board's Claude column, optionally with a short note.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "resolve_comment",
    description:
      "Move a comment's card to Done with a one-line note (e.g. what changed, or where the work went).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" } },
      required: ["id", "note"],
    },
  },
  {
    name: "take_screenshot",
    description:
      "Capture the running Obsidian window right now (real pixels), e.g. to check a fix after the plugin " +
      "reloads. Optionally crop to a CSS selector or a screen-space region (CSS pixels).",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        region: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            w: { type: "number" },
            h: { type: "number" },
          },
          required: ["x", "y", "w", "h"],
        },
        padding: { type: "number" },
      },
    },
  },
];

export function createMcpHandler(store: FeedbackStore, serverVersion: string) {
  // Comments already handed out by wait_for_comment during this server's lifetime.
  const delivered = new Set<string>();

  async function commentResult(comment: FeedbackComment): Promise<ToolResult> {
    const dir = store.attachmentDir(comment.id);
    const attachmentPaths = {
      note: store.absolutePath(comment.path),
      snapshot: store.absolutePath(`${dir}/${ATTACHMENT_FILES.snapshot}`),
      fullPng: store.absolutePath(`${dir}/${ATTACHMENT_FILES.fullPng}`),
    };
    const snapshot = await store.readAttachment(
      comment.id,
      ATTACHMENT_FILES.snapshot,
    );
    const images = await Promise.all(
      [ATTACHMENT_FILES.regionPng, ATTACHMENT_FILES.fullPng].map(
        async (name) => {
          const data = await store.readAttachment(comment.id, name);
          if (!data) return undefined;
          return {
            type: "image",
            data: toBase64(data),
            mimeType: "image/png",
          } as const;
        },
      ),
    );
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...comment,
              snapshot: snapshot
                ? (JSON.parse(new TextDecoder().decode(snapshot)) as unknown)
                : undefined,
              attachmentPaths,
            },
            null,
            2,
          ),
        },
        ...images.filter((image) => image !== undefined),
      ],
    };
  }

  async function waitForComment(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const pending = store.list("open").find((c) => !delivered.has(c.id));
    const seconds = Math.min(
      Number(args.timeout_seconds) || DEFAULT_WAIT_SECONDS,
      MAX_WAIT_SECONDS,
    );
    const comment =
      pending ?? (await store.waitForNext(seconds * 1000, signal));
    if (!comment)
      return text(
        "No comment yet. Call wait_for_comment again to keep waiting.",
      );
    delivered.add(comment.id);
    return commentResult(comment);
  }

  async function screenshot(args: Record<string, unknown>): Promise<ToolResult> {
    const blob = await captureOnDemand({
      selector: typeof args.selector === "string" ? args.selector : undefined,
      region: isRegion(args.region) ? args.region : undefined,
      padding: typeof args.padding === "number" ? args.padding : undefined,
    });
    const data = new Uint8Array(await blob.arrayBuffer());
    return {
      content: [{ type: "image", data: toBase64(data), mimeType: "image/png" }],
    };
  }

  async function callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const id = String(args.id ?? "");
    const note = typeof args.note === "string" ? args.note : undefined;
    if (name === "wait_for_comment") return waitForComment(args, signal);
    if (name === "list_comments") {
      const status =
        args.status === "open" ||
        args.status === "doing" ||
        args.status === "done"
          ? args.status
          : undefined;
      const summaries = store.list(status).map((c) => ({
        id: c.id,
        status: c.status,
        createdAt: c.createdAt,
        anchor: c.anchor.label,
        text: c.text.length > 200 ? `${c.text.slice(0, 200)}…` : c.text,
      }));
      return text(JSON.stringify(summaries, null, 2));
    }
    if (name === "get_comment") {
      const comment = store.get(id);
      if (!comment) return error(`No comment with id ${id}`);
      return commentResult(comment);
    }
    if (name === "start_comment" || name === "resolve_comment") {
      const status = name === "start_comment" ? "doing" : "done";
      const updated = await store.setStatus(id, status, note);
      if (!updated) return error(`No comment with id ${id}`);
      return text(`Moved ${updated.id} to ${status}.`);
    }
    if (name === "take_screenshot") return screenshot(args);
    return error(`Unknown tool ${name}`);
  }

  /** Handles one JSON-RPC message. Returns undefined for notifications (no response body). */
  return async function handle(message: JsonRpcRequest, signal?: AbortSignal) {
    if (message.id === undefined || message.id === null) return undefined;
    const reply = (result: unknown) => ({
      jsonrpc: "2.0",
      id: message.id,
      result,
    });

    if (message.method === "initialize") {
      const requested = message.params?.protocolVersion;
      return reply({
        protocolVersion:
          typeof requested === "string" ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "kanban-feedback", version: serverVersion },
        instructions:
          "Feedback comments the user leaves on running My Kanban boards in Obsidian. Each comment is a " +
          "#claude card in the board's Claude column with an anchor (card, column or UI element) and a " +
          "snapshot. Typical loop: wait_for_comment → start_comment → change the plugin code → " +
          "resolve_comment → wait_for_comment.",
      });
    }
    if (message.method === "ping") return reply({});
    if (message.method === "tools/list") return reply({ tools: TOOLS });
    if (message.method === "tools/call") {
      const name = String(message.params?.name ?? "");
      const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return reply(await callTool(name, args, signal));
      } catch (e) {
        return reply(error(e instanceof Error ? e.message : String(e)));
      }
    }
    return {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    };
  };
}

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] };
}

function error(value: string): ToolResult {
  return { content: [{ type: "text", text: value }], isError: true };
}

function isRegion(
  value: unknown,
): value is { x: number; y: number; w: number; h: number } {
  if (!value || typeof value !== "object") return false;
  const box = value as Record<string, unknown>;
  return ["x", "y", "w", "h"].every((key) => typeof box[key] === "number");
}

function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Starts the HTTP server on 127.0.0.1 only. Desktop only (uses Node's http). */
export function startMcpServer(
  store: FeedbackStore,
  port: number,
  serverVersion: string,
): Promise<Server> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const http = require("http") as typeof import("http");
  const handle = createMcpHandler(store, serverVersion);

  const server: Server = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      void serve(req, res);
    },
  );

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (req.url?.split("?")[0] !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    // Browsers can reach localhost too; only accept requests that don't come from a web page.
    if (
      req.headers.origin &&
      !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const abort = new AbortController();
    res.on("close", () => abort.abort());

    let parsed: JsonRpcRequest | JsonRpcRequest[];
    try {
      parsed = JSON.parse(await readBody(req)) as
        | JsonRpcRequest
        | JsonRpcRequest[];
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      return;
    }

    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const responses = (
      await Promise.all(messages.map((m) => handle(m, abort.signal)))
    ).filter(Boolean);
    if (responses.length === 0) {
      res.writeHead(202).end();
      return;
    }
    const body = Array.isArray(parsed) ? responses : responses[0];
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify(body));
  }

  // Long waits are the point of wait_for_comment; don't let Node cut them off.
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
