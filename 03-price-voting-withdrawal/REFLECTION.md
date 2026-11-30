# Reflection: handling leader changes caused by withdrawal

## The strategy: claim-and-challenge, with no loops anywhere

`PriceVotingWithdrawal` doesn't track the leader during voting. It only keeps
the weight of each price (`weightOf[price]`). After voting ends, it resolves the
winner with a short **challenge period**:

| Phase | Time | Calls | Cost |
| --- | --- | --- | --- |
| Voting | `[deploy, votingEnd)` | `vote`, `withdraw` (each updates `weightOf`) | O(1) |
| Challenge | `[votingEnd, votingEnd + 1 day)` | `propose(price)` (weights are frozen) | O(1) |
| Settled | `[votingEnd + 1 day, …)` | `finalize()` once | O(1) |

`withdraw` is allowed in every phase. After `votingEnd` it only returns tokens
and never touches `weightOf`, so the result can't change after voting closes.

`propose(price)` checks the claim against **only the current candidate**:

- `weightOf[price] > candidateWeight` → `price` becomes the candidate (and any tie is cleared)
- `weightOf[price] == candidateWeight`, different price → a tie is recorded
- anything else → `NotHeavier` revert

When the window closes, `finalize()` sets `currentTokenPrice` to the candidate.
If there's no candidate or a recorded tie, it leaves the price at 0, the same
rule as the previous task.

**No function has a loop**, so no voter can make anyone else's transaction more
expensive. The test `"costs the same gas no matter how many prices already exist"`
checks this: the same vote costs exactly the same gas whether 1 or 30 other
prices exist.

### Why this gives the right answer

Weights are frozen once the challenge phase starts, and each accepted proposal
must be strictly heavier than the one before it. So the final candidate is the
heaviest price **that anyone proposed**. As long as someone proposes the true
heaviest price (or one tied with it), the result is correct.

The assumption is that at least one honest or self-interested party shows up
during the window. That's a reasonable assumption: supporters of the real winner
have a direct reason to propose it, it costs one cheap transaction, and anyone
can work out the true weights off-chain from the `Voted` / `Withdrawn` events.

## Why not the other approaches

1. **Running maximum (previous task).** It's wrong once weights can go down.
   See below.
2. **On-chain max-heap (my first submission).** It's always correct with no
   extra phase, but every vote or withdrawal runs a sift loop whose length grows
   with the number of distinct prices. Voters control that number: one voter can
   open thousands of 1-wei prices and make everyone else's transactions more
   expensive. Logarithmic growth is still growth that voters control, so I
   dropped it.
3. **Sorted linked list with caller-supplied hints.** It can be O(1) on-chain,
   but every caller has to compute neighbors off-chain. Two transactions that
   race make each other's hints stale and revert, so honest voters get griefed.
   Claim-and-challenge needs off-chain work only from proposers, and only once,
   after the weights are already frozen.

## Why the previous task's pattern fails here

The previous contract kept a running maximum (`_leaderPrice`, `_leaderWeight`,
`_tied`) and on each vote compared only the price that just changed. That only
works if weights never go down, because then the price that just grew is the
only one that can become the new maximum.

With withdrawals:

- 100 has weight 50 and 200 has weight 40, so 100 leads. Alice withdraws 20
  from 100, which drops it to 30.
- The running maximum still says "100 / 50", but the real leader is 200.
- Repairing it means finding the next-heaviest price. That requires either a
  scan over every price (unbounded, voter-controlled iteration) or a sorted
  structure (the heap's log-n loops, or a hinted list).

Claim-and-challenge avoids the problem. While weights are still changing, it
never tries to know the leader. Once they're frozen, checking "is this heavier
than the current candidate?" is a single comparison. The tests
`"uses the weight after withdrawals, not the peak weight"` and the random
end-to-end test (60 random votes and withdrawals, then proposals in a random
order, compared against a simple model in the test) cover exactly this.
