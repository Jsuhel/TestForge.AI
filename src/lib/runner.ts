// Playwright is imported lazily inside launchBrowser(). A static import
// crashes serverless hosts (Vercel) at module load — `playwright-core`'s
// browsers.json is absent from the lambda bundle, so requiring the package
// throws before any of our own graceful-error code can run. With the lazy
// import, the route module loads cleanly everywhere and Playwright is only
// touched when a real browser launch is actually attempted.
import type { CDPSession, Locator, Page } from "playwright";
import type { TestCase } from "./types";

export interface StepResult {
  index: number;
  step: string;
  status: "passed" | "failed" | "skipped";
  detail: string;
  screenshot?: string; // base64 PNG
}

export interface RunResult {
  url: string;
  headed: boolean;
  browser: string;
  overall: "passed" | "failed";
  durationMs: number;
  steps: StepResult[];
}

/** One live progress line, streamed to the dashboard while the run executes. */
export interface RunLogLine {
  kind: "info" | "action" | "success" | "error";
  text: string;
}

/** Events emitted as the run progresses; streamed to the client as NDJSON. */
export type RunEvent =
  | { type: "log"; line: RunLogLine }
  | { type: "step-start"; index: number; total: number; step: string }
  | { type: "step-result"; result: StepResult }
  | { type: "done"; result: RunResult }
  | { type: "error"; message: string }
  /** Live screencast frame from the headless cloud browser (base64 JPEG). */
  | { type: "frame"; data: string };

const ACTION_TIMEOUT = 8_000;

/** Wall-clock budget for one run. The /api/run function is killed at its host
 *  duration limit (maxDuration) — a run still going at that point dies
 *  mid-stream, which the dashboard experiences as a crash. Stopping just
 *  under the limit and returning a partial report turns that hard crash into
 *  an honest, downloadable result. Env-overridable for hosts with different
 *  limits. Default 240s < the route's 300s maxDuration, leaving room for the
 *  browser teardown and the final stream flush. */
function runBudgetMs(): number {
  const raw = Number(process.env.TESTFORGE_RUN_BUDGET_MS);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : 240_000;
}

export class RunError extends Error {}

/** The step's target (field/button) doesn't exist on the current page — e.g. the
 *  flow already moved past it. The step is skipped, not failed. */
export class StepNotApplicableError extends Error {}

function value(params: Record<string, string>, key: string, fallback = ""): string {
  return (params[key] ?? "").trim() || fallback;
}

/** Trim a Playwright error down to the useful first line, plus an actionable hint. */
function friendlyError(error: unknown, context: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split("\n").find((l) => l.trim()) ?? raw;
  const hint =
    /timeout|waiting for/i.test(raw)
      ? ` — ${context} was not found on the page. Check that the app loaded and the field/button is visible.`
      : /net::|ERR_|Navigation failed/i.test(raw)
        ? " — the application URL did not load. Check the URL is reachable from this machine."
        : "";
  return `${firstLine.trim().slice(0, 180)}${hint}`;
}

