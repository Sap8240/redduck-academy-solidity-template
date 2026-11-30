import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { getAddress, parseEther } from "viem";

const { viem, networkHelpers } = await network.connect();

const DEAD = getAddress("0x000000000000000000000000000000000000dEaD");
const MINIMUM_LIQUIDITY = 1000n;

/** Integer square root (floor), for checking first-mint math. */
function sqrt(y: bigint): bigint {
  if (y < 2n) return y;
  let x = y;
  let z = (y + 1n) / 2n;
  while (z < x) {
    x = z;
    z = (y / z + z) / 2n;
  }
  return x;
}

/** Reference implementation of the pricing formula, written independently of the contract. */
function expectedOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  return (amountIn * 997n * reserveOut) / (reserveIn * 1000n + amountIn * 997n);
}

// Starter test (unchanged): one swap end-to-end. The rest of the behaviors
// (liquidity provision and removal, both swap directions, slippage and
// invalid-token rejection, the first-depositor lock, and edge cases) are in the
// "Pair: liquidity, swaps, and edge cases" suite below.
describe("Pair (pull-based AMM)", function () {
  async function deployFixture() {
    const [deployer, alice] = await viem.getWalletClients();

    const tokenA = await viem.deployContract("Token", ["Token A", "AAA", parseEther("1000000")]);
    const tokenB = await viem.deployContract("Token", ["Token B", "BBB", parseEther("1000000")]);

    const pair = await viem.deployContract("Pair", [tokenA.address, tokenB.address]);

    await tokenA.write.transfer([alice.account.address, parseEther("100000")]);
    await tokenB.write.transfer([alice.account.address, parseEther("100000")]);

    for (const w of [deployer, alice]) {
      await tokenA.write.approve([pair.address, parseEther("1000000")], { account: w.account });
      await tokenB.write.approve([pair.address, parseEther("1000000")], { account: w.account });
    }

    return { pair, tokenA, tokenB, deployer, alice };
  }

  it("a swap charges the 0.3% fee, moves the price, and does not let k decrease", async function () {
    const { pair, tokenA, alice } = await deployFixture();

    await pair.write.addLiquidity([parseEther("1000"), parseEther("1000")]);

    const r0Before = (await pair.read.reserve0()) as bigint;
    const r1Before = (await pair.read.reserve1()) as bigint;
    const kBefore = r0Before * r1Before;

    const amountIn = parseEther("100");
    const expectedOut = (await pair.read.getAmountOut([amountIn, r0Before, r1Before])) as bigint;

    await pair.write.swap([tokenA.address, amountIn, 0n], { account: alice.account });

    const r0After = (await pair.read.reserve0()) as bigint;
    const r1After = (await pair.read.reserve1()) as bigint;

    assert.equal(r0After, r0Before + amountIn);
    assert.equal(r1After, r1Before - expectedOut);
    assert.ok(
      expectedOut > parseEther("90") && expectedOut < parseEther("91"),
      `got ${expectedOut}`,
    );
    assert.ok(r0After * r1After > kBefore, "k must not decrease across a swap");
  });
});

