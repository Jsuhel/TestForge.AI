import { aiCredentialsPresent, getAIClient, AI_MODEL } from "@/lib/model";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Deployment diagnostics: tells the dashboard (and anyone curl-ing the
 * deployed URL) whether the AI engine is actually configured AND reachable.
 * When keys are missing every pipeline endpoint silently falls back to the
 * built-in rule engine — this makes that state visible instead of mysterious.
 * Reports only booleans, resolved model names and error CLASSES — never key
 * material or raw upstream error bodies.
 */

interface ProbeResult {
  configured: boolean;
  ok?: boolean;
  latencyMs?: number;
  /** HTTP status from the provider, when one came back. */
  status?: number | null;
  /** Coarse failure bucket — enough to name the missing/broken variable. */
  errorClass?: "auth" | "model-or-endpoint" | "http" | "network-or-timeout";
}

/** One real 1-token request through the same SDK path the app uses. */
async function probeAnthropic(): Promise<ProbeResult> {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    return { configured: false };
  }
  try {
    const client = await getAIClient();
    const started = Date.now();
    await Promise.race([
      client.messages.create({
        model: AI_MODEL,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("probe timeout")), 20_000),
      ),
    ]);
    return { configured: true, ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    const status = (error as { status?: number }).status ?? null;
    const message = error instanceof Error ? error.message : String(error);
    const errorClass: ProbeResult["errorClass"] = status
      ? status === 401 || status === 403
        ? "auth"
        : status === 404
          ? "model-or-endpoint"
          : "http"
      : /timeout/i.test(message)
        ? "network-or-timeout"
        : "network-or-timeout";
    return { configured: true, ok: false, status, errorClass };
  }
}

/** Cheap key check against OpenRouter's auth endpoint. */
async function probeOpenRouter(): Promise<ProbeResult> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { configured: false };
  try {
    const started = Date.now();
    const res = await fetch("https://openrouter.ai/api/v1/auth/key", {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    return {
      configured: true,
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - started,
      errorClass: res.ok ? undefined : res.status === 401 ? "auth" : "http",
    };
  } catch {
    return { configured: true, ok: false, status: null, errorClass: "network-or-timeout" };
  }
}

export async function GET() {
  const [anthropic, openRouter] = await Promise.all([
    probeAnthropic(),
    probeOpenRouter(),
  ]);

  // The base URL decides WHERE the SDK sends requests — missing it sends a
  // Z.AI token to api.anthropic.com, which 401s and silently degrades to the
  // rule engine. Presence (not value) is all the diagnostics need.
  const baseUrl = process.env.ANTHROPIC_BASE_URL?.trim() ?? null;

  return Response.json({
    aiConfigured: aiCredentialsPresent(),
    providers: {
      anthropic: {
        keyPresent: anthropic.configured,
        reachable: anthropic.ok ?? false,
        probe: anthropic,
        // Host only — shows Z.AI vs first-party Anthropic without leaking
        // anything sensitive (the URL carries no credentials).
        baseUrl: baseUrl ? new URL(baseUrl).host : null,
      },
      openRouter: {
        keyPresent: openRouter.configured,
        reachable: openRouter.ok ?? false,
        probe: openRouter,
      },
    },
    model: AI_MODEL,
    hint:
      anthropic.ok || openRouter.ok
        ? undefined
        : "AI keys are present but every AI call is failing, so the app falls back to the built-in rule engine. Check ANTHROPIC_BASE_URL (should be https://api.z.ai/api/anthropic), the token value, and TESTFORGE_MODEL / ANTHROPIC_DEFAULT_OPUS_MODEL in the hosting provider's environment variables, then redeploy.",
  });
}
