// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// PriceVoting — token holders lock tokens behind a price to vote on it. While
// voting is open, anyone can vote(price, amount); the contract pulls the tokens
// via transferFrom. After votingEnd, anyone can finalize() once to set the
// winning price, and voters claim() their locked tokens back.
//
// REFLECTION — what would break with mid-voting withdrawal? (full note in REFLECTION.md)
// The leader (_leaderPrice / _leaderWeight / _tied) is maintained incrementally:
// it is only ever compared against the one price that just grew. That works
// because weights only go up. A withdrawal would have to lower weightOf[price].
//   - If it doesn't, weightOf and the leader count tokens that are no longer
//     locked: vote, withdraw, move the tokens to a second wallet, vote again.
//     The same tokens are counted over and over.
//   - If it does, the leader goes stale. When the leading price loses weight,
//     some other price may now be on top (or tied), but finding it means
//     scanning every price ever proposed. The option space is all of uint256,
//     so there is no list to scan. finalize() would then crown the wrong price.
contract PriceVoting {
    error VotingEnded();
    error VotingActive();
    error AlreadyFinalized();
    error ZeroAmount();
    error NothingToClaim();
    error TransferFailed();

    event Voted(address indexed voter, uint256 indexed price, uint256 amount);
    event PriceFinalized(uint256 indexed price, uint256 weight);
    event Claimed(address indexed voter, uint256 amount);

    IERC20 private immutable _token;
    uint256 private immutable _votingEnd;

    mapping(uint256 price => uint256 weight) private _weightOf;
    mapping(address voter => uint256 amount) private _lockedOf;

    // Running maximum over all prices, updated on every vote.
    uint256 private _leaderPrice;
    uint256 private _leaderWeight;
    // True when some other price has exactly _leaderWeight, i.e. there is no unique winner.
    bool private _tied;

    uint256 private _currentTokenPrice;
    bool private _finalized;

    constructor(IERC20 _tokenAddress, uint256 _votingEndTimestamp) {
        _token = _tokenAddress;
        _votingEnd = _votingEndTimestamp;
    }

    // ----- write -----

    function vote(uint256 price, uint256 amount) external {
        if (block.timestamp >= _votingEnd) revert VotingEnded();
        if (amount == 0) revert ZeroAmount();

        // Pull the tokens first: if the voter hasn't approved enough (or lacks the
        // balance) the whole call reverts and no vote is recorded.
        if (!_token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();

        _lockedOf[msg.sender] += amount;
        uint256 newWeight = _weightOf[price] + amount;
        _weightOf[price] = newWeight;

        if (newWeight > _leaderWeight) {
            // Strictly ahead of everyone else: a new (or the same) unique leader.
            _leaderPrice = price;
            _leaderWeight = newWeight;
            _tied = false;
        } else if (newWeight == _leaderWeight && price != _leaderPrice) {
            // Caught up with the leader but didn't pass it: the leader stays, but it's a tie.
            _tied = true;
        }

        emit Voted(msg.sender, price, amount);
    }

    function finalize() external {
        if (block.timestamp < _votingEnd) revert VotingActive();
        if (_finalized) revert AlreadyFinalized();

        _finalized = true;

        // No votes (weight 0) or a tie: leave the price unchanged.
        if (_leaderWeight > 0 && !_tied) {
            _currentTokenPrice = _leaderPrice;
        }

        emit PriceFinalized(_currentTokenPrice, _leaderWeight);
    }

    function claim() external {
        if (block.timestamp < _votingEnd) revert VotingActive();

        uint256 amount = _lockedOf[msg.sender];
        if (amount == 0) revert NothingToClaim();

        // Zero the balance before the external call (checks-effects-interactions),
        // so a re-entrant call would see nothing left to claim.
        _lockedOf[msg.sender] = 0;
        if (!_token.transfer(msg.sender, amount)) revert TransferFailed();

        emit Claimed(msg.sender, amount);
    }

    // ----- read -----

    function token() external view returns (IERC20) {
        return _token;
    }

    function votingEnd() external view returns (uint256) {
        return _votingEnd;
    }

    function weightOf(uint256 price) external view returns (uint256) {
        return _weightOf[price];
    }

    function lockedOf(address voter) external view returns (uint256) {
        return _lockedOf[voter];
    }

    function leader() external view returns (uint256 price, uint256 weight) {
        return (_leaderPrice, _leaderWeight);
    }

    function currentTokenPrice() external view returns (uint256) {
        return _currentTokenPrice;
    }

    function finalized() external view returns (bool) {
        return _finalized;
    }
}
