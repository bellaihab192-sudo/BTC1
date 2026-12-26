package com.bitcoinmainnet.app

import org.junit.Assert.assertEquals
import org.junit.Test

class V31TransactionCodecTest {
    @Test
    fun matchesV31GoSigningBytesAndTransactionIdFixture() {
        val publicKey = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        val tx = V31TransactionCodec.Transaction(
            inputs = listOf(
                V31TransactionCodec.Input(
                    previous = V31TransactionCodec.Outpoint("1".repeat(64), 2),
                    publicKey = "must-be-replaced",
                    signature = "must-be-cleared"
                )
            ),
            outputs = listOf(
                V31TransactionCodec.Output(
                    value = 123456789,
                    address = "btc21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"
                )
            ),
            id = "must-be-cleared"
        )
        val expected = """{"tx":{"inputs":[{"previous":{"txid":"${"1".repeat(64)}","index":2},"public_key":"$publicKey","signature":""}],"outputs":[{"value":123456789,"address":"btc21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"}],"id":""},"input":0}"""

        assertEquals(expected, String(V31TransactionCodec.signingBytes(tx, 0, publicKey), Charsets.UTF_8))
        assertEquals(
            "8d66be5e8affecb12edcec9c56869bea942d71755bb5148d4c2471e95d2d08c5",
            V31TransactionCodec.transactionId(tx.copy(
                inputs = listOf(V31TransactionCodec.Input(
                    V31TransactionCodec.Outpoint("1".repeat(64), 2), publicKey, ""
                ))
            ))
        )
    }

    @Test
    fun clearsNonSelectedInputPublicKeysAndOmitsZeroValueMetadata() {
        val tx = V31TransactionCodec.Transaction(
            inputs = listOf(
                V31TransactionCodec.Input(V31TransactionCodec.Outpoint("a", 0), "selected", "sig1"),
                V31TransactionCodec.Input(V31TransactionCodec.Outpoint("b", 1), "other", "sig2")
            ),
            outputs = listOf(V31TransactionCodec.Output(10, "btc" + "0".repeat(64)))
        )
        val bytes = String(V31TransactionCodec.signingBytes(tx, 0, "pub"), Charsets.UTF_8)
        assertEquals(
            """{"tx":{"inputs":[{"previous":{"txid":"a","index":0},"public_key":"pub","signature":""},{"previous":{"txid":"b","index":1},"public_key":"","signature":""}],"outputs":[{"value":10,"address":"btc${"0".repeat(64)}"}],"id":""},"input":0}""",
            bytes
        )
    }
}
