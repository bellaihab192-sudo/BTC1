package com.bitcoinmainnet.app

import org.junit.Assert.assertEquals
import org.junit.Test
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

class NativeBitcoinAddressTest {
    @Test
    fun matchesBip84PublishedMainnetVector() {
        // The published BIP84 vector uses the sample mnemonic with an EMPTY
        // optional BIP39 passphrase. "TREZOR" would derive a different wallet.
        val mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
        val spec = PBEKeySpec(mnemonic.toCharArray(), "mnemonic".toByteArray(Charsets.UTF_8), 2048, 512)
        val seed = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA512").generateSecret(spec).encoded
        try {
            assertEquals(
                "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
                NativeBitcoinAddress.mainnetP2wpkhAddress(seed)
            )
        } finally {
            seed.fill(0)
            spec.clearPassword()
        }
    }

    @Test
    fun rejectsInvalidSeedLength() {
        val error = runCatching { NativeBitcoinAddress.mainnetP2wpkhAddress(ByteArray(15)) }.exceptionOrNull()
        assertEquals(IllegalArgumentException::class.java, error?.javaClass)
    }
}