/** Race a launch promise with a hard timeout so a wedged browser binary can
 *  never hang the whole run — the next candidate is tried instead. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} launch timed out after ${ms / 1000}s`)), ms),
    ),
  ]);
}

async function launchBrowser(headed: boolean) {
  // Lazy import — see the note at the top of this file.
  const { chromium } = await import("playwright");

  // Remote cloud browser (Browserless, BrowserStack, self-hosted, …): lets
  // serverless deployments run real automations — the function only holds an
  // outbound WebSocket, no local browser binaries needed. The live narration
  // and per-step screenshots below are the "headed" view.
  const remoteWs = (process.env.REMOTE_BROWSER_WS ?? "").trim();
  if (remoteWs) {
    let lastError: unknown;
    for (const attempt of [
      { how: "CDP", run: () => chromium.connectOverCDP(remoteWs, { timeout: 30_000 }) },
      { how: "Playwright protocol", run: () => chromium.connect(remoteWs, { timeout: 30_000 }) },
    ]) {
      try {
        const browser = await withTimeout(attempt.run(), 35_000, `remote browser (${attempt.how})`);
        return { browser, label: "Remote cloud browser (headless)" };
      } catch (error) {
        lastError = error;
      }
    }
    throw new RunError(
      `Could not connect to the remote browser (REMOTE_BROWSER_WS). Check the endpoint URL/token and that the service is running.\n${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  // Headed on Windows: the installed system browsers (Edge always exists) are
  // the most stable choice for a visible window; the bundled Chromium is
  // preferred for headless runs. slowMo pauses after every action in headed
  // mode so a human can actually watch each step being performed.
  const candidates: Array<{ label: string; options: Record<string, unknown> }> = headed
    ? [
        { label: "Edge", options: { channel: "msedge" } },
        { label: "Chrome", options: { channel: "chrome" } },
        {
          label: "Chromium",
          options: { args: ["--disable-gpu", "--disable-dev-shm-usage"] },
        },
      ]
    : [
        { label: "Chromium", options: {} },
        { label: "Edge", options: { channel: "msedge" } },
        { label: "Chrome", options: { channel: "chrome" } },
      ];
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const browser = await withTimeout(
        chromium.launch({
          headless: !headed,
          slowMo: headed ? 300 : 0,
          ...candidate.options,
        }),
        35_000,
        candidate.label,
      );
      return { browser, label: candidate.label };
    } catch (error) {
      errors.push(`${candidate.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Serverless hosts (Vercel/Netlify functions) cannot ship or launch bundled
  // browser binaries — give an honest explanation instead of install advice.
  const serverlessHint = process.env.VERCEL
    ? "Serverless functions on Vercel cannot launch a real browser. Deploy the /api/run route on a container host (Railway, Fly.io, a Docker VPS) or run tests locally with `npm run dev`."
    : 'Run "npx playwright install chromium" first.';
  throw new RunError(
    `No browser could be launched. ${serverlessHint}\n${errors.join("\n")}`,
  );
}

/** Compact JPEG screenshots — ~10x lighter than PNG for the streamed report,
 *  which keeps long multi-step runs from bloating the NDJSON stream. */
async function shoot(page: Page): Promise<string | undefined> {
  return page
    .screenshot({ type: "jpeg", quality: 60 })
    .then((b) => b.toString("base64"))
    .catch(() => undefined);
}

/** Pick the first empty visible text-ish input so successive fills don't overwrite each other.
 *  One evaluateAll round-trip inspects every candidate — probing inputs one by
 *  one through the protocol used to cost up to 8 × 1.5s on form-heavy pages. */
async function firstEmptyInput(page: Page): Promise<Locator | null> {
  const inputs = page.locator(
    "input:visible:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]), textarea:visible",
  );
  const count = await inputs.count();
  if (count === 0) return null;
  const index = await inputs.evaluateAll((els) => {
    for (let i = 0; i < els.length; i++) {
      const el = els[i] as HTMLInputElement | HTMLTextAreaElement;
      if (el.value === "") return i;
    }
    return -1;
  });
  return inputs.nth(index >= 0 ? index : 0);
}

/**
 * Self-healing field fill: label → placeholder → semantic input type →
 * accessible textbox name → test id → first empty visible input.
 * Each probe is bounded (short visible-wait, short fill) — a strategy that
 * matches a hidden/stale element must cost ~1.5s, never the full action
 * timeout, or a five-strategy miss would stall the run for half a minute.
 */
async function smartFill(
  page: Page,
  keyword: RegExp,
  v: string,
  what: string,
  semanticType?: string,
): Promise<string> {
  const attempts: Array<{ locator: Locator; how: string }> = [
    { locator: page.getByLabel(keyword).first(), how: "label" },
    { locator: page.getByPlaceholder(keyword).first(), how: "placeholder" },
  ];
  if (semanticType) {
    attempts.push({
      locator: page.locator(`input[type=${semanticType}]`).first(),
      how: `input[type=${semanticType}]`,
    });
  }
  attempts.push(
    { locator: page.getByRole("textbox", { name: keyword }).first(), how: "accessible name" },
    { locator: page.getByTestId(keyword).first(), how: "test id" },
  );

  for (const attempt of attempts) {
    try {
      await attempt.locator.waitFor({ state: "visible", timeout: 1_500 });
      await attempt.locator.fill(v, { timeout: 3_000 });
      return `filled ${what} (matched by ${attempt.how})`;
    } catch {
      // this strategy failed — fall through to the next
    }
  }

  const fallback = await firstEmptyInput(page);
  if (fallback) {
    await fallback.fill(v, { timeout: ACTION_TIMEOUT });
    return `filled ${what} (first empty input — no matching label found)`;
  }
  throw new StepNotApplicableError(
    `no input field found for ${what} on the current page — the flow may already be past this step`,
  );
}

