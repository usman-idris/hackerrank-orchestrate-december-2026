# Are the Campaigns Working?

This solution reads the supplied SQLite databases, campaign briefs and CSV files, then emits a budget plan and an evidence trace for each case. It uses Node.js and its built-in SQLite driver. The campaign run is deterministic and makes zero model calls.

## Run locally

Use Node.js 24 or later. Copy the original `dataset/` directory from the [official challenge repository](https://github.com/interviewstreet/hackerrank-orchestrate-december26) into this repository. Keep the supplied files intact and run both commands from this repository's root so the evaluator reports correspond to the generated CSV.

```powershell
# Generate output.csv and one trace per scored request.
node code/main.mjs

# Reconstruct metrics and inspect evidence, allocations and test decisions.
node code/evaluation/main.mjs
```

To run the worked examples without replacing the scored CSV or reports, use this separate directory. The benchmark matches exact ad, scope, amount and remaining balance for each worked plan.

```powershell
# Generate the sample plans and a separate sample trace.
node code/main.mjs --requests dataset/sample_marketing_requests.csv --output sample-run/output.csv --trace sample-run/traces.jsonl

# Check the sample run and compare its allocations with the worked reference.
node code/evaluation/main.mjs --requests dataset/sample_marketing_requests.csv --output sample-run/output.csv --trace sample-run/traces.jsonl --report sample-run/evaluation.md --usage sample-run/usage_report.md --benchmark dataset/sample_output.csv
```

## How a decision is made

1. `evidence.mjs` indexes the case scopes, delivery IDs, ad catalog and briefs. It selects the latest published snapshot for each delivery and event at `as_of`. An operational limit must also be effective at that date. Evidence citations retain the actual record IDs.
2. `decision.mjs` uses `success_event` to rebuild counts and cost per qualifying outcome. It sums numerators and denominators before computing a secondary rate. Unknown, partial and measured-zero cases keep distinct statuses. It applies eligibility, placement rules, event minimums, audits and caps before ranking. For divisible media it ranks marginal qualifying yield or net value per dollar. An indivisible reservation uses its signed price, projected whole outcomes and, where applicable, signed unit contribution less incentive and media cost.
3. `creative.mjs` matches current booking rules to served copy and the media catalog. `creative-notes.json` records locally inspected video frames at their original timestamps. A valid visual cue must fall inside the reported window that played, and a short slot also has to fit the duration cap. The still-image rules use the supplied artwork and catalog. An uncertain clearance blocks the affected buy and is surfaced in the evaluator.
4. `comparisons.mjs` reconstructs completed comparisons by their recorded arm and delivery IDs. It pools repeated deliveries only where the audit establishes disjoint assignments. It reports differences in asset, copy, CTA, scope and served window. If the user asks for another experiment, it proposes one change, holds the other conditions fixed, and checks quoted costs, distinct eligible sample sizes and earliest report dates where the inputs support them.
5. `main.mjs` writes the required CSV, the evidence and reasoning summaries, and full structured run traces. It leaves unsupported money open and keeps proposed test spend separate from rollout spend.
6. `evaluation/main.mjs` checks case coverage and CSV/trace agreement, reconstructs measured outcomes and guardrails independently, checks cutoff, current caps, spend and key comparison constraints, then records one verdict per case. It binds both reports to the exact CSV with SHA-256.

## Reproducibility and qualitative limits

- The source files and creative notes are versioned inputs to the run. Keep the same dataset and the same notes when comparing hashes.
- Divisible media assumes that historical qualifying outcomes per media dollar remain stable up to the applicable cap. A fixed reservation's forecast uses the same assumption and rounds qualifying counts down to whole outcomes.
- The local evaluator checks published evidence and constraints. It cannot establish the official score or whether every creative interpretation and case-specific explanation is the strongest possible response. Use the worked examples as fixtures and review the low-evidence holds, test feasibility and visual matches before submission.
- To review a clip with FFmpeg, seek to a timestamp inside the window recorded in the trial trace. Enter any corrected observation in `creative-notes.json`, then regenerate both the CSV and evaluator files.

```powershell
# Inspect the exact source frame for the Starbucks pickup selector.
ffmpeg -ss 6.5 -i dataset/media/starbucks/scheduled-pickup-1094349916323568.mp4 -frames:v 1 pickup-frame.png
```

[Official problem statement](https://github.com/interviewstreet/hackerrank-orchestrate-december26/blob/main/problem_statement.md) · [Submission guide](https://github.com/interviewstreet/hackerrank-orchestrate-december26/blob/main/SUBMISSION.md) · [HackerRank challenge](https://www.hackerrank.com/contests/hackerrank-orchestrate-december26/challenges/are-the-campaigns-working)
