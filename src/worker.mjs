import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { slot } from "./slot.mjs";

const root = process.env.BRIDGE_RUNTIME_ROOT;
if (root && process.argv[1] === join(root, "scripts/collaboration-worker.mjs")) {
  process.env.NODE_OPTIONS = process.env.NODE_OPTIONS.replace(`--import=${import.meta.url}`, "").trim();
  process.env.LOCAL_WORKER_RUN = slot;
  register("./worker-imports.mjs", import.meta.url, { data: pathToFileURL(process.argv[1]).href });
}
