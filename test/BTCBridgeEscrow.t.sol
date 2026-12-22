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


    function testAttestReserveAcceptsValidEIP712Signature() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](1);
        validators_[0] = validator;
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        bytes32 blockHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = _sign(VALIDATOR_KEY, _reserveDigest(address(escrow), block.chainid, blockHash, 10, 100, 80, observedAt, 1));
        escrow.attestReserve(blockHash, 10, 100, 80, observedAt, 1, signatures);
        require(escrow.reserveHeight() == 10, "height");
        require(escrow.verifiedReserveSats() == 100, "reserve");
        require(escrow.verifiedSpendableSats() == 80, "spendable");
    }

    function testAttestReserveRejectsUnauthorizedSigner() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        bytes32 blockHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = _sign(0xB0B, _reserveDigest(address(escrow), block.chainid, blockHash, 10, 100, 80, observedAt, 1));
        vm.expectRevert();
        escrow.attestReserve(blockHash, 10, 100, 80, observedAt, 1, signatures);
    }

    function testAttestReserveRejectsReplayedNonce() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        bytes32 blockHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = _sign(VALIDATOR_KEY, _reserveDigest(address(escrow), block.chainid, blockHash, 10, 100, 80, observedAt, 1));
        escrow.attestReserve(blockHash, 10, 100, 80, observedAt, 1, signatures);
        vm.expectRevert();
        escrow.attestReserve(blockHash, 10, 100, 80, observedAt, 1, signatures);
    }

    function testNativeDepositReleasesTokensAndBlocksOutpointReplay() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        address recipient = address(0xBEEF);
        token.mint(address(escrow), 100);
        bytes32 reserveHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory reserveSignatures = new bytes[](1);
        reserveSignatures[0] = _sign(VALIDATOR_KEY, _reserveDigest(address(escrow), block.chainid, reserveHash, 10, 100, 100, observedAt, 1));
        escrow.attestReserve(reserveHash, 10, 100, 100, observedAt, 1, reserveSignatures);

        bytes32 txid = keccak256("native-deposit-tx");
        bytes32 depositBlock = keccak256("native-deposit-block");
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes[] memory depositSignatures = new bytes[](1);
        depositSignatures[0] = _sign(VALIDATOR_KEY, _depositDigest(address(escrow), block.chainid, NATIVE_CHAIN, txid, 0, depositBlock, 10, 40, recipient, expiry));
        escrow.releaseAgainstNativeDeposit(txid, 0, depositBlock, 10, 40, recipient, expiry, depositSignatures);
        require(token.balanceOf(recipient) == 40, "released amount");
        require(escrow.outstandingSats() == 40, "outstanding");
        vm.expectRevert();
        escrow.releaseAgainstNativeDeposit(txid, 0, depositBlock, 10, 40, recipient, expiry, depositSignatures);
    }

    function _sign(uint256 privateKey, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _domainSeparator(address verifyingContract, uint256 chainId) internal pure returns (bytes32) {
        bytes32 typehash = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
        return keccak256(abi.encode(typehash, keccak256("BTC Native Bridge Escrow"), keccak256("1"), chainId, verifyingContract));
    }

    function _reserveDigest(address verifyingContract, uint256 chainId, bytes32 blockHash, uint64 height, uint256 totalSats, uint256 spendableSats, uint64 observedAt, uint64 nonce) internal pure returns (bytes32) {
        bytes32 typehash = keccak256("Reserve(bytes32 sourceChainId,bytes32 blockHash,uint64 height,uint256 totalSats,uint256 spendableSats,uint64 observedAt,uint64 nonce)");
        bytes32 structHash = keccak256(abi.encode(typehash, NATIVE_CHAIN, blockHash, height, totalSats, spendableSats, observedAt, nonce));
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(verifyingContract, chainId), structHash));
    }

    function _depositDigest(address verifyingContract, uint256 chainId, bytes32 sourceChain, bytes32 txid, uint32 vout, bytes32 blockHash, uint64 height, uint256 satoshis, address recipient, uint64 expiry) internal pure returns (bytes32) {
        bytes32 typehash = keccak256("BTCDeposit(bytes32 sourceChainId,bytes32 txid,uint32 vout,bytes32 blockHash,uint64 height,uint256 satoshis,address recipient,uint64 expiry)");
        bytes32 structHash = keccak256(abi.encode(typehash, sourceChain, txid, vout, blockHash, height, satoshis, recipient, expiry));
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(verifyingContract, chainId), structHash));
    }

}
