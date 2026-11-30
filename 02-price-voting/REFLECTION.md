# Reflection: what if voters could withdraw before `votingEnd`?

## How the contract tracks the winner

`PriceVoting` never searches for the winning price. It keeps a running maximum
(`_leaderPrice`, `_leaderWeight`, plus a `_tied` flag) and updates it in `vote()`
by comparing **only the price that just changed** against the current leader.

That shortcut is correct for exactly one reason: **weights only ever go up.** If
`weightOf[p]` can only grow, the only price that can newly become the maximum is
the one that just grew. Every other price is unchanged and was already at or
below the leader.

Mid-voting withdrawal breaks that rule. There are two ways to implement it, and
both break the leader.

## Option A: withdraw without lowering `weightOf[price]`

The voter gets their tokens back, but the weight they added stays.

- `weightOf[price]` and `_leaderWeight` now count tokens that are no longer locked.
- This is a free double-vote. Vote 100 tokens, withdraw them, send them to a
  second wallet, vote again, and repeat. One wallet's worth of tokens can push
  any price to any weight.
- The rule that the sum of all `weightOf` equals the tokens the contract holds
  is no longer true, so `finalize()` reports a weight that was never really locked.

## Option B: withdraw and lower `weightOf[price]`

Now each price's weight is correct, but `_leaderPrice` / `_leaderWeight` go
**stale** whenever the withdrawal comes from the leading price:

- Say 100 has weight 50, 200 has weight 40, and the leader is 100. Alice
  withdraws 20 from 100, so 100 drops to 30.
- The real winner is now 200, but nothing in `withdraw()` knows that. To find
  the new maximum you would have to scan every price that has any weight.
- **The option space is all of `uint256`**, and the contract keeps no list of
  the prices it has seen. There is nothing to scan. Even if we stored such a list,
  scanning it is unbounded gas: an attacker could spam thousands of 1-wei votes
  on different prices until `withdraw()` (or `finalize()`) runs out of gas.
- `_tied` goes wrong the same way. A withdrawal can create a tie, or break one,
  between two prices that weren't touched in that call.

So `finalize()` would set `currentTokenPrice` to `_leaderPrice`, which may no
longer be the price with the most tokens behind it.

## In short

The state variable that breaks is the **leader**: `_leaderPrice` / `_leaderWeight`
(and `_tied`). It is kept correct incrementally, which only works while
`weightOf` can never decrease. Allowing withdrawal leaves two choices: let
`weightOf` overcount and allow double voting, or let `weightOf` decrease and let
the leader go stale with no bounded way to recompute it. Fixing this needs a data
structure that can find the maximum after a value goes down. That is the next
lesson's problem.
