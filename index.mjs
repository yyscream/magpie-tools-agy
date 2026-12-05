// Magpie Tools plugin entrypoint for local official Google Antigravity CLI (`agy`).
// Per Magpie plugin conventions, this module exports ONLY ONE async plugin function;
// all helper modules live under `./lib/`.
import { createAgyToolsPlugin } from "./lib/plugin.mjs";

export const AgyTools = async (input = {}, options = {}) => createAgyToolsPlugin(input, options);
