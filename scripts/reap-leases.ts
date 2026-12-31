#!/usr/bin/env node
/**
 * reap-leases — the lease garbage collector (#105).
 *
 *     FDS_CLAIM_ENDPOINT=https://… GH_TOKEN=… node scripts/reap-leases.ts
 *
 * One sweep: enumerate candidate items from the public mirror (no credential),
 * read each candidate's /status (open read, DO ground truth), and for a live
 * lease bound to a `pr` referent, probe the PR. Merged, closed, or provably
 * gone → POST /reap with the fencing + referent from that same /status
 * snapshot; the DO refuses the pair if the world moved in between.
 *
 * Every decision is in src/reaper.ts, pure and tested. This file is transport:
 * DoltHub for candidates, the Worker for status/reap, the GitHub API for
 * probes. GH_TOKEN authenticates both the reap write (auth.mjs — a workflow's
 * github.token is an accepted identity) and the PR probes.
 *
 * REPORT-ONLY unless FDS_REAP_APPLY is exactly `1`: the sweep reads and judges
 * as usual, prints each lease it would release and why, and never POSTs /reap.
 *
 * REFUSES to run without FDS_CLAIM_ENDPOINT (exit 2), same posture as
 * project-leases: a reaper that reports a clean sweep of a plane that was
 * never configured is a green made of nothing.
 *
 * The verdict is one greppable line, mirroring the ticket windows:
 *
 *     FDS-REAP-RESULT {"candidates":312,"live":2,"reaped":1,...}
 *
 * A sweep with transport failures exits 1 AFTER applying what it could — the
 * missed candidates are still live in their DOs, the next sweep re-reads them,
 * and the backstop TTL bounds what a broken reaper can cost. That bound is the
 * whole reason expiry still exists.
 */

import { fetchLeaseStatus, reapLeaseRemote } from "../src/lease-client.ts";
import { readPagedSelect } from "../src/dolthub.ts";
import {
  candidateIds,
  emptyReport,
  planReap,
  type PrProbe,
  type PrRef,
  releasesEnabled,
  verdictFromPrProbe,
} from "../src/reaper.ts";

if (!process.env.FDS_CLAIM_ENDPOINT?.trim()) {
  console.error(
    "reap-leases: FDS_CLAIM_ENDPOINT is unset — there is no lease plane to collect from.\n" +
      "  Refusing rather than reporting an empty sweep; the caller decides whether\n" +
      "  'no plane deployed' is a skip (the workflow does) or a failure.",
  );
  process.exit(2);
}

const GITHUB = "https://api.github.com";

async function probePr(pr: PrRef): Promise<PrProbe> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "front-desk-reaper",
  };
  const tok = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  if (tok) headers.authorization = `Bearer ${tok}`;

  const prRes = await fetch(`${GITHUB}/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`, { headers });
  if (prRes.status === 200) {
    const body = (await prRes.json()) as { state?: string; merged?: boolean };
    return {
      prHttpStatus: 200,
      state: body.state === "closed" ? "closed" : body.state === "open" ? "open" : undefined,
      merged: body.merged === true,
    };
  }
  if (prRes.status === 404) {
    // GitHub 404s both "no such PR" and "repo not visible to this token"; only
    // a visible repo makes the PR's absence a fact about the PR (src/reaper.ts).
    const repoRes = await fetch(`${GITHUB}/repos/${pr.owner}/${pr.repo}`, { headers });
    return { prHttpStatus: 404, repoHttpStatus: repoRes.status };
  }
  return { prHttpStatus: prRes.status };
}

interface WouldReap {
  readonly itemId: string;
  readonly holder: string | null;
  readonly referent: string;
  readonly why: string;
}

/** Print what a releasing sweep would have released, by the board's own names.
 *  The notice repeats the list on the run page, readable without the log. */
async function printWouldReap(would: readonly WouldReap[]): Promise<void> {
  const names = new Map<string, string>();
  if (would.length > 0) {
    // A label only: if the mirror cannot name an item, its id still prints.
    const items = await readPagedSelect<{ item_id: string; repository: string; number: string }>(
      "SELECT item_id, repository, number FROM items",
      ["item_id"],
    ).catch(() => []);
    for (const i of items) names.set(i.item_id, `${i.repository}#${i.number}`);
  }
  const lines = would.map((w) =>
    `${names.get(w.itemId) ?? "name unknown"} (${w.itemId}), held by ${w.holder ?? "?"}, tied to ${w.referent}: ${w.why}`
  );
  for (const line of lines) console.log(`reap-leases: would release ${line}`);
  console.log(
    `::notice title=reap-leases report only::nothing released; ${lines.length} lease(s) would be released` +
      (lines.length > 0 ? `: ${lines.join("; ")}` : ""),
  );
}

