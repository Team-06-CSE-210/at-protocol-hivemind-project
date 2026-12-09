# Matching Service

Ranks the accepted offers of one task, and matches the tasks of an assignment round (ADR-012). The coordinator calls it through `MatchingEngine` (`core/protocol/interfaces/internal/matching_engine.ts`) and knows nothing else about it.

| File | What it is |
| --- | --- |
| `weighted_ranking.ts` | `WeightedRanking`: the service, with the weighted ranking of one task (`rank`) |
| `round_assignment.ts` | The matching of an assignment round (`assignRound`): the Hungarian algorithm over the round's tasks and agents |
| `relative_scoring.ts` | The checks and the weighted relative score both share |

## Contract

- **Input:** the scoring criteria (`feature`, `weightPercent`, `better`, and optionally `baseline`) and one candidate per accepted offer with its feature values, as the task type module's `featureValues` returns them.
- **Output:** every candidate with a score from 0 to 1000, best first.
- Criteria and candidates are not mutated. A valid call with no candidates returns `[]`; a single candidate scores 1000.
- Invalid inputs reject with `RankingInputError`: criteria must be nonempty with unique feature names, integer weights from 0 to 100, a positive total weight, and baselines that are integers of 0 or more. Candidate IDs and feature names must be unique within their respective lists, and each candidate must supply every scoring feature as a safe integer. The coordinator then ends the task in `failed`.
- Which criteria apply (feed-owner weights or the task type's defaults) is decided by the coordinator before the call, not here.

## Weighted relative scoring

Each value counts in proportion to the best value of the same feature among the task's offers (ADR-021). This is the linear scale transformation of simple additive weighting (Hwang & Yoon 1981, *Multiple Attribute Decision Making*), with a baseline per criterion.

1. Per criterion, take the best value of the batch: the lowest where lower is better, the highest where higher is. A candidate's goodness is `(best + baseline) / (value + baseline)` where lower is better and `(value + baseline) / (best + baseline)` where higher is: 1 for the best value, a half for a value twice as bad. `baseline` is 0 unless the criterion sets one. If there is nothing to divide by (every value 0 and no baseline), each candidate gets 1.
2. Multiply each goodness by its weight, add the results, and divide by the total weight. Multiply by 1000 and round to an integer. Zero-weight and unselected features do not affect scores.
3. Sort by the rounded score, best first. Ties, including those created by rounding, keep input order, so the coordinator supplies candidates in arrival order.

What follows from it:

- **Small differences stay small.** A fare 2 % higher loses 2 % of the price's weight. Under min-max scaling, which this replaces, the best value took all of a criterion's weight and the worst none, however close they were: 47 cents on a 22 dollar fare counted as much as 26 minutes of waiting.
- **Only the best offer sets the scale.** A candidate's score does not change when a worse one joins or leaves. Under min-max scaling one far outlier flattened every difference among the others.
- **Equal values** get full credit in either direction, and the criterion's weight still counts for all of them.
- **A baseline** is for features whose unit starts near zero, where plain ratios mislead: a pickup in 30 s is not four times as good as one in 2 min. The ride's criteria set 1200 s for the pickup time (`taxi_ride.ts`), so waits compare as 20 min + wait.
- **A best value of 0** without a baseline leaves every other value at 0 on that criterion: a free offer beats every paid one, and the paid ones differ only on the other criteria.
- **Negative values** are outside what a feature is (a count of seconds, meters or cents). A batch with one is moved up until its lowest value is 0, so it still ranks.

A requester app should show the score as a ranking, not as an absolute quality: it says how an offer compares with the best offer of the same task, and scores of different tasks cannot be compared.

## Assignment rounds

`assignRound` takes the auto-mode tasks of one task type whose collection has ended, each with its candidates (option ID, agent, feature values, and whether it is a fallback) in its own ranked order, and returns at most one option per task. A fallback candidate is a quick offer of an agent the coordinator did not ask for a precise one (ADR-013).

1. Every candidate is scored as in a ranking (steps 1 and 2 above), against the best offer of its own task. A task whose offers are all far away therefore counts as much as one with a taxi nearby: what matters is how much worse than its own best each of its offers is.
2. Each agent goes to at most one task, and as many tasks as possible get an option: leaving a task out costs more than any plan's offers together. Among the plans that serve the most tasks, the one with the fewest fallback candidates wins (each costs more than all scores of a plan together), and among those the one with the lowest total of `1 - score / 1000`; equal totals keep each task's own order. So a fallback is taken only where it lets the round serve one more task.
3. It is solved exactly as an assignment problem with the Hungarian algorithm (Kuhn 1955; Munkres 1957), in the O(n²·m) form with potentials: rows are tasks, columns the agents plus one way out per task. 200 tasks and 200 agents take a few milliseconds.

The same checks as `rank` apply; a task ID given twice or an agent with two candidates in one task is a `RankingInputError` too. The coordinator then reports the error and lets those tasks take their offers in ranked order.

## Tests

`tests/services/matching_service/round_assignment.test.ts` covers the round: spreading agents over tasks, serving the most tasks first, fallbacks only where they serve one more task (also against brute force on random rounds), ties, each offer scored against its own task's best, input checks, and the Hungarian algorithm against brute force. `tests/services/matching_service/weighted_ranking.test.ts` covers the scoring rules (proportion to the best, baselines, zeros, a worse candidate changing no score), equal values, ties, input validation and the asynchronous interface. `tests/coordinator/runtime/task_runner.test.ts` also exercises the real matcher in auto and choose modes.

## Swapping it

Another algorithm is a new class or folder implementing `MatchingEngine`, selected in `core/coordinator/main.ts`. If ranking moves into its own process (e.g. Java), `MatchingEngine` gets an `internal.hivemind.*` XRPC lexicon with the same input and output, and the TypeScript side becomes a thin client of that process.
