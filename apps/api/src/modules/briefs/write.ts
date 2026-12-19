import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import { LlmError, type Llm } from "../llm/claude.js";
import { fit, redact, verify, type Draft } from "./brief.js";
import type { BriefJob, BriefRepository } from "./repository.js";
import { ruleDraft } from "./rules.js";

export interface WriteDeps {
  repo: Pick<BriefRepository, "material" | "save" | "retry">;
  llm: Llm;
  metrics: Metrics;
  log: { warn(obj: object, msg: string): void };
  maxAttempts: number;
  random?: () => number;
  now?: () => Date;
  /** Aborted at shutdown. */
  signal?: AbortSignal;
}

/** Writes one deal's brief. Claude when it is on; the word rules when it is off or keeps failing, so every deal has one. */
export async function writeBrief(job: BriefJob, d: WriteDeps): Promise<void> {
  const material = await d.repo.material(job.dealId);
  const sources = fit(material.sources);
  // Only what goes to Claude is redacted, and its quotes are checked against what it was shown.
  const shown = sources.map((s) => ({ ...s, text: redact(s.text), title: redact(s.title) }));
  let draft: Draft | undefined;
  if (d.llm.enabled && sources.length) {
    const { name, stage, amount, closeDate } = job;
    const today = (d.now?.() ?? new Date()).toISOString().slice(0, 10);
    const request = { name, stage, amount, closeDate, today, changes: material.changes, sources: shown };
    try {
      draft = await d.metrics.track("anthropic", () => d.llm.brief(request, d.signal));
      d.metrics.llmCalls.inc({ purpose: "brief", status: "ok" });
    } catch (err) {
      if (d.signal?.aborted) return d.repo.retry(job, 0);
      const retry = err instanceof LlmError && err.retryable && job.attempts < d.maxAttempts;
      d.metrics.llmCalls.inc({ purpose: "brief", status: retry ? "retry" : "failed" });
      if (retry) return d.repo.retry(job, backoffMs(job.attempts, d.random));
      d.log.warn({ err, dealId: job.dealId }, "Claude could not write a brief; using the word rules");
    }
  }
  const by = draft ? "claude" : "rules";
  const checked = draft ? verify(draft, shown) : verify(ruleDraft(sources), sources);
  const brief = { ...checked.draft, read: sources.length, total: material.total };
  if (!(await d.repo.save(job, material, brief, by, checked.dropped))) return;
  d.metrics.briefs.inc({ by });
  d.metrics.dropped.inc(checked.dropped);
}