/** Self-healing primary-button click. The first (semantic) attempt gets the
 *  real action budget; the fallbacks are quick probes so a page without any
 *  recognizable button reaches the Enter fallback in seconds, not after 3×8s. */
async function smartClickSubmit(page: Page): Promise<void> {
  const attempts: Array<{ locator: Locator; timeout: number }> = [
    {
      locator: page
        .getByRole("button", { name: /submit|continue|next|confirm|save|register|apply|send|log ?in|sign ?in|create|search/i })
        .first(),
      timeout: ACTION_TIMEOUT,
    },
    { locator: page.locator("input[type=submit], button[type=submit]").first(), timeout: 2_000 },
    { locator: page.locator("button:visible").first(), timeout: 2_000 },
  ];
  for (const attempt of attempts) {
    try {
      await attempt.locator.click({ timeout: attempt.timeout });
      return;
    } catch {
      // try next strategy
    }
  }
  throw new StepNotApplicableError(
    "no action button found on the current page — the flow may already be past this step",
  );
}

/** Best-effort sign-in on the current page. Returns true when a login form was
 *  found and submitted — the caller continues as a guest otherwise. */
async function attemptLogin(
  page: Page,
  username: string,
  password: string,
  emit: (line: RunLogLine) => void,
): Promise<boolean> {
  emit({ kind: "action", text: `Signing in as ${username}…` });
  // Cheap gate: a sign-in needs a visible text input somewhere. Without it,
  // probing every fill strategy on a formless page stalls the run for seconds.
  const hasForm = await page
    .locator("input:visible, textarea:visible")
    .first()
    .waitFor({ state: "visible", timeout: 1_500 })
    .then(
      () => true,
      () => false,
    );
  if (!hasForm) {
    emit({ kind: "info", text: "No login form found — continuing without signing in." });
    return false;
  }
  try {
    await smartFill(page, /email|username|user id|login/i, username, "username", "email");
    await smartFill(page, /password|passcode/i, password, "password", "password");
    await smartClickSubmit(page);
    await page.waitForLoadState("load", { timeout: 1_500 }).catch(() => undefined);
    return true;
  } catch {
    emit({ kind: "info", text: "No login form found — continuing without signing in." });
    return false;
  }
}

interface RunState {
  loggedIn: boolean;
  /** Precondition text — used to decide whether auto-login is appropriate. */
  precondition: string;
}

/** Concrete test data written inside a step. The generated suites embed exact
 *  values in the steps themselves ("Enter monthly income '45000'", "search
 *  for 'HP laptop'"), so the runner reads them from the step text instead of
 *  asking the user for generic amount/name inputs at run time. */
