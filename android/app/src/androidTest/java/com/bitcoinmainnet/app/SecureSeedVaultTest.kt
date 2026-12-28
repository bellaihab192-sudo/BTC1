package com.bitcoinmainnet.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class SecureSeedVaultTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val vault = SecureSeedVault(context)
    private val vaultFile = File(context.noBackupFilesDir, "wallet-seed-v1.bin")

    @After
    fun cleanUp() {
        vault.deleteSeed()
    }

    @Test
    fun encryptsAndRestoresSeedFromKeystore() {
        val seed = ByteArray(32) { it.toByte() }

        vault.saveSeed(seed)

        assertTrue(vault.containsSeed())
        val encryptedAtRest = vaultFile.readBytes()
        assertTrue(
            "Seed bytes must not be stored as plaintext",
            !encryptedAtRest.toList().windowed(seed.size).any { window ->
                window.indices.all { index -> window[index] == seed[index] }
            }
        )
        val restored = vault.loadSeed()
        try {
            assertArrayEquals(seed, restored)
        } finally {
            restored.fill(0)
        }
    }

    @Test
    fun refusesToOverwriteAnExistingWallet() {
        vault.saveSeed(ByteArray(32) { 7 })

        val error = runCatching { vault.saveSeed(ByteArray(32) { 9 }) }.exceptionOrNull()

        assertTrue("Expected overwrite to be rejected", error is IllegalStateException)
        val restored = vault.loadSeed()
        try {
            assertArrayEquals(ByteArray(32) { 7 }, restored)
        } finally {
            restored.fill(0)
        }
    }

    @Test
    fun rejectsEmptySeedMaterial() {
        val error = runCatching { vault.saveSeed(byteArrayOf()) }.exceptionOrNull()
        assertTrue("Empty seed material must be rejected", error is IllegalArgumentException)
        assertTrue(!vault.containsSeed())
    }

    @Test
    fun rejectsOversizedSeedMaterial() {
        val error = runCatching { vault.saveSeed(ByteArray(4097)) }.exceptionOrNull()
        assertTrue("Oversized seed material must be rejected", error is IllegalArgumentException)
        assertTrue(!vault.containsSeed())
    }

    @Test
    fun rejectsModifiedCiphertext() {
        vault.saveSeed(ByteArray(32) { 3 })
        val payload = vaultFile.readBytes()
        payload[payload.lastIndex] = (payload.last().toInt() xor 0x01).toByte()
        vaultFile.writeBytes(payload)

        val error = runCatching { vault.loadSeed() }.exceptionOrNull()

        assertTrue("Modified ciphertext must fail GCM authentication", error != null)
    }
}
