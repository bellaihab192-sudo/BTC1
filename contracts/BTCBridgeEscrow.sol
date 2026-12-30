// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice BNB-side escrow for a BEP-20 BTC representation backed by BTC-native
/// reserve attestations. Validators must independently verify Bitcoin finality,
/// UTXO inclusion/unspent status and payout settlement; this contract does not
/// verify Bitcoin headers or SPV proofs on-chain.
interface IERC20BTC {
    function decimals() external view returns (uint8);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

contract BTCBridgeEscrow {
    error Unauthorized();
    error InvalidInput();
    error InvalidSignatures();
    error Paused();
    error StaleReserve();
    error InsufficientEscrowInventory();
    error AlreadyProcessed();
    error TransferFailed();
    error ReserveLimitExceeded();

    event ReserveAttested(bytes32 indexed blockHash, uint64 height, uint256 totalSats, uint64 observedAt, uint64 nonce);
    event BTCDepositReleased(bytes32 indexed outpoint, address indexed recipient, uint256 satoshis, uint64 sourceHeight);
    event NativeWithdrawalRequested(bytes32 indexed requestId, address indexed requester, bytes32 indexed recipientScriptHash, uint256 satoshis);
    event NativeWithdrawalConfirmed(bytes32 indexed requestId, bytes32 indexed bitcoinTxid, uint256 satoshis);
    event NativeWithdrawalCancelled(bytes32 indexed requestId, address indexed requester, uint256 satoshis);
    event ValidatorSetUpdated(uint8 threshold, uint256 validatorCount);
    event PausedStateChanged(bool paused);

    uint256 private constant MAX_RESERVE_AGE = 1 hours;
    /// @notice Hard cap for all bridge liabilities: 2,000,000 BTC, denominated in satoshis.
    uint256 public constant MAX_BRIDGE_ALLOCATION_SATS = 200_000_000_000_000;
    bytes32 private constant RESERVE_TYPEHASH = keccak256(
        "Reserve(bytes32 sourceChainId,bytes32 blockHash,uint64 height,uint256 totalSats,uint256 spendableSats,uint64 observedAt,uint64 nonce)"
    );
    bytes32 private constant DEPOSIT_TYPEHASH = keccak256(
        "BTCDeposit(bytes32 sourceChainId,bytes32 txid,uint32 vout,bytes32 blockHash,uint64 height,uint256 satoshis,address recipient,uint64 expiry)"
    );
    bytes32 private constant PAYOUT_TYPEHASH = keccak256(
        "NativePayout(bytes32 requestId,bytes32 bitcoinTxid,bytes32 recipientScriptHash,uint256 satoshis)"
    );
    bytes32 private constant CANCEL_TYPEHASH = keccak256(
        "CancelNativeWithdrawal(bytes32 requestId,address requester,bytes32 recipientScriptHash,uint256 satoshis,uint64 expiresAt,uint64 observedAt)"
    );
    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );

    enum WithdrawalStatus { None, Pending, Confirmed, Cancelled }

    IERC20BTC public immutable btcToken;
    uint8 public immutable tokenDecimals;
    uint256 public immutable tokenUnitsPerSatoshi;
    bytes32 public immutable sourceChainId;
    address public owner;
    bool public paused;
    uint8 public threshold;
    mapping(address => bool) public validators;

    bytes32 public reserveBlockHash;
    uint64 public reserveHeight;
    uint256 public verifiedReserveSats;
    uint256 public verifiedSpendableSats;
    uint64 public reserveObservedAt;
    uint64 public reserveNonce;
    uint256 public outstandingSats;
    uint256 public pendingWithdrawalSats;
    uint256 public nextWithdrawalNonce;