async function main(): Promise<void> {
  const report = emptyReport();
  const apply = releasesEnabled(process.env.FDS_REAP_APPLY);
  const would: WouldReap[] = [];
  // The union lives in src/reaper.ts so the expiry monitor (#113) enumerates the
  // SAME set — its blind spot is then this sweep's blind spot by construction
  // rather than by coincidence.
  const ids = await candidateIds((sql) => readPagedSelect<{ item_id: string }>(sql, ["item_id"]));
  report.candidates = ids.length;

  const CONCURRENCY = 8;
  for (let at = 0; at < ids.length; at += CONCURRENCY) {
    const batch = ids.slice(at, at + CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async (itemId) => {
        const status = await fetchLeaseStatus(itemId);
        const plan = planReap(status);
        if (plan.action === "skip") return { itemId, plan } as const;
        const verdict = verdictFromPrProbe(await probePr(plan.pr));
        if (!verdict.collect) return { itemId, plan, verdict } as const;
        if (!apply) return { itemId, plan, verdict, holder: status.holder } as const;
        const outcome = await reapLeaseRemote(itemId, plan.fencing, plan.referent);
        return { itemId, plan, verdict, outcome } as const;
      }),
    );

    for (const [i, r] of settled.entries()) {
      report.polled++;
      if (r.status === "rejected") {
        // One unreadable candidate must not silently shrink the sweep — count
        // it, name it, fail the run at the end (the project-leases posture).
        report.failures++;
        console.error(`reap-leases: ${batch[i]}: ${String(r.reason)}`);
        continue;
      }
      const { itemId, plan } = r.value;
      if (plan.action === "skip") {
        if (plan.reason !== "not-live") report.live++;
        switch (plan.reason) {
          case "not-live":
            report.skipped.notLive++;
            break;
          case "no-referent":
            report.skipped.noReferent++;
            break;
          case "unrecognized-kind":
            report.skipped.unrecognizedKind++;
            console.error(
              `reap-leases: ${itemId}: lease bound to unrecognised referent kind '${plan.kind}' — ` +
                "skipped, NOT immortal; the backstop TTL still bounds it",
            );
            break;
          case "malformed-referent":
            report.skipped.malformedReferent++;
            console.error(`reap-leases: ${itemId}: malformed pr referent id '${plan.id}' — skipped`);
            break;
        }
        continue;
      }
      report.live++;
      const { verdict, outcome, holder } = r.value;
      if (!verdict!.collect) {
        if (verdict!.why === "alive") report.skipped.alive++;
        else {
          report.skipped.unobservable++;
          console.error(
            `reap-leases: ${itemId}: referent ${plan.referent.kind}:${plan.referent.id} is ` +
              "UNOBSERVABLE — not released (unobservable is not closed; #105 objection 2)",
          );
        }
        continue;
      }
      if (!apply) {
        report.wouldReap++;
        would.push({ itemId, holder: holder ?? null, referent: plan.referent.id, why: verdict!.why });
        continue;
      }
      if (outcome!.reaped) {
        report.reaped++;
        console.log(
          `reap-leases: ${itemId}: reaped (referent ${plan.referent.id} ${verdict!.why}; ` +
            `held by ${outcome!.holder ?? "?"})`,
        );
      } else {
        // The DO refused: the evidence went stale between /status and /reap.
        // A skip, never a retry — the next sweep re-reads fresh truth.
        report.refused++;
        console.error(`reap-leases: ${itemId}: reap refused (${outcome!.reason}) — evidence stale, skipping`);
      }
    }
  }

  if (!apply) await printWouldReap(would);
  console.log(`FDS-REAP-RESULT ${JSON.stringify(report)}`);
  if (report.failures > 0) {
    console.error(
      `reap-leases: ${report.failures} candidate(s) could not be read — the sweep is INCOMPLETE this run.\n` +
        "  Failing rather than reporting a clean pass: the missed leases are still live in\n" +
        "  their DOs, the next sweep re-reads them, and the backstop TTL bounds the cost.",
    );
    process.exit(1);
  }
}

main().catch((e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`::error title=reap-leases::${message.replace(/[\r\n]+/g, " ")}`);
  console.error(`reap-leases: ${message}`);
  process.exit(1);
});
