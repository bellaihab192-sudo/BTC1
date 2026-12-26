package com.bitcoinmainnet.app

import java.security.MessageDigest

/**
 * Byte-for-byte JSON compatibility with V31 core.Transaction.signingBytes and txID.
 * Field order follows the Go struct declaration and omitempty tags in
 * node/internal/core/types.go at V31 merge commit 7f6f2ec67f0169f7e48f64cc4b723fa22375edba.
 */
object V31TransactionCodec {
    data class Outpoint(val txid: String, val index: Long)
    data class Input(val previous: Outpoint, val publicKey: String = "", val signature: String = "")
    data class Output(
        val value: Long,
        val address: String,
        val assetId: String = "",
        val liquidityPoolId: String = "",
        val ammReservePoolId: String = "",
        val lpTokenPoolId: String = ""
    )
    data class Transaction(
        val inputs: List<Input>,
        val outputs: List<Output>,
        val liquidityAction: String = "",
        val ammAction: String = "",
        val ammPoolId: String = "",
        val ammAsset0: String = "",
        val ammAsset1: String = "",
        val ammFeeBps: Long = 0,
        val ammFeeAsset: String = "",
        val liquidityPoolId: String = "",
        val coinbaseHeight: Long = 0,
        val id: String = ""
    )

    /** Exact equivalent of Go core.Transaction.signingBytes(input). */
    fun signingBytes(tx: Transaction, input: Int, selectedPublicKeyHex: String): ByteArray {
        require(input in tx.inputs.indices) { "Input index out of range" }
        val normalizedInputs = tx.inputs.mapIndexed { index, item ->
            item.copy(
                publicKey = if (index == input) selectedPublicKeyHex else "",
                signature = ""
            )
        }
        val normalized = tx.copy(inputs = normalizedInputs, id = "")
        return ("{\"tx\":" + transactionJson(normalized) + ",\"input\":" + input + "}")
            .toByteArray(Charsets.UTF_8)
    }

    /** Exact equivalent of Go txID: blank ID, JSON marshal, then SHA256(SHA256(bytes)). */
    fun transactionId(tx: Transaction): String {
        val bytes = transactionJson(tx.copy(id = "")).toByteArray(Charsets.UTF_8)
        val first = MessageDigest.getInstance("SHA-256").digest(bytes)
        val second = MessageDigest.getInstance("SHA-256").digest(first)
        return second.toHex()
    }

    fun transactionJson(tx: Transaction): String = buildString {
        append("{\"inputs\":[")
        tx.inputs.forEachIndexed { i, item ->
            if (i > 0) append(',')
            append("{\"previous\":{\"txid\":"); quote(item.previous.txid)
            append(",\"index\":").append(item.previous.index)
            append("},\"public_key\":"); quote(item.publicKey)
            append(",\"signature\":"); quote(item.signature)
            append('}')
        }
        append("],\"outputs\":[")
        tx.outputs.forEachIndexed { i, item ->
            if (i > 0) append(',')
            append("{\"value\":").append(item.value)
            append(",\"address\":"); quote(item.address)
            if (item.assetId.isNotEmpty()) { append(",\"asset_id\":"); quote(item.assetId) }
            if (item.liquidityPoolId.isNotEmpty()) { append(",\"liquidity_pool_id\":"); quote(item.liquidityPoolId) }
            if (item.ammReservePoolId.isNotEmpty()) { append(",\"amm_reserve_pool_id\":"); quote(item.ammReservePoolId) }
            if (item.lpTokenPoolId.isNotEmpty()) { append(",\"lp_token_pool_id\":"); quote(item.lpTokenPoolId) }
            append('}')
        }
        append(']')
        if (tx.liquidityAction.isNotEmpty()) { append(",\"liquidity_action\":"); quote(tx.liquidityAction) }
        if (tx.ammAction.isNotEmpty()) { append(",\"amm_action\":"); quote(tx.ammAction) }
        if (tx.ammPoolId.isNotEmpty()) { append(",\"amm_pool_id\":"); quote(tx.ammPoolId) }
        if (tx.ammAsset0.isNotEmpty()) { append(",\"amm_asset0\":"); quote(tx.ammAsset0) }
        if (tx.ammAsset1.isNotEmpty()) { append(",\"amm_asset1\":"); quote(tx.ammAsset1) }
        if (tx.ammFeeBps != 0L) append(",\"amm_fee_bps\":").append(tx.ammFeeBps)
        if (tx.ammFeeAsset.isNotEmpty()) { append(",\"amm_fee_asset\":"); quote(tx.ammFeeAsset) }
        if (tx.liquidityPoolId.isNotEmpty()) { append(",\"liquidity_pool_id\":"); quote(tx.liquidityPoolId) }
        if (tx.coinbaseHeight != 0L) append(",\"coinbase_height\":").append(tx.coinbaseHeight)
        append(",\"id\":"); quote(tx.id)
        append('}')
    }

    private fun StringBuilder.quote(value: String) {
        append('"')
        value.forEach { c ->
            when (c) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\b' -> append("\\b")
                '\u000C' -> append("\\f")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                '<' -> append("\\u003c")
                '>' -> append("\\u003e")
                '&' -> append("\\u0026")
                '\u2028' -> append("\\u2028")
                '\u2029' -> append("\\u2029")
                else -> if (c.code < 0x20) append("\\u%04x".format(c.code)) else append(c)
            }
        }
        append('"')
    }

    private fun ByteArray.toHex(): String =
        joinToString("") { "%02x".format(it) }
}
