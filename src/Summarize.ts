/**
 * Summarizer: when the context reaches SUMMARY_THRESHOLD of the model's window,
 * one one-shot call replaces it with a summary. The system prompt is never
 * touched; it is sent separately on every turn.
 */

import fs from "fs";
import path from "path";
import chalk from "chalk";
import { generateText } from "ai";
import { getModel } from "./providers/ai-sdk.js";
import { AskGptConfig, ChatMessage } from "./types.js";

// ---------------------------------------------------------------------------
// Context window + token estimate
// ---------------------------------------------------------------------------

export const SUMMARY_THRESHOLD = 0.75;
const TOOL_OVERHEAD_TOKENS = 1500; // rough cost of the 4 tool definitions
const DEFAULT_CONTEXT_WINDOW = 32768;

// Rough defaults by model name. For the real number, add
//   "contextWindow": 131072
// to ~/.terrible-harness/config.json (read below via config.contextWindow).
const KNOWN_WINDOWS: [string, number][] = [
  ["gpt-oss", 131072],
  ["qwen", 131072],
  ["llama", 131072],
  ["claude", 200000],
  ["gpt-4", 128000],
];

export function getContextWindow(config: AskGptConfig): number {
  const override = (config as any).contextWindow;
  if (typeof override === "number" && override > 0) return override;
  const model = String(config.model).toLowerCase();
  for (const [key, size] of KNOWN_WINDOWS) {
    if (model.includes(key)) return size;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => {
        if (typeof p === "string") return p;
        if (p?.type === "text") return p.text ?? "";
        if (p?.type === "image") return "[image]";
        return JSON.stringify(p);
      })
      .join("\n");
  }
  return JSON.stringify(content ?? "");
}

/** chars / 4, plus the system prompt, tool definitions and the pending message. */
export function estimateTokens(
  messages: ChatMessage[],
  systemPrompt: string | null,
  pendingText = ""
): number {
  let chars = (systemPrompt?.length ?? 0) + pendingText.length;
  for (const m of messages) chars += contentToText(m.content).length + 16;
  return Math.ceil(chars / 4) + TOOL_OVERHEAD_TOKENS;
}

// ---------------------------------------------------------------------------
// The summarizer (one-shot call, no tools, no streaming)
// ---------------------------------------------------------------------------

export const SUMMARIZER_SYSTEM_PROMPT = `You are a conversation summarizer running as a one-shot task. The user message contains a SYSTEM PROMPT block and a CONVERSATION TRANSCRIPT block.

Summarize the transcript so the conversation can continue from your summary alone.

Rules:
- The system prompt is shown for reference only. It stays in place unchanged and is not part of the conversation. Keep it intact: never rewrite it, repeat it, or summarize it.
- Keep: the user's goals, decisions and preferences, important facts (names, paths, commands, code, file contents that matter, errors and their fixes), what has been done, and what is still pending.
- Drop: small talk, repetition, and roleplay or persona flavor. Write plain facts in a neutral voice.
- Do not invent anything that is not in the transcript.
- Output only the summary: short paragraphs or bullet points, under about 800 words.`;

export interface SummarizeOptions {
  config: AskGptConfig;
  context: ChatMessage[]; // mutated in place on success
  systemPrompt: string | null;
  backupPath?: string; // the old context is saved here before it is replaced
  abortSignal?: AbortSignal;
}

/** Returns true if the context was replaced by a summary. */
export async function summarizeContext(opts: SummarizeOptions): Promise<boolean> {
  const { config, context, systemPrompt, abortSignal } = opts;
  const backupPath = opts.backupPath ?? ".context.backup.json";
  if (context.length === 0) return false;

  const transcript = context
    .map((m) => `${String(m.role).toUpperCase()}: ${contentToText(m.content)}`)
    .join("\n\n");

  const prompt =
    `[SYSTEM PROMPT - reference only, keep intact]\n${systemPrompt ?? "(none)"}\n[END SYSTEM PROMPT]\n\n` +
    `[CONVERSATION TRANSCRIPT]\n${transcript}\n[END TRANSCRIPT]\n\nSummarize the transcript now.`;

  // Safety net: keep the full old context on disk.
  fs.writeFileSync(backupPath, JSON.stringify(context, null, 2));

  const result = await generateText({
    model: getModel(config),
    system: SUMMARIZER_SYSTEM_PROMPT,
    prompt,
    maxOutputTokens: 2000,
    abortSignal,
  });

  // Reasoning models may put <think> blocks in the text.
  const summary = result.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (!summary) return false;

  context.length = 0;
  context.push(
    { role: "user", content: `[Summary of the earlier conversation]\n${summary}` } as ChatMessage,
    { role: "assistant", content: "Understood. Continuing from that summary." } as ChatMessage
  );
  return true;
}

export interface MaybeSummarizeOptions {
  config: AskGptConfig;
  context: ChatMessage[];
  systemPrompt: string | null;
  pendingText?: string; // the user message about to be sent
  save: (context: ChatMessage[]) => void; // pass saveContext from context.ts
  force?: boolean; // true for the /summarize command
}

/**
 * Checks the 75% threshold (or force) and summarizes. Never throws: if the
 * summary call fails (rate limit, network), the old context is kept as is.
 */
export async function maybeSummarize(opts: MaybeSummarizeOptions): Promise<boolean> {
  const { config, context, systemPrompt, pendingText = "", save, force = false } = opts;

  const windowSize = getContextWindow(config);
  const tokens = estimateTokens(context, systemPrompt, pendingText);
  const ratio = tokens / windowSize;

  if (!force && ratio < SUMMARY_THRESHOLD) return false;
  if (context.length === 0) {
    if (force) console.error(chalk.yellow("Nothing to summarize yet."));
    return false;
  }

  console.error(
    chalk.dim(
      `[Context ~${tokens} tokens (${Math.round(ratio * 100)}% of ${windowSize}). Summarizing...]`
    )
  );

  try {
    const ok = await summarizeContext({ config, context, systemPrompt });
    if (!ok) {
      console.error(chalk.yellow("[Summary came back empty, keeping the full context]\n"));
      return false;
    }
    save(context);
    const after = estimateTokens(context, systemPrompt, pendingText);
    console.error(chalk.green(`[Context summarized: ~${tokens} -> ~${after} tokens. Old copy: .context.backup.json]\n`));
    return true;
  } catch (err: any) {
    console.error(chalk.yellow(`[Summarizing failed (${err?.message ?? err}), keeping the full context]\n`));
    return false;
  }
}
