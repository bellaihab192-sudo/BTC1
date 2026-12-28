package com.bitcoinmainnet.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeV31TransactionSignerTest {
    @Test
    fun signsExactV31InputPayloadNatively() {
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val tx = V31TransactionCodec.Transaction(
            inputs = listOf(
                V31TransactionCodec.Input(
                    V31TransactionCodec.Outpoint("1".repeat(64), 2)
                )
            ),
            outputs = listOf(
                V31TransactionCodec.Output(
                    123456789,
                    "btc21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"
                )
            )
        )

        val signed = NativeV31TransactionSigner.signAllInputs(seed, tx)
        assertEquals(
            "991912fafb0b549aa7b058216e405d77c4fde577749a84b954eb8e69d19a7ff1" +
                "225641993d17f43a46d474b1d3b7486313bb7c8c4901636d01534311911ed40d",
            signed.transaction.inputs.single().signature
        )
        assertEquals(signed.transactionId, signed.transaction.id)
        assertTrue(
            NativeEd25519Signer.verify(
                NativeEd25519Signer.publicKey(seed),
                V31TransactionCodec.signingBytes(tx, 0, signed.publicKeyHex),
                hex(signed.transaction.inputs.single().signature)
            )
        )
    }

    private fun hex(value: String): ByteArray =
        ByteArray(value.length / 2) { index ->
            value.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }
}
