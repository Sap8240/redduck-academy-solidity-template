// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// PriceVotingWithdrawal — token holders lock tokens behind a price to vote on it,
// and may withdraw them at any time.
//
// STRATEGY: claim-and-challenge. Every function does a fixed amount of work: no loops
// at all, so no function's gas cost grows with the number of voters or prices.
// During voting the contract does not track the leader. It only keeps the weight of
// each price. After voting the weights are frozen, and anyone can name the winner
// with an O(1) check.
//
// REQUIRED CALL ORDER
//   Phase 1, VOTING       [deploy, votingEnd)
//       vote(price, amount)       lock tokens behind a price
//       withdraw(price, amount)   unlock them; also removes that weight from the price
//
//   Phase 2, CHALLENGE    [votingEnd, votingEnd + CHALLENGE_PERIOD)
//       Weights are now frozen.
//       propose(price)            anyone can claim "price is the winner". Accepted if
//                                 weightOf(price) is strictly greater than the current
//                                 candidate's weight (it replaces it), or equal to it
//                                 for a different price (this records a tie).
//                                 Otherwise it reverts. The first valid proposal just
//                                 needs weight > 0.
//
//   Phase 3, SETTLED      [votingEnd + CHALLENGE_PERIOD, ...)
//       finalize()                anyone, once. Sets currentTokenPrice to the
//                                 candidate, unless there is no candidate or a tie
//                                 (then the price is left unchanged, i.e. 0).
//
//   withdraw() works in every phase. After votingEnd it only returns tokens and
//   never changes weights, so the result can't move once voting is over.
//
// SECURITY ASSUMPTION: at least one party who wants the correct result proposes the
// true heaviest price (or a tying one) during the challenge window. Supporters of
// the real winner have every reason to do so, and it costs one cheap transaction.
contract PriceVotingWithdrawal {
    uint256 public constant CHALLENGE_PERIOD = 1 days;

    error VotingEnded();
    error VotingActive();
    error ChallengeActive();
    error ChallengeEnded();
    error AlreadyFinalized();
    error ZeroAmount();
    error InsufficientLocked(address voter, uint256 price, uint256 locked, uint256 requested);
    error NotHeavier(uint256 price, uint256 weight, uint256 candidateWeight);
    error TransferFailed();

    event Voted(address indexed voter, uint256 indexed price, uint256 amount);
    event Withdrawn(address indexed voter, uint256 indexed price, uint256 amount);
    event Proposed(address indexed proposer, uint256 indexed price, uint256 weight, bool tied);
    event PriceFinalized(uint256 indexed price, uint256 weight);

    IERC20 private immutable _token;
    uint256 private immutable _votingEnd;

    mapping(uint256 price => uint256 weight) private _weightOf;
    mapping(address voter => mapping(uint256 price => uint256 amount)) private _votesOf;
    mapping(address voter => uint256 amount) private _lockedOf;

    // Best claim so far in the challenge phase.
    uint256 private _candidatePrice;
    uint256 private _candidateWeight;
    bool private _tied;

    uint256 private _currentTokenPrice;
    bool private _finalized;

    constructor(IERC20 _tokenAddress, uint256 _votingEndTimestamp) {
        _token = _tokenAddress;
        _votingEnd = _votingEndTimestamp;
    }

    // ----- phase 1: voting -----

    /// @notice Lock `amount` tokens behind `price`. Needs a prior approve().
    function vote(uint256 price, uint256 amount) external {
        if (block.timestamp >= _votingEnd) revert VotingEnded();
        if (amount == 0) revert ZeroAmount();

        if (!_token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();

        _votesOf[msg.sender][price] += amount;
        _lockedOf[msg.sender] += amount;
        _weightOf[price] += amount;

        emit Voted(msg.sender, price, amount);
    }

    /// @notice Take back `amount` of the tokens you locked behind `price`, at any time.
    ///         During voting this also removes that weight from `price`.
    function withdraw(uint256 price, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();

        uint256 locked = _votesOf[msg.sender][price];
        if (locked < amount) revert InsufficientLocked(msg.sender, price, locked, amount);

        unchecked {
            // Can't underflow: amount <= locked <= lockedOf, and locked <= weightOf while voting.
            _votesOf[msg.sender][price] = locked - amount;
            _lockedOf[msg.sender] -= amount;
            // After votingEnd the weights are the frozen result that proposals are checked against.
            if (block.timestamp < _votingEnd) {
                _weightOf[price] -= amount;
            }
        }

        if (!_token.transfer(msg.sender, amount)) revert TransferFailed();

        emit Withdrawn(msg.sender, price, amount);
    }

    // ----- phase 2: challenge -----

    /// @notice Claim that `price` is the winner (or tied for first). O(1): it is checked
    ///         only against the current candidate.
    function propose(uint256 price) external {
        if (block.timestamp < _votingEnd) revert VotingActive();
        if (block.timestamp >= _votingEnd + CHALLENGE_PERIOD) revert ChallengeEnded();

        uint256 weight = _weightOf[price];

        if (weight > _candidateWeight) {
            // Strictly heavier: the new sole candidate.
            _candidatePrice = price;
            _candidateWeight = weight;
            _tied = false;
        } else if (weight == _candidateWeight && weight > 0 && price != _candidatePrice && !_tied) {
            // Same weight as the candidate, different price: no unique winner.
            _tied = true;
        } else {
            // Lighter, zero, a repeat, or a tie that is already recorded. Changes nothing.
            revert NotHeavier(price, weight, _candidateWeight);
        }

        emit Proposed(msg.sender, price, weight, _tied);
    }

    // ----- phase 3: settled -----

    function finalize() external {
        if (block.timestamp < _votingEnd + CHALLENGE_PERIOD) revert ChallengeActive();
        if (_finalized) revert AlreadyFinalized();

        _finalized = true;

        if (_candidateWeight > 0 && !_tied) {
            _currentTokenPrice = _candidatePrice;
        }

        emit PriceFinalized(_currentTokenPrice, _candidateWeight);
    }

    // ----- read -----

    /// @notice The best claim so far. It is the final winner once the challenge period is over.
    function leader() external view returns (uint256 price, uint256 weight, bool tied) {
        return (_candidatePrice, _candidateWeight, _tied);
    }

    /// @notice The winning price. Meaningful once finalized() is true.
    function currentTokenPrice() external view returns (uint256) {
        return _currentTokenPrice;
    }

    function finalized() external view returns (bool) {
        return _finalized;
    }

    function token() external view returns (IERC20) {
        return _token;
    }

    function votingEnd() external view returns (uint256) {
        return _votingEnd;
    }

    function challengeEnd() external view returns (uint256) {
        return _votingEnd + CHALLENGE_PERIOD;
    }

    function weightOf(uint256 price) external view returns (uint256) {
        return _weightOf[price];
    }

    function votesOf(address voter, uint256 price) external view returns (uint256) {
        return _votesOf[voter][price];
    }

    function lockedOf(address voter) external view returns (uint256) {
        return _lockedOf[voter];
    }
}
