// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../contracts/BTCBridgeEscrow.sol";

interface Vm {
    function addr(uint256 privateKey) external returns (address);
    function expectRevert() external;
    function warp(uint256 timestamp) external;
    function prank(address sender) external;
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
}

contract MockBTC is IERC20BTC {
    uint8 public immutable override decimals;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 tokenDecimals) { decimals = tokenDecimals; }

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        require(balanceOf[from] >= amount, "balance");
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract BTCBridgeEscrowTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant VALIDATOR_KEY = 0xA11CE;
    bytes32 private constant NATIVE_CHAIN = keccak256("BTC-NATIVE-MAINNET");

    function testConstructorAcceptsEightDecimalTokenAndValidator() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](1);
        validators_[0] = validator;
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        require(address(escrow.btcToken()) == address(token), "token");
        require(escrow.threshold() == 1, "threshold");
        require(escrow.validators(validator), "validator");
    }

    function testConstructorRejectsWrongDecimals() external {
        MockBTC token = new MockBTC(18);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        vm.expectRevert();
        new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
    }

    function testConstructorRejectsZeroThreshold() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        vm.expectRevert();
        new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 0);
    }

    function testOwnerCanPauseAndUnpause() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        escrow.setPaused(true);
        require(escrow.paused(), "not paused");
        escrow.setPaused(false);
        require(!escrow.paused(), "still paused");
    }

    function testWithdrawalRejectsZeroDestinationScriptHash() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        vm.expectRevert();
        escrow.requestNativeWithdrawal(bytes32(0), 1);
    }

    function testConstructorRejectsDuplicateValidators() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](2);
        validators_[0] = validator;
        validators_[1] = validator;
        vm.expectRevert();
        new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
    }

    function testNonOwnerCannotPause() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        vm.expectRevert();
        vm.prank(address(0xBEEF));
        escrow.setPaused(true);
    }

    function testPausedContractRejectsWithdrawalRequest() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        escrow.setPaused(true);
        vm.expectRevert();
        escrow.requestNativeWithdrawal(keccak256("bitcoin-output-script"), 1);
    }

}
