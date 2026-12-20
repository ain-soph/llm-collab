// Adapt only the detached worker's direct imports. Leave Bridge files, the
// supervisor, other providers and their own imports untouched.
let worker;
export function initialize(url) { worker = url; }

export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  if (context.parentURL !== worker) return result;
  const exports = {
    "../src/provider-concurrency.mjs": "acquireProviderCapacity",
    "../src/agent-pool.mjs": "createAgentPool",
    "../src/talk-protocol.mjs": "runConversation",
  };
  const name = exports[specifier];
  if (!name) return result;
  const adapter = new URL("./worker-adapter.mjs", import.meta.url).href;
  const source = `export * from "${result.url}";
    import { ${name} as original } from "${result.url}";
    import { ${name} as adapt } from "${adapter}";
    export const ${name} = (...args) => adapt(original, ...args);`;
  return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
}
