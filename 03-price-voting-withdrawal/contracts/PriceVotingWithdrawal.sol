// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// PriceVotingWithdrawal — token holders lock tokens behind a price to vote on it,
// and may withdraw them again at any time.
//
// CALL ORDER
//   1. Before votingEnd: vote(price, amount) and withdraw(price, amount), as often
//      as you like. Every call keeps the leader up to date.
//   2. After votingEnd: voting is closed and the weights are frozen.
//      leader() already returns the final winner. finalize() writes it into
//      currentTokenPrice once and emits PriceFinalized. Anyone can call it, and
//      there is no challenge window or other settlement step.
//   3. Any time, before or after votingEnd: withdraw(price, amount) returns your
//      locked tokens. After votingEnd it only pays tokens out; it no longer
//      changes any weight, so the result can't change after voting closes.
//
// STRATEGY: an on-chain binary max-heap of prices, ordered by weight.
//   - vote()     raises a price's weight, then sifts it up      O(log n)
//   - withdraw() lowers a price's weight, then sifts it down    O(log n)
//                (a price whose weight hits 0 is removed from the heap)
//   - leader()   reads the root                                 O(1)
// n is the number of prices that currently have non-zero weight.
// See REFLECTION.md for why this design and not the others.
contract PriceVotingWithdrawal {
    error VotingEnded();
    error VotingActive();
    error AlreadyFinalized();
    error ZeroAmount();
    error InsufficientLocked(address voter, uint256 price, uint256 locked, uint256 requested);
    error TransferFailed();

    event Voted(address indexed voter, uint256 indexed price, uint256 amount);
    event Withdrawn(address indexed voter, uint256 indexed price, uint256 amount);
    event PriceFinalized(uint256 indexed price, uint256 weight);

    IERC20 private immutable _token;
    uint256 private immutable _votingEnd;

    // Bookkeeping
    mapping(uint256 price => uint256 weight) private _weightOf;
    mapping(address voter => mapping(uint256 price => uint256 amount)) private _votesOf;
    mapping(address voter => uint256 amount) private _lockedOf;

    // Max-heap of prices, ordered by _weightOf. _heap[0] is the leader.
    // Children of index i are 2i+1 and 2i+2; parent of i is (i-1)/2.
    uint256[] private _heap;
    // 1-based position of a price inside _heap. 0 means "not in the heap",
    // which is why it is 1-based: index 0 is a real slot.
    mapping(uint256 price => uint256 position) private _heapPos;

    uint256 private _currentTokenPrice;
    bool private _finalized;

    constructor(IERC20 _tokenAddress, uint256 _votingEndTimestamp) {
        _token = _tokenAddress;
        _votingEnd = _votingEndTimestamp;
    }

    // ----- write -----

    /// @notice Lock `amount` tokens behind `price`. Needs a prior approve().
    function vote(uint256 price, uint256 amount) external {
        if (block.timestamp >= _votingEnd) revert VotingEnded();
        if (amount == 0) revert ZeroAmount();

        if (!_token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();

        _votesOf[msg.sender][price] += amount;
        _lockedOf[msg.sender] += amount;
        _weightOf[price] += amount;

        uint256 pos = _heapPos[price];
        if (pos == 0) {
            // A new price, or one that dropped to 0 and was removed: add it at the bottom.
            _heap.push(price);
            pos = _heap.length;
            _heapPos[price] = pos;
        }
        // Its weight only went up, so it can only move toward the root.
        _siftUp(pos - 1);

        emit Voted(msg.sender, price, amount);
    }

    /// @notice Take back `amount` of the tokens you locked behind `price`.
    ///         Allowed at any time. During voting it also removes that weight from `price`.
    function withdraw(uint256 price, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();

        uint256 locked = _votesOf[msg.sender][price];
        if (locked < amount) revert InsufficientLocked(msg.sender, price, locked, amount);

        unchecked {
            // Can't underflow: amount <= locked <= lockedOf <= weightOf.
            _votesOf[msg.sender][price] = locked - amount;
            _lockedOf[msg.sender] -= amount;
        }

        // Once voting has ended the weights are the final result, so they are frozen.
        // Withdrawing then only returns tokens.
        if (block.timestamp < _votingEnd) {
            uint256 newWeight;
            unchecked {
                newWeight = _weightOf[price] - amount;
            }
            _weightOf[price] = newWeight;

            uint256 idx = _heapPos[price] - 1; // the price has weight, so it is in the heap
            if (newWeight == 0) {
                _removeAt(idx);
            } else {
                // Its weight only went down, so it can only move away from the root.
                _siftDown(idx);
            }
        }

        // Effects are done; now the external call.
        if (!_token.transfer(msg.sender, amount)) revert TransferFailed();

        emit Withdrawn(msg.sender, price, amount);
    }

    /// @notice Write the winning price into currentTokenPrice. Can be called once, after votingEnd.
    ///         With no votes, or a tie for first place, the price is left unchanged (0).
    function finalize() external {
        if (block.timestamp < _votingEnd) revert VotingActive();
        if (_finalized) revert AlreadyFinalized();

        _finalized = true;

        (uint256 price, uint256 weight, bool tied) = leader();
        if (weight > 0 && !tied) {
            _currentTokenPrice = price;
        }

        emit PriceFinalized(_currentTokenPrice, weight);
    }

    // ----- read -----

    /// @notice The current leader. After votingEnd this is the final result.
    /// @return price  the price with the most weight (0 if nobody has voted)
    /// @return weight its weight
    /// @return tied   true if another price has the same weight
    function leader() public view returns (uint256 price, uint256 weight, bool tied) {
        uint256 n = _heap.length;
        if (n == 0) return (0, 0, false);

        price = _heap[0];
        weight = _weightOf[price];

        // Any price with the top weight is a child of the root. Its parent must be
        // >= it, so == max, and so on up to the root. So checking the root's two
        // children is enough to find a tie.
        tied = (n > 1 && _weightOf[_heap[1]] == weight) || (n > 2 && _weightOf[_heap[2]] == weight);
    }

    function token() external view returns (IERC20) {
        return _token;
    }

    function votingEnd() external view returns (uint256) {
        return _votingEnd;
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

    /// @notice Number of prices that currently have non-zero weight.
    function candidateCount() external view returns (uint256) {
        return _heap.length;
    }

    function currentTokenPrice() external view returns (uint256) {
        return _currentTokenPrice;
    }

    function finalized() external view returns (bool) {
        return _finalized;
    }

    // ----- heap internals -----

    function _siftUp(uint256 i) private {
        while (i > 0) {
            uint256 parent = (i - 1) / 2;
            if (_weightOf[_heap[i]] <= _weightOf[_heap[parent]]) break;
            _swap(i, parent);
            i = parent;
        }
    }

    function _siftDown(uint256 i) private {
        uint256 n = _heap.length;
        while (true) {
            uint256 left = 2 * i + 1;
            uint256 right = left + 1;
            uint256 largest = i;

            if (left < n && _weightOf[_heap[left]] > _weightOf[_heap[largest]]) largest = left;
            if (right < n && _weightOf[_heap[right]] > _weightOf[_heap[largest]]) largest = right;
            if (largest == i) break;

            _swap(i, largest);
            i = largest;
        }
    }

    /// @dev Remove the element at index i: move the last element into its slot, pop,
    ///      then repair. The moved element could belong either higher or lower, so try both.
    ///      Only one of the two sifts will actually move it.
    function _removeAt(uint256 i) private {
        uint256 lastIdx = _heap.length - 1;
        uint256 removed = _heap[i];

        if (i != lastIdx) {
            uint256 moved = _heap[lastIdx];
            _heap[i] = moved;
            _heapPos[moved] = i + 1;
        }
        _heap.pop();
        delete _heapPos[removed];

        if (i < _heap.length) {
            _siftUp(i);
            _siftDown(i);
        }
    }

    function _swap(uint256 i, uint256 j) private {
        uint256 a = _heap[i];
        uint256 b = _heap[j];
        _heap[i] = b;
        _heap[j] = a;
        _heapPos[b] = i + 1;
        _heapPos[a] = j + 1;
    }
}
