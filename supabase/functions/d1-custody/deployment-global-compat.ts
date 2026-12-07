import { Buffer as NodeBuffer } from "node:buffer";

// Bundled Node dependencies use `global` at import time and `Buffer` in public-key decoding.
// Import this compatibility module before the deployment runtime graph.
if (!Reflect.has(globalThis, "global")) {
  Object.defineProperty(globalThis, "global", {
    value: globalThis,
    writable: true,
    configurable: true,
  });
}
if (!Reflect.has(globalThis, "Buffer")) {
  Object.defineProperty(globalThis, "Buffer", {
    value: NodeBuffer,
    writable: true,
    configurable: true,
  });
}
