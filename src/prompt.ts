/**
 * System prompt resolution: constitution + harness rules + the user's own
 * instructions (local .system.txt, or the global ~/.terrible-harness/.system.txt).
 */
import { fileURLToPath } from "node:url";
import fs from "fs";
import os from "os";
import path from "path";
import { composeSystemPrompt } from "./harness-prompt.js";

export const CONSTITUTION_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../docs/harness-constitution.md"
);

export const GLOBAL_SYSTEM_FILE = path.join(os.homedir(), ".terrible-harness", ".system.txt");

export function loadGlobalSystemPrompt(): string | null {
  try {
    const text = fs.readFileSync(GLOBAL_SYSTEM_FILE, "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

let constitutionWarned = false;

/**
 * Returns the constitution text, or null (with a one-time warning on stderr)
 * if the file is missing/empty, so the harness still starts instead of crashing.
 */
export function loadConstitution(): string | null {
  try {
    const text = fs.readFileSync(CONSTITUTION_FILE, "utf8").trim();
    if (text) return text;
    throw new Error("file is empty");
  } catch (err: any) {
    if (!constitutionWarned) {
      constitutionWarned = true;
      console.error(
        `[terrible-harness] Constitution not loaded (${CONSTITUTION_FILE}): ${err.message}`
      );
    }
    return null;
  }
}

/**
 * Default: the local .system.txt wins, the global file is the fallback.
 * preferGlobal (set by "/system global"): the global file wins instead.
 * Returns only the user's own instructions (no constitution/harness rules).
 */
export function resolveUserPrompt(local: string | null, preferGlobal = false): string | null {
  const global = loadGlobalSystemPrompt();
  return preferGlobal ? (global ?? local) : (local ?? global);
}

/**
 * The full system prompt: constitution + harness rules + user instructions.
 * Use this everywhere a prompt is sent to a model (REPL and one-shot).
 */
export function resolveSystemPrompt(local: string | null, preferGlobal = false): string {
  return composeSystemPrompt(loadConstitution(), resolveUserPrompt(local, preferGlobal));
}
