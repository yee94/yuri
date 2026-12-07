/// <reference lib="ES2022" />

declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}

declare namespace WebAssembly {
  interface Module {}

  interface MemoryDescriptor {
    initial: number;
    maximum?: number;
    shared?: boolean;
  }

  class Memory {
    constructor(descriptor: MemoryDescriptor);
    readonly buffer: ArrayBuffer;
    grow(delta: number): number;
  }

  type ExportValue = Function | Memory | unknown;
  type Exports = Record<string, ExportValue>;
  type Imports = Record<string, Record<string, unknown>>;

  class Instance {
    constructor(module: Module, importObject?: Imports);
    readonly exports: Exports;
  }

  const Module: {
    prototype: Module;
    new (bytes: BufferSource): Module;
  };
}

type BufferSource = ArrayBufferView | ArrayBuffer;

interface TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
}

declare const TextEncoder: {
  prototype: TextEncoder;
  new (): TextEncoder;
};

interface TextDecoder {
  readonly encoding: string;
  decode(input?: BufferSource): string;
}

declare const TextDecoder: {
  prototype: TextDecoder;
  new (label?: string): TextDecoder;
};

interface Crypto {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

declare const crypto: Crypto;

interface Headers {
  get(name: string): string | null;
  has(name: string): boolean;
  set(name: string, value: string): void;
}

type HeadersInit = Headers | Record<string, string> | Array<[string, string]>;

declare const Headers: {
  prototype: Headers;
  new (init?: HeadersInit): Headers;
};

interface Request {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
}

declare const Request: {
  prototype: Request;
  new (input: string | Request, init?: { method?: string; headers?: HeadersInit; body?: string | ArrayBuffer | null }): Request;
};

interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
  webSocket?: CloudflareWebSocket | null;
}

interface Response {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly webSocket?: CloudflareWebSocket | null;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare const Response: {
  prototype: Response;
  new (body?: string | ArrayBuffer | null, init?: ResponseInit): Response;
};

interface URL {
  readonly href: string;
  readonly pathname: string;
  readonly search: string;
}

declare const URL: {
  prototype: URL;
  new (url: string, base?: string): URL;
};

interface MessageEventLike {
  readonly data: string | ArrayBuffer;
}

interface CloseEventLike {
  readonly code: number;
  readonly reason: string;
  readonly wasClean?: boolean;
}

interface CloudflareWebSocket {
  readonly readyState: number;
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  addEventListener(type: 'close', listener: (event: CloseEventLike) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  serializeAttachment?(value: unknown): void;
  deserializeAttachment?(): unknown;
}

interface WebSocketPair {
  0: CloudflareWebSocket;
  1: CloudflareWebSocket;
}

declare const WebSocketPair: {
  prototype: WebSocketPair;
  new (): WebSocketPair;
};

interface DurableObjectId {
  toString(): string;
  equals(other: DurableObjectId): boolean;
  readonly name?: string;
}

interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

interface DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: DurableObjectStorage;
  acceptWebSocket(ws: CloudflareWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CloudflareWebSocket[];
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

declare function setTimeout(callback: () => void, delay?: number): unknown;
declare function clearTimeout(handle: unknown): void;
