// Signing helper for claimWithSignature.
//
// Scheme: EIP-712 typed data. The contract rebuilds the same digest by hand.
//   domain: { name: "MerkleAirdrop", version: "1", chainId, verifyingContract: airdrop }
//   type:   Claim(address account, uint256 amount)
//
// What binds the signature:
//   - account: to one claimant (the contract uses msg.sender)
//   - amount:  to one allocation
//   - chainId + verifyingContract: to this one deployment, on this one chain
//
// Signature change from the starter: binding the signature to a deployment means
// the signer has to know which deployment, so `airdrop` is a required 4th argument.

import { parseSignature, type WalletClient, type Address } from "viem";

export interface ClaimSignatureParts {
  v: number;
  r: `0x${string}`;
  s: `0x${string}`;
}

export const CLAIM_TYPES = {
  Claim: [
    { name: "account", type: "address" },
    { name: "amount", type: "uint256" },
  ],
} as const;

export async function signAirdropClaim(
  signerWallet: WalletClient,
  claimant: Address,
  amount: bigint,
  airdrop: Address,
): Promise<ClaimSignatureParts> {
  if (!signerWallet.account) throw new Error("signerWallet has no account");
  if (!airdrop) throw new Error("signAirdropClaim: the airdrop contract address is required");

  const chainId = signerWallet.chain?.id ?? (await signerWallet.getChainId());

  const signature = await signerWallet.signTypedData({
    account: signerWallet.account,
    domain: { name: "MerkleAirdrop", version: "1", chainId, verifyingContract: airdrop },
    types: CLAIM_TYPES,
    primaryType: "Claim",
    message: { account: claimant, amount },
  });

  const { r, s, yParity } = parseSignature(signature);
  // The contract expects v in {27, 28}.
  return { v: 27 + yParity, r, s };
}
