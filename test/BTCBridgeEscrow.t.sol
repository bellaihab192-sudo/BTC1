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

    function testBridgeAllocationCapIsExactlyTwoMillionBTC() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        require(escrow.MAX_BRIDGE_ALLOCATION_SATS() == 200_000_000_000_000, "2m BTC cap");
    }

    function testNativeDepositCannotExceedTwoMillionBTCAllocation() external {
        MockBTC token = new MockBTC(8);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        bytes32 reserveHash = keccak256("native-block-cap");
        uint64 observedAt = uint64(block.timestamp);
        uint256 cap = escrow.MAX_BRIDGE_ALLOCATION_SATS();
        bytes[] memory reserveSignatures = new bytes[](1);
        reserveSignatures[0] = _sign(
            VALIDATOR_KEY,
            _reserveDigest(address(escrow), block.chainid, reserveHash, 10, cap + 1, cap + 1, observedAt, 1)
        );
        escrow.attestReserve(reserveHash, 10, cap + 1, cap + 1, observedAt, 1, reserveSignatures);

        bytes[] memory noDepositSignatures = new bytes[](0);
        vm.expectRevert();
        escrow.releaseAgainstNativeDeposit(
            keccak256("over-cap-deposit"), 0, keccak256("deposit-block-over-cap"), 10,
            cap + 1, address(0xBEEF), uint64(block.timestamp + 1 hours), noDepositSignatures
        );
        require(escrow.outstandingSats() == 0, "over-cap liability recorded");
    }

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

    function testConstructorRejectsPrecisionBelowSatoshis() external {
        MockBTC token = new MockBTC(7);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        vm.expectRevert();
        new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
    }

    function testConstructorAcceptsEighteenDecimalToken() external {
        MockBTC token = new MockBTC(18);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        require(escrow.tokenDecimals() == 18, "token decimals");
        require(escrow.tokenUnitsPerSatoshi() == 1e10, "satoshi scale");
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
        depositSignatures[0] = _sign(VALIDATOR_KEY, _depositDigest(address(escrow), txid, depositBlock, recipient, expiry));
        escrow.releaseAgainstNativeDeposit(txid, 0, depositBlock, 10, 40, recipient, expiry, depositSignatures);
        require(token.balanceOf(recipient) == 40, "released amount");
        require(escrow.outstandingSats() == 40, "outstanding");
        vm.expectRevert();
        escrow.releaseAgainstNativeDeposit(txid, 0, depositBlock, 10, 40, recipient, expiry, depositSignatures);
    }

    function testEighteenDecimalTokenScalesNativeDeposit() external {
        (MockBTC token, BTCBridgeEscrow escrow) = _newEighteenDecimalEscrow();
        address recipient = address(0xBEEF);
        _releaseFortySatoshis(escrow, recipient);
        require(token.balanceOf(recipient) == 40 * 1e10, "scaled deposit release");
        require(escrow.outstandingSats() == 40, "satoshi liability");
    }

    function testEighteenDecimalTokenScalesNativeWithdrawal() external {
        (MockBTC token, BTCBridgeEscrow escrow) = _newEighteenDecimalEscrow();
        _releaseFortySatoshis(escrow, address(0xBEEF));
        address requester = address(0xCAFE);
        token.mint(requester, 20 * 1e10);
        bytes32 destination = keccak256("native-output-script-18-decimals");
        vm.prank(requester);
        token.approve(address(escrow), 20 * 1e10);
        vm.prank(requester);
        bytes32 requestId = escrow.requestNativeWithdrawal(destination, 20);
        require(token.balanceOf(address(escrow)) == 80 * 1e10, "scaled withdrawal lock");
        require(escrow.pendingWithdrawalSats() == 20, "pending satoshis");
        bytes32 payoutTxid = keccak256("native-payout-18-decimals");
        bytes[] memory payoutSignatures = new bytes[](1);
        payoutSignatures[0] = _sign(
            VALIDATOR_KEY,
            _payoutDigest(address(escrow), requestId, payoutTxid, destination, 20)
        );
        escrow.confirmNativePayout(requestId, payoutTxid, 20, payoutSignatures);
        require(escrow.outstandingSats() == 20, "scaled payout liability");
        require(escrow.pendingWithdrawalSats() == 0, "pending cleared");
    }

    function _newEighteenDecimalEscrow() internal returns (MockBTC token, BTCBridgeEscrow escrow) {
        token = new MockBTC(18);
        address[] memory validators_ = new address[](1);
        validators_[0] = vm.addr(VALIDATOR_KEY);
        escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        token.mint(address(escrow), 100 * 1e10);
        bytes32 reserveHash = keccak256("native-block-18-decimals");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = _sign(
            VALIDATOR_KEY,
            _reserveDigest(address(escrow), block.chainid, reserveHash, 10, 100, 100, observedAt, 1)
        );
        escrow.attestReserve(reserveHash, 10, 100, 100, observedAt, 1, signatures);
    }

    function _releaseFortySatoshis(BTCBridgeEscrow escrow, address recipient) internal {
        bytes32 txid = keccak256(abi.encodePacked("native-deposit-18-decimals", recipient));
        bytes32 blockHash = keccak256("native-deposit-block-18-decimals");
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes[] memory signatures = new bytes[](1);
        signatures[0] = _sign(
            VALIDATOR_KEY,
            _depositDigest(address(escrow), txid, blockHash, recipient, expiry)
        );
        escrow.releaseAgainstNativeDeposit(txid, 0, blockHash, 10, 40, recipient, expiry, signatures);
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

    function _depositDigest(address verifyingContract, bytes32 txid, bytes32 blockHash, address recipient, uint64 expiry) internal view returns (bytes32) {
        bytes32 typehash = keccak256("BTCDeposit(bytes32 sourceChainId,bytes32 txid,uint32 vout,bytes32 blockHash,uint64 height,uint256 satoshis,address recipient,uint64 expiry)");
        bytes32 structHash = keccak256(abi.encode(typehash, NATIVE_CHAIN, txid, uint32(0), blockHash, uint64(10), uint256(40), recipient, expiry));
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(verifyingContract, block.chainid), structHash));
    }


    function testNativeWithdrawalConfirmsExactDestination() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](1);
        validators_[0] = validator;
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        token.mint(address(escrow), 100);
        bytes32 reserveHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory reserveSignatures = new bytes[](1);
        reserveSignatures[0] = _sign(VALIDATOR_KEY, _reserveDigest(address(escrow), block.chainid, reserveHash, 10, 100, 100, observedAt, 1));
        escrow.attestReserve(reserveHash, 10, 100, 100, observedAt, 1, reserveSignatures);

        address recipient = address(0xBEEF);
        bytes32 depositTxid = keccak256("native-deposit-for-withdrawal");
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes[] memory depositSignatures = new bytes[](1);
        depositSignatures[0] = _sign(VALIDATOR_KEY, _depositDigest(address(escrow), depositTxid, keccak256("deposit-block"), recipient, expiry));
        escrow.releaseAgainstNativeDeposit(depositTxid, 0, keccak256("deposit-block"), 10, 40, recipient, expiry, depositSignatures);

        address requester = address(0xCAFE);
        bytes32 destination = keccak256("bitcoin-output-script-A");
        token.mint(requester, 20);
        vm.prank(requester);
        token.approve(address(escrow), 20);
        vm.prank(requester);
        bytes32 requestId = escrow.requestNativeWithdrawal(destination, 20);
        require(escrow.pendingWithdrawalSats() == 20, "pending");
        require(token.balanceOf(address(escrow)) == 80, "locked tokens");

        bytes32 payoutTxid = keccak256("settled-bitcoin-payout");
        bytes[] memory payoutSignatures = new bytes[](1);
        payoutSignatures[0] = _sign(VALIDATOR_KEY, _payoutDigest(address(escrow), requestId, payoutTxid, destination, 20));
        escrow.confirmNativePayout(requestId, payoutTxid, 20, payoutSignatures);
        require(escrow.pendingWithdrawalSats() == 0, "pending not cleared");
        require(escrow.outstandingSats() == 20, "liability not reduced");
        require(escrow.withdrawalSatoshis(requestId) == 0, "request not closed");
        require(escrow.processedPayoutTxids(payoutTxid), "payout not marked");
    }

    function testNativeWithdrawalRejectsAttestationForDifferentDestination() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](1);
        validators_[0] = validator;
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        token.mint(address(escrow), 100);
        bytes32 reserveHash = keccak256("native-block-10");
        uint64 observedAt = uint64(block.timestamp);
        bytes[] memory reserveSignatures = new bytes[](1);
        reserveSignatures[0] = _sign(VALIDATOR_KEY, _reserveDigest(address(escrow), block.chainid, reserveHash, 10, 100, 100, observedAt, 1));
        escrow.attestReserve(reserveHash, 10, 100, 100, observedAt, 1, reserveSignatures);

        address recipient = address(0xBEEF);
        bytes32 depositTxid = keccak256("native-deposit-for-wrong-destination-test");
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes[] memory depositSignatures = new bytes[](1);
        depositSignatures[0] = _sign(VALIDATOR_KEY, _depositDigest(address(escrow), depositTxid, keccak256("deposit-block"), recipient, expiry));
        escrow.releaseAgainstNativeDeposit(depositTxid, 0, keccak256("deposit-block"), 10, 40, recipient, expiry, depositSignatures);

        address requester = address(0xCAFE);
        bytes32 destination = keccak256("bitcoin-output-script-A");
        token.mint(requester, 20);
        vm.prank(requester);
        token.approve(address(escrow), 20);
        vm.prank(requester);
        bytes32 requestId = escrow.requestNativeWithdrawal(destination, 20);

        bytes32 payoutTxid = keccak256("wrong-destination-payout");
        bytes[] memory payoutSignatures = new bytes[](1);
        payoutSignatures[0] = _sign(VALIDATOR_KEY, _payoutDigest(address(escrow), requestId, payoutTxid, keccak256("bitcoin-output-script-B"), 20));
        vm.expectRevert();
        escrow.confirmNativePayout(requestId, payoutTxid, 20, payoutSignatures);
        require(escrow.pendingWithdrawalSats() == 20, "pending changed");
        require(escrow.withdrawalSatoshis(requestId) == 20, "request changed");
    }

    function testExpiredWithdrawalCancellationRefundsOnceAndBlocksPayout() external {
        MockBTC token = new MockBTC(8);
        address validator = vm.addr(VALIDATOR_KEY);
        address[] memory validators_ = new address[](1);
        validators_[0] = validator;
        BTCBridgeEscrow escrow = new BTCBridgeEscrow(address(token), NATIVE_CHAIN, validators_, 1);
        token.mint(address(escrow), 100);
        {
            bytes32 reserveHash = keccak256("native-block-cancel");
            uint64 observedAt = uint64(block.timestamp);
            bytes[] memory reserveSignatures = new bytes[](1);
            reserveSignatures[0] = _sign(
                VALIDATOR_KEY,
                _reserveDigest(address(escrow), block.chainid, reserveHash, 10, 100, 100, observedAt, 1)
            );
            escrow.attestReserve(reserveHash, 10, 100, 100, observedAt, 1, reserveSignatures);
        }

        // Establish an outstanding bridge liability before testing withdrawal cancellation.
        {
            address depositRecipient = address(0xBEEF);
            bytes32 depositTxid = keccak256("native-deposit-for-cancel-test");
            uint64 depositExpiry = uint64(block.timestamp + 1 hours);
            bytes[] memory depositSignatures = new bytes[](1);
            depositSignatures[0] = _sign(
                VALIDATOR_KEY,
                _depositDigest(address(escrow), depositTxid, keccak256("deposit-block"), depositRecipient, depositExpiry)
            );
            escrow.releaseAgainstNativeDeposit(
                depositTxid, 0, keccak256("deposit-block"), 10, 40,
                depositRecipient, depositExpiry, depositSignatures
            );
        }

        address requester = address(0xCAFE);
        token.mint(requester, 25);
        vm.prank(requester);
        token.approve(address(escrow), 25);
        vm.prank(requester);
        bytes32 destination = keccak256("bitcoin-output-script-cancel");
        bytes32 requestId = escrow.requestNativeWithdrawal(destination, 25);
        uint64 expiry = escrow.withdrawalExpiry(requestId);
        vm.warp(uint256(expiry) + 1);
        uint64 cancellationObservedAt = uint64(block.timestamp);
        bytes32 digest = _cancelDigest(
            address(escrow), requestId, requester, destination, 25, expiry, cancellationObservedAt
        );
        bytes[] memory cancellationSignatures = new bytes[](1);
        cancellationSignatures[0] = _sign(VALIDATOR_KEY, digest);
        escrow.cancelExpiredNativeWithdrawal(requestId, cancellationObservedAt, cancellationSignatures);
        require(escrow.withdrawalStatus(requestId) == BTCBridgeEscrow.WithdrawalStatus.Cancelled, "not cancelled");
        require(token.balanceOf(requester) == 25, "refund missing");
        require(escrow.pendingWithdrawalSats() == 0, "pending not cleared");
        vm.expectRevert();
        escrow.cancelExpiredNativeWithdrawal(requestId, cancellationObservedAt, cancellationSignatures);
        vm.expectRevert();
        escrow.confirmNativePayout(requestId, keccak256("late-payout"), 25, cancellationSignatures);
    }

    function _cancelDigest(
        address verifyingContract,
        bytes32 requestId,
        address requester,
        bytes32 recipientScriptHash,
        uint256 satoshis,
        uint64 expiresAt,
        uint64 observedAt
    ) internal view returns (bytes32) {
        bytes32 typehash = keccak256("CancelNativeWithdrawal(bytes32 requestId,address requester,bytes32 recipientScriptHash,uint256 satoshis,uint64 expiresAt,uint64 observedAt)");
        bytes32 structHash = keccak256(abi.encode(
            typehash, requestId, requester, recipientScriptHash, satoshis, expiresAt, observedAt
        ));
        return keccak256(abi.encodePacked(
            "\x19\x01", _domainSeparator(verifyingContract, block.chainid), structHash
        ));
    }

    function _payoutDigest(address verifyingContract, bytes32 requestId, bytes32 bitcoinTxid, bytes32 recipientScriptHash, uint256 satoshis) internal view returns (bytes32) {
        bytes32 typehash = keccak256("NativePayout(bytes32 requestId,bytes32 bitcoinTxid,bytes32 recipientScriptHash,uint256 satoshis)");
        bytes32 structHash = keccak256(abi.encode(typehash, requestId, bitcoinTxid, recipientScriptHash, satoshis));
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator(verifyingContract, block.chainid), structHash));
    }

}
