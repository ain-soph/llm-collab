// The local worker (provider "local", llm-serving platform/agent-bridge/local-worker) as an L1 executor, and its
// Claude Sonnet fallback (user decisions 2026-12-13).
//
// GPU policy: the local worker takes no-GPU tasks and SMALL GPU jobs that fit beside the resident model (pool 82,032
// MB; resident qwen4-35b-a3b 51,000 MB; while users are around all shared shares together are at most 31,000 MB). It
// runs them inside its sandbox as `gpu-share MB -- COMMAND` (its run's broker takes a gpu-lock share with
// --fit-resident under a cap of the shared headroom minus its own share minus 1000 MB; that is the real enforcement).
// Everything else goes to Claude Sonnet: an exclusive gpu-lock share (all / no MB: benchmarks, speed tests, lsw-apply,
// deployment, restarts), llama-swap pause/resume/model load/unload or config changes, a GPU share above the headroom,
// GPU work longer than the worker's 60-minute limit, network access or installs.
//
// checkLocalGpuPolicy is the safety net at start_collaboration / continue_collaboration: it reads the task text, the
// verification commands and the optional declared GPU need (the gpu field, or a task line "GPU: none | <N> MB[, <M>
// min] | exclusive").

export const L1_FALLBACK_MODEL = process.env.LLM_COLLAB_L1_FALLBACK_MODEL?.trim() || "claude-sonnet-5-5";
export const L1_FALLBACK_EFFORT = process.env.LLM_COLLAB_L1_FALLBACK_EFFORT?.trim() || "medium";
export const LOCAL_WORKER_MAX_MINUTES = 60;
export const LOCAL_GPU_MARGIN_MB = 1000;
// the worker's own share on the resident default model (gpu-lock --uses-resident)
export const LOCAL_OWN_SHARE_MB = 1;

export const sonnetHint = `use Claude Sonnet instead: start_collaboration with agents ["claude"], models.claude "${L1_FALLBACK_MODEL}" and reasoningEffort.claude "${L1_FALLBACK_EFFORT}" (or a native Claude Code subagent with model sonnet). Executor rules stay the same: run the given test manifest, collect raw results, no experiment design or conclusions.`;

const ceil1000 = mb => Math.ceil(mb / 1000) * 1000;

// The declared GPU need: { mb: number|"exclusive"|0, minutes?: number } from the gpu field, else from a "GPU:" line.
export function declaredGpu(gpu, text) {
  if (gpu !== undefined && gpu !== null) {
    if (typeof gpu !== "object") throw new Error('gpu must be an object: { "mb": <MB> | "exclusive", "minutes": <M> }.');
    const mb = gpu.mb === "exclusive" || gpu.mb === "all" ? "exclusive" : gpu.mb;
    if (mb !== "exclusive" && !(Number.isInteger(mb) && mb >= 0)) throw new Error('gpu.mb must be a whole number of MB (0 = no GPU) or "exclusive".');
    if (gpu.minutes !== undefined && !(Number.isFinite(gpu.minutes) && gpu.minutes > 0)) throw new Error("gpu.minutes must be a positive number.");
    return { mb, minutes: gpu.minutes ?? null, source: "gpu field" };
  }
  const line = String(text ?? "").match(/^\s*GPU:\s*(none|exclusive|all|(\d+)\s*MB)(?:\s*,\s*(\d+)\s*min(?:utes)?)?\s*$/im);
  if (!line) return null;
  const mb = line[1].toLowerCase() === "none" ? 0 : /^(exclusive|all)$/i.test(line[1]) ? "exclusive" : Number(line[2]);
  return { mb, minutes: line[3] ? Number(line[3]) : null, source: `task line "${line[0].trim()}"` };
}

