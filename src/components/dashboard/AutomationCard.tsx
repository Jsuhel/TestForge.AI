"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Zap,
  Cpu,
  Loader2,
  Copy,
  Check,
  Download,
  X,
  AlertCircle,
  TerminalSquare,
  Play,
  CheckCircle2,
  XCircle,
  MinusCircle,
  Globe,
  Timer,
  Monitor,
  Pencil,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ExecutionReport } from "@/components/dashboard/ExecutionReport";
import { detectUserInputs } from "@/lib/automate";
import type { PrerequisiteField } from "@/lib/automate";
import type { RunLogLine, RunResult, StepResult } from "@/lib/runner";
import type { RunBus } from "@/lib/run-bus";
import type { TestCase } from "@/lib/types";

export interface AutomationCardProps {
  testCase: TestCase;
  generating: boolean;
  script: string | null;
  engine: "claude" | "builtin";
  /** Display name of the engine that produced the script (e.g. "GLM AI"). */
  engineLabel?: string;
  error?: string | null;
  onGenerate: (params: Record<string, string>) => void;
  onRun: (params: Record<string, string>, headed: boolean) => void;
  /** Persist a manual edit of the generated script. */
  onUpdateScript: (script: string) => void;
  running: boolean;
  runResult: RunResult | null;
  runError?: string | null;
  /** Committed activity lines (the live stream goes through runBus). */
  runLogs?: RunLogLine[];
  /** Live-stream bus — frames and log lines flow straight into the small live
   *  components without re-rendering the rest of the dashboard. */
  runBus?: RunBus | null;
  /** True when this run executes on a remote headless cloud browser. */
  remoteRun?: boolean;
  onClose: () => void;
}

/* Minimal code highlighting: comments, strings, keywords. */
function CodeLine({ line }: { line: string }) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
    return <span className="text-zinc-500 italic">{line || " "}</span>;
  }
  const parts = line.split(/("[^"]*")/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('"') ? (
          <span key={i} className="text-amber-300/90">
            {part}
          </span>
        ) : (
          <span key={i}>
            {part.split(/\b(await|const|import|from|async|test|expect|process|env)\b/g).map((seg, j) =>
              /^(await|const|import|from|async|test|expect|process|env)$/.test(seg) ? (
                <span key={j} className="text-zinc-300">
                  {seg}
                </span>
              ) : (
                <React.Fragment key={j}>{seg}</React.Fragment>
              ),
            )}
          </span>
        ),
      )}
    </>
  );
}

/** Terminal-style live feed of everything the runner does, streamed as it happens.
 *  Log lines arrive through the run bus into LOCAL state — appending them via
 *  page-level props re-rendered the entire dashboard per line mid-run. */
function LiveConsole({
  logs: committedLogs,
  running,
  bus,
}: {
  logs: RunLogLine[];
  running: boolean;
  bus?: RunBus | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [liveLogs, setLiveLogs] = useState<RunLogLine[]>(committedLogs);

  // Re-seed when the committed set changes (run start clears, run end commits
  // the full set) — state adjusted during render, not in an effect, so a stale
  // log never paints for a frame. Streamed lines append via the subscription.
  const [seededLogs, setSeededLogs] = useState(committedLogs);
  if (seededLogs !== committedLogs) {
    setSeededLogs(committedLogs);
    setLiveLogs(committedLogs);
  }
  useEffect(() => {
    if (!bus) return;
    const onLog = (line: RunLogLine) => setLiveLogs((logs) => [...logs, line]);
    bus.onLog.add(onLog);
    return () => {
      bus.onLog.delete(onLog);
    };
  }, [bus]);

  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [liveLogs.length]);

  if (!liveLogs.length && !running) return null;

  const colorFor = (kind: RunLogLine["kind"]) =>
    kind === "error"
      ? "text-rose-300"
      : kind === "success"
        ? "text-emerald-300"
        : kind === "action"
          ? "text-zinc-300"
          : "text-zinc-500";

  const prefixFor = (kind: RunLogLine["kind"]) =>
    kind === "error" ? "[x]" : kind === "success" ? "[+]" : "[>]";

  return (
    <div className="rounded-lg border border-zinc-800 bg-black overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-zinc-800/80 bg-zinc-950/60">
        <TerminalSquare className="h-3 w-3 text-zinc-500" />
        <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
          Live activity
        </span>
        {running && (
          <span className="ml-auto flex items-center gap-1.5 font-mono text-[10px] text-zinc-300">
            <Loader2 className="h-3 w-3 animate-spin" />
            running
          </span>
        )}
      </div>
      <div
        ref={ref}
        className="max-h-44 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed"
      >
        {liveLogs.map((line, i) => (
          <div key={i} className={colorFor(line.kind)}>
            <span className="mr-1.5 select-none text-zinc-700">{prefixFor(line.kind)}</span>
            {line.text}
          </div>
        ))}
        {running && !liveLogs.length && (
          <div className="text-zinc-500">starting the browser…</div>
        )}
      </div>
    </div>
  );
}

