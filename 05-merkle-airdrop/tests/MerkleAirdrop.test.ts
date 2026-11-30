import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { network } from "hardhat";
import { parseEther, getAddress, zeroAddress, numberToHex, type Hex } from "viem";
import { MerkleTree, hashLeaf, type AirdropEntry } from "./merkle.ts";
import { signAirdropClaim } from "./signatures.ts";

const { viem } = await network.connect();

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

describe("MerkleAirdrop", function () {
  async function deployFixture() {
    const [deployer, alice, bob, carol, signer, dave, eve] = await viem.getWalletClients();

    const entries: AirdropEntry[] = [
      { account: getAddress(alice.account.address), amount: parseEther("100") },
      { account: getAddress(bob.account.address), amount: parseEther("200") },
      { account: getAddress(carol.account.address), amount: parseEther("300") },
      { account: getAddress(eve.account.address), amount: parseEther("50") },
    ];
    const tree = new MerkleTree(entries);

    const token = await viem.deployContract("Token", [
      "Redduck Token",
      "RDDK",
      parseEther("100000000000000"),
    ]);
    const airdrop = await viem.deployContract("MerkleAirdrop", [
      token.address,
      tree.root,
      signer.account.address,
    ]);

    await token.write.transfer([airdrop.address, parseEther("100000000000000")], {
      account: deployer.account,
    });

    return { entries, tree, token, airdrop, deployer, alice, bob, carol, signer, dave, eve };
  }

  it("lets an eligible account claim its allocation with a Merkle proof", async function () {
    const { entries, tree, token, airdrop, alice } = await deployFixture();

    const proof = tree.getProof(0);
    const { account, amount } = entries[0];

    await airdrop.write.claim([amount, proof], { account: alice.account });

    assert.equal((await token.read.balanceOf([account])) as bigint, amount);
    assert.equal((await airdrop.read.hasClaimed([account])) as boolean, true);
  });

  it("lets an authorized account claim with an admin signature (not on the Merkle list)", async function () {
    const { token, airdrop, signer, dave } = await deployFixture();

    const daveAddr = getAddress(dave.account.address);
    const amount = parseEther("50");

    // The 4th argument binds the signature to this deployment (see signatures.ts).
    const { v, r, s } = await signAirdropClaim(signer, daveAddr, amount, airdrop.address);

    await airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account });

    assert.equal((await token.read.balanceOf([daveAddr])) as bigint, amount);
    assert.equal((await airdrop.read.hasClaimed([daveAddr])) as boolean, true);
  });

  describe("off-chain Merkle helpers", function () {
    it("give every leaf a proof that rebuilds the root", async function () {
      const { entries, tree } = await deployFixture();
      const { hashPair } = await import("./merkle.ts");

      entries.forEach((e, i) => {
        const root = tree.getProof(i).reduce((acc, sib) => hashPair(acc, sib), hashLeaf(e));
        assert.equal(root, tree.root);
      });
    });

    it("handles trees of every small size, including odd layers, on-chain", async function () {
      const wallets = await viem.getWalletClients();
      const [deployer] = wallets;
      const claimers = wallets.slice(7); // accounts not used elsewhere

      for (const size of [1, 2, 3, 5, 6, 7]) {
        const entries = claimers.slice(0, size).map((w, i) => ({
          account: getAddress(w.account.address),
          amount: BigInt(i + 1) * 1000n,
        }));
        const tree = new MerkleTree(entries);

        const token = await viem.deployContract("Token", ["T", "T", 1_000_000n]);
        const airdrop = await viem.deployContract("MerkleAirdrop", [token.address, tree.root, deployer.account.address]);
        await token.write.transfer([airdrop.address, 1_000_000n]);

        for (let i = 0; i < size; i++) {
          await airdrop.write.claim([entries[i].amount, tree.getProof(i)], { account: claimers[i].account });
          assert.equal(await token.read.balanceOf([entries[i].account]), entries[i].amount, `size ${size}, leaf ${i}`);
        }
      }
    });
  });

  describe("claim (Merkle path)", function () {
    it("lets every listed account claim and emits Claimed", async function () {
      const { entries, tree, token, airdrop, alice, bob, carol, eve } = await deployFixture();
      const wallets = [alice, bob, carol, eve];

      for (let i = 0; i < entries.length; i++) {
        await viem.assertions.emitWithArgs(
          airdrop.write.claim([entries[i].amount, tree.getProof(i)], { account: wallets[i].account }),
          airdrop,
          "Claimed",
          [entries[i].account, entries[i].amount],
        );
        assert.equal(await token.read.balanceOf([entries[i].account]), entries[i].amount);
      }
    });

    it("reverts on a second claim", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();
      await airdrop.write.claim([entries[0].amount, tree.getProof(0)], { account: alice.account });

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, tree.getProof(0)], { account: alice.account }),
        airdrop,
        "AlreadyClaimed",
      );
    });

    it("reverts when claiming a different amount than allocated", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount + 1n, tree.getProof(0)], { account: alice.account }),
        airdrop,
        "InvalidProof",
      );
    });

    it("reverts when someone replays another account's proof and amount", async function () {
      const { entries, tree, airdrop, dave } = await deployFixture();

      // dave watched alice's tx and copies it; the leaf is built from msg.sender = dave
      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, tree.getProof(0)], { account: dave.account }),
        airdrop,
        "InvalidProof",
      );
    });

    it("reverts when a listed account uses another leaf's proof", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, tree.getProof(1)], { account: alice.account }),
        airdrop,
        "InvalidProof",
      );
    });

    it("reverts on a tampered proof", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();
      const proof = [...tree.getProof(0)];
      proof[0] = (proof[0].slice(0, -1) + (proof[0].endsWith("0") ? "1" : "0")) as Hex;

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, proof], { account: alice.account }),
        airdrop,
        "InvalidProof",
      );
    });

    it("reverts on an empty or truncated proof", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, []], { account: alice.account }),
        airdrop,
        "InvalidProof",
      );
      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[0].amount, tree.getProof(0).slice(0, 1)], { account: alice.account }),
        airdrop,
        "InvalidProof",
      );
    });

    it("does not mark the account as claimed when the proof fails", async function () {
      const { entries, tree, airdrop, alice } = await deployFixture();
      await assert.rejects(airdrop.write.claim([1n, tree.getProof(0)], { account: alice.account }));

      assert.equal(await airdrop.read.hasClaimed([alice.account.address]), false);
      await airdrop.write.claim([entries[0].amount, tree.getProof(0)], { account: alice.account });
    });
  });

  describe("claimWithSignature (signature path)", function () {
    it("emits Claimed", async function () {
      const { airdrop, signer, dave } = await deployFixture();
      const amount = parseEther("50");
      const { v, r, s } = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);

      await viem.assertions.emitWithArgs(
        airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account }),
        airdrop,
        "Claimed",
        [getAddress(dave.account.address), amount],
      );
    });

    it("reverts on a second claim with the same signature", async function () {
      const { airdrop, signer, dave } = await deployFixture();
      const amount = parseEther("50");
      const { v, r, s } = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);
      await airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account });

      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account }),
        airdrop,
        "AlreadyClaimed",
      );
    });

    it("reverts when signed by someone other than the trusted signer", async function () {
      const { airdrop, alice, dave } = await deployFixture();
      const amount = parseEther("50");
      const { v, r, s } = await signAirdropClaim(alice, dave.account.address, amount, airdrop.address);

      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account }),
        airdrop,
        "InvalidSignature",
      );
    });

    it("reverts when the amount differs from what was signed", async function () {
      const { airdrop, signer, dave } = await deployFixture();
      const { v, r, s } = await signAirdropClaim(signer, dave.account.address, parseEther("50"), airdrop.address);

      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([parseEther("5000"), v, r, s], { account: dave.account }),
        airdrop,
        "InvalidSignature",
      );
    });

    it("reverts when another caller uses a signature made for someone else", async function () {
      const { airdrop, signer, dave, bob } = await deployFixture();
      const amount = parseEther("50");
      const { v, r, s } = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);

      // bob front-runs dave with dave's signature
      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, v, r, s], { account: bob.account }),
        airdrop,
        "InvalidSignature",
      );
      // dave can still use it
      await airdrop.write.claimWithSignature([amount, v, r, s], { account: dave.account });
    });

    it("reverts when a signature for one deployment is used on another", async function () {
      const { token, tree, airdrop, signer, dave } = await deployFixture();
      // identical constructor args → only the address differs
      const airdrop2 = await viem.deployContract("MerkleAirdrop", [token.address, tree.root, signer.account.address]);

      const amount = parseEther("50");
      const sigFor1 = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);

      await viem.assertions.revertWithCustomError(
        airdrop2.write.claimWithSignature([amount, sigFor1.v, sigFor1.r, sigFor1.s], { account: dave.account }),
        airdrop2,
        "InvalidSignature",
      );
      assert.notEqual(await airdrop.read.domainSeparator(), await airdrop2.read.domainSeparator());
    });

    it("rejects the malleable high-s twin of a valid signature", async function () {
      const { airdrop, signer, dave } = await deployFixture();
      const amount = parseEther("50");
      const { v, r, s } = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);

      // (r, n - s, flipped v) also recovers the signer under raw ecrecover
      const highS = numberToHex(SECP256K1_N - BigInt(s), { size: 32 });
      const flippedV = v === 27 ? 28 : 27;

      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, flippedV, r, highS], { account: dave.account }),
        airdrop,
        "InvalidSignature",
      );
    });

    it("rejects an invalid v", async function () {
      const { airdrop, signer, dave } = await deployFixture();
      const amount = parseEther("50");
      const { r, s } = await signAirdropClaim(signer, dave.account.address, amount, airdrop.address);

      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, 0, r, s], { account: dave.account }),
        airdrop,
        "InvalidSignature",
      );
    });

    it("never accepts a garbage signature, even if signer is the zero address", async function () {
      const { token, tree, dave } = await deployFixture();
      const misconfigured = await viem.deployContract("MerkleAirdrop", [token.address, tree.root, zeroAddress]);
      const zero32 = numberToHex(0n, { size: 32 });

      // ecrecover returns address(0) for this, which equals the stored signer
      await viem.assertions.revertWithCustomError(
        misconfigured.write.claimWithSignature([1n, 27, zero32, zero32], { account: dave.account }),
        misconfigured,
        "InvalidSignature",
      );
    });
  });

  describe("shared hasClaimed across both paths", function () {
    it("blocks a signature claim after a Merkle claim", async function () {
      const { entries, tree, airdrop, signer, alice } = await deployFixture();
      await airdrop.write.claim([entries[0].amount, tree.getProof(0)], { account: alice.account });

      const amount = parseEther("10");
      const { v, r, s } = await signAirdropClaim(signer, alice.account.address, amount, airdrop.address);
      await viem.assertions.revertWithCustomError(
        airdrop.write.claimWithSignature([amount, v, r, s], { account: alice.account }),
        airdrop,
        "AlreadyClaimed",
      );
    });

    it("blocks a Merkle claim after a signature claim", async function () {
      const { entries, tree, airdrop, signer, eve } = await deployFixture();
      const amount = parseEther("10");
      const { v, r, s } = await signAirdropClaim(signer, eve.account.address, amount, airdrop.address);
      await airdrop.write.claimWithSignature([amount, v, r, s], { account: eve.account });

      await viem.assertions.revertWithCustomError(
        airdrop.write.claim([entries[3].amount, tree.getProof(3)], { account: eve.account }),
        airdrop,
        "AlreadyClaimed",
      );
    });
  });
});
