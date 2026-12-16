// Shared domain types for the TestForge analysis & test-generation pipeline.

export type RequirementType =
  | "functional"
  | "validation"
  | "business-rule"
  | "non-functional";

export type Priority = "High" | "Medium" | "Low";

export interface ExtractedRequirement {
  id: string;
  text: string;
  module: string;
  type: RequirementType;
  priority: Priority;
}

export interface UserJourney {
  name: string;
  steps: string[];
}

export interface AnalysisStats {
  pages: number;
  words: number;
  requirementCount: number;
  moduleCount: number;
  journeyCount: number;
}

export interface RequirementAnalysis {
  documentName: string;
  /** Which engine produced this analysis — Claude AI or the built-in rule engine. */
  engine: "claude" | "builtin";
  /** Descriptive engine name (e.g. GLM AI, OpenRouter AI, Built-in Rule Engine). */
  engineLabel?: string;
  documentType: string;
  summary: string;
  modules: string[];
  requirements: ExtractedRequirement[];
  userJourneys: UserJourney[];
  stats: AnalysisStats;
  /** Leading portion of the extracted document text (capped). Downstream
   *  steps — test generation, chat — quote the actual FSD instead of relying
   *  solely on this condensed analysis. */
  documentExcerpt?: string;
}

/** One turn in the FSD chat — shared by the UI card and the chat API. */
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export type TestType = "Positive" | "Negative" | "Edge Case";

export interface TestCase {
  id: string;
  /** Full scenario statement, written in the "Verify by…" style. */
  title: string;
  /** Short, meaningful title for the Test Summary column. */
  summary?: string;
  module: string;
  type: TestType;
  priority: Priority;
  precondition: string;
  steps: string[];
  /** Expected outcome, written in the "System should…" style. */
  expectedResult: string;
  requirementId: string;
  /** Flagged FSD ambiguity/conflict for business confirmation (Reviewer Remarks). */
  clarificationNote?: string;
}