/** The live screencast view — subscribes to the run bus so each frame repaints
 *  only this <img>, never the dashboard around it. */
function LiveFrame({ bus, running }: { bus?: RunBus | null; running: boolean }) {
  const [frame, setFrame] = useState<string | null>(bus?.frame ?? null);

  // A new run (idle → running) clears whatever frame the previous run left;
  // the run ENDING must keep the final frame on screen ("Last frame of the
  // run"). State adjusted during render, not in an effect.
  const [wasRunning, setWasRunning] = useState(running);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (running) setFrame(null);
  }
  useEffect(() => {
    if (!bus) return;
    const onFrame = (data: string) => setFrame(data);
    bus.onFrame.add(onFrame);
    return () => {
      bus.onFrame.delete(onFrame);
    };
  }, [bus]);

  if (!frame) return null;

  return (
    <div className="overflow-hidden rounded-lg border border-blue-500/20 bg-zinc-950">
      <div className="flex items-center gap-2 border-b border-blue-500/20 bg-blue-950/30 px-3 py-1.5 text-[11px] text-blue-300">
        <span className="relative flex h-2 w-2">
          {running && (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-60" />
          )}
          <span className={`relative inline-flex h-2 w-2 rounded-full ${running ? "bg-red-500" : "bg-zinc-500"}`} />
        </span>
        {running ? "LIVE — headless cloud browser (watch it work)" : "Last frame of the run"}
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`data:image/jpeg;base64,${frame}`}
        alt={running ? "Live view of the automated browser" : "Final view of the automated browser"}
        className="w-full"
      />
    </div>
  );
}

function StepRow({ step }: { step: StepResult }) {  const icon =
    step.status === "passed" ? (
      <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
    ) : step.status === "failed" ? (
      <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
    ) : (
      <MinusCircle className="h-4 w-4 text-zinc-500 shrink-0" />
    );

  return (
    <div className="flex flex-col sm:flex-row gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          {icon}
          <div className="min-w-0">
            <p className="text-xs font-medium text-zinc-200 leading-relaxed">
              {step.step}
            </p>
            <p
              className={`mt-1 text-[11px] leading-relaxed ${
                step.status === "failed" ? "text-rose-300/80" : "text-zinc-500"
              }`}
            >
              {step.detail}
            </p>
          </div>
        </div>
      </div>
      {step.screenshot && (
        <img
          src={`data:image/jpeg;base64,${step.screenshot}`}
          alt={`Screenshot after step ${step.index + 1}`}
          className="h-32 sm:h-20 w-full sm:w-32 shrink-0 rounded-md border border-zinc-800 object-cover object-top cursor-pointer hover:opacity-80 transition-opacity"
          onClick={(e) => {
            const img = e.currentTarget;
            window.open(img.src, "_blank", "noopener");
          }}
        />
      )}
    </div>
  );
}