// Where a word stands as a command to run rather than a mention: at the start of a line (after an optional "$ ", list
// marker or quote-free indent), after a shell separator (; && || | ( backtick $( ), or after an imperative verb ("run
// lsw-apply", "then call ..."). Mentions ("the lsw-apply log", 'print("lsw-apply done")', "grep lsw-apply README.md",
// "docs/lsw-apply.md") are not commands. The worker's sandbox, its permission rules and gpu-share refuse these
// commands at run time anyway; this guard only sends such tasks to Claude Sonnet up front.
const COMMAND_POSITION = String.raw`(?:^[ \t]*(?:\$[ \t]+|[-*][ \t]+|\d+[.)][ \t]+)?|[;&|(\x60][ \t]*|\$\([ \t]*|\b(?:run|runs|running|execute|exec|call|invoke|use|using|with|via|then|and|or|sudo|env|nohup|time)[ \t]+)`;
const PATH_PREFIX = String.raw`(?:[~.\w$/{}-]*\/)?`;
const atCommand = (word, after = String.raw`(?![\w.-]*\w)`) => new RegExp(`${COMMAND_POSITION}${PATH_PREFIX}${word}${after}`, "im");
// An HTTP call to llama-swap: a URL with a host, a shell variable or a port before the path, or curl/wget/http on the line.
const httpCall = path => new RegExp(String.raw`(?:(?:https?:\/\/[^\s/'"]+|\$\{?\w+\}?|:\d+)${path}|\b(?:curl|wget|http|httpie)\b[^\n]*${path})`, "i");

// Commands in the task or verification commands that the local worker can never run.
export function gpuCommandFindings(text) {
  const findings = [];
  const source = String(text ?? "");
  for (const match of source.matchAll(/\bgpu-lock\s+(acquire|try|run)\s+([A-Za-z0-9_.]+)((?:\s+\S+)*)/g)) {
    const next = match[3].trim().split(/\s+/)[0] ?? "";
    if (!next || next === "all" || next.startsWith("-") || !/^\d+$/.test(next)) {
      findings.push({ kind: "exclusive", what: `an exclusive gpu-lock share (\`${match[0].trim().slice(0, 80)}\`)` });
    } else {
      findings.push({ kind: "share", mb: Number(next), what: `a gpu-lock share of ${next} MB` });
    }
  }
  // only a command form (`gpu-share <MB|all> -- ...`), not prose such as "gpu-share ok"
  for (const match of source.matchAll(/\bgpu-share\s+(\S+)\s+--(?=\s|$)/g)) {
    if (/^\d+$/.test(match[1])) findings.push({ kind: "share", mb: Number(match[1]), what: `gpu-share ${match[1]} MB` });
    else findings.push({ kind: "exclusive", what: `gpu-share ${match[1]} (exclusive)` });
  }
  // only command forms, not mentions (see COMMAND_POSITION and httpCall above)
  if (atCommand("lsw-apply").test(source)) findings.push({ kind: "exclusive", what: "lsw-apply (needs an exclusive share and restarts llama-swap)" });
  if (httpCall(String.raw`\/api\/models\/(?:pause|resume|unload)\b`).test(source)) findings.push({ kind: "swap", what: "llama-swap pause/resume/unload" });
  if (httpCall(String.raw`\/upstream\/[A-Za-z0-9_.:-]+`).test(source)) findings.push({ kind: "swap", what: "loading a llama-swap model (/upstream/<id>)" });
  if (/\b(?:restart|reload|stop|kill)\s+(?:the\s+)?llama-swap\b|\bbrew\s+services\s+(?:restart|start|stop)\s+llama-swap\b|\b(?:pkill|killall)\b[^\n]*\bllama-swap\b|\blaunchctl\s+(?:kickstart|bootout|bootstrap|unload|load|stop|start)\b/i.test(source)) {
    findings.push({ kind: "swap", what: "restarting llama-swap or a LaunchAgent (deployment)" });
  }
  return findings;
}

// The resident default (gpu-lock's "resident:" line names the live one).
export const LOCAL_DEFAULT_MODEL = "qwen4-35b-a3b";

/**
 * models.local must be a resident llama-swap model: the worker's run then takes only a 1 MB --uses-resident share.
 * Any other model would take its whole capacities.gpu as a --via-swap share (51,000-71,000 MB for the chat models) and
 * have llama-swap load it: beyond the shared headroom beside the resident model, and while users are away it may swap
 * the resident model out. Returns null when allowed, else the reason. residentModels: from gpu-lock status (null when
 * unknown: then only the resident default passes).
 */
