#!/usr/bin/env node
import { formatCliHelp, parseCliArgs, SERVER_VERSION, startMcpStdioServer } from "../lib/mcp-stdio.mjs";

let parsed;
try {
  parsed = parseCliArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`[magpie-tools-agy] ${err.message}\n`);
  process.stderr.write(`${formatCliHelp()}\n`);
  process.exit(2);
}

if (parsed.showHelp) {
  process.stdout.write(`${formatCliHelp()}\n`);
  process.exit(0);
}

if (parsed.showVersion) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const server = startMcpStdioServer({
  options: parsed.options,
});

const handleSignal = async () => {
  await server.shutdown();
  process.exit(0);
};

process.once("SIGINT", handleSignal);
process.once("SIGTERM", handleSignal);
