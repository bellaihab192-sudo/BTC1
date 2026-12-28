package com.bitcoinmainnet.app

import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Ed25519 primitive for the native BTC wallet.
 *
 * The caller supplies a 32-byte Ed25519 seed obtained from SecureSeedVault.
 * This class never persists or exports private key material. Signatures are
 * produced in-process on the Android device. Transaction serialization and
 * consensus compatibility are deliberately handled by a separate adapter.
 */
object NativeEd25519Signer {
    const val SEED_SIZE = 32
    const val PUBLIC_KEY_SIZE = 32
    const val SIGNATURE_SIZE = 64

    fun generateSeed(random: SecureRandom = SecureRandom()): ByteArray =
        ByteArray(SEED_SIZE).also(random::nextBytes)

    fun publicKey(seed: ByteArray): ByteArray {
        requireSeed(seed)
        return Ed25519PrivateKeyParameters(seed, 0).generatePublicKey().encoded
    }

    fun sign(seed: ByteArray, message: ByteArray): ByteArray {
        requireSeed(seed)
        val signer = Ed25519Signer()
        signer.init(true, Ed25519PrivateKeyParameters(seed, 0))
        signer.update(message, 0, message.size)
        return signer.generateSignature()
    }

    fun verify(publicKey: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
        if (publicKey.size != PUBLIC_KEY_SIZE || signature.size != SIGNATURE_SIZE) return false
        return try {
            val verifier = Ed25519Signer()
            verifier.init(false, Ed25519PublicKeyParameters(publicKey, 0))
            verifier.update(message, 0, message.size)
            verifier.verifySignature(signature)
        } catch (_: IllegalArgumentException) {
            false
        }
    }

    /** Current native-wallet address format: "btc" + lowercase hex(SHA-256(raw public key)). */
    fun address(publicKey: ByteArray): String {
        require(publicKey.size == PUBLIC_KEY_SIZE) { "Ed25519 public key must be 32 bytes" }
        val digest = MessageDigest.getInstance("SHA-256").digest(publicKey)
        val hex = digest.joinToString(separator = "") { byte -> "%02x".format(byte) }
        return "btc$hex"
    }

    private fun requireSeed(seed: ByteArray) {
        require(seed.size == SEED_SIZE) { "Ed25519 seed must be exactly 32 bytes" }
    }
}
