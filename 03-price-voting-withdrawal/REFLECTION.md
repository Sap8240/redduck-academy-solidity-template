# Reflection: handling leader changes caused by withdrawal

## The strategy: an on-chain max-heap ordered by weight

`PriceVotingWithdrawal` keeps every price that currently has non-zero weight in
a binary max-heap (`_heap`), with an index map (`_heapPos`) so a price can be
found in O(1).

| Operation | What happens to the heap | Cost |
| --- | --- | --- |
| `vote(price, amount)` | weight goes up → insert if new, then **sift up** | O(log n) |
| `withdraw(price, amount)` during voting | weight goes down → **sift down**, or **remove** if it hits 0 | O(log n) |
| `leader()` | read the root | O(1) |
| `withdraw` after `votingEnd` | nothing, because weights are frozen | O(1) |

`n` is the number of prices that currently have weight, not the number ever
proposed, because zero-weight prices are removed.

**Ties** cost nothing extra. In a max-heap every node is ≤ its parent. So if any
price has the same weight as the root, its parent equals the root too, and so
on all the way up. That means one of the root's two children has the same
weight. `leader()` checks `_heap[1]` and `_heap[2]` and reports `tied`.
`finalize()` leaves the price unchanged on a tie or when there are no votes,
just like the previous task.

**Call order:** vote and withdraw freely until `votingEnd`. After that,
`leader()` is the final answer and `finalize()` writes it to `currentTokenPrice`.
There is no settlement step and no challenge window. Withdrawing after
`votingEnd` only returns tokens and never changes the result.

## Why this design and not the others

I considered three ways to find the leader after a withdrawal:

1. **Claim-and-challenge after voting ends.** Weights freeze at `votingEnd`.
   Anyone can then propose a price as the winner, and others can replace it
   with a heavier one during a challenge window. Every call is O(1), but it adds
   a settlement phase and a waiting period. It also depends on someone honest
   actually showing up to challenge. If nobody does, a wrong answer stands.
2. **Sorted linked list with caller-supplied hints.** Also O(1) per call, and
   the head is always the leader. The catch is that every `vote`/`withdraw`
   caller has to compute the right neighbors off-chain. If two transactions
   race, the hint goes stale and the call reverts. This makes the contract
   harder to call and harder to test.
3. **Max-heap (chosen).** Correct at every moment and needs no off-chain
   help, no trusted caller and no extra phase. The leader is readable the
   moment voting ends. The price is O(log n) storage writes per vote or
   withdrawal.

I picked the heap because it keeps the contract **self-contained**: the answer
is always correct on-chain, the interface stays as simple as the previous task
(`vote`, `withdraw`, `leader`, `finalize`), and there's no liveness assumption.

**Gas trade-off.** Someone could spam the heap with many 1-wei votes on
different prices to make other voters' calls more expensive. Because the cost
grows with log n, a million spam prices only means about 20 levels of
swapping. Each spam price also costs the attacker a transaction. And if they
withdraw the spam, those prices are removed from the heap again.

## Why the previous task's pattern fails here

The previous contract kept a **running maximum** (`_leaderPrice`,
`_leaderWeight`, `_tied`). On each vote it compared only the price that just
changed against the current leader. That is correct only if **weights never
go down**, because then the price that just grew is the only one that can
become the new maximum.

Withdrawal breaks that assumption:

- Say 100 has weight 50 and 200 has weight 40, so 100 leads. Alice withdraws
  20 from 100, which drops it to 30.
- The running maximum still says "100 / 50", but the real leader is 200.
- To fix it you would have to find the next-heaviest price. The old contract
  has no record of the other prices, and any `uint256` can be a price, so
  there's nothing to scan. Even if it kept a list, scanning it would be
  unbounded gas that an attacker could push past the block limit.
- `_tied` breaks the same way. A withdrawal can create a tie, or break one,
  between prices that weren't part of that call.

The heap solves this because it always knows who's next: a withdrawal pushes
the old leader down, and the runner-up rises to the root in at most log n swaps.
The test `"hands the lead to the runner-up when the leader loses weight"` is
exactly this scenario. The random test checks the heap against a simple model
kept in the test after each of 60 steps.
