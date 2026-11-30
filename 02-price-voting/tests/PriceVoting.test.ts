import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { getAddress, parseEther } from "viem";

const { viem, networkHelpers } = await network.connect();

const ONE_DAY = 60 * 60 * 24;

// Numbers in comments like (#3) refer to the scenario list in TASK.md.
describe("PriceVoting", function () {
  async function deployVotingFixture() {
    const [deployer, alice, bob, carol] = await viem.getWalletClients();

    const token = await viem.deployContract("Token", ["Vote Token", "VOTE", parseEther("1000000")]);

    const now = await networkHelpers.time.latest();
    const votingEnd = BigInt(now + ONE_DAY);

    const voting = await viem.deployContract("PriceVoting", [token.address, votingEnd]);

    // give voters some tokens and approve the voting contract
    for (const w of [alice, bob, carol]) {
      await token.write.transfer([w.account.address, parseEther("1000")]);
      await token.write.approve([voting.address, parseEther("1000")], { account: w.account });
    }

    return { token, voting, votingEnd, deployer, alice, bob, carol };
  }

  /** Jump the chain clock to votingEnd so voting is over. */
  async function endVoting(votingEnd: bigint) {
    await networkHelpers.time.increaseTo(votingEnd);
  }

  describe("deployment", function () {
    it("stores the token and the voting end", async function () {
      const { token, voting, votingEnd } = await networkHelpers.loadFixture(deployVotingFixture);

      assert.equal(await voting.read.token(), getAddress(token.address));
      assert.equal(await voting.read.votingEnd(), votingEnd);
      assert.equal(await voting.read.finalized(), false);
      assert.equal(await voting.read.currentTokenPrice(), 0n);
      assert.deepEqual(await voting.read.leader(), [0n, 0n]);
    });
  });

  describe("vote", function () {
    it("records a single vote", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("50"));
    });

    it("emits Voted", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await viem.assertions.emitWithArgs(
        voting.write.vote([100n, parseEther("50")], { account: alice.account }),
        voting,
        "Voted",
        [getAddress(alice.account.address), 100n, parseEther("50")],
      );
    });

    it("pulls the tokens from the voter into the contract", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      assert.equal(await token.read.balanceOf([alice.account.address]), parseEther("950"));
      assert.equal(await token.read.balanceOf([voting.address]), parseEther("50"));
    });

    it("sets the leading price and weight on a single vote (#1)", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50")]);
    });

    it("stacks weight when two voters pick the same price (#2)", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([100n, parseEther("30")], { account: bob.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("80"));
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("80")]);
      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("50"));
      assert.equal(await voting.read.lockedOf([bob.account.address]), parseEther("30"));
    });

    it("picks the price with more weight when two voters disagree (#3)", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("70")], { account: bob.account });

      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.equal(await voting.read.weightOf([200n]), parseEther("70"));
      assert.deepEqual(await voting.read.leader(), [200n, parseEther("70")]);
    });

    it("splits one voter's stake across two prices (#4)", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("20")], { account: alice.account });

      assert.equal(await voting.read.lockedOf([alice.account.address]), parseEther("70"));
      assert.equal(await voting.read.weightOf([100n]), parseEther("50"));
      assert.equal(await voting.read.weightOf([200n]), parseEther("20"));
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50")]);
    });

    it("moves the leader when another price overtakes it (#5)", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("40")], { account: bob.account });
      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50")]);

      // bob tops up 200 to 41 + 40 = 81 > 50
      await voting.write.vote([200n, parseEther("41")], { account: bob.account });
      assert.deepEqual(await voting.read.leader(), [200n, parseEther("81")]);
    });

    it("keeps the current leader on a tie (#6)", async function () {
      const { voting, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });

      assert.deepEqual(await voting.read.leader(), [100n, parseEther("50")]);
    });

    it("reverts after votingEnd (#7)", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await endVoting(votingEnd);

      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, parseEther("1")], { account: alice.account }),
        voting,
        "VotingEnded",
      );
    });

    it("reverts with a zero amount (#8)", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, 0n], { account: alice.account }),
        voting,
        "ZeroAmount",
      );
    });

    it("reverts when the voter has not approved enough tokens (#9)", async function () {
      const { token, voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      // alice approved 1000; ask for more than that
      await viem.assertions.revertWithCustomError(
        voting.write.vote([100n, parseEther("1001")], { account: alice.account }),
        token,
        "InsufficientAllowance",
      );
      assert.equal(await voting.read.lockedOf([alice.account.address]), 0n);
    });
  });

  describe("finalize", function () {
    it("reverts before votingEnd (#10)", async function () {
      const { voting } = await networkHelpers.loadFixture(deployVotingFixture);

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "VotingActive");
    });

    it("reverts when called twice (#11)", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployVotingFixture);

      await endVoting(votingEnd);
      await voting.write.finalize();

      await viem.assertions.revertWithCustomError(voting.write.finalize(), voting, "AlreadyFinalized");
    });

    it("sets currentTokenPrice and finalized, and emits PriceFinalized (#12)", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("70")], { account: bob.account });
      await endVoting(votingEnd);

      await viem.assertions.emitWithArgs(voting.write.finalize(), voting, "PriceFinalized", [
        200n,
        parseEther("70"),
      ]);
      assert.equal(await voting.read.currentTokenPrice(), 200n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("succeeds with no votes and leaves the price at 0 (#13)", async function () {
      const { voting, votingEnd } = await networkHelpers.loadFixture(deployVotingFixture);

      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("succeeds on a tie and leaves the price at 0 (#14)", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 0n);
      assert.equal(await voting.read.finalized(), true);
    });

    it("breaks a tie when a third price overtakes both", async function () {
      const { voting, votingEnd, alice, bob, carol } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await voting.write.vote([300n, parseEther("60")], { account: carol.account });
      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 300n);
    });

    it("breaks a tie when one of the tied prices gets more weight", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("50")], { account: bob.account });
      await voting.write.vote([100n, parseEther("1")], { account: bob.account });
      await endVoting(votingEnd);
      await voting.write.finalize();

      assert.equal(await voting.read.currentTokenPrice(), 100n);
    });
  });

  describe("claim", function () {
    it("reverts before votingEnd (#15)", async function () {
      const { voting, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });

      await viem.assertions.revertWithCustomError(
        voting.write.claim({ account: alice.account }),
        voting,
        "VotingActive",
      );
    });

    it("reverts when the caller has nothing locked (#16)", async function () {
      const { voting, votingEnd, carol } = await networkHelpers.loadFixture(deployVotingFixture);

      await endVoting(votingEnd);

      await viem.assertions.revertWithCustomError(
        voting.write.claim({ account: carol.account }),
        voting,
        "NothingToClaim",
      );
    });

    it("returns the locked tokens and zeroes the locked balance (#17)", async function () {
      const { token, voting, votingEnd, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([200n, parseEther("20")], { account: alice.account });
      await endVoting(votingEnd);

      await viem.assertions.emitWithArgs(voting.write.claim({ account: alice.account }), voting, "Claimed", [
        getAddress(alice.account.address),
        parseEther("70"),
      ]);
      assert.equal(await token.read.balanceOf([alice.account.address]), parseEther("1000"));
      assert.equal(await voting.read.lockedOf([alice.account.address]), 0n);
    });

    it("works whether or not finalize has been called", async function () {
      const { voting, votingEnd, alice, bob } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await voting.write.vote([100n, parseEther("10")], { account: bob.account });
      await endVoting(votingEnd);

      await voting.write.claim({ account: alice.account }); // before finalize
      await voting.write.finalize();
      await voting.write.claim({ account: bob.account }); // after finalize

      assert.equal(await voting.read.currentTokenPrice(), 100n);
      assert.equal(await voting.read.lockedOf([alice.account.address]), 0n);
      assert.equal(await voting.read.lockedOf([bob.account.address]), 0n);
    });

    it("cannot be called twice (#18)", async function () {
      const { voting, votingEnd, alice } = await networkHelpers.loadFixture(deployVotingFixture);

      await voting.write.vote([100n, parseEther("50")], { account: alice.account });
      await endVoting(votingEnd);
      await voting.write.claim({ account: alice.account });

      await viem.assertions.revertWithCustomError(
        voting.write.claim({ account: alice.account }),
        voting,
        "NothingToClaim",
      );
    });
  });
});
