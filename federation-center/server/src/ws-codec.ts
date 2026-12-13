import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { MAX_WSS_MESSAGE_BYTES } from "./types.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function computeWebSocketAcceptKey(secKey: string): string {
  return createHash("sha1").update(secKey + WS_MAGIC_GUID, "utf8").digest("base64");
}

function buildFrame(opcode: number, payload: Buffer, maskClient: boolean): Buffer {
  const len = payload.length;
  const maskBit = maskClient ? 0x80 : 0x00;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!maskClient) {
    return Buffer.concat([header, payload]);
  }
  const maskKey = randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

export class SimpleWebSocket extends EventEmitter {
  private readonly socket: Duplex;
  private readonly isClient: boolean;
  private readonly maxMessageBytes: number;
  private buffer = Buffer.alloc(0);
  private fragmentChunks: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;
  private readonly pendingMessages: Array<[string, number]> = [];

  constructor(
    socket: Duplex,
    options: { isClient: boolean; maxMessageBytes?: number; initialBuffer?: Buffer },
  ) {
    super();
    this.socket = socket;
    this.isClient = options.isClient;
    this.maxMessageBytes = options.maxMessageBytes ?? MAX_WSS_MESSAGE_BYTES;

    this.on("newListener", (event: string) => {
      if (event === "message" && this.pendingMessages.length > 0) {
        queueMicrotask(() => this.drainPendingMessages());
      }
    });

    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("close", () => this.markClosed(1006, "socket_closed"));
    this.socket.on("error", (err) => {
      if (!this.closed) this.emit("error", err);
    });

    if (options.initialBuffer && options.initialBuffer.length > 0) {
      this.onData(options.initialBuffer);
    }
  }

  private deliverMessage(text: string, byteLen: number): void {
    if (this.listenerCount("message") > 0) {
      this.emit("message", text, byteLen);
    } else {
      this.pendingMessages.push([text, byteLen]);
    }
  }

  private drainPendingMessages(): void {
    while (this.pendingMessages.length > 0 && this.listenerCount("message") > 0) {
      const [text, len] = this.pendingMessages.shift()!;
      this.emit("message", text, len);
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  sendText(text: string): void {
    if (!this.isOpen) return;
    const payload = Buffer.from(text, "utf8");
    if (payload.length > this.maxMessageBytes) {
      throw new Error(`WebSocket message exceeds max size (${payload.length} > ${this.maxMessageBytes})`);
    }
    this.socket.write(buildFrame(0x1, payload, this.isClient));
  }

  sendJson(obj: unknown): void {
    this.sendText(JSON.stringify(obj));
  }

  ping(data = "ping"): void {
    if (!this.isOpen) return;
    this.socket.write(buildFrame(0x9, Buffer.from(data, "utf8"), this.isClient));
  }

  close(code = 1000, reason = "normal"): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason.slice(0, 120), "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed) {
        this.socket.write(buildFrame(0x8, payload, this.isClient));
        this.socket.end();
      }
    } catch {
      // ignore
    }
    this.markClosed(code, reason);
  }

  private markClosed(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxMessageBytes)) {
          this.emit("oversize", Number(bigLen));
          this.close(1009, "message_too_big");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxMessageBytes) {
        this.emit("oversize", payloadLen);
        this.close(1009, "message_too_big");
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const frameLen = offset + maskBytes + payloadLen;
      if (this.buffer.length < frameLen) return;

      let payload = this.buffer.subarray(offset + maskBytes, frameLen);
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(frameLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> reply Pong
        if (this.isOpen) {
          this.socket.write(buildFrame(0xa, payload, this.isClient));
        }
        continue;
      }
      if (opcode === 0xa) {
        this.emit("pong", payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.deliverMessage(payload.toString("utf8"), payload.length);
        } else {
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [payload];
        }
      } else if (opcode === 0x0) {
        this.fragmentChunks.push(payload);
        const total = this.fragmentChunks.reduce((acc, c) => acc + c.length, 0);
        if (total > this.maxMessageBytes) {
          this.emit("oversize", total);
          this.close(1009, "message_too_big");
          return;
        }
        if (fin && this.fragmentOpcode !== 0) {
          const full = Buffer.concat(this.fragmentChunks);
          this.fragmentChunks = [];
          this.fragmentOpcode = 0;
          this.deliverMessage(full.toString("utf8"), full.length);
        }
      }
    }
  }
}

export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  maxMessageBytes = MAX_WSS_MESSAGE_BYTES,
): SimpleWebSocket {
  const secKey = req.headers["sec-websocket-key"];
  if (typeof secKey !== "string" || !secKey) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    throw new Error("Missing Sec-WebSocket-Key header");
  }
  const acceptKey = computeWebSocketAcceptKey(secKey);
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "",
      "",
    ].join("\r\n"),
  );
  return new SimpleWebSocket(socket, {
    isClient: false,
    maxMessageBytes,
    initialBuffer: head,
  });
}

export function connectWebSocketClient(
  wsUrl: string,
  options?: {
    headers?: Record<string, string>;
    maxMessageBytes?: number;
    timeoutMs?: number;
  },
): Promise<SimpleWebSocket> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const isSecure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const secKey = randomBytes(16).toString("base64");
    const expectedAccept = computeWebSocketAcceptKey(secKey);

    const reqFn = isSecure ? httpsRequest : httpRequest;
    const req = reqFn({
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      agent: false,
      timeout: options?.timeoutMs ?? 10_000,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": secKey,
        ...(options?.headers ?? {}),
      },
    });

    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        reject(new Error("Invalid Sec-WebSocket-Accept response"));
        return;
      }
      resolve(
        new SimpleWebSocket(socket, {
          isClient: true,
          maxMessageBytes: options?.maxMessageBytes ?? MAX_WSS_MESSAGE_BYTES,
          initialBuffer: head,
        }),
      );
    });

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8").slice(0, 300);
        reject(new Error(`WebSocket upgrade rejected (HTTP ${res.statusCode}): ${body}`));
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error("WebSocket connect timeout"));
    });
    req.on("error", reject);
    req.end();
  });
}
