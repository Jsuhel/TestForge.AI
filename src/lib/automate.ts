import type { TestCase } from "./types";
import { claudeCredentialsPresent } from "./analyze";
import { executeAICall } from "./model";

// ---------------------------------------------------------------------------
// Prerequisite detection — figures out what a test case needs before automation
// ---------------------------------------------------------------------------

export interface PrerequisiteField {
  key: string;
  label: string;
  placeholder: string;
  type: "text" | "password" | "url";
  reason: string;
  defaultValue: string;
}

const FIELD_LABELS: Record<string, Omit<PrerequisiteField, "key">> = {
  url: {
    label: "Application URL",
    placeholder: "https://your-app.example.com",
    type: "url",
    reason: "Every automated run starts by opening your application — enter the real URL.",
    // Empty by design: the Run button stays disabled until a real URL is entered,
    // so no run can ever target a dead placeholder domain.
    defaultValue: "",
  },
  username: {
    label: "Login email / username",
    placeholder: "demo.user@testforge.ai",
    type: "text",
    reason: "This test case involves a logged-in user.",
    defaultValue: "demo.user@testforge.ai",
  },
  password: {
    label: "Login password",
    placeholder: "••••••••",
    type: "password",
    reason: "Credentials for the login step of this test case.",
    defaultValue: "",
  },
  amount: {
    label: "Sample amount / value",
    placeholder: "5000",
    type: "text",
    reason: "The flow submits a value the script needs to enter.",
    defaultValue: "5000",
  },
  fullName: {
    label: "Applicant / user full name",
    placeholder: "Test User",
    type: "text",
    reason: "The flow enters a person's name into a name field.",
    defaultValue: "Test User",
  },
  phone: {
    label: "Mobile / phone number",
    placeholder: "+15550123456",
    type: "text",
    reason: "The flow enters a contact number.",
    defaultValue: "+15550123456",
  },
  testEmail: {
    label: "Invalid email (for negative testing)",
    placeholder: "not-an-email",
    type: "text",
    reason: "The script enters a deliberately invalid email to verify rejection.",
    defaultValue: "not-an-email@@invalid",
  },
  fileName: {
    label: "Path to a sample file",
    placeholder: "C:/samples/document.pdf",
    type: "text",
    reason: "The flow uploads a document from your machine.",
    defaultValue: "./sample.pdf",
  },
};

/** Auto-detect what inputs a test case needs to run automated.
 *
 *  Scenarios written in the "Verify by…" style are long and descriptive, so a
 *  bare keyword anywhere in the title produces false positives (every sentence
 *  of a loan FSD mentions "loan"). Matching is therefore split:
 *  - STEPS carry the real actions — matched with specific field wording.
 *  - TITLE/PRECONDITION/EXPECTED only trigger login intent, which a sentence
 *    like "logging in via existing retail login" genuinely implies.
 */
export function detectPrerequisites(tc: TestCase): PrerequisiteField[] {
  const stepsText = tc.steps.join(" ").toLowerCase();
  const contextText = [tc.title, tc.precondition, tc.expectedResult].join(" ").toLowerCase();
  const allText = `${contextText} ${stepsText}`;

  const keys: string[] = ["url"];

  // Credentials — only when a login is actually part of the flow.
  if (/log ?in|sign ?in|login|authenticat|credentials|user account|register/.test(allText)) {
    keys.push("username", "password");
  } else if (/\bemail\b|username/.test(stepsText)) {
    // An email field without login intent (e.g. a contact form) still needs a value.
    keys.push("username");
  }

  if (/\b(full ?name|first name|last name|applicant name|name field)\b/.test(stepsText)) {
    keys.push("fullName");
  }
  if (/\b(phone|mobile|contact number|telephone)\b/.test(stepsText)) {
    keys.push("phone");
  }
  if (/invalid email|invalid .*format|not an email/.test(allText) && tc.type === "Negative") {
    keys.push("testEmail");
  }
  // Amount — the word "amount" (or a sibling) as a fillable value, not every
  // mention of the business domain ("loan application" alone asks for nothing).
  if (/\b(amount|price|quantity|deposit|payment|income)\b/.test(stepsText) || /loan amount|sanctioned amount|eligible amount/.test(allText)) {
    keys.push("amount");
  }
  if (/upload|attach|browse.*file|choose file/.test(stepsText)) {
    keys.push("fileName");
  }

  const unique = [...new Set(keys)];
  return unique.map((key) => ({ key, ...FIELD_LABELS[key] }));
}

