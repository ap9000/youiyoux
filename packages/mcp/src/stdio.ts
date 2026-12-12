import type { Readable, Writable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCRequest, type JSONRPCMessage, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import { closeSharedStores } from "@youiyoux/discover";

export interface StdioHost {
  stdin: Readable;
  stdout: Writable;
  once(signal: "SIGTERM", listener: () => void): void;
  off(signal: "SIGTERM", listener: () => void): void;
  exit(code: number): void;
}

/** Keep the SDK's framing and size limit. Its default stdio transport dispatches
 * every buffered request even while previous responses are waiting for drain.
 * Leave excess lines in the SDK's bounded buffer. Keep reading so EOF is
 * observable even if stdout never drains. Overflow closes the session. */
const MAX_IN_FLIGHT = 8;

class Stdio implements Transport {
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];
  private readonly input = new ReadBuffer();
  private readonly active = new Set<RequestId>();
  private readonly host: StdioHost;
  private closed = false;

  constructor(host: StdioHost) {
    this.host = host;
  }

  async start(): Promise<void> {
    this.host.stdin.on("data", this.receive);
  }

  private readonly receive = (chunk: Buffer): void => {
    try {
      this.input.append(chunk);
      this.dispatch();
    } catch (error) {
      this.onerror?.(error as Error);
      void this.close();
    }
  };

  private dispatch(): void {
    if (this.closed) return;
    while (this.active.size < MAX_IN_FLIGHT) {
      let message: JSONRPCMessage | null;
      try {
        message = this.input.readMessage();
      } catch (error) {
        this.onerror?.(error as Error);
        continue; // The SDK consumed the malformed line.
      }
      if (!message) return;
      if (isJSONRPCRequest(message)) {
        // An outstanding id cannot safely identify two concurrent responses.
        if (this.active.has(message.id)) {
          void this.close();
          return;
        }
        this.active.add(message.id);
      } else if ("method" in message && message.method === "notifications/cancelled") {
        // The SDK sends no response for a cancelled request.
        this.active.delete(message.params?.requestId as RequestId);
      }
      this.onmessage?.(message);
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolve, reject) => {
      this.host.stdout.write(serializeMessage(message), (error) => error ? reject(error) : resolve());
    });
    if ("id" in message && !("method" in message) && message.id != null && this.active.delete(message.id)) this.dispatch();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.host.stdin.off("data", this.receive).pause();
    this.active.clear();
    this.input.clear();
    this.onclose?.();
  }
}

/** Only the stdio CLI owns the process. An embedded server owns neither
 * signals nor the lifetime of other users of the shared stores. */
export async function serveStdio(server: McpServer, host: StdioHost): Promise<void> {
  const transport = new Stdio(host);
  const stop = () => { void server.close(); };
  const { stdin, stdout } = host;
  host.once("SIGTERM", stop);
  stdin.once("end", stop).once("close", stop).once("error", stop);
  stdout.once("close", stop).once("error", stop);
  server.server.onclose = () => {
    host.off("SIGTERM", stop);
    stdin.off("end", stop).off("close", stop).off("error", stop);
    stdout.off("close", stop).off("error", stop);
    // A stuck store, a live timer or a disconnected client must not keep us alive.
    const deadline = setTimeout(() => host.exit(0), 500);
    void closeSharedStores().catch(() => {}).finally(() => {
      clearTimeout(deadline);
      host.exit(0);
    });
  };
  await server.connect(transport);
}
