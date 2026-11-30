import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { getAddress, maxUint256, parseEther, zeroAddress } from "viem";

const { viem, networkHelpers } = await network.connect();

const KEY_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";
const CALLBACK_GAS = 500_000;

// Starter test: the happy path end to end — two deposits, time travel to the
// deadline, a forced VRF response, and a claim. It fails until deposit,
// drawWinner, fulfillRandomWords, and claim work. Don't edit it. Add tests for
// the failure modes and the weighted-pick boundaries in a separate file.
describe("Raffle", function () {
  async function deployFixture() {
    const [deployer, alice, bob] = await viem.getWalletClients();

    const btc = await viem.deployContract("Token", ["Bitcoin", "BTC", parseEther("1000000")]);
    const feed = await viem.deployContract("PriceFeedMock", [8, 60_000n * 10n ** 8n]);

    const coord = await viem.deployContract("VRFCoordinatorMock", [10n ** 17n, 10n ** 9n, 10n ** 15n]);

    await coord.write.createSubscription();
    const [created] = await coord.getEvents.SubscriptionCreated({}, { fromBlock: 0n });
    const subId = created.args.subId as bigint;
    await coord.write.fundSubscription([subId, parseEther("1000000")]);

    const now = await networkHelpers.time.latest();
    const drawTime = BigInt(now + 600);

    const raffle = await viem.deployContract("Raffle", [
      btc.address,
      feed.address,
      drawTime,
      coord.address,
      subId,
      KEY_HASH,
      CALLBACK_GAS,
    ]);
    await coord.write.addConsumer([subId, raffle.address]);

    for (const w of [alice, bob]) {
      await btc.write.transfer([w.account.address, parseEther("100")]);
      await btc.write.approve([raffle.address, parseEther("100")], { account: w.account });
    }

    return { btc, feed, coord, raffle, subId, drawTime, deployer, alice, bob };
  }

  it("runs the full raffle: deposit, draw, weighted winner, claim", async function () {
    const { btc, coord, raffle, drawTime, alice, bob } = await deployFixture();

    // Entry 0: alice (weight 1 BTC). Entry 1: bob (weight 3 BTC).
    await raffle.write.deposit([parseEther("1")], { account: alice.account });
    await raffle.write.deposit([parseEther("3")], { account: bob.account });

    await networkHelpers.time.increaseTo(drawTime);
    await raffle.write.drawWinner();

    const requestId = (await raffle.read.requestId()) as bigint;
    const totalWeight = (await raffle.read.totalWeight()) as bigint;

    // A random word at the top of the range lands in bob's entry (index 1).
    await coord.write.fulfillRandomWordsWithOverride([requestId, raffle.address, [totalWeight - 1n]]);

    const before = (await btc.read.balanceOf([bob.account.address])) as bigint;
    await raffle.write.claim([1n], { account: bob.account });
    const after = (await btc.read.balanceOf([bob.account.address])) as bigint;

    assert.equal(after - before, parseEther("4"));
  });

  // TODO: add the failure-mode and weighted-pick tests from TASK.md.
});

