// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

// Pair — a constant-product (x * y = k) AMM for two ERC-20 tokens.
// The contract itself is an ERC-20: its tokens are LP shares of the reserves.
//
//   addLiquidity(a0, a1)       deposit both tokens, receive LP tokens
//   removeLiquidity(lp)        burn LP tokens, receive a proportional slice of both reserves
//   swap(tokenIn, in, minOut)  trade one token for the other, with a 0.3% fee on the input
//
// Pull-based: the caller approves this contract and it pulls tokens with transferFrom.
// Not supported: fee-on-transfer or rebasing tokens. The math assumes the pair receives
// exactly the amount it pulls. The final k check in swap() rejects a trade if that breaks.
contract Pair is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MINIMUM_LIQUIDITY = 1000;

    // OpenZeppelin's ERC20 refuses to mint to address(0), so the permanently
    // locked first-deposit liquidity goes to this well-known unspendable address instead.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    // 0.3% fee: the trader's input counts as 997/1000 of itself in the pricing.
    uint256 private constant FEE_NUMERATOR = 997;
    uint256 private constant FEE_DENOMINATOR = 1000;

    IERC20 public immutable token0;
    IERC20 public immutable token1;

    uint256 public reserve0;
    uint256 public reserve1;

    error InsufficientLiquidity();
    error InsufficientAmount();
    error InsufficientOutput();
    error InvalidToken();
    error InvariantViolated();

    event LiquidityAdded(address indexed who, uint256 amount0, uint256 amount1, uint256 liquidity);
    event LiquidityRemoved(address indexed who, uint256 amount0, uint256 amount1, uint256 liquidity);
    event Swapped(address indexed who, address indexed tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(IERC20 _token0, IERC20 _token1) ERC20("Simple AMM LP", "sLP") {
        token0 = _token0;
        token1 = _token1;
    }

    /// @notice Output amount for a swap of `amountIn`, after the 0.3% fee.
    /// @dev Derivation. Let x = reserveIn, y = reserveOut, and let only the fee-adjusted
    ///      input a = amountIn * 997/1000 count toward the curve. Keeping the product
    ///      constant means
    ///          (x + a) * (y - out) = x * y
    ///      which solves to
    ///          out = y * a / (x + a)
    ///      Multiply top and bottom by 1000 to stay in integers:
    ///          out = y * amountIn * 997 / (x * 1000 + amountIn * 997)
    ///      The full amountIn is added to the reserve, but only 99.7% of it was priced,
    ///      and integer division rounds `out` down, so k strictly grows.
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) public pure returns (uint256) {
        if (amountIn == 0) revert InsufficientAmount();
        if (reserveIn == 0 || reserveOut == 0) revert InsufficientLiquidity();

        uint256 amountInWithFee = amountIn * FEE_NUMERATOR;
        uint256 numerator = amountInWithFee * reserveOut;
        uint256 denominator = reserveIn * FEE_DENOMINATOR + amountInWithFee;
        return numerator / denominator;
    }

    function addLiquidity(uint256 amount0, uint256 amount1) external nonReentrant returns (uint256 liquidity) {
        if (amount0 == 0 || amount1 == 0) revert InsufficientAmount();

        uint256 supply = totalSupply();

        if (supply == 0) {
            // First deposit sets the scale. sqrt(a0 * a1) is the geometric mean, so the
            // LP amount doesn't depend on which token is token0 or on their units.
            uint256 root = _sqrt(amount0 * amount1);
            // Must have more than MINIMUM_LIQUIDITY so the depositor gets something after the lock.
            if (root <= MINIMUM_LIQUIDITY) revert InsufficientLiquidity();

            // First-depositor defense: MINIMUM_LIQUIDITY LP is minted to a dead address forever.
            // The supply can never return to ~0, so an attacker who donates tokens to
            // inflate the LP share price pays for that inflation on the locked shares too.
            // That makes the attack cost ~1000x what it steals.
            liquidity = root - MINIMUM_LIQUIDITY;
            _mint(DEAD, MINIMUM_LIQUIDITY);
        } else {
            // Later deposits: LP proportional to the share of each reserve added.
            // Take the smaller of the two. Any excess on the other side stays in the pool
            // and benefits all LPs, so depositing out of ratio never earns extra LP.
            liquidity = _min((amount0 * supply) / reserve0, (amount1 * supply) / reserve1);
        }

        if (liquidity == 0) revert InsufficientLiquidity();

        token0.safeTransferFrom(msg.sender, address(this), amount0);
        token1.safeTransferFrom(msg.sender, address(this), amount1);

        _mint(msg.sender, liquidity);
        _syncReserves();

        emit LiquidityAdded(msg.sender, amount0, amount1, liquidity);
    }

    function removeLiquidity(uint256 liquidity) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        if (liquidity == 0) revert InsufficientAmount();

        uint256 supply = totalSupply();
        // Your share of the pool is liquidity / supply. Rounding down favors the pool.
        amount0 = (liquidity * reserve0) / supply;
        amount1 = (liquidity * reserve1) / supply;
        if (amount0 == 0 || amount1 == 0) revert InsufficientLiquidity();

        // Burn first. This reverts if the caller doesn't hold `liquidity` LP tokens.
        _burn(msg.sender, liquidity);

        token0.safeTransfer(msg.sender, amount0);
        token1.safeTransfer(msg.sender, amount1);

        _syncReserves();

        emit LiquidityRemoved(msg.sender, amount0, amount1, liquidity);
    }

    function swap(
        address tokenIn,
        uint256 amountIn,
        uint256 minAmountOut
    ) external nonReentrant returns (uint256 amountOut) {
        bool zeroForOne;
        if (tokenIn == address(token0)) {
            zeroForOne = true;
        } else if (tokenIn != address(token1)) {
            revert InvalidToken();
        }

        (IERC20 inToken, IERC20 outToken, uint256 reserveIn, uint256 reserveOut) = zeroForOne
            ? (token0, token1, reserve0, reserve1)
            : (token1, token0, reserve1, reserve0);

        amountOut = getAmountOut(amountIn, reserveIn, reserveOut);
        // Slippage protection: the caller worked out minAmountOut off-chain. If other trades
        // moved the price before this one was mined, refuse instead of filling worse.
        if (amountOut < minAmountOut) revert InsufficientOutput();

        uint256 kBefore = reserve0 * reserve1;

        inToken.safeTransferFrom(msg.sender, address(this), amountIn);
        outToken.safeTransfer(msg.sender, amountOut);

        _syncReserves();

        // Safety net: the formula already guarantees this for normal tokens. It also
        // catches tokens that misbehave, e.g. ones that deliver less than amountIn.
        if (reserve0 * reserve1 < kBefore) revert InvariantViolated();

        emit Swapped(msg.sender, tokenIn, amountIn, amountOut);
    }

    /// @dev Set the reserves to the pair's actual token balances. Tokens sent to the pair
    ///      directly ("donations") get counted here and accrue to the LPs.
    function _syncReserves() private {
        reserve0 = token0.balanceOf(address(this));
        reserve1 = token1.balanceOf(address(this));
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