export function checkLocalModel(model, residentModels = null) {
  if (model === undefined || model === null || model === "") return null;
  const residents = Array.isArray(residentModels) && residentModels.length ? residentModels : null;
  if (residents ? residents.includes(model) : model === LOCAL_DEFAULT_MODEL) return null;
  return `models.local "${model}" is not resident in llama-swap (resident: ${residents ? residents.join(", ") : `unknown; default ${LOCAL_DEFAULT_MODEL}`}): the local worker would reserve that model's whole llama-swap reservation (its capacities.gpu, 51000-71000 MB for the chat models) and load it, beyond the shared headroom beside the resident model, and could swap the resident model out while users are away. Leave models.local unset (the resident model) or`;
}

/**
 * Refuse a local-worker collaboration whose task needs what the local worker cannot do. Returns null when allowed, or
 * the error message (ending with the Claude Sonnet hint). headroomMb: the shared headroom beside the resident model
 * from gpu-lock status (null when unknown: only exclusive needs are refused then).
 */
export function checkLocalGpuPolicy({ text = "", verificationCommands = [], gpu = undefined, headroomMb = null, ownShareMb = LOCAL_OWN_SHARE_MB, model = undefined, residentModels = null }) {
  const modelReason = checkLocalModel(model, residentModels);
  if (modelReason) return `Not a task for the local worker with this model: ${modelReason} ${sonnetHint}`;
  const reasons = [];
  const cap = Number.isFinite(headroomMb) ? headroomMb - ownShareMb - LOCAL_GPU_MARGIN_MB : null;
  const declared = declaredGpu(gpu, text);
  if (declared) {
    if (declared.mb === "exclusive") reasons.push(`the task declares an exclusive GPU need (${declared.source})`);
    else if (cap !== null && declared.mb > 0 && ceil1000(declared.mb) > cap) {
      reasons.push(`the declared GPU share ${declared.mb} MB (${declared.source}) is above the local worker's cap of ${cap} MB (shared headroom ${headroomMb} MB beside the resident model, minus its own ${ownShareMb} MB share and a ${LOCAL_GPU_MARGIN_MB} MB margin)`);
    }
    if (declared.mb !== 0 && declared.minutes !== null && declared.minutes > LOCAL_WORKER_MAX_MINUTES) {
      reasons.push(`the declared GPU work takes ${declared.minutes} min, longer than the local worker's ${LOCAL_WORKER_MAX_MINUTES}-minute limit`);
    }
  }
  const sources = [["the task", text], ...verificationCommands.map(command => [`verification command \`${command}\``, command])];
  for (const [where, source] of sources) {
    for (const finding of gpuCommandFindings(source)) {
      if (finding.kind === "share") {
        if (cap !== null && ceil1000(finding.mb) > cap) reasons.push(`${where} needs ${finding.what}, above the local worker's cap of ${cap} MB`);
        continue;
      }
      reasons.push(`${where} needs ${finding.what}`);
    }
  }
  if (!reasons.length) return null;
  return `Not a task for the local worker: ${[...new Set(reasons)].join("; ")}. Small GPU jobs that fit beside the resident model are fine for it (gpu-share MB -- COMMAND); exclusive shares, benchmarks, lsw-apply, deployment, llama-swap model changes, oversized or long GPU work are not. ${sonnetHint}`;
}

/**
 * Work collaborations with the local worker as writer become an L1 executor lane: the local worker runs alone, and
 * Claude (Sonnet by default) is appended on standby so a definite local failure (GPU busy or yielded, a GPU job that
 * does not fit, unavailable, timeout) hands it the same checkout. l1Fallback false (or providerFailover.enabled false)
 * keeps the lane strict.
 */
export function applyLocalLane(clean, { l1Fallback = true } = {}) {
  if (clean.mode !== "work" || !clean.agents?.includes("local")) return clean;
  const writer = clean.writer ?? clean.startAgent ?? clean.agents[0];
  if (writer !== "local") return clean;
  const next = { ...clean, writer: "local", startAgent: clean.startAgent ?? "local" };
  if (l1Fallback === false || clean.providerFailover?.enabled === false) return next;
  if (!next.agents.includes("claude")) next.agents = [...next.agents, "claude"];
  if (!next.models?.claude) next.models = { ...next.models, claude: L1_FALLBACK_MODEL };
  if (!next.reasoningEffort?.claude) next.reasoningEffort = { ...next.reasoningEffort, claude: L1_FALLBACK_EFFORT };
  return next;
}
