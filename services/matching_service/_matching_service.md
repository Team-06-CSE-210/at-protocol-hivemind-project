# Matching Service

Ranks the accepted offers of one task, and matches the tasks of an assignment round (ADR-012). The coordinator calls it through `MatchingEngine` (`core/protocol/interfaces/internal/matching_engine.ts`) and knows nothing else about it.

| File | What it is |
| --- | --- |
| `weighted_ranking.ts` | `WeightedRanking`: the service, with weighted min-max ranking of one task (`rank`) |
| `round_assignment.ts` | The matching of an assignment round (`assignRound`): the Hungarian algorithm over the round's tasks and agents |
| `min_max_scoring.ts` | The checks and the weighted min-max score both share |

## Contract

- **Input:** the scoring criteria (`feature`, `weightPercent`, `better`) and one candidate per accepted offer with its feature values, as the task type module's `featureValues` returns them.
- **Output:** every candidate with a score from 0 to 1000, best first.
- Criteria and candidates are not mutated. A valid call with no candidates returns `[]`; a single candidate scores 1000.
- Invalid inputs reject with `RankingInputError`: criteria must be nonempty with unique feature names, integer weights from 0 to 100 and a positive total weight. Candidate IDs and feature names must be unique within their respective lists, and each candidate must supply every scoring feature as a safe integer. The coordinator then ends the task in `failed`.
- Which criteria apply (feed-owner weights or the task type's defaults) is decided by the coordinator before the call, not here.

## Weighted min-max scoring

1. Per criterion, scale the candidates' values to 0..1 with `(value - min) / (max - min)`, and use `1 - x` where lower is better. If the values are all equal, give each candidate 1 for that criterion.
2. Multiply each scaled value by its weight, add the results, and divide by the total weight. Multiply by 1000 and round to an integer. For weights totaling 100 this is `1000 × sum(weightPercent / 100 × scaledValue)`; other positive totals are normalized to preserve the 0–1000 scale. Zero-weight and unselected features do not affect scores.
3. Sort by the rounded score, best first. Ties, including those created by rounding, keep input order, so the coordinator supplies candidates in arrival order.

Equal feature values receive full credit in either direction: every candidate is equally best on that feature. Its weight still contributes to the score; it is not redistributed to other features.

Scores compare the offers of one task with each other. The best value of a feature gets its full weight and the worst none, however close they are: pickup times of 120 s and 121 s split the pickup weight as fully as 120 s and 1,200 s. A requester app should show the score as a ranking, not as an absolute quality, and scores of different tasks cannot be compared.

## Assignment rounds

`assignRound` takes the auto-mode tasks of one task type whose collection has ended, each with its candidates (option ID, agent, feature values, and whether it is a fallback) in its own ranked order, and returns at most one option per task. A fallback candidate is a quick offer of an agent the coordinator did not ask for a precise one (ADR-013).

1. Every candidate is scored as in a ranking (steps 1 and 2 above), but each criterion's range is taken over all candidates of the round, so a value counts the same in every task.
2. Each agent goes to at most one task, and as many tasks as possible get an option: leaving a task out costs more than any plan's offers together. Among the plans that serve the most tasks, the one with the fewest fallback candidates wins (each costs more than all scores of a plan together), and among those the one with the lowest total of `1 - score / 1000`; equal totals keep each task's own order. So a fallback is taken only where it lets the round serve one more task.
3. It is solved exactly as an assignment problem with the Hungarian algorithm (Kuhn 1955; Munkres 1957), in the O(n²·m) form with potentials: rows are tasks, columns the agents plus one way out per task. 200 tasks and 200 agents take a few milliseconds.

The same checks as `rank` apply; a task ID given twice or an agent with two candidates in one task is a `RankingInputError` too. The coordinator then reports the error and lets those tasks take their offers in ranked order.

## Tests

`tests/services/matching_service/round_assignment.test.ts` covers the round: spreading agents over tasks, serving the most tasks first, fallbacks only where they serve one more task (also against brute force on random rounds), ties, values compared over the round, input checks, and the Hungarian algorithm against brute force. `tests/services/matching_service/weighted_ranking.test.ts` covers the scoring rules, equal values, ties, input validation and the asynchronous interface. `tests/coordinator/runtime/task_runner.test.ts` also exercises the real matcher in auto and choose modes.

## Swapping it

Another algorithm is a new class or folder implementing `MatchingEngine`, selected in `core/coordinator/main.ts`. If ranking moves into its own process (e.g. Java), `MatchingEngine` gets an `internal.hivemind.*` XRPC lexicon with the same input and output, and the TypeScript side becomes a thin client of that process.
