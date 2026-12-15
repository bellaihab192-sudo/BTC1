// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title Bitcoin Mainnet EVM Token
/// @notice Fixed-supply ERC-20 token; supply is minted once to the deploying wallet.
contract BitcoinMainnetToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    address public initialOwner;
    mapping(address => uint256) private balances;
    mapping(address => mapping(address => uint256)) private allowances;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_,
        uint256 initialSupply_,
        address initialOwner_
    ) {
        require(bytes(name_).length > 0 && bytes(name_).length <= 80, "invalid name");
        require(bytes(symbol_).length > 0 && bytes(symbol_).length <= 20, "invalid symbol");
        require(initialOwner_ != address(0), "invalid owner");
        name = name_;
        initialOwner = initialOwner_;
        symbol = symbol_;
        decimals = decimals_;
        totalSupply = initialSupply_;
        balances[initialOwner_] = initialSupply_;
        emit Transfer(address(0), initialOwner_, initialSupply_);
    }

    function balanceOf(address account) external view returns (uint256) {
        return balances[account];
    }

    function allowance(address tokenOwner, address spender) external view returns (uint256) {
        return allowances[tokenOwner][spender];
    }

    function transfer(address to, uint256 value) external returns (bool) {
        require(to != address(0), "invalid recipient");
        require(balances[msg.sender] >= value, "insufficient balance");
        unchecked {
            balances[msg.sender] -= value;
            balances[to] += value;
        }
        emit Transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        require(spender != address(0), "invalid spender");
        allowances[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        require(to != address(0), "invalid recipient");
        require(balances[from] >= value, "insufficient balance");
        uint256 permitted = allowances[from][msg.sender];
        require(permitted >= value, "insufficient allowance");
        unchecked {
            balances[from] -= value;
            balances[to] += value;
            if (permitted != type(uint256).max) allowances[from][msg.sender] = permitted - value;
        }
        emit Transfer(from, to, value);
        return true;
    }
}