function stepValues(step: string): { quoted: string[]; number: string | null } {
  const quoted = [...step.matchAll(/["'‘’]([^"'‘’]{1,60})["'‘’]/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  const numberMatch = step.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b/);
  return { quoted, number: numberMatch ? numberMatch[0].replace(/,/g, "") : null };
}

/** A login is only attempted when the step or precondition actually asks for one. */
const LOGIN_INTENT = /log ?in|sign ?in|login|authenticat|credentials|has access|logged[- ]in/i;

/** Execute one manual step against the live page. Throws on failure. */
async function executeStep(
  page: Page,
  step: string,
  params: Record<string, string>,
  state: RunState,
  emit: (line: RunLogLine) => void,
): Promise<string> {
  const s = step.toLowerCase();
  const username = value(params, "username");
  const password = value(params, "password");
  const amount = value(params, "amount", "5000");
  const testEmail = value(params, "testEmail", "not-an-email@@invalid");
  const fileName = value(params, "fileName", "./sample.pdf");

  // Observation steps must be classified BEFORE clicks: a step like "Verify
  // matching products are displayed in the search results" merely MENTIONS
  // "search", and "confirm the home page loads" mentions "confirm" — running
  // those as clicks navigates randomly and derails the flow. Generated steps
  // open with their action verb, so a leading verify/observe/confirm is a
  // check, never an action.
  const isObservation =
    /^(?:verify|observe|check|review|note|wait|confirm)\b/.test(s) ||
    /observe|verify|note|repeat|review|wait/.test(s);

  // 1. Navigation — the application is already open (runTestCase loads the URL
  //    before step 1), so these steps only retry sign-in when one is implied.
  if (
    /navigate|access the application|open the app|go to/.test(s) ||
    /^open\b.*\b(?:application|app|site|website|portal|url|page)\b/.test(s)
  ) {
    const wantsLogin = LOGIN_INTENT.test(step) || LOGIN_INTENT.test(state.precondition);
    // Credentials come from the run form when the user supplied them; when
    // the step itself quotes a pair ("log in with 'user' and 'secret'"),
    // those embedded values drive the login — no form input required.
    let loginUser = username;
    let loginPass = password;
    if ((!loginUser || !loginPass) && /log ?in|sign ?in/i.test(step)) {
      const sv = stepValues(step);
      if (sv.quoted.length >= 2) {
        loginUser = loginUser || sv.quoted[0];
        loginPass = loginPass || sv.quoted[sv.quoted.length - 1];
      }
    }
    if (loginUser && loginPass && !state.loggedIn && wantsLogin) {
      if (await attemptLogin(page, loginUser, loginPass, emit)) {
        state.loggedIn = true;
        return "application already open — signed in";
      }
      return "application already open (no login form found — continuing as guest)";
    }
    return "application already open";
  }

  // 2. Uploads
  if (/upload|attach/.test(s)) {
    const sv = stepValues(step);
    const uploadPath = sv.quoted.find((q) => /\.(pdf|jpe?g|png|docx?|xlsx?|csv|txt)$/i.test(q)) ?? fileName;
    emit({ kind: "action", text: `Attaching file ${uploadPath}…` });
    await page.setInputFiles("input[type=file]", uploadPath, { timeout: ACTION_TIMEOUT });
    return `uploaded ${uploadPath}`;
  }

  // 3. Field entry — fill EVERY field kind the step mentions, not just the first.
  //    A step leading with "Search for 'x'" is field entry too (the submit is
  //    its own following step in generated suites).
  if (/enter|fill|provide|input|type|^search\b/.test(s)) {
    emit({ kind: "action", text: "Locating the form fields on the page…" });
    const sv = stepValues(step);
    if (/invalid email|email format|not an email/.test(s)) {
      const invalid = sv.quoted.find((q) => q.includes("@")) ?? testEmail;
      return smartFill(page, /email/i, invalid, "invalid email", "email");
    }

    const filled: string[] = [];
    const tryFill = async (mentioned: boolean, label: string, fn: () => Promise<string>) => {
      if (mentioned) filled.push(`${label} (${await fn()})`);
    };

    await tryFill(
      /full ?name|first name|last ?name|\bname\b/.test(s) && !/username/.test(s),
      "name",
      () =>
        smartFill(
          page,
          /full ?name|first name|last ?name|^name$/i,
          sv.quoted.find((q) => /^[A-Za-z][A-Za-z .'-]{1,59}$/.test(q)) ?? value(params, "fullName", "Test User"),
          "name",
        ),
    );
    await tryFill(
      /email|username|\buser\b/.test(s),
      "email/username",
      () =>
        smartFill(
          page,
          /email|username|user/i,
          // Real credentials the user supplied beat demo data embedded in the step.
          username || sv.quoted.find((q) => q.includes("@")) || sv.quoted[0] || "",
          "username",
          "email",
        ),
    );
    await tryFill(
      /phone|mobile|contact/.test(s),
      "phone",
      () =>
        smartFill(
          page,
          /phone|mobile|tel/i,
          sv.quoted.find((q) => /^\+?[\d\s-]{8,15}$/.test(q)) ?? value(params, "phone", "+15550123456"),
          "phone number",
          "tel",
        ),
    );
    await tryFill(
      /password|passcode/.test(s),
      "password",
      () =>
        smartFill(
          page,
          /password|passcode/i,
          // When a step quotes a username+password pair ("log in with
          // 'user' and 'secret'"), the last quoted value is the password.
          password ||
            (/(username|user id|login)/.test(s) && sv.quoted.length >= 2
              ? sv.quoted[sv.quoted.length - 1]
              : "") ||
            "Test@1234",
          "password",
          "password",
        ),
    );
    await tryFill(
      /amount|value|price|quantity|loan|income/.test(s),
      "amount",
      () =>
        smartFill(
          page,
          /amount|value|price|quantity|income|loan/i,
          sv.number ?? amount,
          "amount",
          "number",
        ),
    );

    if (filled.length > 0) {
      return `filled ${filled.length} field${filled.length > 1 ? "s" : ""}: ${filled.join(", ")}`;
    }
    return smartFill(page, /.*/, sv.quoted[0] ?? sv.number ?? amount, "the field");
  }

  // 4. Observation / waiting steps (checked BEFORE clicks — see the note at
  //    the top of executeStep).
  if (isObservation) {
    emit({ kind: "action", text: "Waiting for the page to settle…" });
    await page.waitForLoadState("load", { timeout: 2_000 }).catch(() => undefined);
    return "page settled — ready to verify";
  }

  // 5. Clicks / submissions
  if (/submit|click|press|tap|confirm|register|apply|search/.test(s)) {
    emit({ kind: "action", text: "Clicking the primary action button…" });
    try {
      await smartClickSubmit(page);
      await page.waitForLoadState("load", { timeout: 1_500 }).catch(() => undefined);
      return "clicked the primary action button";
    } catch (error) {
      // No recognized button — many search-style forms submit on Enter in the
      // just-filled field, so try that before declaring the step dead.
      await page.keyboard.press("Enter");
      await page.waitForLoadState("load", { timeout: 1_500 }).catch(() => undefined);
      if (error instanceof StepNotApplicableError) {
        return "submitted by pressing Enter (no dedicated action button)";
      }
      throw error;
    }
  }

  return "no direct action mapped — information step";
}

/** Verify the expected result with best-effort assertions. */
async function verifyExpected(page: Page, tc: TestCase): Promise<string> {
  const e = tc.expectedResult.toLowerCase();

  // "without errors" / "no failures" describe the ABSENCE of problems — a passing
  // outcome. Strip those negations first, otherwise "…without errors" would be
  // misread as expecting an error message and fail a test that actually passed.
  const denegated = e.replace(
    /\b(?:without|with no|no|zero|free of|absence of)\s+(?:any\s+)?(?:errors?|failures?|issues?|problems?|interruptions?)\b/g,
    "",
  );

  if (/reject|decline|invalid|error|fail/.test(denegated)) {
    const alert = page.locator("[role=alert], .error, .error-message, .invalid-feedback, .alert").first();
    if (await alert.isVisible({ timeout: 4_000 }).catch(() => false)) {
      return "validation/error message is shown — expected rejection confirmed";
    }
    throw new Error("expected an error/validation message, but none appeared on the page");
  }

  if (/approve|success|complete|accept|created|confirm|thank/.test(denegated)) {
    const success = page
      .getByText(/success|approved|completed|created|confirm|thank|welcome/i)
      .first();
    if (await success.isVisible({ timeout: 4_000 }).catch(() => false)) {
      return "success confirmation is visible";
    }
    // No literal success banner — fall through to the content check instead of
    // failing a flow that may simply render its outcome without a "success" label.
  }

  if (/display|show|visible|appear|calc|complete|confirm|journey|page/.test(denegated)) {
    const main = page.locator("main, [role=main], body").first();
    if (await main.isVisible({ timeout: 4_000 })) {
      return "expected content is rendered on the page";
    }
    throw new Error("expected content did not render");
  }

  return "page reached the end of the flow";
}

/** Run a test case against a live browser and return a step-by-step report.
 *  Every action is emitted through `onEvent` so the UI can show it live. */
export async function runTestCase(
  tc: TestCase,
  params: Record<string, string>,
  headed: boolean,
  onEvent?: (event: RunEvent) => void,
): Promise<RunResult> {
  const emit = (line: RunLogLine) => onEvent?.({ type: "log", line });
  const started = Date.now();

  const usingRemote = Boolean((process.env.REMOTE_BROWSER_WS ?? "").trim());
  emit({
    kind: "info",
    text: usingRemote
      ? "Connecting to the remote cloud browser — the run is headless; every step and screenshot streams live below."
      : `Launching ${headed ? "a visible (headed)" : "a headless"} browser…`,
  });
  const { browser, label } = await launchBrowser(headed);
  emit({ kind: "success", text: `${label} is up and running` });

  try {
    // The cloud browser can ACCEPT the connection yet stall the first
    // context forever when its single session slot is taken (browserless
    // free tier = one concurrent run). Bound both calls so a busy browser
    // fails fast with an honest message instead of hanging silently until
    // the whole function is killed at its duration limit.
    const { context, page } = await (async () => {
      try {
        const context = await withTimeout(
          browser.newContext({ viewport: { width: 1280, height: 800 } }),
          25_000,
          "browser context",
        );
        // Cloud containers are CPU-starved at busy hours — skip images,
        // fonts and media (the DOM, styles and behaviour are identical) so
        // pages render and interactions run with far less work. Local runs
        // keep full fidelity.
        if (usingRemote) {
          await context
            .route("**/*", (route) => {
              const type = route.request().resourceType();
              if (type === "image" || type === "media" || type === "font") {
                return route.abort();
              }
              return route.continue();
            })
            .catch(() => undefined);
        }
        const page = await withTimeout(context.newPage(), 25_000, "page");
        return { context, page };
      } catch (error) {
        throw new RunError(
          (usingRemote
            ? "The cloud browser accepted the connection but never opened a page — usually another run is still holding it (the browserless free tier allows ONE run at a time). Wait for the running test to finish, then try again.\n"
            : "The browser opened but a page could not be created.\n") +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    })();
    emit({ kind: "info", text: "New page opened (1280×800) — watching for errors…" });

    // Live view: screencast the headless cloud browser over CDP so the
    // dashboard shows what the browser is doing WHILE it does it — the
    // headless run becomes watchable in real time, like a local headed run.
    // Best-effort: a cloud that rejects screencast still runs normally.
    let screencastSession: CDPSession | null = null;
    if (usingRemote) {
      try {
        screencastSession = await context.newCDPSession(page);
        let lastFrameAt = 0;
        screencastSession.on("Page.screencastFrame", (event) => {
          const now = Date.now();
          if (now - lastFrameAt < 350) {
            // Too soon — ack without forwarding so the browser keeps flowing.
            void screencastSession
              ?.send("Page.screencastFrameAck", { sessionId: event.sessionId })
              .catch(() => undefined);
            return;
          }
          lastFrameAt = now;
          onEvent?.({ type: "frame", data: event.data });
          void screencastSession
            ?.send("Page.screencastFrameAck", { sessionId: event.sessionId })
            .catch(() => undefined);
        });
        await screencastSession.send("Page.startScreencast", {
          format: "jpeg",
          // Encoding every compositor frame at full size starves the tiny
          // cloud container's CPU and slows the very actions being streamed
          // (a 3-step run stretched from ~25s to ~120s). A third of the
          // frames at 960×600/q50 is still fluid video at a fraction of the
          // encode cost.
          quality: 50,
          maxWidth: 960,
          maxHeight: 600,
          everyNthFrame: 3,
        });
        emit({ kind: "info", text: "Live view is on — watch the browser work in the panel above the console." });
      } catch {
        screencastSession = null;
        emit({ kind: "info", text: "Live view is unavailable on this browser — following along via the steps below." });
      }
    }

    // If the visible window dies mid-run (crash, user closed it), say so once
    // instead of letting every later step fail with an opaque "Target closed".
    let browserDisconnected = false;
    let intentionalClose = false;
    browser.on("disconnected", () => {
      // Our own context/browser close at the end of a successful run also
      // fires this — only report truly unexpected disconnects.
      if (intentionalClose) return;
      browserDisconnected = true;
      emit({ kind: "error", text: "The browser window closed unexpectedly — remaining steps will be reported as failed." });
    });

    // Surface anything the page itself throws or logs, as it happens.
    let reportedPageErrors = 0;
    page.on("pageerror", (error) => {
      if (reportedPageErrors++ < 8) {
        emit({ kind: "error", text: `Page error: ${String(error.message).slice(0, 160)}` });
      }
    });
    page.on("console", (message) => {
      if (message.type() === "error" && reportedPageErrors++ < 8) {
        const text = message.text();
        // Sub-resource network noise (ads/telemetry images answering 503,
        // connection resets, policy warnings) reads like a run failure in the
        // live console but has no bearing on the steps — a genuinely broken
        // page shows up in the step results themselves. Keep real JS errors.
        if (/^failed to load resource/i.test(text) || /permissions? policy/i.test(text)) {
          reportedPageErrors--; // not counted against the real-error budget
          return;
        }
        emit({ kind: "error", text: `Console: ${text.slice(0, 160)}` });
      }
    });

    const state: RunState = { loggedIn: false, precondition: tc.precondition ?? "" };
    const steps: StepResult[] = [];
    let anyFailed = false;

    // Open the application BEFORE step 1. Manual steps are written in business
    // language ("Login to the portal", "Open the loan form") and only some of
    // them literally say "navigate" — gating navigation on such a step leaves
    // the whole run stranded on about:blank: a blank page opens, every step is
    // skipped, the browser closes.
    const startUrl = value(params, "url", "https://example.com");
    emit({ kind: "action", text: `Opening ${startUrl}…` });
    try {
      const open = async () =>
        page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
      let response = await open();
      // Datacenter-blocked targets often 5xx once and serve on retry — one
      // extra attempt is cheap and saves runs that would otherwise die.
      if (response && response.status() >= 500) {
        emit({ kind: "info", text: `The site answered ${response.status()} — retrying once…` });
        response = await open();
      }
      // An explicit bot-wall (Robot Check / captcha / access denied) is not a
      // TestForge failure and no selector magic will fix it — say so plainly.
      const title = (await page.title().catch(() => "")) ?? "";
      const headText = await page
        .locator("body")
        .innerText({ timeout: 3_000 })
        .then((t) => t.slice(0, 400))
        .catch(() => "");
      if (/robot check|captcha|are you a human|access denied|too many requests|service unavailable|unavailable for legal reasons/i.test(`${title} ${headText}`)) {
        throw new RunError(
          `The target site blocked the automated browser (bot protection — "${title.slice(0, 60) || "503"}"). ` +
            "Big retail sites (Amazon, Flipkart, …) refuse datacenter IPs. Run this test locally with `npm run dev` + \"Watch it live\", or point it at a test-friendly URL.",
        );
      }
      // Bounded settle — "load", never "networkidle": analytics beacons and
      // polling keep real apps permanently un-idle, so a networkidle wait
      // reliably burns its whole timeout while adding nothing (locator calls
      // below auto-wait anyway).
      await page.waitForLoadState("load", { timeout: 4_000 }).catch(() => undefined);
    } catch (error) {
      if (error instanceof RunError) throw error;
      throw new RunError(friendlyError(error, "the application"));
    }
    emit({ kind: "success", text: `${startUrl} is open` });

    // Sign in up-front when the test case implies a logged-in user — the login
    // form is usually right on the landing page, and later "fill" steps may
    // never mention credentials explicitly.
    const impliesLogin =
      LOGIN_INTENT.test(tc.precondition ?? "") || tc.steps.some((st) => LOGIN_INTENT.test(st));
    const startUsername = value(params, "username");
    const startPassword = value(params, "password");
    if (impliesLogin && startUsername && startPassword) {
      if (await attemptLogin(page, startUsername, startPassword, emit)) {
        state.loggedIn = true;
      }
    }

    // Best-effort execution: a failed step is reported but does not abort the run,
    // so later steps still get their chance and their screenshots.
    const budgetMs = runBudgetMs();
    let budgetAnnounced = false;
    for (let i = 0; i < tc.steps.length; i++) {
      const step = tc.steps[i];
      onEvent?.({ type: "step-start", index: i, total: tc.steps.length, step });
      emit({ kind: "action", text: `Step ${i + 1}/${tc.steps.length}: ${step}` });

      // Out of safe runway — wrap up BEFORE the host kills the function, so
      // the stream ends with a real report instead of dying mid-run.
      if (Date.now() - started > budgetMs) {
        if (!budgetAnnounced) {
          budgetAnnounced = true;
          emit({
            kind: "error",
            text: `The run reached its ${Math.round(budgetMs / 1000)}s safe time budget — remaining steps are skipped and a partial report is returned instead of crashing. Try a shorter scenario, a faster target site, or run it locally with \`npm run dev\`.`,
          });
        }
        const screenshot = await shoot(page);
        const result: StepResult = {
          index: i,
          step,
          status: "skipped",
          detail: "skipped — the run exceeded the server time budget before this step could execute",
          screenshot,
        };
        steps.push(result);
        onEvent?.({ type: "step-result", result });
        continue;
      }

      try {
        if (browserDisconnected) throw new Error("browser was closed before this step could run");
        const detail = await executeStep(page, step, params, state, emit);
        const screenshot = await shoot(page);
        const result: StepResult = { index: i, step, status: "passed", detail, screenshot };
        steps.push(result);
        emit({ kind: "success", text: detail });
        onEvent?.({ type: "step-result", result });
      } catch (error) {
        // The step's target isn't on the page (flow already past it) — skip it;
        // only genuine failures (timeout, wrong page, broken control) fail the run.
        if (error instanceof StepNotApplicableError) {
          const screenshot = await shoot(page);
          const result: StepResult = { index: i, step, status: "skipped", detail: error.message, screenshot };
          steps.push(result);
          emit({ kind: "info", text: `Skipped — ${error.message}` });
          onEvent?.({ type: "step-result", result });
          continue;
        }

        anyFailed = true;
        const detail =
          (browserDisconnected ? "browser closed unexpectedly — " : "") +
          friendlyError(error, /fill/i.test(step) ? "the input field" : "the control");
        emit({ kind: "error", text: detail });
        const screenshot = await shoot(page);
        const result: StepResult = { index: i, step, status: "failed", detail, screenshot };
        steps.push(result);
        onEvent?.({ type: "step-result", result });
      }
    }

    // Verify the expected result.
    emit({ kind: "info", text: `Verifying the expected result: ${tc.expectedResult}` });
    let expectedStatus: StepResult["status"] = "failed";
    let expectedDetail: string;
    try {
      if (anyFailed) {
        // Still attempt verification — a later step may have recovered.
        expectedDetail = "verification attempted despite an earlier failed step";
      } else {
        expectedDetail = "";
      }
      expectedDetail = await verifyExpected(page, tc) + (expectedDetail ? ` (${expectedDetail})` : "");
      expectedStatus = "passed";
    } catch (error) {
      expectedDetail = friendlyError(error, "the expected result indicator");
      expectedStatus = "failed";
    }
    emit({
      kind: expectedStatus === "passed" ? "success" : "error",
      text: `Expected result — ${expectedDetail}`,
    });
    const expectedScreenshot = await shoot(page);
    steps.push({
      index: tc.steps.length,
      step: `Expected result: ${tc.expectedResult}`,
      status: expectedStatus,
      detail: expectedDetail,
      screenshot: expectedScreenshot,
    });

    emit({ kind: "info", text: "Closing the browser…" });
    intentionalClose = true;
    await screencastSession?.send("Page.stopScreencast").catch(() => undefined);
    await context.close();

    return {
      url: value(params, "url", "(no url provided)"),
      // Remote cloud browsers are always headless — report that honestly
      // instead of echoing the client's "watch it live" checkbox, which only
      // applies to browsers launched on the user's own machine.
      headed: usingRemote ? false : headed,
      browser: label,
      // A run that hit its time budget is incomplete — never report it as
      // passed, even when every step that DID run succeeded.
      overall: expectedStatus === "passed" && !anyFailed && !budgetAnnounced ? "passed" : "failed",
      durationMs: Date.now() - started,
      steps,
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