export function AutomationCard({
  testCase,
  generating,
  script,
  engine,
  engineLabel,
  error,
  onGenerate,
  onRun,
  onUpdateScript,
  running,
  runResult,
  runError,
  runLogs = [],
  runBus = null,
  remoteRun = false,
  onClose,
}: AutomationCardProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  // Visible browser by default — the run opens a real window you can watch.
  const [headed, setHeaded] = useState(true);
  // While null the script is read-only; a string means the editor is open.
  const [draftScript, setDraftScript] = useState<string | null>(null);

  // A regenerated script or a different test case invalidates the draft
  // (state adjusted during render, not in an effect — same idiom as
  // appliedKey below, so a stale draft never paints for a frame).
  const draftKey = `${testCase.id}::${script}`;
  const [draftKeyApplied, setDraftKeyApplied] = useState(draftKey);
  if (draftKeyApplied !== draftKey) {
    setDraftKeyApplied(draftKey);
    setDraftScript(null);
  }

  const effectiveScript = draftScript ?? script;

  // Prerequisites derive straight from the test case; the form resets when a
  // different row is automated (state adjusted during render, not in an effect).
  const fields = useMemo<PrerequisiteField[]>(
    () => detectUserInputs(testCase),
    [testCase],
  );
  const formKey = `${testCase.id}::${testCase.title}`;
  const [appliedKey, setAppliedKey] = useState(formKey);
  if (appliedKey !== formKey) {
    setAppliedKey(formKey);
    setValues(Object.fromEntries(fields.map((f) => [f.key, f.defaultValue])));
  }

  const handleCopy = async () => {
    if (!effectiveScript) return;
    try {
      await navigator.clipboard.writeText(effectiveScript);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable — user can still select the text */
    }
  };

  const handleSaveScript = () => {
    if (draftScript === null) return;
    onUpdateScript(draftScript);
    // The parent's state change re-triggers the reset effect above; clear
    // locally too so the editor closes even if the script is unchanged.
    setDraftScript(null);
  };

  const handleDownload = () => {
    if (!effectiveScript) return;
    const blob = new Blob([effectiveScript], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${testCase.id}.spec.ts`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Card className="relative">
      <CardContent className="pt-6 space-y-5">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-zinc-800 text-zinc-400">
              <TerminalSquare className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-base sm:text-lg font-semibold text-white">
                  Playwright Automation
                </h2>
                <Badge variant="secondary" className="text-[10px] font-mono">
                  {testCase.id}
                </Badge>
              </div>
              <p className="text-xs text-zinc-400 mt-0.5 line-clamp-1">{testCase.title}</p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 self-start sm:self-auto shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Prerequisites form */}
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 mb-1">
            Prerequisites for this test case
          </p>
          <p className="text-xs text-zinc-500 mb-3">
            Auto-detected from the test steps — review, adjust and generate.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {fields.map((field) => (
              <div key={field.key} className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
                <label className="block text-[11px] font-medium text-zinc-300 mb-1">
                  {field.label}
                </label>
                <input
                  type={field.type}
                  value={values[field.key] ?? ""}
                  placeholder={field.placeholder}
                  onChange={(e) =>
                    setValues((v) => ({ ...v, [field.key]: e.target.value }))
                  }
                  className="w-full h-8 rounded-md border border-zinc-700/80 bg-zinc-900/70 px-2.5 text-xs text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-zinc-400/40 focus:border-zinc-500/60 transition-colors font-mono"
                />
                <p className="mt-1.5 text-[10px] text-zinc-500 leading-snug">{field.reason}</p>
              </div>
            ))}
          </div>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-lg bg-rose-500/10 border border-rose-500/20 p-3 text-xs text-rose-300">
            <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {/* Generate action */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-xs text-zinc-400 text-center sm:text-left">
            The script reads these values from constants with <span className="font-mono text-zinc-300">process.env</span> fallbacks — safe to commit.
          </p>
          <Button
            type="button"
            variant="primary"
            size="md"
            onClick={() => onGenerate(values)}
            disabled={generating}
            className="w-full sm:w-auto"
          >
            {generating ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Zap className="h-4 w-4" />
            )}
            {generating ? "Writing Playwright Script..." : "Generate Playwright Script"}
          </Button>
        </div>

        {/* Generated script */}
        {script && (
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-zinc-400">{testCase.id}.spec.ts</span>
                <Badge variant="secondary" className="text-[10px]">
                  <Cpu className="h-3 w-3" />
                  {engineLabel ?? (engine === "claude" ? "Claude AI" : "Built-in Engine")}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {draftScript === null ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setDraftScript(script)}
                    title="Edit the generated script"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    Edit
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setDraftScript(null)}
                    >
                      <X className="h-3.5 w-3.5" />
                      Cancel
                    </Button>
                    <Button type="button" variant="primary" size="sm" onClick={handleSaveScript}>
                      <Check className="h-3.5 w-3.5" />
                      Save Changes
                    </Button>
                  </>
                )}
                <Button type="button" variant="outline" size="sm" onClick={handleCopy}>
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? "Copied" : "Copy"}
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={handleDownload}>
                  <Download className="h-3.5 w-3.5" />
                  .spec.ts
                </Button>
              </div>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-black overflow-hidden">
              <div className="flex items-center gap-1.5 px-3 py-2 border-b border-zinc-800/80 bg-zinc-950/60">
                <span className="h-2.5 w-2.5 rounded-full bg-rose-500/70" />
                <span className="h-2.5 w-2.5 rounded-full bg-amber-500/70" />
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500/70" />
                <span className="ml-2 font-mono text-[10px] text-zinc-500">
                  {testCase.id}.spec.ts — Playwright / TypeScript
                </span>
                {draftScript !== null && (
                  <span className="ml-auto font-mono text-[10px] text-zinc-300">
                    editing
                  </span>
                )}
              </div>
              {draftScript === null ? (
                <pre className="p-4 overflow-x-auto text-[11px] leading-relaxed font-mono max-h-[480px] overflow-y-auto">
                  <code>
                    {script.split("\n").map((line, i) => (
                      <div key={i} className="flex">
                        <span className="w-8 shrink-0 select-none text-right pr-3 text-zinc-700">
                          {i + 1}
                        </span>
                        <span className="whitespace-pre text-zinc-300">
                          <CodeLine line={line} />
                        </span>
                      </div>
                    ))}
                  </code>
                </pre>
              ) : (
                <textarea
                  value={draftScript}
                  onChange={(e) => setDraftScript(e.target.value)}
                  spellCheck={false}
                  aria-label={`Edit ${testCase.id}.spec.ts`}
                  className="block w-full min-h-[420px] max-h-[560px] overflow-y-auto resize-y bg-black px-4 py-4 font-mono text-[11px] leading-relaxed text-zinc-300 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-zinc-400/40"
                />
              )}
            </div>

            <p className="text-[11px] text-zinc-500">
              Run it with <span className="font-mono text-zinc-400">npx playwright test --grep {testCase.id}</span> after <span className="font-mono text-zinc-400">npm i -D @playwright/test &amp;&amp; npx playwright install</span>.
            </p>
          </div>
        )}

        {/* ── Live execution ── */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                <Play className="h-4 w-4" />
              </div>
              <div>
                <p className="text-sm font-semibold text-white">Run it now</p>
                <p className="text-[11px] text-zinc-500 leading-snug">
                  TestForge opens the application in a real browser and executes every step.
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-center gap-2.5">
              <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={headed}
                  onChange={(e) => setHeaded(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-zinc-600 bg-zinc-900 accent-blue-500 cursor-pointer"
                />
                <Monitor className="h-3.5 w-3.5 text-zinc-500" />
                Watch it live (local runs)
              </label>
              <Button
                type="button"
                variant="primary"
                size="md"
                onClick={() => onRun(values, headed)}
                disabled={running || generating || !(values.url ?? "").trim()}
                className="w-full sm:w-auto"
              >
                {running ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                {running ? "Running in browser..." : "Run Automation"}
              </Button>
            </div>
          </div>

          <p className="text-[11px] text-zinc-600 flex items-center gap-1.5">
            <Globe className="h-3 w-3" />
            Target: <span className="font-mono text-zinc-400 truncate">{(values.url ?? "").trim() || "set the Application URL above"}</span>
          </p>

          {runError && (
            <div className="flex items-start gap-2 rounded-lg bg-rose-500/10 border border-rose-500/20 p-3 text-xs text-rose-300">
              <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="whitespace-pre-wrap">{runError}</span>
            </div>
          )}

          {running && (
            <div className="flex items-center gap-2.5 rounded-lg border border-blue-500/20 bg-blue-950/20 p-3 text-xs text-zinc-300">
              <Loader2 className="h-4 w-4 animate-spin shrink-0" />
              <span>
                {remoteRun
                  ? `Running headless on a cloud browser — every step of ${testCase.id} is narrated and screenshotted live below.`
                  : headed
                    ? `A browser window is open on your desktop — watch it perform each step of ${testCase.id}, with a short pause between actions. Everything is also narrated live below.`
                    : `Browser is executing the steps of ${testCase.id} in the background — every action is narrated live below.`}
              </span>
            </div>
          )}

          {/* Live view — the headless cloud browser streamed frame by frame,
              so a serverless run is as watchable as a local headed one. */}
          {(running || runResult) && <LiveFrame bus={runBus} running={running} />}

          <LiveConsole logs={runLogs} running={running} bus={runBus} />

          {runResult && (
            <div className="space-y-3 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={runResult.overall === "passed" ? "success" : "destructive"} className="text-[11px]">
                  {runResult.overall === "passed" ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                  {runResult.overall === "passed" ? "Test Passed" : "Test Failed"}
                </Badge>
                <Badge variant="secondary" className="text-[10px] font-mono">{runResult.browser}</Badge>
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
                  <Timer className="h-3 w-3" />
                  {(runResult.durationMs / 1000).toFixed(1)}s
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500 min-w-0">
                  <Globe className="h-3 w-3 shrink-0" />
                  <span className="truncate font-mono">{runResult.url}</span>
                </span>
              </div>

              <div className="space-y-2">
                {runResult.steps.map((step) => (
                  <StepRow key={step.index} step={step} />
                ))}
              </div>

              {/* Failure report — which steps failed, why, and the screenshot
                  of where the logic broke; downloadable as one HTML file. */}
              <ExecutionReport testCase={testCase} runResult={runResult} />
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