// ---------------------------------------------------------------------------
// Full behavior suite (TASK.md: all further tests go in this same file, after
// the starter test above). Covers deposit validation and snapshots, draw timing,
// the VRF callback, claim verification, and the weighted-pick boundaries.
// ---------------------------------------------------------------------------
describe("Raffle: failure modes and weighted-pick boundaries", function () {
  const BTC_PRICE = 60_000n * 10n ** 8n; // 8-decimal feed answer

  async function deployFixture() {
    const [deployer, alice, bob, carol] = await viem.getWalletClients();

    const btc = await viem.deployContract("Token", ["Bitcoin", "BTC", parseEther("1000000")]);
    const feed = await viem.deployContract("PriceFeedMock", [8, BTC_PRICE]);
    const coord = await viem.deployContract("VRFCoordinatorMock", [10n ** 17n, 10n ** 9n, 10n ** 15n]);

    await coord.write.createSubscription();
    const [created] = await coord.getEvents.SubscriptionCreated({}, { fromBlock: 0n });
    const subId = created.args.subId as bigint;
    await coord.write.fundSubscription([subId, parseEther("1000000")]);

    const now = await networkHelpers.time.latest();
    const drawTime = BigInt(now + 600);

    const raffle = await viem.deployContract("Raffle", [
      btc.address,
      feed.address,
      drawTime,
      coord.address,
      subId,
      KEY_HASH,
      CALLBACK_GAS,
    ]);
    await coord.write.addConsumer([subId, raffle.address]);

    for (const w of [alice, bob, carol]) {
      await btc.write.transfer([w.account.address, parseEther("100")]);
      await btc.write.approve([raffle.address, parseEther("100")], { account: w.account });
    }

    return { btc, feed, coord, raffle, subId, drawTime, deployer, alice, bob, carol };
  }

  type Fixture = Awaited<ReturnType<typeof deployFixture>>;

  /** Deposits alice 1, bob 2, carol 3 BTC at the same price → weights w, 2w, 3w. */
  async function threeEntries(f: Fixture) {
    await f.raffle.write.deposit([parseEther("1")], { account: f.alice.account });
    await f.raffle.write.deposit([parseEther("2")], { account: f.bob.account });
    await f.raffle.write.deposit([parseEther("3")], { account: f.carol.account });
    const w = parseEther("1") * BTC_PRICE;
    return { w, total: 6n * w };
  }

  /** Time travel, draw, and deliver `word` through the mock coordinator. */
  async function drawWith(f: Fixture, word: bigint) {
    await networkHelpers.time.increaseTo(f.drawTime);
    await f.raffle.write.drawWinner();
    const id = await f.raffle.read.requestId();
    await f.coord.write.fulfillRandomWordsWithOverride([id, f.raffle.address, [word]]);
    return id;
  }

  /** What a client would do off-chain: scan entries for the range containing the point. */
  async function findWinningIndex(raffle: Fixture["raffle"]) {
    const point = await raffle.read.winningPoint();
    const n = await raffle.read.entriesCount();
    for (let i = 0n; i < n; i++) {
      const [, start, weight] = await raffle.read.entries([i]);
      if (point >= start && point < start + weight) return i;
    }
    throw new Error("no entry contains the winning point");
  }

  describe("deposit", function () {
    it("pulls tokens, snapshots USD weight, records the entry, and emits Deposited", async function () {
      const { btc, raffle, alice } = await networkHelpers.loadFixture(deployFixture);
      const amount = parseEther("2");
      const weight = amount * BTC_PRICE;

      await viem.assertions.emitWithArgs(
        raffle.write.deposit([amount], { account: alice.account }),
        raffle,
        "Deposited",
        [getAddress(alice.account.address), amount, weight],
      );

      assert.equal(await btc.read.balanceOf([raffle.address]), amount);
      assert.equal(await btc.read.balanceOf([alice.account.address]), parseEther("98"));
      assert.deepEqual(await raffle.read.entries([0n]), [getAddress(alice.account.address), 0n, weight]);
      assert.equal(await raffle.read.entriesCount(), 1n);
      assert.equal(await raffle.read.totalWeight(), weight);
      assert.equal(await raffle.read.pot(), amount);
    });

    it("lays entries end to end on the number line, including repeat players", async function () {
      const { raffle, alice, bob } = await networkHelpers.loadFixture(deployFixture);
      const w = parseEther("1") * BTC_PRICE;

      await raffle.write.deposit([parseEther("1")], { account: alice.account });
      await raffle.write.deposit([parseEther("2")], { account: bob.account });
      await raffle.write.deposit([parseEther("1")], { account: alice.account });

      assert.deepEqual(await raffle.read.entries([0n]), [getAddress(alice.account.address), 0n, w]);
      assert.deepEqual(await raffle.read.entries([1n]), [getAddress(bob.account.address), w, 2n * w]);
      assert.deepEqual(await raffle.read.entries([2n]), [getAddress(alice.account.address), 3n * w, w]);
      assert.equal(await raffle.read.totalWeight(), 4n * w);
    });

    it("values deposits at the price at entry time; later price moves don't change old weights", async function () {
      const { feed, raffle, alice, bob } = await networkHelpers.loadFixture(deployFixture);

      await raffle.write.deposit([parseEther("1")], { account: alice.account }); // 1 BTC @ 60k = $60k
      await feed.write.updateAnswer([BTC_PRICE / 2n]); // BTC halves
      await raffle.write.deposit([parseEther("2")], { account: bob.account }); // 2 BTC @ 30k = $60k

      const [, , aliceW] = await raffle.read.entries([0n]);
      const [, , bobW] = await raffle.read.entries([1n]);
      assert.equal(aliceW, parseEther("1") * BTC_PRICE); // unchanged by the price move
      assert.equal(bobW, aliceW); // same USD value → same odds, despite 2x the tokens
    });

    it("rejects a zero amount", async function () {
      const { raffle, alice } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([0n], { account: alice.account }), raffle, "ZeroAmount");
    });

    it("rejects a zero or negative price", async function () {
      const { feed, raffle, alice } = await networkHelpers.loadFixture(deployFixture);

      await feed.write.updateAnswer([0n]);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "InvalidPrice");

      await feed.write.updateAnswer([-1n]);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "InvalidPrice");
    });

    it("rejects a price that was never set (updatedAt = 0)", async function () {
      const { feed, raffle, alice } = await networkHelpers.loadFixture(deployFixture);
      await feed.write.updateRoundData([5n, BTC_PRICE, 0n, 0n]);

      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "InvalidPrice");
    });

    it("rejects a price from the future", async function () {
      const { feed, raffle, alice } = await networkHelpers.loadFixture(deployFixture);
      const now = BigInt(await networkHelpers.time.latest());
      await feed.write.updateRoundData([5n, BTC_PRICE, now + 1000n, now + 1000n]);

      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "InvalidPrice");
    });

    it("rejects a price older than MAX_PRICE_AGE and accepts one just inside it", async function () {
      const { feed, raffle, alice } = await networkHelpers.loadFixture(deployFixture);
      const maxAge = await raffle.read.MAX_PRICE_AGE();
      const now = BigInt(await networkHelpers.time.latest());

      // next block is at least now + 1, so an update at now - maxAge is maxAge + 1 old
      await feed.write.updateRoundData([5n, BTC_PRICE, now - maxAge, now - maxAge]);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "StalePrice");

      const t = BigInt(await networkHelpers.time.latest());
      await feed.write.updateRoundData([6n, BTC_PRICE, t - maxAge + 10n, t - maxAge + 10n]);
      await raffle.write.deposit([1n], { account: alice.account });
    });

    it("rejects deposits at and after the deadline", async function () {
      const { raffle, drawTime, alice } = await networkHelpers.loadFixture(deployFixture);

      await networkHelpers.time.setNextBlockTimestamp(drawTime);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: alice.account }), raffle, "DepositsClosed");
    });

    it("accepts a deposit in the last second before the deadline", async function () {
      const { feed, raffle, drawTime, alice } = await networkHelpers.loadFixture(deployFixture);
      await feed.write.updateAnswer([BTC_PRICE]); // keep the price fresh
      await networkHelpers.time.setNextBlockTimestamp(drawTime - 1n);
      await raffle.write.deposit([1n], { account: alice.account });
    });

    it("rejects deposits once the draw has been requested", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await f.raffle.write.deposit([parseEther("1")], { account: f.alice.account });
      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();

      assert.equal(await f.raffle.read.drawRequested(), true);
      await viem.assertions.revertWithCustomError(f.raffle.write.deposit([1n], { account: f.bob.account }), f.raffle, "DepositsClosed");
    });

    it("rejects deposits without allowance", async function () {
      const { btc, raffle, deployer } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(raffle.write.deposit([1n], { account: deployer.account }), btc, "InsufficientAllowance");
    });
  });

  describe("drawWinner", function () {
    it("requests one random word with the stored VRF parameters and tracks the id", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.increaseTo(f.drawTime);

      const { result: returnedId } = await f.raffle.simulate.drawWinner();
      await f.raffle.write.drawWinner();

      const id = await f.raffle.read.requestId();
      assert.equal(id, returnedId);

      const [req] = await f.coord.getEvents.RandomWordsRequested({}, { fromBlock: 0n });
      assert.equal(req.args.requestId, id);
      assert.equal(req.args.keyHash, KEY_HASH);
      assert.equal(req.args.subId, f.subId);
      assert.equal(req.args.numWords, 1);
      assert.equal(req.args.minimumRequestConfirmations, 3);
      assert.equal(req.args.callbackGasLimit, CALLBACK_GAS);
      assert.equal(getAddress(req.args.sender!), getAddress(f.raffle.address));

      const [ev] = await f.raffle.getEvents.DrawRequested({}, { fromBlock: 0n });
      assert.equal(ev.args.requestId, id);
    });

    it("rejects a draw before the deadline", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.setNextBlockTimestamp(f.drawTime - 1n);

      await viem.assertions.revertWithCustomError(f.raffle.write.drawWinner(), f.raffle, "DrawTooEarly");
    });

    it("allows a draw exactly at the deadline", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.setNextBlockTimestamp(f.drawTime);
      await f.raffle.write.drawWinner();
    });

    it("rejects a draw with no entries", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await networkHelpers.time.increaseTo(f.drawTime);

      await viem.assertions.revertWithCustomError(f.raffle.write.drawWinner(), f.raffle, "NoEntries");
    });

    it("rejects a second draw", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();

      await viem.assertions.revertWithCustomError(f.raffle.write.drawWinner(), f.raffle, "AlreadyRequested");
    });
  });

  describe("fulfillRandomWords", function () {
    it("stores the random word for the tracked request", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await drawWith(f, 12345n);

      assert.equal(await f.raffle.read.randomWord(), 12345n);
      assert.equal(await f.raffle.read.randomWordReady(), true);
    });

    it("can only be called by the coordinator", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();
      const id = await f.raffle.read.requestId();

      await viem.assertions.revertWithCustomError(
        f.raffle.write.rawFulfillRandomWords([id, [1n]], { account: f.alice.account }),
        f.raffle,
        "OnlyCoordinatorCanFulfill",
      );
    });

    it("rejects an unknown request id, and a second delivery", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();
      const id = await f.raffle.read.requestId();

      // act as the coordinator directly to reach the contract's own checks
      await networkHelpers.impersonateAccount(f.coord.address);
      await networkHelpers.setBalance(f.coord.address, parseEther("1"));
      const asCoordinator = await viem.getWalletClient(f.coord.address);

      await viem.assertions.revertWithCustomErrorWithArgs(
        f.raffle.write.rawFulfillRandomWords([id + 1n, [7n]], { account: asCoordinator.account }),
        f.raffle,
        "UnknownRequest",
        [id + 1n],
      );

      await f.raffle.write.rawFulfillRandomWords([id, [7n]], { account: asCoordinator.account });
      await viem.assertions.revertWithCustomError(
        f.raffle.write.rawFulfillRandomWords([id, [8n]], { account: asCoordinator.account }),
        f.raffle,
        "AlreadyFulfilled",
      );
      assert.equal(await f.raffle.read.randomWord(), 7n);
    });

    it("costs the same gas no matter how many entries exist", async function () {
      const publicClient = await viem.getPublicClient();

      async function fulfillGas(deposits: number) {
        const f = await deployFixture();
        for (let i = 0; i < deposits; i++) {
          await f.raffle.write.deposit([parseEther("0.1")], { account: f.alice.account });
        }
        await networkHelpers.time.increaseTo(f.drawTime);
        await f.raffle.write.drawWinner();
        await networkHelpers.impersonateAccount(f.coord.address);
        await networkHelpers.setBalance(f.coord.address, parseEther("1"));
        const asCoordinator = await viem.getWalletClient(f.coord.address);
        const hash = await f.raffle.write.rawFulfillRandomWords([await f.raffle.read.requestId(), [99n]], {
          account: asCoordinator.account,
        });
        return (await publicClient.getTransactionReceipt({ hash })).gasUsed;
      }

      assert.equal(await fulfillGas(1), await fulfillGas(25));
    });
  });

  describe("claim", function () {
    it("rejects claims before the draw and before the random word arrives", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([0n], { account: f.alice.account }), f.raffle, "RandomnessPending");

      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();
      await viem.assertions.revertWithCustomError(f.raffle.write.claim([0n], { account: f.alice.account }), f.raffle, "RandomnessPending");
    });

    it("pays the whole pot to the winner once, and emits WinnerPicked and Claimed", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f); // pot = 6 BTC
      await drawWith(f, 0n); // point 0 → alice

      const before = await f.btc.read.balanceOf([f.alice.account.address]);
      await viem.assertions.emitWithArgs(f.raffle.write.claim([0n], { account: f.alice.account }), f.raffle, "Claimed", [
        getAddress(f.alice.account.address),
        parseEther("6"),
      ]);
      assert.equal((await f.btc.read.balanceOf([f.alice.account.address])) - before, parseEther("6"));
      assert.equal(await f.btc.read.balanceOf([f.raffle.address]), 0n);
      assert.equal(await f.raffle.read.claimed(), true);
      assert.equal(await f.raffle.read.winner(), getAddress(f.alice.account.address));

      const [picked] = await f.raffle.getEvents.WinnerPicked({}, { fromBlock: 0n });
      assert.equal(picked.args.winner, getAddress(f.alice.account.address));

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([0n], { account: f.alice.account }), f.raffle, "AlreadyClaimed");
    });

    it("leaves winner unset until the prize is claimed", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      assert.equal(await f.raffle.read.winner(), zeroAddress);

      await drawWith(f, 3n * parseEther("1") * BTC_PRICE); // carol's first point
      assert.equal(await f.raffle.read.winner(), zeroAddress); // randomness alone doesn't settle

      await f.raffle.write.claim([2n], { account: f.carol.account });
      assert.equal(await f.raffle.read.winner(), getAddress(f.carol.account.address));
    });

    it("rejects someone else claiming with the winning index", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await drawWith(f, 0n); // alice's entry 0 wins

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([0n], { account: f.bob.account }), f.raffle, "InvalidClaim");
    });

    it("rejects a player's own entry when it isn't the winning one", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await drawWith(f, 0n); // alice wins with entry 0

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([1n], { account: f.bob.account }), f.raffle, "InvalidClaim");
      await viem.assertions.revertWithCustomError(f.raffle.write.claim([2n], { account: f.carol.account }), f.raffle, "InvalidClaim");
    });

    it("rejects the non-winning entry of a player who also holds the winning one", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await f.raffle.write.deposit([parseEther("1")], { account: f.alice.account }); // 0: alice [0, w)
      await f.raffle.write.deposit([parseEther("1")], { account: f.bob.account }); // 1: bob   [w, 2w)
      await f.raffle.write.deposit([parseEther("1")], { account: f.alice.account }); // 2: alice [2w, 3w)
      const w = parseEther("1") * BTC_PRICE;
      await drawWith(f, 2n * w); // point = 2w → entry 2

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([0n], { account: f.alice.account }), f.raffle, "InvalidClaim");
      await f.raffle.write.claim([2n], { account: f.alice.account });
    });

    it("rejects an out-of-range index", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await drawWith(f, 0n);

      await viem.assertions.revertWithCustomError(f.raffle.write.claim([3n], { account: f.alice.account }), f.raffle, "InvalidClaim");
      await viem.assertions.revertWithCustomError(f.raffle.write.claim([maxUint256], { account: f.alice.account }), f.raffle, "InvalidClaim");
    });
  });

  describe("weighted-pick boundaries", function () {
    // entries: alice [0, w), bob [w, 3w), carol [3w, 6w)
    const cases: [string, (w: bigint) => bigint, number][] = [
      ["first point of the line (0) → first entry", () => 0n, 0],
      ["last point of the first entry (w - 1) → first entry", (w) => w - 1n, 0],
      ["first point of the second entry (w) → second entry", (w) => w, 1],
      ["last point of the second entry (3w - 1) → second entry", (w) => 3n * w - 1n, 1],
      ["first point of the last entry (3w) → last entry", (w) => 3n * w, 2],
      ["last point of the line (total - 1) → last entry", (w) => 6n * w - 1n, 2],
      ["word == total wraps to 0 → first entry", (w) => 6n * w, 0],
      ["word == total + w wraps into the second entry", (w) => 7n * w, 1],
    ];

    for (const [name, word, winner] of cases) {
      it(name, async function () {
        const f = await networkHelpers.loadFixture(deployFixture);
        const { w } = await threeEntries(f);
        await drawWith(f, word(w));
        const wallets = [f.alice, f.bob, f.carol];

        // the winner's index works…
        await f.raffle.simulate.claim([BigInt(winner)], { account: wallets[winner].account });
        // …and every other entry's owner is rejected with their own index
        for (let i = 0; i < 3; i++) {
          if (i === winner) continue;
          await viem.assertions.revertWithCustomError(
            f.raffle.write.claim([BigInt(i)], { account: wallets[i].account }),
            f.raffle,
            "InvalidClaim",
          );
        }
      });
    }

    it("handles the largest possible random word", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      const { total } = await threeEntries(f);
      await drawWith(f, maxUint256);

      assert.equal(await f.raffle.read.winningPoint(), maxUint256 % total);
      const idx = await findWinningIndex(f.raffle);
      const [player] = await f.raffle.read.entries([idx]);
      const wallet = [f.alice, f.bob, f.carol].find((x) => getAddress(x.account.address) === player)!;
      await f.raffle.write.claim([idx], { account: wallet.account });
    });

    it("works with a single entry: any word lets it win", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await f.raffle.write.deposit([1n], { account: f.alice.account }); // the smallest possible entry
      await drawWith(f, 987654321n);

      await f.raffle.write.claim([0n], { account: f.alice.account });
      assert.equal(await f.btc.read.balanceOf([f.raffle.address]), 0n);
    });

    it("lets a tiny entry win when the point lands in its one-unit-wide slot", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await f.raffle.write.deposit([parseEther("5")], { account: f.alice.account });
      await f.raffle.write.deposit([1n], { account: f.bob.account }); // 1 wei of BTC
      const [, start, weight] = await f.raffle.read.entries([1n]);
      assert.equal(weight, BTC_PRICE); // 1 wei × price, still > 0

      await drawWith(f, start + weight - 1n);
      await f.raffle.write.claim([1n], { account: f.bob.account });
    });

    it("matches an off-chain scan for many random words", async function () {
      const f = await networkHelpers.loadFixture(deployFixture);
      await threeEntries(f);
      await networkHelpers.time.increaseTo(f.drawTime);
      await f.raffle.write.drawWinner();
      const id = await f.raffle.read.requestId();

      await networkHelpers.impersonateAccount(f.coord.address);
      await networkHelpers.setBalance(f.coord.address, parseEther("1"));
      const asCoordinator = await viem.getWalletClient(f.coord.address);
      const snapshot = await networkHelpers.takeSnapshot();

      let seed = 7n;
      for (let i = 0; i < 12; i++) {
        seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 256n;
        await f.raffle.write.rawFulfillRandomWords([id, [seed]], { account: asCoordinator.account });

        const idx = await findWinningIndex(f.raffle);
        const [player] = await f.raffle.read.entries([idx]);
        const wallet = [f.alice, f.bob, f.carol].find((x) => getAddress(x.account.address) === player)!;
        await f.raffle.simulate.claim([idx], { account: wallet.account }); // would succeed

        await snapshot.restore();
      }
    });
  });
});
