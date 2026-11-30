// Merkle tree utilities for the airdrop. The conventions here match
// MerkleAirdrop.sol:
//
//   leaf  = keccak256(keccak256(abi.encode(account, amount)))   (double hash)
//   node  = keccak256(min(a, b) ++ max(a, b))                   (sorted pair)
//   odd   = the last node of an odd-length layer moves up unchanged
//
// Because pairs are sorted, a proof is just the list of sibling hashes from the
// leaf to the root, with no left/right flags.

import { keccak256, encodeAbiParameters, concat, type Address, type Hex } from "viem";

export interface AirdropEntry {
  account: Address;
  amount: bigint;
}

// Hash one airdrop entry into a leaf.
export function hashLeaf(entry: AirdropEntry): Hex {
  const inner = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [entry.account, entry.amount]),
  );
  return keccak256(inner);
}

// Combine two nodes. Sort them so the order doesn't matter (matches _hashPair).
export function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export class MerkleTree {
  // layers[0] = leaves (in entry order), layers[last] = [root]
  layers: Hex[][];

  constructor(entries: AirdropEntry[]) {
    if (entries.length === 0) throw new Error("MerkleTree needs at least one entry");

    this.layers = [entries.map(hashLeaf)];

    while (this.layers[this.layers.length - 1].length > 1) {
      const current = this.layers[this.layers.length - 1];
      const next: Hex[] = [];
      for (let i = 0; i < current.length; i += 2) {
        if (i + 1 < current.length) {
          next.push(hashPair(current[i], current[i + 1]));
        } else {
          next.push(current[i]); // odd one out moves up unchanged
        }
      }
      this.layers.push(next);
    }
  }

  get root(): Hex {
    return this.layers[this.layers.length - 1][0];
  }

  // The sibling hashes from the leaf at `index` up to the root.
  getProof(index: number): Hex[] {
    if (index < 0 || index >= this.layers[0].length) throw new Error(`index ${index} out of range`);

    const proof: Hex[] = [];
    for (let level = 0; level < this.layers.length - 1; level++) {
      const layer = this.layers[level];
      const sibling = index % 2 === 0 ? index + 1 : index - 1;
      // No sibling means this node was moved up unchanged, so there's nothing to add at this level.
      if (sibling < layer.length) proof.push(layer[sibling]);
      index = Math.floor(index / 2);
    }
    return proof;
  }
}
