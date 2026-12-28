package com.bitcoinmainnet.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypted local seed storage.
 *
 * The AES key is non-exportable and protected by Android Keystore. Seed bytes
 * are encrypted before they are written to app-private, no-backup storage.
 *
 * This class deliberately does not derive addresses, sign transactions, or
 * broadcast transactions. Callers must obtain explicit user confirmation
 * before invoking save/replace or any future signing operation.
 */
class SecureSeedVault(context: Context) {
    private val appContext = context.applicationContext
    private val vaultFile = File(appContext.noBackupFilesDir, VAULT_FILE)
    private val temporaryFile = File(appContext.noBackupFilesDir, "$VAULT_FILE.tmp")

    @Synchronized
    fun containsSeed(): Boolean = vaultFile.isFile && vaultFile.length() > HEADER.size + IV_SIZE

    /**
     * Encrypts and stores seed material. An existing wallet is always rejected;
     * callers must explicitly delete it after user confirmation before replacement.
     */
    @Synchronized
    fun saveSeed(seed: ByteArray) {
        require(seed.isNotEmpty()) { "Seed material must not be empty" }
        require(seed.size <= MAX_SEED_BYTES) { "Seed material exceeds the supported size" }
        check(!containsSeed()) { "A wallet already exists; delete it explicitly before creating or restoring another wallet" }

        val cipher = Cipher.getInstance(TRANSFORMATION)
        // Android Keystore requires a provider-generated IV when randomized
        // encryption is enforced. Never supply a caller-generated IV here.
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv ?: error("Android Keystore did not return a GCM IV")
        check(iv.size == IV_SIZE) { "Android Keystore returned an invalid GCM IV" }
        cipher.updateAAD(HEADER)
        val encrypted = cipher.doFinal(seed)

        try {
            FileOutputStream(temporaryFile).use { output ->
                output.write(HEADER)
                output.write(iv)
                output.write(encrypted)
                output.fd.sync()
            }
            check(temporaryFile.renameTo(vaultFile)) { "Unable to commit encrypted wallet storage" }
        } finally {
            if (temporaryFile.exists()) temporaryFile.delete()
        }
    }

    /** Returns decrypted seed bytes in memory. The caller must clear them when finished. */
    @Synchronized
    fun loadSeed(): ByteArray {
        check(containsSeed()) { "No encrypted wallet is stored on this device" }
        val payload = vaultFile.readBytes()
        check(payload.size > HEADER.size + IV_SIZE) { "Encrypted wallet data is truncated" }
        check(payload.copyOfRange(0, HEADER.size).contentEquals(HEADER)) {
            "Unsupported encrypted wallet format"
        }

        val ivStart = HEADER.size
        val iv = payload.copyOfRange(ivStart, ivStart + IV_SIZE)
        val encrypted = payload.copyOfRange(ivStart + IV_SIZE, payload.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getExistingKey(), GCMParameterSpec(TAG_BITS, iv))
        cipher.updateAAD(HEADER)
        return cipher.doFinal(encrypted)
    }

    /**
     * Removes the encrypted seed and its Keystore key. This is irreversible;
     * the caller must require an explicit user confirmation before calling.
     */
    @Synchronized
    fun deleteSeed() {
        if (vaultFile.exists()) check(vaultFile.delete()) { "Unable to delete encrypted wallet data" }
        if (temporaryFile.exists()) temporaryFile.delete()
        val keyStore = loadKeyStore()
        if (keyStore.containsAlias(KEY_ALIAS)) keyStore.deleteEntry(KEY_ALIAS)
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = loadKeyStore()
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_SIZE_BITS)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    private fun getExistingKey(): SecretKey {
        return (loadKeyStore().getKey(KEY_ALIAS, null) as? SecretKey)
            ?: error("Wallet encryption key is missing; encrypted wallet cannot be opened")
    }

    private fun loadKeyStore(): KeyStore =
        KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }

    private companion object {
        const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        const val KEY_ALIAS = "bitcoin-mainnet-wallet-seed-v1"
        const val VAULT_FILE = "wallet-seed-v1.bin"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val KEY_SIZE_BITS = 256
        const val TAG_BITS = 128
        const val IV_SIZE = 12
        const val MAX_SEED_BYTES = 4096
        val HEADER = byteArrayOf(0x42, 0x54, 0x43, 0x01) // BTC + format version 1
    }
}
