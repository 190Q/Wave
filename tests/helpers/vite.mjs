import { createServer } from "vite";

export function createTestServer(config) {
  return createServer({ ...config, optimizeDeps: { noDiscovery: true } });
}
