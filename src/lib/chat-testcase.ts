import type { TestCase } from "./types";

/**
 * Chat-authored test cases.
 *
 * When the user asks the chatbot for a scenario ("I need to test X", "this
 * case is missing"), the model answers briefly and appends ONE fenced json
 * block {"testCase": {...}} at the end. This module extracts + normalizes
 * that block — shared by the chat API (to return a typed case) and the chat
 * card (to re-derive the proposal card from persisted history after a
 * refresh, so proposals survive in the conversation itself).
 */

const FENCE = /```json\s*([\s\S]*?)```/gi;

export interface EmbeddedTestCase {
  /** The answer text with the json fence removed (what should be rendered). */
  clean: string;
  /** Normalized test case, or null when the message carries none. */
  testCase: TestCase | null;
}

export function extractEmbeddedTestCase(raw: string): EmbeddedTestCase {
  // Find the LAST fenced json block — earlier ones may be illustrative
  // snippets in a normal answer, the proposal is always the final block.
  let last: RegExpExecArray | null = null;
  FENCE.lastIndex = 0;
  for (let m = FENCE.exec(raw); m !== null; m = FENCE.exec(raw)) last = m;

  if (!last) return { clean: raw.trim(), testCase: null };

  let parsed: unknown = null;
  try {
    const obj = JSON.parse(last[1]) as Record<string, unknown>;
    parsed = (obj && typeof obj === "object" && "testCase" in obj && obj.testCase) || obj;
  } catch {
    parsed = null;
  }

  const clean = (raw.slice(0, last.index) + raw.slice(last.index + last[0].length)).trim();

  if (!parsed || typeof parsed !== "object") return { clean, testCase: null };

  const tc = parsed as Record<string, unknown>;
  const steps = Array.isArray(tc.steps)
    ? (tc.steps as unknown[]).map(String).map((s) => s.replace(/^\d+[\s.)-]+\s*/, "").trim()).filter(Boolean)
    : [];

  // A proposal without the essentials is a half-formed answer — drop it so
  // the UI shows the explanation only, and the user can ask again.
  if (!steps.length || typeof tc.title !== "string" || !tc.title.trim() || typeof tc.expectedResult !== "string" || !tc.expectedResult.trim()) {
    return { clean, testCase: null };
  }

  const type = ["Positive", "Negative", "Edge Case"].includes(String(tc.type)) ? (tc.type as TestCase["type"]) : "Positive";
  const priority = ["High", "Medium", "Low"].includes(String(tc.priority)) ? (tc.priority as TestCase["priority"]) : "Medium";

  return {
    clean,
    testCase: {
      id: String(tc.id ?? "").trim() || `CHAT_TS_${Date.now().toString().slice(-6)}`,
      title: tc.title.trim().slice(0, 500),
      summary: String(tc.summary ?? "").trim().slice(0, 100) || tc.title.trim().slice(0, 100),
      module: String(tc.module ?? "").trim() || "Chat",
      type,
      priority,
      precondition: String(tc.precondition ?? "").trim() || "System is online and test data is available.",
      steps: steps.slice(0, 12),
      expectedResult: String(tc.expectedResult).trim(),
      requirementId: String(tc.requirementId ?? "").trim() || "CHAT",
      clarificationNote: String(tc.clarificationNote ?? "").trim() || undefined,
    },
  };
}
