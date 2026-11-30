// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {VRFConsumerBaseV2Plus} from "@chainlink/contracts/src/v0.8/vrf/dev/VRFConsumerBaseV2Plus.sol";
import {VRFV2PlusClient} from "@chainlink/contracts/src/v0.8/vrf/dev/libraries/VRFV2PlusClient.sol";
import {AggregatorV3Interface} from "@chainlink/contracts/src/v0.8/shared/interfaces/AggregatorV3Interface.sol";

// Raffle — players deposit a volatile token; each deposit's USD value at entry
// time (from a Chainlink price feed) sets its win probability. After drawTime a
// Chainlink VRF draw picks a weighted winner, who claims the whole pot.
//
// FLOW
//   1. deposit(amount)        while block.timestamp < drawTime and no draw requested
//   2. drawWinner()           anyone, once, at/after drawTime, with >= 1 entry → VRF request
//   3. fulfillRandomWords()   VRF coordinator callback: stores the random word, nothing else
//   4. claim(entryIndex)      the winner, once, after the word has arrived
//
// WEIGHTED PICK WITHOUT LOOPS
//   Entries are laid end to end on a number line [0, totalWeight):
//       entry i covers [entries[i].start, entries[i].start + entries[i].weight)
//   Each start is the totalWeight at the moment the entry was made, so the
//   ranges are contiguous and never overlap. The winning point is
//       randomWord % totalWeight
//   and exactly one entry's range contains it. Whoever owns that entry wins.
//   Each entry's chance is weight / totalWeight, i.e. proportional to the USD
//   value deposited.
//   The caller finds their index off-chain (from Deposited events or the
//   entries() getter). claim() only checks it: one bounds check, one owner check,
//   one range check. There are no loops anywhere in the contract.
//
// WEIGHT UNITS
//   weight = amount * price, where price is the token/USD answer from the feed.
//   That is the deposit's USD value scaled by 10^(tokenDecimals + feedDecimals).
//   Skipping the division keeps it exact: any positive deposit at a positive
//   price has positive weight, and no rounding favors anyone. Only the ratios
//   between weights matter for the draw.
contract Raffle is VRFConsumerBaseV2Plus {
    using SafeERC20 for IERC20;

    IERC20 public immutable token; // deposit token
    AggregatorV3Interface public immutable priceFeed; // token/USD feed
    uint256 public immutable drawTime;

    uint256 public immutable subscriptionId;
    bytes32 public immutable keyHash;
    uint32 public immutable callbackGasLimit;
    uint16 public constant REQUEST_CONFIRMATIONS = 3;
    uint32 public constant NUM_WORDS = 1;

    uint256 public constant MAX_PRICE_AGE = 1 hours; // feed staleness bound

    struct Entry {
        address player;
        uint256 start; // first point of this entry's range on the number line
        uint256 weight; // USD value at deposit time (see WEIGHT UNITS)
    }

    Entry[] private _entries;

    uint256 public totalWeight; // sum of all weights, which is also the next entry's start
    uint256 public pot; // total tokens deposited: the prize

    bool public drawRequested;
    uint256 public requestId;

    bool public randomWordReady; // separate flag, because 0 is a valid random word
    uint256 public randomWord;

    bool public claimed;
    address public winner; // set when the prize is claimed, so the result stays readable on-chain

    error ZeroAmount();
    error DepositsClosed();
    error InvalidPrice();
    error StalePrice();
    error DrawTooEarly();
    error NoEntries();
    error AlreadyRequested();
    error UnknownRequest(uint256 requestId);
    error AlreadyFulfilled();
    error RandomnessPending();
    error AlreadyClaimed();
    error InvalidClaim();

    event Deposited(address indexed who, uint256 amount, uint256 weight);
    event DrawRequested(uint256 requestId);
    event WinnerPicked(address indexed winner);
    event Claimed(address indexed winner, uint256 amount);

    constructor(
        IERC20 _token,
        AggregatorV3Interface _priceFeed,
        uint256 _drawTime,
        address _coordinator,
        uint256 _subscriptionId,
        bytes32 _keyHash,
        uint32 _callbackGasLimit
    ) VRFConsumerBaseV2Plus(_coordinator) {
        token = _token;
        priceFeed = _priceFeed;
        drawTime = _drawTime;
        subscriptionId = _subscriptionId;
        keyHash = _keyHash;
        callbackGasLimit = _callbackGasLimit;
    }

    /// @notice Join the raffle by depositing tokens while it is open. The deposit's
    ///         weight is its USD value at the current feed price, fixed at entry.
    ///         Reject prices that are missing, non-positive, or stale.
    function deposit(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp >= drawTime || drawRequested) revert DepositsClosed();

        uint256 weight = amount * _safePrice();

        // Snapshot: this entry's range is fixed now and never changes, even if the price does.
        _entries.push(Entry({player: msg.sender, start: totalWeight, weight: weight}));
        totalWeight += weight;
        pot += amount;

        token.safeTransferFrom(msg.sender, address(this), amount);

        emit Deposited(msg.sender, amount, weight);
    }

    /// @notice After drawTime, with at least one deposit, request a single random
    ///         word from VRF and track the returned request id. Only once.
    function drawWinner() external returns (uint256) {
        if (block.timestamp < drawTime) revert DrawTooEarly();
        if (_entries.length == 0) revert NoEntries();
        if (drawRequested) revert AlreadyRequested();

        // Set the flag before the external call. It also closes deposits.
        drawRequested = true;

        uint256 id = s_vrfCoordinator.requestRandomWords(
            VRFV2PlusClient.RandomWordsRequest({
                keyHash: keyHash,
                subId: subscriptionId,
                requestConfirmations: REQUEST_CONFIRMATIONS,
                callbackGasLimit: callbackGasLimit,
                numWords: NUM_WORDS,
                extraArgs: VRFV2PlusClient._argsToBytes(VRFV2PlusClient.ExtraArgsV1({nativePayment: false}))
            })
        );
        requestId = id;

        emit DrawRequested(id);
        return id;
    }

    /// @notice VRF callback. Confirm the request id matches and record the random
    ///         word — nothing more. No transfers, no loops, no settlement here.
    /// @dev VRFConsumerBaseV2Plus.rawFulfillRandomWords already makes sure only the
    ///      coordinator can get here.
    function fulfillRandomWords(uint256 _requestId, uint256[] calldata randomWords) internal override {
        if (!drawRequested || _requestId != requestId) revert UnknownRequest(_requestId);
        if (randomWordReady) revert AlreadyFulfilled();

        randomWord = randomWords[0];
        randomWordReady = true;
    }

    /// @notice After the random word arrives, the winner claims the prize. The
    ///         caller supplies the index of the winning entry; verify it belongs
    ///         to msg.sender and is the winning entry, else revert InvalidClaim.
    function claim(uint256 entryIndex) external {
        if (!randomWordReady) revert RandomnessPending();
        if (claimed) revert AlreadyClaimed();
        if (entryIndex >= _entries.length) revert InvalidClaim();

        Entry storage e = _entries[entryIndex];
        if (e.player != msg.sender) revert InvalidClaim();

        uint256 point = winningPoint();
        // Is the point inside [start, start + weight)? Written as point - start < weight
        // (no overflow possible after the first check).
        if (point < e.start || point - e.start >= e.weight) revert InvalidClaim();

        // Payout state is written before the transfer (checks-effects-interactions).
        claimed = true;
        winner = msg.sender;
        uint256 prize = pot;

        token.safeTransfer(msg.sender, prize);

        emit WinnerPicked(msg.sender);
        emit Claimed(msg.sender, prize);
    }

    // ----- read -----

    /// @notice The winning point on [0, totalWeight). Only meaningful once randomWordReady.
    ///         Modulo bias is negligible: totalWeight is tiny compared to 2^256.
    function winningPoint() public view returns (uint256) {
        if (!randomWordReady) revert RandomnessPending();
        return randomWord % totalWeight;
    }

    function entriesCount() external view returns (uint256) {
        return _entries.length;
    }

    function entries(uint256 index) external view returns (address player, uint256 start, uint256 weight) {
        Entry storage e = _entries[index];
        return (e.player, e.start, e.weight);
    }

    // ----- internal -----

    /// @dev Latest feed price, rejected if missing, non-positive, from the future, or stale.
    function _safePrice() private view returns (uint256) {
        (uint80 roundId, int256 answer, , uint256 updatedAt, uint80 answeredInRound) = priceFeed.latestRoundData();

        if (answer <= 0) revert InvalidPrice();
        if (updatedAt == 0 || updatedAt > block.timestamp) revert InvalidPrice(); // round never completed / bogus
        if (answeredInRound < roundId) revert StalePrice(); // answer carried over from an older round
        if (block.timestamp - updatedAt > MAX_PRICE_AGE) revert StalePrice();

        return uint256(answer);
    }
}
