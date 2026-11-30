import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { getAddress, parseEther } from "viem";

const { viem, networkHelpers } = await network.connect();

const ONE_DAY = 60 * 60 * 24;

describe("PriceVotingWithdrawal", function () {
  async function deployFixture() {
    const [deployer, alice, bob, carol] = await viem.getWalletClients();

    const token = await viem.deployContract("Token", ["Vote Token", "VOTE", parseEther("1000000")]);

    const now = await networkHelpers.time.latest();
    const votingEnd = BigInt(now + ONE_DAY);

    const voting = await viem.deployContract("PriceVotingWithdrawal", [token.address, votingEnd]);

    for (const w of [alice, bob, carol]) {
      await token.write.transfer([w.account.address, parseEther("1000")]);
      await token.write.approve([voting.address, parseEther("1000")], { account: w.account });
    }

    return { token, voting, votingEnd, deployer, alice, bob, carol };
  }

  const endVoting = (votingEnd: bigint) => networkHelpers.time.increaseTo(votingEnd);
  const endChallenge = async (votingEnd: bigint) =>
    networkHelpers.time.increaseTo(votingEnd + BigInt(ONE_DAY));

  it("deploys", async function () {
    const { token, voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);

    assert.equal(await voting.read.token(), getAddress(token.address));
    assert.equal(await voting.read.votingEnd(), votingEnd);
    assert.equal(await voting.read.challengeEnd(), votingEnd + BigInt(ONE_DAY));
    assert.deepEqual(await voting.read.leader(), [0n, 0n, false]);
    assert.equal(await voting.read.finalized(), false);
  });

  describe("vote", function () {
    it("locks tokens and records weight", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.equal(await voting.read.votesOf([alice.account.address, 100n]), parseEther("50"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("50"));
      assert.equal(await token.read.balanceOf([voting.address]), parseEther("50"));
    });

    it("emits Voted", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.emitWithArgs(
        voting.write.vote([100n, parseEther("50")], { account: alice.account }),
        voting,
        "Voted",
        [getAddress(alice.account.address), 100n, parseEther("50")],
      );
    });

    it("stacks weight from several voters and splits one voter across prices", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("20")], { account: alice.account });
      await voting.write.vote([100n, parseEther("30")], { account: bob.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("80"));
      assert.equal(await voting.read.weightOf([200n]), parseEther("20"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("70"));
      assert.equal(await voting.read.votesOf([alice.account.address, 200n]), parseEther("20"));
    });

    it("costs the same gas no matter how many prices already exist", async function () {
      const { voting, alice, bob, carol } = await networkHelpers.loadFixture(deployFixture);
      const publicClient = await viem.getPublicClient();

      // Same kind of call both times (a first-time voter, a fresh price), so storage
      // costs match. Only the number of existing prices differs: 1 vs 30.
      await voting.write.vote([1n, 1n], { account: alice.account });
      const h1 = await voting.write.vote([1000n, 1n], { account: bob.account });
      const gasFew = (await publicClient.getTransactionReceipt({ hash: h1 })).gasUsed;

      for (let p = 2n; p <= 30n; p++) await voting.write.vote([p, 1n], { account: alice.account });
      const h2 = await voting.write.vote([2000n, 1n], { account: carol.account });
      const gasMany = (await publicClient.getTransactionReceipt({ hash: h2 })).gasUsed;

      assert.equal(gasMany, gasFew);
    });

    it("reverts after votingEnd", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployFixture);
      await endVoting(votingEnd);

      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, 1n], { account: alice.account }),
        voting,
        "VotingEnded",
      );
    });

    it("reverts with a zero amount", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, 0n], { account: alice.account }),
        voting,
        "ZeroAmount",
      );
    });

    it("reverts without enough allowance", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, parseEther("1001")], { account: alice.account }),
        token,
        "InsufficientAllowance",
      );
    });
  });

  describe("withdraw during voting", function () {
    it("returns tokens and lowers the price's weight", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.withdraw([100n, parseEther("20")], { account: alice.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("30"));
      assert.equal(await voting.read.votesOf([alice.account.address, 100n]), parseEther("30"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("30"));
      assert.equal(await token.read.balanceOf([alice.account.address]), parseEther("970"));
    });

    it("emits Withdrawn", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await viem.assertions.emitWithArgs(
        voting.write.withdraw([100n, parseEther("20")], { account: alice.account }),
        voting,
        "Withdrawn",
        [getAddress(alice.account.address), 100n, parseEther("20")],
      );
    });

    it("lets a voter change their mind: withdraw from one price, vote for another", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("60")], { account: alice.account });
      await voting.write.withdraw([100n, parseEther("60")], { account: alice.account });
      await voting.write.vote([200n, parseEther("60")], { account: alice.account });

      assert.equal(await voting.read.weightOf([100n]), 0n);
      assert.equal(await voting.read.weightOf([200n]), parseEther("60"));
    });

    it("reverts when withdrawing more than locked behind that price", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: alice.account });

      // alice has 100 locked in total, but only 50 behind price 100
      await viem.assertions.revertWithCustomErrorWithArgs(
        voting.write.withdraw([100n, parseEther("51")], { account: alice.account }),
        voting,
        "InsufficientLocked",
        [getAddress(alice.account.address), 100n, parseEther("50"), parseEther("51")],
      );
    });

    it("reverts when withdrawing someone else's votes", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      await viem.assertions.revertWithCustomError(
        voting.write.withdraw([100n, 1n], { account: bob.account }),
        voting,
        "InsufficientLocked",
      );
    });

    it("reverts with a zero amount", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await viem.assertions.revertWithCustomError(
        voting.write.withdraw([100n, 0n], { account: alice.account }),
        voting,
        "ZeroAmount",
      );
    });
  });

  describe("withdraw after votingEnd", function () {
    it("returns tokens but leaves the frozen weights alone", async function () {
      const { token, voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await endVoting(votingEnd);

      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      assert.equal(await token.read.balanceOf([alice.account.address]), parseEther("1000"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), 0n);
      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));

      // 100 still wins
      await voting.write.propose([100n]);
      await endChallenge(votingEnd);
      await voting.write.finalize();
      assert.equal(await voting.read.currentTokenPrice(), 100n);
    });

    it("works after finalize too, and still stops a double withdrawal", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await endChallenge(votingEnd);
      await voting.write.finalize();
      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      await viem.assertions.revertWithCustomError(
        voting.write.withdraw([100n, 1n], { account: alice.account }),
        voting,
        "InsufficientLocked",
      );
    });
  });

  describe("propose (challenge phase)", function () {
    it("reverts during voting", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      await viem.assertions.revertWithCustomError(voting.write.propose([100n]), voting, "VotingActive");
    });

    it("reverts after the challenge period", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await endChallenge(votingEnd);

      await viem.assertions.revertWithCustomError(voting.write.propose([100n]), voting, "ChallengeEnded");
    });

    it("accepts the first proposal with weight and emits Proposed", async function () {
      const { voting, votingEnd, deployer, alice } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await endVoting(votingEnd);

      await viem.assertions.emitWithArgs(voting.write.propose([100n]), voting, "Proposed", [
        getAddress(deployer.account.address),
        100n,
        parseEther("50"),
        false,
      ]);
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50"), false]);
    });

    it("rejects a price with no weight", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);
      await endVoting(votingEnd);

      await viem.assertions.revertWithCustomError(voting.write.propose([999n]), voting, "NotHeavier");
    });

    it("lets a heavier price replace the candidate", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("70")], { account: bob.account });
      await endVoting(votingEnd);

      await voting.write.propose([100n]); // someone claims the wrong winner
      await voting.write.propose([200n], { account: bob.account }); // challenged

      assert.deepEqual(await voting.read.leader(), [200n, parseEther("70"), false]);
    });

    it("rejects a lighter price and a repeat of the candidate", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("70")], { account: bob.account });
      await endVoting(votingEnd);
      await voting.write.propose([200n]);

      await viem.assertions.revertWithCustomErrorWithArgs(voting.write.propose([100n]), voting, "NotHeavier", [
        100n,
        parseEther("50"),
        parseEther("70"),
      ]);
      await viem.assertions.revertWithCustomError(voting.write.propose([200n]), voting, "NotHeavier");
    });

    it("records a tie when an equal-weight price is proposed", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await endVoting(votingEnd);

      await voting.write.propose([100n]);
      await voting.write.propose([200n]);

      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50"), true]);
      // the tie is already on record, so a third proposal changes nothing
      await viem.assertions.revertWithCustomError(voting.write.propose([200n]), voting, "NotHeavier");
    });

    it("lets a heavier price break a recorded tie", async function () {
      const { voting, votingEnd, alice, bob, carol } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await voting.write.vote([300n, parseEther("60")], { account: carol.account });
      await endVoting(votingEnd);

      await voting.write.propose([100n]);
      await voting.write.propose([200n]);
      await voting.write.propose([300n]);

      assert.deepEqual(await voting.read.leader(), [300n, parseEther("60"), false]);
    });

    it("uses the weight after withdrawals, not the peak weight", async function () {
      // The case that broke the running-maximum pattern from the previous task.
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await voting.write.withdraw([100n, parseEther("20")], { account: alice.account }); // 100 → 30
      await endVoting(votingEnd);

      await voting.write.propose([100n]);
      await voting.write.propose([200n]); // 40 > 30, challenge succeeds

      assert.deepEqual(await voting.read.leader(), [200n, parseEther("40"), false]);
    });
  });

  describe("finalize", function () {
    it("reverts during voting and during the challenge period", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "ChallengeActive");
      await endVoting(votingEnd);
      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "ChallengeActive");
    });

    it("reverts when called twice", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);
      await endChallenge(votingEnd);
      await voting.write.finalize();

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "AlreadyFinalized");
    });

    it("picks the heaviest price after votes only (no withdrawals)", async function () {
      const { voting, votingEnd, alice, bob, carol } = await networkHelpers.loadFixture(deployFixture);

      // 100: 30 + 25 = 55 · 200: 40 · 300: 50  → 100 wins
      await voting.write.vote([100n, parseEther("30")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await voting.write.vote([300n, parseEther("50")], { account: carol.account });
      await voting.write.vote([100n, parseEther("25")], { account: bob.account });
      await endVoting(votingEnd);

      // proposals arrive in an unhelpful order: lightest first, then the true winner
      await voting.write.propose([200n]);
      await voting.write.propose([300n]);
      await voting.write.propose([100n]);
      await endChallenge(votingEnd);
      await viem.assertions.emitWithArgs(voting.write.finalize(), voting, "PriceFinalized", [100n, parseEther("55")]);

      assert.equal(await voting.read.currentTokenPrice(), 100n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("picks the heaviest price when many distinct prices were voted on (votes only)", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      // prices 1..40, each with weight equal to its own value; 777 gets 41 → strict winner
      for (let p = 1n; p <= 40n; p++) await voting.write.vote([p, p], { account: alice.account });
      await voting.write.vote([777n, 41n], { account: bob.account });
      await endVoting(votingEnd);

      // someone proposes a decent-but-wrong price, the winner's backer challenges
      await voting.write.propose([40n]);
      await voting.write.propose([777n], { account: bob.account });
      await endChallenge(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 777n);
    });

    it("sets the winning price after a withdrawal flips the leader, and emits PriceFinalized", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await voting.write.withdraw([100n, parseEther("20")], { account: alice.account });
      await endVoting(votingEnd);
      await voting.write.propose([200n]);
      await endChallenge(votingEnd);

      await viem.assertions.emitWithArgs(voting.write.finalize(), voting, "PriceFinalized", [
        200n,
        parseEther("40"),
      ]);
      assert.equal(await voting.read.currentTokenPrice(), 200n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("leaves the price at 0 with no votes", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);
      await endChallenge(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("leaves the price at 0 when everyone withdrew", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });
      await endVoting(votingEnd);
      await viem.assertions.revertWithCustomError(voting.write.propose([100n]), voting, "NotHeavier");
      await endChallenge(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
    });

    it("leaves the price at 0 on a recorded tie", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await endVoting(votingEnd);
      await voting.write.propose([100n]);
      await voting.write.propose([200n]);
      await endChallenge(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
    });
  });

  describe("end-to-end against an off-chain model", function () {
    it("finalizes to the true winner after random votes, withdrawals, and proposals", async function () {
      const { voting, votingEnd, alice, bob, carol } = await networkHelpers.loadFixture(deployFixture);
      const voters = [alice, bob, carol];
      const prices = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];

      // Deterministic PRNG so failures are reproducible.
      let seed = 42;
      const rand = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed % n;
      };

      const votes = voters.map(() => new Map<bigint, bigint>());
      const weightOf = (p: bigint) => votes.reduce((sum, m) => sum + (m.get(p) ?? 0n), 0n);

      for (let step = 0; step < 60; step++) {
        const v = rand(voters.length);
        const price = prices[rand(prices.length)];
        const held = votes[v].get(price) ?? 0n;
        const account = voters[v].account;

        if (held > 0n && rand(2) === 0) {
          const amount = BigInt(1 + rand(Number(held)));
          await voting.write.withdraw([price, amount], { account });
          votes[v].set(price, held - amount);
        } else {
          const amount = BigInt(1 + rand(10));
          await voting.write.vote([price, amount], { account });
          votes[v].set(price, held + amount);
        }
      }

      for (const p of prices) assert.equal(await voting.read.weightOf([p]), weightOf(p), `weight of ${p}`);

      await endVoting(votingEnd);

      // Proposers act in a random order; rejected proposals are fine.
      const order = [...prices].sort(() => rand(3) - 1);
      for (const p of order) await voting.write.propose([p]).catch(() => {});

      await endChallenge(votingEnd);
      await voting.write.finalize();

      const weights = prices.map(weightOf);
      const max = weights.reduce((a, b) => (a > b ? a : b), 0n);
      const atMax = prices.filter((_, i) => weights[i] === max);
      const expected = max > 0n && atMax.length === 1 ? atMax[0] : 0n;

      assert.equal(await voting.read.currentTokenPrice(), expected);
    });
  });
});