// ---------------------------------------------------------------------------
// Full behavior suite: liquidity provision (first + later deposits), removal,
// swaps in both directions, slippage, invalid token, first-depositor lock,
// and edge cases.
// ---------------------------------------------------------------------------
describe("Pair: liquidity, swaps, and edge cases", function () {
  async function deployFixture() {
    const [deployer, alice, bob] = await viem.getWalletClients();

    const tokenA = await viem.deployContract("Token", ["Token A", "AAA", parseEther("1000000")]);
    const tokenB = await viem.deployContract("Token", ["Token B", "BBB", parseEther("1000000")]);
    const other = await viem.deployContract("Token", ["Other", "OTH", parseEther("1000000")]);

    const pair = await viem.deployContract("Pair", [tokenA.address, tokenB.address]);

    for (const w of [alice, bob]) {
      await tokenA.write.transfer([w.account.address, parseEther("100000")]);
      await tokenB.write.transfer([w.account.address, parseEther("100000")]);
    }
    for (const w of [deployer, alice, bob]) {
      await tokenA.write.approve([pair.address, parseEther("1000000")], { account: w.account });
      await tokenB.write.approve([pair.address, parseEther("1000000")], { account: w.account });
    }

    return { pair, tokenA, tokenB, other, deployer, alice, bob };
  }

  async function seededFixture() {
    const f = await deployFixture();
    await f.pair.write.addLiquidity([parseEther("1000"), parseEther("1000")]);
    return f;
  }

  describe("getAmountOut", function () {
    it("matches x*y=k with a 0.3% input fee", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);

      const cases: [bigint, bigint, bigint][] = [
        [parseEther("100"), parseEther("1000"), parseEther("1000")],
        [parseEther("1"), parseEther("5000"), parseEther("10")],
        [1n, 1000n, 1000n],
      ];
      for (const [a, x, y] of cases) {
        assert.equal(await pair.read.getAmountOut([a, x, y]), expectedOut(a, x, y));
      }
    });

    it("gives worse rates for bigger trades (price impact)", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);
      const r = parseEther("1000");

      const small = await pair.read.getAmountOut([parseEther("1"), r, r]);
      const big = await pair.read.getAmountOut([parseEther("500"), r, r]);

      // rate = out / in
      assert.ok(small * parseEther("500") > big * parseEther("1"));
    });

    it("never pays out the whole reserve", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);
      const out = await pair.read.getAmountOut([parseEther("1000000000"), parseEther("1"), parseEther("1")]);
      assert.ok(out < parseEther("1"));
    });

    it("reverts on zero input", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(pair.read.getAmountOut([0n, 1n, 1n]), pair, "InsufficientAmount");
    });

    it("reverts on an empty reserve", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(pair.read.getAmountOut([1n, 0n, 1n]), pair, "InsufficientLiquidity");
      await viem.assertions.revertWithCustomError(pair.read.getAmountOut([1n, 1n, 0n]), pair, "InsufficientLiquidity");
    });
  });

  describe("addLiquidity: first deposit", function () {
    it("mints sqrt(a0*a1) - MINIMUM_LIQUIDITY and locks MINIMUM_LIQUIDITY forever", async function () {
      const { pair, deployer } = await networkHelpers.loadFixture(deployFixture);
      const a0 = parseEther("400");
      const a1 = parseEther("900");
      const root = sqrt(a0 * a1); // 600e18

      await pair.write.addLiquidity([a0, a1]);

      assert.equal(await pair.read.balanceOf([deployer.account.address]), root - MINIMUM_LIQUIDITY);
      assert.equal(await pair.read.balanceOf([DEAD]), MINIMUM_LIQUIDITY);
      assert.equal(await pair.read.totalSupply(), root);
      assert.equal(await pair.read.reserve0(), a0);
      assert.equal(await pair.read.reserve1(), a1);
    });

    it("emits LiquidityAdded", async function () {
      const { pair, deployer } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.emitWithArgs(
        pair.write.addLiquidity([parseEther("1000"), parseEther("1000")]),
        pair,
        "LiquidityAdded",
        [getAddress(deployer.account.address), parseEther("1000"), parseEther("1000"), parseEther("1000") - MINIMUM_LIQUIDITY],
      );
    });

    it("pulls both tokens from the caller", async function () {
      const { pair, tokenA, tokenB, alice } = await networkHelpers.loadFixture(deployFixture);

      await pair.write.addLiquidity([parseEther("10"), parseEther("20")], { account: alice.account });

      assert.equal(await tokenA.read.balanceOf([alice.account.address]), parseEther("99990"));
      assert.equal(await tokenB.read.balanceOf([alice.account.address]), parseEther("99980"));
      assert.equal(await tokenA.read.balanceOf([pair.address]), parseEther("10"));
      assert.equal(await tokenB.read.balanceOf([pair.address]), parseEther("20"));
    });

    it("reverts if the first deposit can't cover the locked minimum", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);

      // sqrt(1000 * 1000) = 1000 = MINIMUM_LIQUIDITY → the depositor would get 0
      await viem.assertions.revertWithCustomError(pair.write.addLiquidity([1000n, 1000n]), pair, "InsufficientLiquidity");
      // the classic attack setup: 1 wei of each
      await viem.assertions.revertWithCustomError(pair.write.addLiquidity([1n, 1n]), pair, "InsufficientLiquidity");
    });

    it("reverts on a zero amount", async function () {
      const { pair } = await networkHelpers.loadFixture(deployFixture);

      await viem.assertions.revertWithCustomError(pair.write.addLiquidity([0n, 1n]), pair, "InsufficientAmount");
      await viem.assertions.revertWithCustomError(pair.write.addLiquidity([1n, 0n]), pair, "InsufficientAmount");
    });
  });

  describe("addLiquidity: later deposits", function () {
    it("mints LP proportional to the deposit when in ratio", async function () {
      const { pair, alice } = await networkHelpers.loadFixture(seededFixture);
      const supply = await pair.read.totalSupply();

      // pool is 1000/1000, add 10% more
      await pair.write.addLiquidity([parseEther("100"), parseEther("100")], { account: alice.account });

      assert.equal(await pair.read.balanceOf([alice.account.address]), supply / 10n);
      assert.equal(await pair.read.reserve0(), parseEther("1100"));
      assert.equal(await pair.read.reserve1(), parseEther("1100"));
    });

    it("uses the smaller side when out of ratio and keeps the excess in the pool", async function () {
      const { pair, alice } = await networkHelpers.loadFixture(seededFixture);
      const supply = await pair.read.totalSupply();

      // 10% of token0 but 50% of token1 → only 10% worth of LP
      await pair.write.addLiquidity([parseEther("100"), parseEther("500")], { account: alice.account });

      assert.equal(await pair.read.balanceOf([alice.account.address]), supply / 10n);
      assert.equal(await pair.read.reserve1(), parseEther("1500")); // excess was forfeited
    });

    it("gives no extra LP for the excess side, whichever side it is", async function () {
      const { pair, alice, bob } = await networkHelpers.loadFixture(seededFixture);
      const supply = await pair.read.totalSupply();

      // excess on token1: 10% of token0, 30% of token1 → 10% LP
      const lpA = await pair.simulate
        .addLiquidity([parseEther("100"), parseEther("300")], { account: alice.account })
        .then((r) => r.result);
      // excess on token0: 30% of token0, 10% of token1 → 10% LP
      const lpB = await pair.simulate
        .addLiquidity([parseEther("300"), parseEther("100")], { account: bob.account })
        .then((r) => r.result);

      assert.equal(lpA, supply / 10n);
      assert.equal(lpB, supply / 10n);
    });

    it("reverts when the deposit is too small to mint any LP", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);

      // donate a lot of token0 and sync: now 1 wei of token0 is worth < 1 LP unit
      await tokenA.write.transfer([pair.address, parseEther("500000")]);
      await pair.write.swap([tokenA.address, 1n, 0n], { account: alice.account }); // syncs reserves

      await viem.assertions.revertWithCustomError(
        pair.write.addLiquidity([1n, 1n], { account: alice.account }),
        pair,
        "InsufficientLiquidity",
      );
    });

    it("reverts when allowance is missing", async function () {
      const { pair, tokenA, bob } = await networkHelpers.loadFixture(seededFixture);
      await tokenA.write.approve([pair.address, 0n], { account: bob.account });

      await viem.assertions.revertWithCustomError(
        pair.write.addLiquidity([parseEther("1"), parseEther("1")], { account: bob.account }),
        tokenA,
        "InsufficientAllowance",
      );
    });
  });

  describe("first-depositor inflation attack", function () {
    it("is unprofitable: the attacker's donation is mostly lost to the locked shares", async function () {
      const { pair, tokenA, tokenB, deployer, alice: attacker } = await networkHelpers.loadFixture(deployFixture);
      const donation = parseEther("1000");

      // 1. attacker seeds the smallest pool allowed → 1 LP for themselves, 1000 locked
      await pair.write.addLiquidity([1001n, 1001n], { account: attacker.account });
      assert.equal(await pair.read.balanceOf([attacker.account.address]), 1n);

      // 2. attacker donates directly and forces a sync so the donation counts in the reserves
      await tokenA.write.transfer([pair.address, donation], { account: attacker.account });
      await tokenB.write.transfer([pair.address, donation], { account: attacker.account });
      await pair.write.swap([tokenA.address, 1000n, 0n], { account: attacker.account });

      // 3. the victim still gets LP (no round-to-zero)
      await pair.write.addLiquidity([parseEther("10"), parseEther("10")]);
      const victimLp = await pair.read.balanceOf([deployer.account.address]);
      assert.ok(victimLp > 0n);

      // 4. the attacker cashes out and has lost almost all of the donation
      const before = await tokenA.read.balanceOf([attacker.account.address]);
      await pair.write.removeLiquidity([1n], { account: attacker.account });
      const recovered = (await tokenA.read.balanceOf([attacker.account.address])) - before;
      assert.ok(recovered < donation / 100n, `attacker recovered ${recovered} of ${donation}`);

      // 5. and the victim can withdraw ~what they put in (lose < 1%)
      const [out0] = await pair.simulate.removeLiquidity([victimLp]).then((r) => r.result);
      assert.ok(out0 > parseEther("9.9"), `victim gets ${out0}`);
    });
  });

  describe("removeLiquidity", function () {
    it("returns a proportional share of both reserves and burns the LP", async function () {
      const { pair, tokenA, tokenB, alice } = await networkHelpers.loadFixture(seededFixture);
      await pair.write.addLiquidity([parseEther("100"), parseEther("200")], { account: alice.account });
      // pool is now 1100 / 1200 (100 of B was excess)

      const lp = await pair.read.balanceOf([alice.account.address]);
      const supply = await pair.read.totalSupply();
      const r0 = await pair.read.reserve0();
      const r1 = await pair.read.reserve1();
      const a0Before = await tokenA.read.balanceOf([alice.account.address]);
      const a1Before = await tokenB.read.balanceOf([alice.account.address]);

      await pair.write.removeLiquidity([lp], { account: alice.account });

      const got0 = (await tokenA.read.balanceOf([alice.account.address])) - a0Before;
      const got1 = (await tokenB.read.balanceOf([alice.account.address])) - a1Before;
      assert.equal(got0, (lp * r0) / supply);
      assert.equal(got1, (lp * r1) / supply);
      assert.equal(await pair.read.balanceOf([alice.account.address]), 0n);
      assert.equal(await pair.read.totalSupply(), supply - lp);
      assert.equal(await pair.read.reserve0(), r0 - got0);
      assert.equal(await pair.read.reserve1(), r1 - got1);
    });

    it("emits LiquidityRemoved", async function () {
      const { pair, deployer } = await networkHelpers.loadFixture(seededFixture);
      const lp = parseEther("100");

      await viem.assertions.emitWithArgs(pair.write.removeLiquidity([lp]), pair, "LiquidityRemoved", [
        getAddress(deployer.account.address),
        parseEther("100"),
        parseEther("100"),
        lp,
      ]);
    });

    it("leaves the locked minimum in the pool when the only LP fully exits", async function () {
      const { pair, deployer } = await networkHelpers.loadFixture(seededFixture);

      const lp = await pair.read.balanceOf([deployer.account.address]);
      await pair.write.removeLiquidity([lp]);

      assert.equal(await pair.read.totalSupply(), MINIMUM_LIQUIDITY);
      assert.equal(await pair.read.reserve0(), MINIMUM_LIQUIDITY);
      assert.equal(await pair.read.reserve1(), MINIMUM_LIQUIDITY);
    });

    it("pays LPs their share of swap fees", async function () {
      const { pair, tokenA, tokenB, deployer, alice } = await networkHelpers.loadFixture(seededFixture);
      const lp = await pair.read.balanceOf([deployer.account.address]);

      // without fees, burning lp would return exactly lp/supply of a k = supply^2 pool,
      // i.e. amount0 * amount1 == lp^2. Trade back and forth to generate fees.
      for (let i = 0; i < 5; i++) {
        const before = await tokenB.read.balanceOf([alice.account.address]);
        await pair.write.swap([tokenA.address, parseEther("100"), 0n], { account: alice.account });
        const got = (await tokenB.read.balanceOf([alice.account.address])) - before;
        await pair.write.swap([tokenB.address, got, 0n], { account: alice.account });
      }

      const [out0, out1] = await pair.simulate.removeLiquidity([lp]).then((r) => r.result);
      assert.ok(out0 * out1 > lp * lp, "LP should be worth more after fees");
      // and the trader lost tokenA on the round trips
      assert.ok((await tokenA.read.balanceOf([alice.account.address])) < parseEther("100000"));
    });

    it("reverts on zero", async function () {
      const { pair } = await networkHelpers.loadFixture(seededFixture);
      await viem.assertions.revertWithCustomError(pair.write.removeLiquidity([0n]), pair, "InsufficientAmount");
    });

    it("reverts when burning more LP than you hold", async function () {
      const { pair, alice } = await networkHelpers.loadFixture(seededFixture);
      await viem.assertions.revertWithCustomError(
        pair.write.removeLiquidity([parseEther("1")], { account: alice.account }),
        pair,
        "ERC20InsufficientBalance",
      );
    });

    it("reverts when the share is too small to pay out anything", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);
      // make token1 reserve tiny relative to supply: drain it with a huge swap
      await pair.write.swap([tokenA.address, parseEther("90000"), 0n], { account: alice.account });

      await viem.assertions.revertWithCustomError(pair.write.removeLiquidity([1n]), pair, "InsufficientLiquidity");
    });
  });

  describe("swap", function () {
    it("swaps token0 → token1 at the quoted price", async function () {
      const { pair, tokenA, tokenB, alice } = await networkHelpers.loadFixture(seededFixture);
      const amountIn = parseEther("10");
      const quote = expectedOut(amountIn, parseEther("1000"), parseEther("1000"));

      await pair.write.swap([tokenA.address, amountIn, quote], { account: alice.account });

      assert.equal(await tokenA.read.balanceOf([alice.account.address]), parseEther("100000") - amountIn);
      assert.equal(await tokenB.read.balanceOf([alice.account.address]), parseEther("100000") + quote);
      assert.equal(await pair.read.reserve0(), parseEther("1010"));
      assert.equal(await pair.read.reserve1(), parseEther("1000") - quote);
    });

    it("swaps token1 → token0 using the reserves in the right order", async function () {
      const { pair, tokenA, tokenB, alice } = await networkHelpers.loadFixture(deployFixture);
      // asymmetric pool so a reversed-reserve bug would show
      await pair.write.addLiquidity([parseEther("1000"), parseEther("4000")]);
      const amountIn = parseEther("40");
      const quote = expectedOut(amountIn, parseEther("4000"), parseEther("1000"));

      await pair.write.swap([tokenB.address, amountIn, 0n], { account: alice.account });

      assert.equal(await tokenA.read.balanceOf([alice.account.address]), parseEther("100000") + quote);
      assert.equal(await pair.read.reserve0(), parseEther("1000") - quote);
      assert.equal(await pair.read.reserve1(), parseEther("4040"));
    });

    it("emits Swapped", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);
      const amountIn = parseEther("10");

      await viem.assertions.emitWithArgs(
        pair.write.swap([tokenA.address, amountIn, 0n], { account: alice.account }),
        pair,
        "Swapped",
        [getAddress(alice.account.address), getAddress(tokenA.address), amountIn, expectedOut(amountIn, parseEther("1000"), parseEther("1000"))],
      );
    });

    it("grows k on every swap", async function () {
      const { pair, tokenA, tokenB, alice } = await networkHelpers.loadFixture(seededFixture);

      let k = (await pair.read.reserve0()) * (await pair.read.reserve1());
      for (const [t, amt] of [
        [tokenA, parseEther("1")],
        [tokenB, parseEther("50")],
        [tokenA, 12345n],
        [tokenB, parseEther("0.001")],
      ] as const) {
        await pair.write.swap([t.address, amt, 0n], { account: alice.account });
        const kNext = (await pair.read.reserve0()) * (await pair.read.reserve1());
        assert.ok(kNext > k);
        k = kNext;
      }
    });

    it("reverts when output is below minAmountOut (slippage)", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);
      const amountIn = parseEther("10");
      const quote = expectedOut(amountIn, parseEther("1000"), parseEther("1000"));

      await viem.assertions.revertWithCustomError(
        pair.write.swap([tokenA.address, amountIn, quote + 1n], { account: alice.account }),
        pair,
        "InsufficientOutput",
      );
    });

    it("protects against a front-run that moves the price", async function () {
      const { pair, tokenA, alice, bob } = await networkHelpers.loadFixture(seededFixture);
      const amountIn = parseEther("10");
      // alice quotes off-chain, allows 1% slippage
      const quote = await pair.read.getAmountOut([amountIn, await pair.read.reserve0(), await pair.read.reserve1()]);
      const minOut = (quote * 99n) / 100n;

      // bob trades first in the same direction
      await pair.write.swap([tokenA.address, parseEther("50"), 0n], { account: bob.account });

      await viem.assertions.revertWithCustomError(
        pair.write.swap([tokenA.address, amountIn, minOut], { account: alice.account }),
        pair,
        "InsufficientOutput",
      );
    });

    it("reverts for a token that isn't in the pair", async function () {
      const { pair, other, alice } = await networkHelpers.loadFixture(seededFixture);
      await viem.assertions.revertWithCustomError(
        pair.write.swap([other.address, parseEther("1"), 0n], { account: alice.account }),
        pair,
        "InvalidToken",
      );
    });

    it("reverts on zero input", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);
      await viem.assertions.revertWithCustomError(
        pair.write.swap([tokenA.address, 0n, 0n], { account: alice.account }),
        pair,
        "InsufficientAmount",
      );
    });

    it("reverts against an empty pool", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(deployFixture);
      await viem.assertions.revertWithCustomError(
        pair.write.swap([tokenA.address, parseEther("1"), 0n], { account: alice.account }),
        pair,
        "InsufficientLiquidity",
      );
    });

    it("reverts when the output rounds to zero and the caller asked for at least 1", async function () {
      const { pair, tokenA, alice } = await networkHelpers.loadFixture(seededFixture);
      // 1 wei in → 0 out after the fee
      assert.equal(await pair.read.getAmountOut([1n, parseEther("1000"), parseEther("1000")]), 0n);
      await viem.assertions.revertWithCustomError(
        pair.write.swap([tokenA.address, 1n, 1n], { account: alice.account }),
        pair,
        "InsufficientOutput",
      );
    });
  });
});
