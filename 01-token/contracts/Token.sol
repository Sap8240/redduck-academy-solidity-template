// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract Token is IERC20 {
    /// @notice The account tried to move more tokens than it holds.
    error InsufficientBalance(address account, uint256 balance, uint256 needed);
    /// @notice The spender tried to pull more tokens than the owner allowed.
    error InsufficientAllowance(address owner, address spender, uint256 allowance, uint256 needed);
    /// @notice Sending to address(0) would burn tokens silently, so it is rejected.
    error TransferToZeroAddress();
    /// @notice Approving address(0) is almost always a mistake, so it is rejected.
    error ApproveToZeroAddress();

    string public name;
    string public symbol;
    uint8 public constant decimals = 18;

    uint256 private _totalSupply;
    mapping(address account => uint256) private _balances;
    mapping(address owner => mapping(address spender => uint256)) private _allowances;

    constructor(string memory name_, string memory symbol_, uint256 initialSupply) {
        name = name_;
        symbol = symbol_;

        // Minting: tokens come into existence and are credited to the deployer.
        // By convention a mint is reported as a Transfer from the zero address.
        _totalSupply = initialSupply;
        _balances[msg.sender] = initialSupply;
        emit Transfer(address(0), msg.sender, initialSupply);
    }

    function totalSupply() external view returns (uint256) {
        return _totalSupply;
    }

    function balanceOf(address account) external view returns (uint256) {
        return _balances[account];
    }

    function allowance(address owner, address spender) external view returns (uint256) {
        return _allowances[owner][spender];
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        if (spender == address(0)) revert ApproveToZeroAddress();

        // Overwrite, don't add: approve sets the allowance to exactly `value`.
        _allowances[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 currentAllowance = _allowances[from][msg.sender];
        if (currentAllowance < value) {
            revert InsufficientAllowance(from, msg.sender, currentAllowance, value);
        }

        // Safe: the check above guarantees no underflow, so skip the checked-math cost.
        unchecked {
            _allowances[from][msg.sender] = currentAllowance - value;
        }

        _transfer(from, to, value);
        return true;
    }

    /// @dev Shared balance-moving logic for transfer and transferFrom.
    function _transfer(address from, address to, uint256 value) private {
        if (to == address(0)) revert TransferToZeroAddress();

        uint256 fromBalance = _balances[from];
        if (fromBalance < value) revert InsufficientBalance(from, fromBalance, value);

        unchecked {
            // Can't underflow: checked above.
            _balances[from] = fromBalance - value;
            // Can't overflow: the sum of all balances equals _totalSupply, which fits in uint256.
            _balances[to] += value;
        }

        emit Transfer(from, to, value);
    }
}
