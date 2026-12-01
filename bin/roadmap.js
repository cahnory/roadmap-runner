#!/usr/bin/env node
// Runs the TypeScript sources in a linked checkout (Node type stripping, no build), else the
// compiled build that the published package ships (Node does not strip types under node_modules).
import { existsSync } from "node:fs";

const source = new URL("../src/main.ts", import.meta.url);
await import(existsSync(source) ? source.href : new URL("../dist/main.js", import.meta.url).href);
