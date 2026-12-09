# Task lifecycle

The task lifecycle is Hivemind's action interface (the ROS `.action` analogue): the request is the goal, the assignment is the accepted goal, `agent.progress` records are the feedback, and `completed` or `failed` is the result. There is no method for it. The lifecycle runs entirely on records written into spaces, and this file is its definition.

Record names below drop the `com.hivemind-network.` prefix.

## Phases

The coordinator keeps the phase in `coordinator.taskState` (record key `self`) in the task space.

| Phase | Entered when | Coordinator does | Leaves to |
| --- | --- | --- | --- |
| `collecting` | The coordinator reads a valid `requester.request` in the request intake space and at least one feed matches. | Creates the task space with the requester as member, writes `taskState` with its `search`, writes one `coordinator.dispatch` per matched feed, naming the agents that may answer ([Pre-filtered dispatch](#pre-filtered-dispatch)). | `awaitingSelection` (choose mode) or `assigned` (auto mode) once `respondBy` passes or every agent named has answered, at the next assignment round where the coordinator runs them ([Assignment rounds](#assignment-rounds)); if no offer was accepted or no agent that accepted is free, the next batch of the search, or `noOffers` after the last; `failed` if the accepted offers cannot be ranked. |
| `awaitingSelection` | Ranking is done in choose mode. | Writes the ranked `options` and `selectBy` into `taskState`, leaving out agents that hold another task or may no longer read any of the task's feeds. | `assigned` on a valid `requester.selection`; `noOffers` if no option's agent is free by then; `expired` once `selectBy` passes. |
| `assigned` | The best offer (auto) or the selected one (choose) wins, from an agent that may still read one of the task's feeds and holds no other active task (see [One task per agent](#one-task-per-agent)). | Writes `coordinator.assignment`, adds the winning agent to the task space, clears `options`, sets `assignedAgent`, deletes all dispatches of the task. | `completed` or `failed` when the assigned agent writes `agent.progress` with that status; `failed` also when the agent writes no progress at all within the coordinator's start window (a coordinator setting, 60 s by default; ADR-010). |

End phases: `completed`, `failed`, `cancelled`, `noCoverage`, `noOffers`, `expired`. Once a task reaches one, nobody writes to its space any more, except the coordinator repeating the end phase until the space shows it (see [Failed writes](#failed-writes)). In TypeScript the list is `END_PHASES` in `core/protocol/interfaces/internal/task_phases.ts`.

| End phase | Cause |
| --- | --- |
| `noCoverage` | No feed accepts the task type and covers its routing points (for rides, the pickup), and, for a feed that covers whole tasks (`coversWholeTask`, ADR-014), every place of the task (for rides, pickup and drop-off), so nothing is dispatched. The task space is still created so the requester can read this phase. |
| `noOffers` | The last batch of the search closed without an accepted offer, or every agent that accepted holds another task when the coordinator assigns; or no agent was free to ask at all. `taskState#search` shows how many agents were asked. |
| `expired` | Choose mode, and the requester did not select before `selectBy`. |
| `cancelled` | The requester deleted its `requester.request` before an end phase. |
| `completed` | Reported by the assigned agent. |
| `failed` | Reported by the assigned agent (`failureReason: agentReported`); the assigned agent wrote no progress within the start window (`agentDidNotStart`, ADR-010); the assigned agent had started, reported itself available again and wrote no further progress within the abandon window (`agentAbandoned`, ADR-024); or the coordinator could not rank the accepted offers, invalid criteria or feature values (`offersNotRankable`). Only after `agentReported` is an agent report still to come. |

## Deadlines

- `respondBy` = dispatch time + the longest `answerWindowMs` among the matched feeds, with assignment rounds at least 1.5 intervals (a coordinator setting), capped by the request's `maxWaitMs`. Each batch of the search gets its own.
- Collection ends early once every agent the dispatch names has written an offer (accept or decline). A withdrawn (deleted) offer is no answer.
- `selectBy` = ranking time + the coordinator's selection window (a coordinator setting, not part of the protocol).

## Pre-filtered dispatch

The coordinator asks only the agents that fit a task best (ADR-017), and more of them while none takes it.

1. Agents report their state as `agent.status` in the offer intake: available or busy, a position rounded to about 500 m, and their capacity in the task type's terms (a ride: seats). They replace it at a fixed interval and whenever an assignment starts or ends.
2. For a new task the coordinator ranks the eligible agents that are not assigned elsewhere: those whose status says available by the task type's fit (a ride: distance to the pickup, with seats enough), then those without a known status. The dispatch names the first batch (`candidates`, 20 by default). Only they may answer.
3. If none of them takes the task, the next batch names twice as many, keeps the earlier ones and their answers, and the dispatch gets a new `respondBy`. After the third batch the task ends in `noOffers`. `taskState#search` shows the batch, the number of batches and how many agents were asked.
   With assignment rounds, each batch lasts until a round, also one that finds no agent to add (none free yet, or every free one asked already): the search widens only after a round that could not assign the task, so three batches take two to three intervals, and an agent freed meanwhile is asked by the next batch. A batch that names no one new does not write the dispatch again; one that names no one at all writes none.
4. Under load the batches shrink, to no fewer than 10 agents in the first (a coordinator setting). A request with `widestSearch` starts at the last batch, e.g. when the requester keeps a request the widest search found no agent for.

## Two-step offers

A task type may let agents answer in two steps (ADR-013), so that costly look-ups (a ride: a road route) are made by a few agents only.

1. Agents answer the dispatch with a quick offer (`agent.offer#precision: quick`), e.g. estimated in straight lines. Quick offers are terms the agent commits to like any other.
2. When collection of quick offers ends (`respondBy`, or every agent named answered), the coordinator ranks every accepted offer and asks the agents of the best quick ones for precise offers: it updates the dispatches with `refine` (the agents, and a new `respondBy`). How many agents: what the budget per minute of the task type has left, shared by the tasks waiting for this, at most the task type's maximum (ride: 200 a minute, 3 agents, 3 s).
3. The agents asked write their precise offer (`precision: precise`) in place of the quick one until `refine.respondBy`; collection ends early once all of them have answered. Only they may still answer, even when the quick offers ended early and `respondBy` has not passed yet.
4. Then the offers that count are those of the agents asked (precise, or quick if they did not answer) and the precise offers of everyone else. Quick offers of agents not asked drop out, but stay as a fallback: they are taken only where no offer that counts can serve the task, for example when the agents asked went to other tasks. In a round, a fallback is planned only where it lets the round serve one more task. With no budget left, no one is asked and all offers count as they are.

Agents that answer precisely right away are never asked. A task type without two-step offers works as before.

## Assignment rounds

A coordinator may assign in rounds (ADR-012): every `assignmentIntervalMs` (a coordinator setting, 10 s by default), at the multiples of it since 1970, it takes every task whose collection has ended at once. Until then such a task stays in `collecting`, past its `respondBy`; it waits at most one interval.

- Auto mode first, all tasks of a task type together: each gets one offer, each agent goes to at most one task, as many tasks as possible get an offer, and among the plans that serve that many, the one whose offers score best over the round wins. Values are compared over the whole round, so a pickup in two minutes counts the same in every task.
- Then choose mode: the options leave out the agents auto mode took in the same round.
- A task left without an offer ends in `noOffers`, as before.
- With `assignmentIntervalMs` 0, every task is assigned as soon as its collection ends.

## Who learns what

- **Requester**: reads `taskState`, `assignment` and `agent.progress` in its task space. It knows the task space address from the moment it writes the request, because it chose the task ID.
- **Agents**: see only dispatches, with coarsened locations and no requester, and which agents a dispatch names. When the task is assigned, the coordinator closes each dispatch by naming the winner (`dispatch#assignedAgent`, ADR-018), after the winner joined the task space; the winner opens the task space, and the other agents know they lost without asking for it. So every agent that reads the feed learns which agent won a task, nothing about the requester. The coordinator deletes the dispatches once the task ends, and at once when it ends without an assignment: a dispatch deleted without naming a winner means the call for offers is over without one, and an agent that accepted then looks at the task space once (refused means lost, ADR-016).
- **Coordinator**: also learns each agent's coarse position and whether it is free, from its `agent.status`.
- **Winning agent**: verifies the assignment's attestation against a coordinator it trusts before acting. The assignment carries the exact request.

## Rules readers enforce

A PDS grants access per space, not per collection. Readers therefore drop records written by the wrong role; the allowed writers per collection are in `type_definition/policy_types/`. In particular:

- The coordinator ignores a `selection` from anyone but the task's requester, and `progress` from anyone but the assigned agent.
- Agents and requesters ignore `taskState`, `assignment` and `dispatch` records not written by the coordinator.
- The coordinator ignores offers at or after `respondBy`, offers from agents the dispatch does not name (`dispatch#candidates`), and offers with `decision: accept` but no payload. An agent asked for a precise offer (`dispatch#refine`) may answer until the refinement's `respondBy`.
- A `requester.request` record is read once. Changing it later, even to a new task ID, does nothing; to change a request, the requester deletes it (which cancels the task) and writes a new one.
- An `agent.offer` record belongs to the task it was first written for, as long as it is the agent's current offer for that task. Changing it to name another task does nothing. A new offer for the same task replaces the agent's earlier one; the earlier record is then no longer tied to the task, and changing it counts as a new offer.

## One task per agent

An agent holds at most one active task: from its assignment until the task reaches an end phase. The coordinator checks this as the last step before it assigns, and reserves the agent in the same step, so two tasks that close at the same moment cannot both take one agent (ADR-008).

- Auto mode: the best offer from an agent that is still free wins. Offers from agents busy with another task are skipped.
- Choose mode: the options leave out agents that hold another task when ranking ends. If the selected agent has taken another task since, the next free option in ranked order is assigned instead.
- An agent that lost its access to every feed of the task since it offered (its operator or itself suspended, a private feed's allowlist changed) is skipped like a busy one, in both modes.
- With no free agent left, the task ends in `noOffers`.
- An agent may offer on several tasks at once. Once it is assigned one, its other offers are skipped. It should also answer those tasks again with a decline (`declineReason` `busy`), which replaces its accept: a decline counts as an answer, so the tasks can close early. Deleting the offer instead only withdraws it, and the task then waits for the agent's answer until `respondBy`.

## Failed writes

The coordinator stores every phase change before it writes it into the spaces. If a write fails (a space host cannot be reached), it tries again, after one second at first and then with a doubling delay of at most one minute, and again after a restart, until the spaces show the stored phase. Every write it makes can be repeated without changing the result.

- Participants may see a phase late, but never one the coordinator has not decided.
- Deadlines (`respondBy`, `selectBy`) run on the stored phase, not on what a space shows. A choose-mode requester whose options appear late has correspondingly less time to select.
- Each assignment is billed once, however often its writes are repeated.
- An offer the coordinator fails to store is tried again with the same delays while it can still count: until its task stops collecting, and at most ten minutes (the longest answer window) after it arrived.
