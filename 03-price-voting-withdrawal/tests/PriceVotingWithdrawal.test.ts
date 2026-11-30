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

  async function endVoting(votingEnd: bigint) {
    await networkHelpers.time.increaseTo(votingEnd);
  }

  it("deploys", async function () {
    const { token, voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);

    assert.equal(await voting.read.token(), getAddress(token.address));
    assert.equal(await voting.read.votingEnd(), votingEnd);
    assert.deepEqual(await voting.read.leader(), [0n, 0n, false]);
    assert.equal(await voting.read.candidateCount(), 0n);
  });

  describe("vote", function () {
    it("locks tokens and records weight", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.equal(await voting.read.votesOf([alice.account.address, 100n]), parseEther("50"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("50"));
      assert.equal(await token.read.balanceOf([voting.address]), parseEther("50"));
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50"), false]);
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
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("80"), false]);
    });

    it("moves the leader when another price overtakes it", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("51")], { account: bob.account });

      assert.deepEqual(await voting.read.leader(), [200n, parseEther("51"), false]);
    });

    it("reports a tie", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });

      const [, weight, tied] = await voting.read.leader();
      assert.equal(weight, parseEther("50"));
      assert.equal(tied, true);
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

    it("hands the lead to the runner-up when the leader loses weight", async function () {
      // The case that breaks the "running maximum" pattern from the previous task.
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50"), false]);

      await voting.write.withdraw([100n, parseEther("20")], { account: alice.account });

      assert.deepEqual(await voting.read.leader(), [200n, parseEther("40"), false]);
    });

    it("removes a price from the candidates when its weight reaches 0", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("10")], { account: bob.account });
      assert.equal(await voting.read.candidateCount(), 2n);

      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      assert.equal(await voting.read.candidateCount(), 1n);
      assert.deepEqual(await voting.read.leader(), [200n, parseEther("10"), false]);
    });

    it("leaves no leader when everyone withdraws", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      assert.deepEqual(await voting.read.leader(), [0n, 0n, false]);
      assert.equal(await voting.read.candidateCount(), 0n);
    });

    it("lets a price come back after being removed", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("10")], { account: bob.account });
      await voting.write.vote([100n, parseEther("20")], { account: alice.account });

      assert.deepEqual(await voting.read.leader(), [100n, parseEther("20"), false]);
      assert.equal(await voting.read.candidateCount(), 2n);
    });

    it("lets a voter change their mind: withdraw from one price, vote for another", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("60")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await voting.write.withdraw([100n, parseEther("60")], { account: alice.account });
      await voting.write.vote([200n, parseEther("60")], { account: alice.account });

      assert.deepEqual(await voting.read.leader(), [200n, parseEther("110"), false]);
    });

    it("creates a tie by withdrawing", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await voting.write.withdraw([100n, parseEther("10")], { account: alice.account });

      const [, weight, tied] = await voting.read.leader();
      assert.equal(weight, parseEther("40"));
      assert.equal(tied, true);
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

  describe("after votingEnd", function () {
    it("lets voters withdraw without changing the result", async function () {
      const { token, voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await endVoting(votingEnd);

      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      assert.equal(await token.read.balanceOf([alice.account.address]), parseEther("1000"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), 0n);
      // frozen: 100 still wins
      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50"), false]);

      await voting.write.finalize();
      assert.equal(await voting.read.currentTokenPrice(), 100n);
    });

    it("still stops a voter withdrawing twice", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await endVoting(votingEnd);
      await voting.write.withdraw([100n, parseEther("50")], { account: alice.account });

      await viem.assertions.revertWithCustomError(
        voting.write.withdraw([100n, 1n], { account: alice.account }),
        voting,
        "InsufficientLocked",
      );
    });
  });

  describe("finalize", function () {
    it("reverts before votingEnd", async function () {
      const { voting } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "VotingActive");
    });

    it("reverts when called twice", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);
      await endVoting(votingEnd);
      await voting.write.finalize();

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "AlreadyFinalized");
    });

    it("sets the winning price, accounting for withdrawals, and emits PriceFinalized", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      await voting.write.withdraw([100n, parseEther("20")], { account: alice.account });
      await endVoting(votingEnd);

      await viem.assertions.emitWithArgs(voting.write.finalize(), voting, "PriceFinalized", [
        200n,
        parseEther("40"),
      ]);
      assert.equal(await voting.read.currentTokenPrice(), 200n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("leaves the price at 0 with no votes", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployFixture);
      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("leaves the price at 0 on a tie", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
    });
  });

  describe("heap stays correct under a random sequence of votes and withdrawals", function () {
    it("matches a simple off-chain model after every step", async function () {
      const { voting, alice, bob, carol } = await networkHelpers.loadFixture(deployFixture);
      const voters = [alice, bob, carol];
      const prices = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];

      // Deterministic PRNG so failures are reproducible.
      let seed = 42;
      const rand = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed % n;
      };

      // model: votes[voterIdx][price]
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

        const weights = prices.map(weightOf);
        const max = weights.reduce((a, b) => (a > b ? a : b), 0n);
        const atMax = prices.filter((_, i) => weights[i] === max);
        const nonZero = weights.filter((w) => w > 0n).length;

        const [lPrice, lWeight, lTied] = await voting.read.leader();
        assert.equal(lWeight, max, `step ${step}: weight`);
        assert.equal(await voting.read.candidateCount(), BigInt(nonZero), `step ${step}: count`);
        if (max > 0n) {
          assert.ok(atMax.includes(lPrice), `step ${step}: leader ${lPrice} not among ${atMax}`);
          assert.equal(lTied, atMax.length > 1, `step ${step}: tied`);
        }
      }
    });
  });
});
