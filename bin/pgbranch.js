#!/usr/bin/env node
// Prefer the compiled build. In a plain git checkout there is no dist/ yet;
// Node >= 22.18 can run the TypeScript sources directly, so use those.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const built = new URL("../dist/main.js", import.meta.url);
await import(existsSync(fileURLToPath(built)) ? built.href : new URL("../src/main.ts", import.meta.url).href);