/** Inputs only the USER can genuinely know: where the app lives and real
 *  login credentials. Everything else a run needs (amounts, names, search
 *  terms, file numbers…) is already written INTO the test case steps by the
 *  generator — the runner reads it from there, so the run form stays minimal
 *  and every field on it is self-explanatory. */
export function detectUserInputs(tc: TestCase): PrerequisiteField[] {
  const stepsText = tc.steps.join(" ").toLowerCase();
  const contextText = [tc.title, tc.precondition, tc.expectedResult].join(" ").toLowerCase();

  const keys = ["url"];
  if (/log ?in|sign ?in|login|authenticat|credentials|user account|register/.test(`${contextText} ${stepsText}`)) {
    keys.push("username", "password");
  } else if (/\bemail\b|username/.test(stepsText)) {
    keys.push("username");
  }
  return [...new Set(keys)].map((key) => ({ key, ...FIELD_LABELS[key] }));
}

// ---------------------------------------------------------------------------
// Built-in Playwright script synthesizer (no API key required)
// ---------------------------------------------------------------------------

function safe(value: string | undefined, fallback: string): string {
  return JSON.stringify((value && value.trim()) || fallback);
}

function sanitizeComment(text: string): string {
  return text.replace(/\*\//g, "*\u200B/").replace(/\n+/g, " ").trim();
}

/** Map one manual step to Playwright code. Best-effort heuristics.
 *  The application is opened before Step 1 (see builtinPlaywrightScript), so
 *  navigation steps map to their comment only — the goto already happened. */
function stepToCode(step: string, index: number): string[] {
  const s = step.toLowerCase();
  const lines: string[] = [];
  const comment = `// Step ${index + 1} — ${sanitizeComment(step)}`;

  if (/navigate|access the application|open the app|go to/.test(s)) {
    lines.push(comment, "// (the application is already open — see the goto above)");
    return lines;
  }

  if (/upload|attach/.test(s)) {
    lines.push(comment, "await page.setInputFiles(\"input[type=file]\", fileName);");
    return lines;
  }

  if (/enter|fill|provide|input|type/.test(s)) {
    lines.push(comment);
    if (/invalid email|email format|not an email/.test(s)) {
      lines.push("await page.getByLabel(/email/i).first().fill(testEmail);");
    } else if (/password/.test(s)) {
      lines.push("await page.getByLabel(/password/i).first().fill(password);");
    } else if (/email|username/.test(s)) {
      lines.push("await page.getByLabel(/email|username/i).first().fill(username);");
    } else if (/amount|value|price|quantity|loan/.test(s)) {
      lines.push("await page.getByLabel(/amount|value|price|quantity/i).first().fill(amount);");
    } else {
      lines.push(
        "// TODO: point this selector at the field used in your app",
        "await page.locator(\"input:visible, textarea:visible\").first().fill(amount);",
      );
    }
    return lines;
  }

  if (/submit|click|press|tap|confirm/.test(s)) {
    lines.push(
      comment,
      "await page.getByRole(\"button\", { name: /submit|continue|next|confirm|save/i }).first().click();",
    );
    return lines;
  }

  if (/observe|verify|note|repeat/.test(s)) {
    // "load", not "networkidle" — analytics/polling keep real apps permanently
    // un-idle, so a networkidle wait just burns its full timeout.
    lines.push(comment, "await page.waitForLoadState(\"load\");");
    return lines;
  }

  // Unrecognized step — keep it visible in the script as a clear action comment.
  lines.push(comment, "// (map this action to your application's selectors)");
  return lines;
}

/** Map the expected result to a Playwright assertion. Best-effort. */
function expectedToAssertion(tc: TestCase): string[] {
  const e = tc.expectedResult.toLowerCase();
  if (/reject|invalid|error|fail|decline/.test(e)) {
    return [
      `// Expected — ${sanitizeComment(tc.expectedResult)}`,
      "await expect(page.locator(\"[role=alert], .error, .error-message\").first()).toBeVisible();",
    ];
  }
  if (/display|show|visible|appear/.test(e)) {
    return [
      `// Expected — ${sanitizeComment(tc.expectedResult)}`,
      "await expect(page.locator(\"main, [data-testid=content]\").first()).toBeVisible();",
      "// TODO: tighten this assertion to the exact message your app shows",
    ];
  }
  if (/approve|success|complete|accept/.test(e)) {
    return [
      `// Expected — ${sanitizeComment(tc.expectedResult)}`,
      "await expect(page.getByText(/success|approved|completed/i).first()).toBeVisible({ timeout: 15000 });",
    ];
  }
  return [
    `// Expected — ${sanitizeComment(tc.expectedResult)}`,
    "// TODO: assert the exact outcome your application produces",
    "await expect(page.locator(\"body\")).toBeVisible();",
  ];
}

function paramsBlock(keys: string[], params: Record<string, string>): string[] {
  const envNames: Record<string, string> = {
    url: "APP_URL",
    username: "APP_USERNAME",
    password: "APP_PASSWORD",
    fullName: "APP_FULL_NAME",
    phone: "APP_PHONE",
    amount: "APP_AMOUNT",
    testEmail: "APP_INVALID_EMAIL",
    fileName: "APP_SAMPLE_FILE",
  };
  // The form's url field is empty by default (so runs can't target a placeholder
  // domain) — generated scripts still get a concrete placeholder constant.
  const scriptFallbacks: Record<string, string> = { url: "https://app.example.com" };
  return keys.map((key) => {
    const fallback = safe(params[key], scriptFallbacks[key] ?? FIELD_LABELS[key].defaultValue);
    return `const ${key} = process.env.${envNames[key]} ?? ${fallback};`;
  });
}

/** Every data constant the step-mapping code may reference — declared
 *  unconditionally so a step that fills an amount never references a
 *  variable the prerequisites block happened to omit. */
const ALL_DATA_KEYS = ["url", "username", "password", "fullName", "phone", "amount", "testEmail", "fileName"];

export function builtinPlaywrightScript(
  tc: TestCase,
  params: Record<string, string>,
): string {
  const keys = ALL_DATA_KEYS;
  const detected = detectPrerequisites(tc).map((f) => f.key);
  const hasLogin = detected.includes("username") && detected.includes("password");

  const stepCode = tc.steps.flatMap((step, i) => stepToCode(step, i));

  // The script must open the application itself — manual steps are written in
  // business language and rarely contain a literal "navigate", so gating the
  // goto on such a step produced specs that ran (and failed) against a blank
  // page. Same for the sign-in: do it right after the goto, not only when a
  // step mentions it.
  const openApp: string[] = [
    "await page.goto(url, { waitUntil: \"domcontentloaded\" });",
    "await page.waitForLoadState(\"load\");",
  ];
  if (hasLogin) {
    openApp.push(
      "",
      "// Sign in",
      "await page.getByLabel(/email|username/i).first().fill(username);",
      "await page.getByLabel(/password/i).first().fill(password);",
      "await page.getByRole(\"button\", { name: /log ?in|sign ?in|submit/i }).first().click();",
      "await page.waitForLoadState(\"load\");",
    );
  }

  const lines: string[] = [
    "import { test, expect } from \"@playwright/test\";",
    "",
    "/**",
    " * ─────────────────────────────────────────────────────────────",
    " *  TestForge AI — Automated Playwright Script",
    " *",
    ` *  Test Case  : ${sanitizeComment(tc.id)} — ${sanitizeComment(tc.title)}`,
    ` *  Module     : ${sanitizeComment(tc.module)}`,
    ` *  Priority   : ${tc.priority} • Type: ${tc.type}`,
    ` *  Covers     : ${sanitizeComment(tc.requirementId)}`,
    " *",
    " *  Run it:    npx playwright test --grep " + tc.id,
    " * ─────────────────────────────────────────────────────────────",
    " */",
    "",
    `test("${tc.id}: ${sanitizeComment(tc.title).replace(/"/g, "'")}", async ({ page }) => {`,
    "  test.setTimeout(60_000);",
    "",
    "  // ── Prerequisites (override via environment variables) ──",
    ...paramsBlock(keys, params).map((l) => `  ${l}`),
    "",
    "  // ── Open the application (every run starts here) ──",
    ...openApp.map((l) => `  ${l}`),
    "",
    ...stepCode.map((l) => (l ? `  ${l}` : "")),
    "",
    ...expectedToAssertion(tc).map((l) => `  ${l}`),
    "});",
    "",
  ];

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// AI Playwright script generation (Primary GLM -> Backup OpenRouter)
// ---------------------------------------------------------------------------

export async function claudePlaywrightScript(
  tc: TestCase,
  params: Record<string, string>,
): Promise<{ script: string; engineLabel: string } | null> {
  const system = [
    "You are a senior test automation engineer.",
    "Write a complete, runnable Playwright (TypeScript, @playwright/test) spec for the supplied manual test case.",
    "Respond with ONLY the TypeScript code — no markdown fences, no commentary.",
    "Requirements for the code:",
    "- One `test(...)` case, async ({ page }) =>, with a header comment block naming the test case id, title, module, priority and covered requirement.",
    "- Define every prerequisite as a `const` at the top with a process.env fallback (APP_URL, APP_USERNAME, ...) using the values the user supplied.",
    "- Include the login flow if credentials are among the prerequisites.",
    "- Translate each manual step into real Playwright commands with resilient selectors (getByLabel / getByRole / getByTestId over CSS).",
    "- End with an `await expect(...)` assertion that verifies the expected result.",
    "Accuracy rules — the script must run against a real app without edits:",
    "- The FIRST command of the test body MUST be `await page.goto(url)` using the APP_URL constant — even when no manual step explicitly mentions opening or navigating to the application. Never hard-code a different origin.",
    "- When credentials are among the prerequisites, perform the login right after the goto — do not wait for a step that mentions it.",
    "- Map EVERY manual step, in order, to a numbered comment `// Step N: <short step summary>` followed by its commands — no step skipped, none invented.",
    "- Prefer role-based and label-based locators (getByRole, getByLabel, getByPlaceholder, getByTestId); use resilient CSS only as a last resort. Never use brittle selectors like nth-child chains or generated class hashes.",
    "- Use the supplied prerequisite values VERBATIM in fill()/selectOption() calls — concrete data, never placeholders like \"test\" or \"value\".",
    "- Honesty over hallucination: when a step references UI that cannot be inferred from the test case, write the closest resilient locator WITH a `// TODO: adjust to your app` comment — never invent screens, fields or flows the test case does not describe.",
    "- Never use page.waitForTimeout(). Wait for concrete things: await expect(locator).toBeVisible(), toHaveURL, toHaveText, or page.waitForLoadState.",
    "- Assert only what the stated expected result claims — nothing stronger, nothing weaker.",
    "- The script must compile with strict TypeScript and pass `npx playwright test` as-is.",
  ].join(" ");

  const aiOutput = await executeAICall({
    system,
    userPrompt: `Automate this test case.\n\n<test-case>\n${JSON.stringify(tc, null, 1)}\n</test-case>\n\n<prerequisites-provided-by-user>\n${JSON.stringify(params, null, 1)}\n</prerequisites>`,
    maxTokens: 8000,
  });

  if (!aiOutput?.text) return null;

  // Strip markdown fences if the model added them anyway.
  const code = aiOutput.text.replace(/^```(?:typescript|ts)?\s*/i, "").replace(/```\s*$/i, "").trim();
  if (!code.includes("test(")) return null;
  // A spec that never opens the application runs against about:blank — every
  // locator fails on a blank page. Reject it so the built-in engine (which
  // always navigates) produces the script instead.
  if (!/page\.goto\s*\(/.test(code)) return null;

  return { script: code, engineLabel: aiOutput.engineLabel };
}

export interface AutomationResult {
  engine: "claude" | "builtin";
  /** Display name for UI badges — reflects the configured model (e.g. "GLM AI" or "OpenRouter AI"). */
  engineLabel: string;
  script: string;
}

export async function generatePlaywrightScript(
  tc: TestCase,
  params: Record<string, string>,
): Promise<AutomationResult> {
  if (claudeCredentialsPresent()) {
    try {
      const result = await claudePlaywrightScript(tc, params);
      if (result && result.script) {
        return { engine: "claude", engineLabel: result.engineLabel, script: result.script };
      }
    } catch (error) {
      console.error("[automate] AI script generation failed, using built-in engine:", error);
    }
  }
  return { engine: "builtin", engineLabel: "Built-in Rule Engine", script: builtinPlaywrightScript(tc, params) };
}
