import { Buffer } from "buffer";

// Must run before any @solana/web3.js import (ESM hoisting): the Solana
// libraries expect a Node-style global Buffer.
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
