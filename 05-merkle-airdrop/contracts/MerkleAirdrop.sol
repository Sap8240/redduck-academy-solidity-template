// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// Merkle airdrop with two independent claim paths: a Merkle proof (your address
// is on the list committed to by `merkleRoot`) or a signature from the trusted
// `signer`. The two paths share `hasClaimed`.
//
// Merkle and signature checks are written by hand (no MerkleProof / ECDSA / EIP712).
//
// MERKLE CONVENTIONS (must match tests/merkle.ts)
//   leaf = keccak256(bytes.concat(keccak256(abi.encode(account, amount))))
//          Hashing twice gives the leaf a 32-byte preimage, while every internal
//          node has a 64-byte preimage. So a leaf can never be confused with an
//          internal node (second-preimage defense).
//   node = keccak256(abi.encodePacked(min(a, b), max(a, b)))
//          The pair is sorted before hashing, so a proof is just a list of
//          siblings, with no left/right flags.
//   odd layer: the last node has no sibling and moves up unchanged, so its
//          proof simply has no entry for that level.
//
// SIGNATURE SCHEME (must match tests/signatures.ts): EIP-712 typed data, built by hand.
//   domain = EIP712Domain(name "MerkleAirdrop", version "1", chainId, verifyingContract = this)
//   struct = Claim(address account, uint256 amount)
//   digest = keccak256("\x19\x01" || domainSeparator || keccak256(abi.encode(CLAIM_TYPEHASH, account, amount)))
//   - `account` is always msg.sender, so a signature only works for the address
//     it was issued to. Anyone else recovers a different digest.
//   - chainId + address(this) in the domain mean a signature only works on this
//     deployment, on this chain.
//   - A signature can't be used twice: hasClaimed[account] flips on the first use.
contract MerkleAirdrop {
    IERC20 public immutable token;
    bytes32 public immutable merkleRoot;
    address public immutable signer;

    mapping(address => bool) public hasClaimed;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant CLAIM_TYPEHASH = keccak256("Claim(address account,uint256 amount)");
    bytes32 private constant NAME_HASH = keccak256("MerkleAirdrop");
    bytes32 private constant VERSION_HASH = keccak256("1");

    // Half the secp256k1 curve order. For every valid (r, s) there is a second
    // valid signature (r, n - s). Only accepting the low-s one makes each
    // signature unique.
    uint256 private constant SECP256K1_N_DIV_2 = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    error AlreadyClaimed();
    error InvalidProof();
    error InvalidSignature();
    error TransferFailed();

    event Claimed(address indexed account, uint256 amount);

    constructor(IERC20 _token, bytes32 _merkleRoot, address _signer) {
        token = _token;
        merkleRoot = _merkleRoot;
        signer = _signer;
    }

    function claim(uint256 amount, bytes32[] calldata proof) external {
        if (hasClaimed[msg.sender]) revert AlreadyClaimed();

        // The leaf is built from msg.sender, so you can only claim your own entry.
        // Someone else's proof doesn't help you.
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(msg.sender, amount))));
        if (!_verify(proof, leaf)) revert InvalidProof();

        _payout(amount);
    }

    function claimWithSignature(uint256 amount, uint8 v, bytes32 r, bytes32 s) external {
        if (hasClaimed[msg.sender]) revert AlreadyClaimed();

        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(CLAIM_TYPEHASH, msg.sender, amount)))
        );

        address recovered = _recover(digest, v, r, s);
        if (recovered == address(0) || recovered != signer) revert InvalidSignature();

        _payout(amount);
    }

    /// @notice EIP-712 domain separator for this deployment. It is computed on each call,
    ///         so it stays correct even if the chain id changes (e.g. after a fork).
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    // Verify that `proof` connects `leaf` to `merkleRoot`. The leaf format and the
    // node-combination rule used here must match tests/merkle.ts.
    function _verify(bytes32[] calldata proof, bytes32 leaf) internal view returns (bool) {
        bytes32 computed = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            computed = _hashPair(computed, proof[i]);
        }
        return computed == merkleRoot;
    }

    function _hashPair(bytes32 a, bytes32 b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    /// @dev Raw ecrecover, plus the checks ecrecover itself doesn't do.
    ///      Returns address(0) for any signature we refuse.
    function _recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) private pure returns (address) {
        if (uint256(s) > SECP256K1_N_DIV_2) return address(0); // malleable high-s form
        if (v != 27 && v != 28) return address(0);
        // ecrecover returns address(0) on an invalid signature instead of reverting.
        // The caller checks for that.
        return ecrecover(digest, v, r, s);
    }

    /// @dev Effects before interaction: mark as claimed, then transfer.
    function _payout(uint256 amount) private {
        hasClaimed[msg.sender] = true;
        if (!token.transfer(msg.sender, amount)) revert TransferFailed();
        emit Claimed(msg.sender, amount);
    }
}
