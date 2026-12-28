package com.bitcoinmainnet.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MainnetUtxoVerifierTest {
    private val address = "btc" + "a".repeat(64)
    private val txid = "1".repeat(64)

    private fun balance(
        owner: String = address,
        value: Long = 150_000_000L,
        coinbase: Boolean = false,
        utxoHeight: Long = 1L,
        assetId: String = "",
        reservePoolId: String = ""
    ): JSONObject {
        val output = JSONObject()
            .put("value", value)
            .put("address", owner)
        if (assetId.isNotEmpty()) output.put("asset_id", assetId)
        if (reservePoolId.isNotEmpty()) output.put("liquidity_pool_id", reservePoolId)
        val utxo = JSONObject()
            .put("outpoint", JSONObject().put("txid", txid).put("index", 0))
            .put("output", output)
            .put("coinbase", coinbase)
            .put("height", utxoHeight)
        return JSONObject()
            .put("network_id", MainnetUtxoVerifier.NETWORK_ID)
            .put("address", address)
            .put("height", 150)
            .put("coinbase_maturity", 100)
            .put("status", "confirmed_plus_local_mempool_reservations")
            .put("spendable_utxos", JSONArray().put(utxo))
    }

    private fun transaction(destination: String = "btc" + "b".repeat(64)) =
        V31TransactionCodec.Transaction(
            inputs = listOf(
                V31TransactionCodec.Input(V31TransactionCodec.Outpoint(txid, 0))
            ),
            outputs = listOf(V31TransactionCodec.Output(149_000_000L, destination))
        )

    @Test
    fun verifiesOwnedLiveUtxoAndComputesFeeFromNodeValues() {
        val result = MainnetUtxoVerifier.verify(transaction(), balance(), address)
        assertEquals(150_000_000L, result.inputTotal)
        assertEquals(149_000_000L, result.outputTotal)
        assertEquals(1_000_000L, result.fee)
        assertEquals(150L, result.height)
    }

    @Test
    fun rejectsDifferentNetworkAndWalletOwner() {
        val wrongNetwork = balance().put("network_id", "testnet")
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(transaction(), wrongNetwork, address)
        }
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(transaction(), balance(owner = "btc" + "c".repeat(64)), address)
        }
    }

    @Test
    fun rejectsUnknownOrReservedInputsAndNonNativeAssets() {
        val empty = balance().put("spendable_utxos", JSONArray())
        assertThrows(IllegalStateException::class.java) {
            MainnetUtxoVerifier.verify(transaction(), empty, address)
        }
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(transaction(), balance(assetId = "token:other"), address)
        }
    }

    @Test
    fun rejectsImmatureCoinbaseInput() {
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(
                transaction(),
                balance(coinbase = true, utxoHeight = 60),
                address
            )
        }
    }

    @Test
    fun rejectsDuplicateInputsAndOverspending() {
        val tx = transaction().copy(inputs = listOf(
            V31TransactionCodec.Input(V31TransactionCodec.Outpoint(txid, 0)),
            V31TransactionCodec.Input(V31TransactionCodec.Outpoint(txid, 0))
        ))
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(tx, balance(), address)
        }
        val oversized = transaction().copy(outputs = listOf(
            V31TransactionCodec.Output(151_000_000L, "btc" + "b".repeat(64))
        ))
        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(oversized, balance(), address)
        }
    }
    @Test
    fun acceptsCoinbaseOnlyAtTheExactMaturityBoundaryAndRejectsReserveOutputs() {
        val mature = MainnetUtxoVerifier.verify(
            transaction(),
            balance(coinbase = true, utxoHeight = 51),
            address
        )
        assertEquals(1_000_000L, mature.fee)

        assertThrows(IllegalArgumentException::class.java) {
            MainnetUtxoVerifier.verify(
                transaction(),
                balance(reservePoolId = "official-reserve"),
                address
            )
        }
    }

}
