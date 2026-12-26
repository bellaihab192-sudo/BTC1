package com.bitcoinmainnet.app

import org.json.JSONObject

/**
 * Validates transaction inputs against the native Mainnet wallet-balance response.
 * The response must be fetched by native code over the pinned HTTPS origin;
 * callers must not pass a response supplied by JavaScript.
 */
object MainnetUtxoVerifier {
    const val NETWORK_ID = "btc-mainnet-v10"
    const val NATIVE_ASSET_ID = "btc:native"
    const val COINBASE_MATURITY = 100L
    const val MAX_SUPPLY_BASE_UNITS = 2_100_000_000_000_000L

    data class VerifiedReview(
        val inputTotal: Long,
        val outputTotal: Long,
        val fee: Long,
        val height: Long,
        val inputCount: Int
    )

    fun verify(
        transaction: V31TransactionCodec.Transaction,
        balance: JSONObject,
        expectedAddress: String
    ): VerifiedReview {
        require(balance.optString("network_id") == NETWORK_ID) {
            "Node network identity does not match Bitcoin Mainnet V31"
        }
        require(balance.optString("address") == expectedAddress) {
            "Node balance response belongs to a different wallet address"
        }
        require(balance.optString("status") == "confirmed_plus_local_mempool_reservations") {
            "Node did not return the expected live wallet state"
        }
        val height = balance.getLong("height")
        require(height >= 0) { "Node height is invalid" }
        val maturity = balance.getLong("coinbase_maturity")
        require(maturity == COINBASE_MATURITY) { "Unexpected Mainnet coinbase maturity" }

        val utxos = balance.getJSONArray("spendable_utxos")
        val available = HashMap<String, JSONObject>(utxos.length())
        for (index in 0 until utxos.length()) {
            val utxo = utxos.getJSONObject(index)
            val outpoint = utxo.getJSONObject("outpoint")
            val txid = outpoint.getString("txid").lowercase()
            val outputIndex = outpoint.getLong("index")
            require(txid.matches(Regex("[0-9a-f]{64}")) && outputIndex in 0..0xffffffffL) {
                "Node returned a malformed UTXO outpoint"
            }
            val key = "$txid:$outputIndex"
            require(available.put(key, utxo) == null) { "Node returned a duplicate UTXO" }
        }

        val seen = HashSet<String>()
        var inputTotal = 0L
        for (input in transaction.inputs) {
            require(input.publicKey.isEmpty() && input.signature.isEmpty()) {
                "Only unsigned transaction inputs can be reviewed"
            }
            val key = "${input.previous.txid.lowercase()}:${input.previous.index}"
            require(seen.add(key)) { "Transaction contains duplicate inputs" }
            val utxo = available[key] ?: error("An input is spent, reserved, locked, immature, or absent from the live node UTXO set")
            val output = utxo.getJSONObject("output")
            require(output.optString("address") == expectedAddress) {
                "An input UTXO is not owned by this device wallet"
            }
            val assetId = output.optString("asset_id", "")
            require(assetId.isEmpty() || assetId == NATIVE_ASSET_ID) {
                "An input is not the native BTC asset"
            }
            require(output.optString("liquidity_pool_id").isEmpty() &&
                output.optString("amm_reserve_pool_id").isEmpty() &&
                output.optString("lp_token_pool_id").isEmpty()
            ) { "Liquidity and AMM reserve UTXOs cannot be spent as ordinary BTC" }
            val value = output.getLong("value")
            require(value > 0) { "Node returned a non-positive UTXO value" }
            if (utxo.optBoolean("coinbase")) {
                val utxoHeight = utxo.getLong("height")
                val nextHeight = Math.addExact(height, 1L)
                require(nextHeight >= utxoHeight && nextHeight - utxoHeight >= maturity) {
                    "A coinbase input has not reached the 100-block maturity requirement"
                }
            }
            inputTotal = Math.addExact(inputTotal, value)
            require(inputTotal <= MAX_SUPPLY_BASE_UNITS) { "Input total exceeds the Mainnet supply cap" }
        }

        var outputTotal = 0L
        for (output in transaction.outputs) {
            require(output.value > 0) { "Transaction output must be positive" }
            require(output.address.matches(Regex("btc[0-9a-f]{64}"))) {
                "Transaction contains an invalid native BTC destination"
            }
            require(output.assetId.isEmpty() || output.assetId == NATIVE_ASSET_ID) {
                "Only native BTC outputs are supported by this signing flow"
            }
            require(output.liquidityPoolId.isEmpty() &&
                output.ammReservePoolId.isEmpty() &&
                output.lpTokenPoolId.isEmpty()
            ) { "AMM and liquidity outputs are not supported by this signing flow" }
            outputTotal = Math.addExact(outputTotal, output.value)
            require(outputTotal <= MAX_SUPPLY_BASE_UNITS) { "Output total exceeds the Mainnet supply cap" }
        }
        val fee = Math.subtractExact(inputTotal, outputTotal)
        require(fee > 0) { "Transaction fee must be positive" }
        return VerifiedReview(inputTotal, outputTotal, fee, height, transaction.inputs.size)
    }
}