    mapping(bytes32 => bool) public processedOutpoints;
    mapping(bytes32 => bool) public processedWithdrawalRequests;
    mapping(bytes32 => uint256) public withdrawalSatoshis;
    mapping(bytes32 => address) public withdrawalRequester;
    mapping(bytes32 => uint64) public withdrawalExpiry;
    mapping(bytes32 => WithdrawalStatus) public withdrawalStatus;
    mapping(bytes32 => bytes32) public withdrawalRecipientScriptHash;
    mapping(bytes32 => bool) public processedPayoutTxids;
    address[] private validatorList;

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert Paused();
        _;
    }

    constructor(address token, bytes32 nativeChainId, address[] memory initialValidators, uint8 requiredSignatures) {
        if (token == address(0) || nativeChainId == bytes32(0) || initialValidators.length == 0 ||
            requiredSignatures == 0 || requiredSignatures > initialValidators.length) revert InvalidInput();
        uint8 decimals_ = IERC20BTC(token).decimals();
        // The bridge accounts in satoshis (8 decimals) while BEP-20 balances
        // may use 8–18 decimals. Reject lower precision to avoid rounding.
        if (decimals_ < 8 || decimals_ > 18) revert InvalidInput();
        btcToken = IERC20BTC(token);
        tokenDecimals = decimals_;
        tokenUnitsPerSatoshi = 10 ** (decimals_ - 8);
        sourceChainId = nativeChainId;
        owner = msg.sender;
        _setValidators(initialValidators, requiredSignatures);
    }

    function setValidatorSet(address[] calldata nextValidators, uint8 requiredSignatures) external onlyOwner {
        _setValidators(nextValidators, requiredSignatures);
    }

    function setPaused(bool value) external onlyOwner {
        paused = value;
        emit PausedStateChanged(value);
    }

    function transferOwnership(address nextOwner) external onlyOwner {
        if (nextOwner == address(0)) revert InvalidInput();
        owner = nextOwner;
    }

    function attestReserve(
        bytes32 blockHash,
        uint64 height,
        uint256 totalSats,
        uint256 spendableSats,
        uint64 observedAt,
        uint64 nonce,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (blockHash == bytes32(0) || height == 0 || spendableSats > totalSats ||
            observedAt > block.timestamp || block.timestamp - observedAt > MAX_RESERVE_AGE ||
            nonce <= reserveNonce || height < reserveHeight || spendableSats < outstandingSats) revert InvalidInput();
        bytes32 structHash = keccak256(abi.encode(
            RESERVE_TYPEHASH, sourceChainId, blockHash, height, totalSats, spendableSats, observedAt, nonce
        ));
        _verifyQuorum(_digest(structHash), signatures);
        reserveBlockHash = blockHash;
        reserveHeight = height;
        verifiedReserveSats = totalSats;
        verifiedSpendableSats = spendableSats;
        reserveObservedAt = observedAt;
        reserveNonce = nonce;
        emit ReserveAttested(blockHash, height, totalSats, observedAt, nonce);
    }

    /// @notice Releases pre-funded BEP-20 BTC after a quorum attests a finalized
    /// native-chain deposit and a fresh reserve snapshot.
    function releaseAgainstNativeDeposit(
        bytes32 txid,
        uint32 vout,
        bytes32 blockHash,
        uint64 height,
        uint256 satoshis,
        address recipient,
        uint64 expiry,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (txid == bytes32(0) || blockHash == bytes32(0) || height == 0 ||
            satoshis == 0 || recipient == address(0) || expiry < block.timestamp) revert InvalidInput();
        _requireFreshReserve();
        bytes32 outpoint = keccak256(abi.encodePacked(txid, vout));
        if (processedOutpoints[outpoint]) revert AlreadyProcessed();
        // The reserve snapshot may report a larger network reserve, but this bridge
        // instance must never release more than the explicitly allocated 2,000,000 BTC.
        if (height > reserveHeight || satoshis > MAX_BRIDGE_ALLOCATION_SATS - outstandingSats ||
            outstandingSats + satoshis > verifiedSpendableSats) revert ReserveLimitExceeded();

        bytes32 structHash = keccak256(abi.encode(
            DEPOSIT_TYPEHASH, sourceChainId, txid, vout, blockHash, height, satoshis, recipient, expiry
        ));
        _verifyQuorum(_digest(structHash), signatures);
        uint256 tokenUnits = _toTokenUnits(satoshis);
        if (btcToken.balanceOf(address(this)) < tokenUnits) revert InsufficientEscrowInventory();

        processedOutpoints[outpoint] = true;
        outstandingSats += satoshis;
        _safeTransfer(recipient, tokenUnits);
        emit BTCDepositReleased(outpoint, recipient, satoshis, height);
    }

    /// @notice Locks BEP-20 BTC while the native chain pays BTC to the exact
    /// Bitcoin output script committed by recipientScriptHash.
    function requestNativeWithdrawal(bytes32 recipientScriptHash, uint256 satoshis)
        external whenNotPaused returns (bytes32 requestId)
    {
        if (recipientScriptHash == bytes32(0) || satoshis == 0 ||
            satoshis > outstandingSats - pendingWithdrawalSats) revert InvalidInput();

        uint256 nonce = nextWithdrawalNonce++;
        requestId = keccak256(abi.encode(
            address(this), block.chainid, msg.sender, recipientScriptHash, satoshis, nonce
        ));
        if (processedWithdrawalRequests[requestId]) revert AlreadyProcessed();

        processedWithdrawalRequests[requestId] = true;
        withdrawalSatoshis[requestId] = satoshis;
        withdrawalRequester[requestId] = msg.sender;
        withdrawalExpiry[requestId] = uint64(block.timestamp + 7 days);
        withdrawalStatus[requestId] = WithdrawalStatus.Pending;
        withdrawalRecipientScriptHash[requestId] = recipientScriptHash;
        pendingWithdrawalSats += satoshis;
        _safeTransferFrom(msg.sender, address(this), _toTokenUnits(satoshis));
        emit NativeWithdrawalRequested(requestId, msg.sender, recipientScriptHash, satoshis);
    }

    /// @notice Closes the liability only after validators attest a finalized
    /// native Bitcoin payout to the exact script committed in the request.
    function confirmNativePayout(
        bytes32 requestId,
        bytes32 bitcoinTxid,
        uint256 satoshis,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (!processedWithdrawalRequests[requestId] || withdrawalStatus[requestId] != WithdrawalStatus.Pending ||
            bitcoinTxid == bytes32(0) || satoshis == 0 || withdrawalSatoshis[requestId] != satoshis) revert InvalidInput();
        if (processedPayoutTxids[bitcoinTxid]) revert AlreadyProcessed();

        bytes32 recipientScriptHash = withdrawalRecipientScriptHash[requestId];
        if (recipientScriptHash == bytes32(0)) revert InvalidInput();
        bytes32 structHash = keccak256(abi.encode(
            PAYOUT_TYPEHASH, requestId, bitcoinTxid, recipientScriptHash, satoshis
        ));
        _verifyQuorum(_digest(structHash), signatures);

        if (satoshis > outstandingSats || satoshis > pendingWithdrawalSats) revert ReserveLimitExceeded();
        processedPayoutTxids[bitcoinTxid] = true;
        withdrawalSatoshis[requestId] = 0;
        withdrawalStatus[requestId] = WithdrawalStatus.Confirmed;
        pendingWithdrawalSats -= satoshis;
        outstandingSats -= satoshis;
        emit NativeWithdrawalConfirmed(requestId, bitcoinTxid, satoshis);
    }

    /// @notice Refunds a pending withdrawal only after expiry and a fresh validator
    /// quorum attestation that no native payout was broadcast or settled. Validators
    /// must check mempool and chain history; the EVM cannot prove absence of a payout.
    function cancelExpiredNativeWithdrawal(bytes32 requestId, uint64 observedAt, bytes[] calldata signatures)
        external whenNotPaused
    {
        if (withdrawalStatus[requestId] != WithdrawalStatus.Pending) revert InvalidInput();
        uint64 expiry = withdrawalExpiry[requestId];
        uint256 satoshis = withdrawalSatoshis[requestId];
        address requester = withdrawalRequester[requestId];
        bytes32 recipientScriptHash = withdrawalRecipientScriptHash[requestId];
        if (satoshis == 0 || requester == address(0) || recipientScriptHash == bytes32(0) ||
            block.timestamp <= expiry || observedAt < expiry || observedAt > block.timestamp ||
            block.timestamp - observedAt > MAX_RESERVE_AGE) revert InvalidInput();
        bytes32 structHash = keccak256(abi.encode(
            CANCEL_TYPEHASH, requestId, requester, recipientScriptHash, satoshis, expiry, observedAt
        ));
        _verifyQuorum(_digest(structHash), signatures);
        withdrawalStatus[requestId] = WithdrawalStatus.Cancelled;
        withdrawalSatoshis[requestId] = 0;
        pendingWithdrawalSats -= satoshis;
        _safeTransfer(requester, _toTokenUnits(satoshis));
        emit NativeWithdrawalCancelled(requestId, requester, satoshis);
    }

    function _toTokenUnits(uint256 satoshis) internal view returns (uint256) {
        if (satoshis > type(uint256).max / tokenUnitsPerSatoshi) revert InvalidInput();
        return satoshis * tokenUnitsPerSatoshi;
    }

    function _requireFreshReserve() internal view {
        if (reserveBlockHash == bytes32(0) || reserveObservedAt == 0 ||
            block.timestamp - reserveObservedAt > MAX_RESERVE_AGE) revert StaleReserve();
    }

    function _setValidators(address[] memory nextValidators, uint8 requiredSignatures) internal {
        if (nextValidators.length == 0 || requiredSignatures == 0 ||
            requiredSignatures > nextValidators.length || nextValidators.length > 32) revert InvalidInput();
        for (uint256 i = 0; i < validatorList.length; i++) validators[validatorList[i]] = false;
        delete validatorList;
        for (uint256 i = 0; i < nextValidators.length; i++) {
            address signer = nextValidators[i];
            if (signer == address(0) || validators[signer]) revert InvalidInput();
            validators[signer] = true;
            validatorList.push(signer);
        }
        threshold = requiredSignatures;
        emit ValidatorSetUpdated(requiredSignatures, nextValidators.length);
    }

    function _verifyQuorum(bytes32 digest, bytes[] calldata signatures) internal view {
        if (signatures.length < threshold || signatures.length > validatorList.length) revert InvalidSignatures();
        address previous;
        uint256 valid;
        for (uint256 i = 0; i < signatures.length; i++) {
            address signer = _recover(digest, signatures[i]);
            if (signer <= previous || !validators[signer]) revert InvalidSignatures();
            previous = signer;
            valid++;
        }
        if (valid < threshold) revert InvalidSignatures();
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(
            DOMAIN_TYPEHASH, keccak256("BTC Native Bridge Escrow"), keccak256("1"),
            block.chainid, address(this)
        ));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address signer) {
        if (signature.length != 65) revert InvalidSignatures();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0) revert InvalidSignatures();
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidSignatures();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignatures();
    }

    function _safeTransfer(address to, uint256 amount) internal {
        (bool ok, bytes memory data) = address(btcToken).call(
            abi.encodeWithSelector(IERC20BTC.transfer.selector, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = address(btcToken).call(
            abi.encodeWithSelector(IERC20BTC.transferFrom.selector, from, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
