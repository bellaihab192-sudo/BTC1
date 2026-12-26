package com.bitcoinmainnet.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeEd25519SignerTest {
    @Test
    fun matchesRfc8032Ed25519KnownAnswerVector() {
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val expectedPublicKey = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        val expectedSignature = hex(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
                "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
        )

        val publicKey = NativeEd25519Signer.publicKey(seed)
        val signature = NativeEd25519Signer.sign(seed, byteArrayOf())

        assertArrayEquals(expectedPublicKey, publicKey)
        assertArrayEquals(expectedSignature, signature)
        assertTrue(NativeEd25519Signer.verify(publicKey, byteArrayOf(), signature))
    }

    @Test
    fun signsGoNativeWalletSigningBytesFixture() {
        // Mirrors core.Transaction.signingBytes(input=0): compact JSON field order,
        // with signature and transaction ID blanked for the selected input.
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val message = """{"tx":{"inputs":[{"previous":{"txid":"1111111111111111111111111111111111111111111111111111111111111111","index":2},"public_key":"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a","signature":""}],"outputs":[{"value":123456789,"address":"btc21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"}],"id":""},"input":0}"""
            .toByteArray(Charsets.UTF_8)
        val expectedSignature = hex(
            "991912fafb0b549aa7b058216e405d77c4fde577749a84b954eb8e69d19a7ff1" +
                "225641993d17f43a46d474b1d3b7486313bb7c8c4901636d01534311911ed40d"
        )

        assertArrayEquals(expectedSignature, NativeEd25519Signer.sign(seed, message))
    }

    @Test
    fun rejectsTamperedMessageAndSignature() {
        val seed = ByteArray(32) { it.toByte() }
        val publicKey = NativeEd25519Signer.publicKey(seed)
        val message = "BTC native wallet signing test".toByteArray()
        val signature = NativeEd25519Signer.sign(seed, message)

        assertTrue(NativeEd25519Signer.verify(publicKey, message, signature))
        assertFalse(NativeEd25519Signer.verify(publicKey, message + byteArrayOf(1), signature))
        val modifiedSignature = signature.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }
        assertFalse(NativeEd25519Signer.verify(publicKey, message, modifiedSignature))
    }

    @Test
    fun derivesCurrentNativeAddressFromRawPublicKey() {
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val address = NativeEd25519Signer.address(NativeEd25519Signer.publicKey(seed))

        assertTrue(address.startsWith("btc"))
        assertEquals(67, address.length)
        assertEquals(address, NativeEd25519Signer.address(NativeEd25519Signer.publicKey(seed)))
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsWrongSeedLength() {
        NativeEd25519Signer.publicKey(ByteArray(31))
    }

    private fun hex(value: String): ByteArray {
        require(value.length % 2 == 0)
        return ByteArray(value.length / 2) { index ->
            value.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }
    }
}
