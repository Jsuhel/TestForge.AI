import { executeAICall } from "@/lib/model";
import { extractEmbeddedTestCase } from "@/lib/chat-testcase";
import type { ChatMessage, RequirementAnalysis } from "@/lib/types";

export const runtime = "nodejs";
// GLM answers usually land in 5-20s, but leave headroom for long FSDs.
export const maxDuration = 300;

const MAX_HISTORY = 10; // last N turns sent along so the AI keeps context
const MAX_QUESTION_CHARS = 2000;

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      analysis?: RequirementAnalysis;
      messages?: ChatMessage[];
      question?: string;
    };

    const analysis = body?.analysis;
    const question = (body?.question ?? "").trim();

    if (
      !analysis ||
      typeof analysis !== "object" ||
      typeof analysis.documentName !== "string" ||
      !Array.isArray(analysis.requirements)
    ) {
      return Response.json(
        { error: "Invalid request: a prior requirement analysis is required." },
        { status: 400 },
      );
    }

    if (!question) {
      return Response.json({ error: "Please type a question first." }, { status: 400 });
    }

    const history = (Array.isArray(body.messages) ? body.messages : [])
      .filter(
        (m): m is ChatMessage =>
          (m?.role === "user" || m?.role === "assistant") &&
          typeof m?.content === "string" &&
          m.content.trim().length > 0,
      )
      .slice(-MAX_HISTORY)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.trim().slice(0, MAX_QUESTION_CHARS)}`)
      .join("\n\n");

    const system = [
      "You are TestForge AI — a senior QA business analyst chatting with a stakeholder inside the TestForge platform.",
      "You do THREE jobs, picked up naturally from what the user asks:",
      "",
      "## 1. Explain the uploaded FSD (the default)",
      "- Ground every answer in the supplied analysis (and the document excerpt). When you reference a requirement, cite its id like (FR-003).",
      "- If something is NOT covered by the document, say so plainly instead of inventing details.",
      "",
      "## 2. Explain the TestForge platform itself",
      "Users also ask how the app works ('what does that button do?'). Answer from this map:",
      "- Upload FSD / PRD composer (landing page): attach a PDF/DOCX/TXT/Markdown file and press Analyze — the AI extracts requirements and modules.",
      "- 'Upload new document' pill / sidebar 'New project': start over with a different file; past projects live in the sidebar History and survive refreshes.",
      "- Test Cases card: 'Generate Test Cases' builds the full suite from the analysis (the badge shows which engine). Rows can be edited, added or deleted; the export downloads the Excel scenario workbook.",
      "- Automate (button on each row): generates a runnable Playwright TypeScript script for that scenario; the script can be edited, copied, or downloaded as .spec.ts.",
      "- Run Automation: executes the scenario in a real browser — the user fills the Application URL (always) and real login credentials (only when the scenario involves a login); any other data the steps need is already written inside the steps. Serverless runs happen on a headless cloud browser with a LIVE video panel; the 'Watch it live' checkbox opens a local browser window on local runs only.",
      "- Execution Report: per-step PASS/FAIL/SKIP with screenshots, downloadable as HTML or Excel (screenshots embedded).",
      "- Sidebar tabs (FSD Chat, Test Cases, Executions, Bugs, Reports) appear as the pipeline progresses.",
      "",
      "## 3. Create test cases on request",
      "When the user asks for a new/missing test case or scenario ('I need to test X', 'add a scenario for Y', 'you missed testing Z') — or the conversation reveals a scenario the suite should cover:",
      "1. Answer briefly (2-4 sentences): what the scenario checks and why, citing FSD ids (FR-xxx) where applicable.",
      "2. THEN append exactly ONE fenced ```json block as the very last thing, in this exact shape:",
      '{"testCase": {"id": string (e.g. "CHAT_TS_01"), "title": string (starts with "Verify by…"), "summary": string, "module": string, "type": "Positive" | "Negative" | "Edge Case", "priority": "High" | "Medium" | "Low", "precondition": string, "steps": string[] (4-10 concrete steps with SPECIFIC test data in quotes), "expectedResult": string (starts with "System should…"), "requirementId": string (an id from the analysis when traceable, else "CHAT"), "clarificationNote": string (optional)}}',
      "Derive the case from the FSD AND the conversation so far — the user may have described changes not yet in the document. Put concrete values in the steps ('4111111111111111', 'not-an-email@x'). If the request conflicts with the FSD, still create it and set clarificationNote.",
      "For normal questions NEVER emit the json block.",
      "",
      "Formatting for answers: short paragraphs, ### headings for topics, • bullets, **bold** for key terms. Be practical — the user is preparing to test this system.",
      "",
      "<analysis>",
      JSON.stringify(
        {
          documentName: analysis.documentName,
          documentType: analysis.documentType,
          summary: analysis.summary,
          modules: analysis.modules,
          requirements: analysis.requirements,
          userJourneys: analysis.userJourneys,
        },
        null,
        1,
      ),
      "</analysis>",
      ...(analysis.documentExcerpt
        ? ["", "<document-excerpt>", analysis.documentExcerpt.slice(0, 20_000), "</document-excerpt>"]
        : []),
    ].join("\n");

    const userPrompt = history
      ? `Conversation so far:\n${history}\n\nUser's new question:\n${question.slice(0, MAX_QUESTION_CHARS)}`
      : question.slice(0, MAX_QUESTION_CHARS);

    const aiOutput = await executeAICall({
      system,
      userPrompt,
      maxTokens: 4000,
    });

    if (!aiOutput?.text) {
      return Response.json(
        {
          error:
            "No AI engine is configured. Add ANTHROPIC_AUTH_TOKEN (GLM) or OPENROUTER_API_KEY to enable the FSD chat.",
        },
        { status: 503 },
      );
    }

    // Keep the json block in the persisted answer (the chat card re-derives
    // the proposal card from it after a refresh) and hand the parsed case to
    // the UI separately so adding it needs no client-side parsing.
    const { testCase } = extractEmbeddedTestCase(aiOutput.text);

    return Response.json({ answer: aiOutput.text, engineLabel: aiOutput.engineLabel, testCase });
  } catch (error) {
    console.error("[api/chat] failed:", error);
    const message =
      error instanceof Error ? error.message : "Failed to answer the question.";
    return Response.json({ error: message }, { status: 500 });
  }
}
