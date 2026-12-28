package com.bitcoinmainnet.app

import org.bouncycastle.asn1.sec.SECNamedCurves
import org.bouncycastle.crypto.digests.RIPEMD160Digest
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.macs.HMac
import org.bouncycastle.crypto.params.KeyParameter
import java.math.BigInteger

/**
 * Derives a standard external Bitcoin Mainnet P2WPKH address from the existing
 * 32-byte wallet seed without changing the V31 Ed25519 key or address.
 *
 * BIP32 master derivation + BIP84 path m/84'/0'/0'/0/0. The old V31 address
 * remains authoritative for V31 balances; this address is a separate Bitcoin
 * Core Mainnet key/address and does not move or mirror any funds.
 */
object NativeBitcoinAddress {
    private val curve = SECNamedCurves.getByName("secp256k1")
    private val order = curve.n
    private val hardened = 0x80000000L
    private const val HRP = "bc"
    private const val CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

    fun mainnetP2wpkhAddress(seed: ByteArray): String {
        require(seed.size in 16..64) { "BIP32 seed must contain 16 to 64 bytes" }
        val privateKey = derivePrivateKey(seed, longArrayOf(
            hardened + 84, hardened, hardened, 0, 0
        ))
        val publicKey = curve.g.multiply(privateKey).normalize().getEncoded(true)
        val witnessProgram = hash160(publicKey)
        return encodeSegwitAddress(HRP, 0, witnessProgram)
    }

    private fun derivePrivateKey(seed: ByteArray, path: LongArray): BigInteger {
        var mac = hmacSha512("Bitcoin seed".toByteArray(Charsets.US_ASCII), seed)
        var key = BigInteger(1, mac.copyOfRange(0, 32))
        var chainCode = mac.copyOfRange(32, 64)
        require(key.signum() > 0 && key < order) { "Invalid BIP32 master key" }
        mac.fill(0)

        for (index in path) {
            require(index in 0..0xffffffffL) { "Invalid BIP32 child index" }
            val hardenedChild = index >= hardened
            val data = if (hardenedChild) {
                byteArrayOf(0) + ser256(key) + ser32(index)
            } else {
                curve.g.multiply(key).normalize().getEncoded(true) + ser32(index)
            }
            val digest = hmacSha512(chainCode, data)
            val left = BigInteger(1, digest.copyOfRange(0, 32))
            require(left < order) { "Invalid BIP32 child derivation" }
            key = left.add(key).mod(order)
            require(key.signum() != 0) { "Invalid BIP32 child key" }
            chainCode.fill(0)
            chainCode = digest.copyOfRange(32, 64)
            digest.fill(0)
        }
        chainCode.fill(0)
        return key
    }

    private fun hmacSha512(key: ByteArray, data: ByteArray): ByteArray {
        val hmac = HMac(SHA256Digest())
        // BIP32 requires HMAC-SHA512, not HMAC-SHA256.
        val mac = javax.crypto.Mac.getInstance("HmacSHA512")
        mac.init(javax.crypto.spec.SecretKeySpec(key, "HmacSHA512"))
        return mac.doFinal(data)
    }

    private fun ser256(value: BigInteger): ByteArray {
        val raw = value.toByteArray()
        val result = ByteArray(32)
        val sourceOffset = if (raw.size > 32) raw.size - 32 else 0
        val length = minOf(raw.size, 32)
        System.arraycopy(raw, sourceOffset, result, 32 - length, length)
        return result
    }

    private fun ser32(value: Long): ByteArray = byteArrayOf(
        (value ushr 24).toByte(), (value ushr 16).toByte(),
        (value ushr 8).toByte(), value.toByte()
    )

    private fun hash160(data: ByteArray): ByteArray {
        val sha = java.security.MessageDigest.getInstance("SHA-256").digest(data)
        val digest = RIPEMD160Digest()
        digest.update(sha, 0, sha.size)
        return ByteArray(20).also { digest.doFinal(it, 0) }
    }

    private fun encodeSegwitAddress(hrp: String, witnessVersion: Int, program: ByteArray): String {
        require(witnessVersion == 0 && program.size == 20) { "Only native SegWit v0 P2WPKH is supported" }
        val data = listOf(witnessVersion) + convertBits(program.map { it.toInt() and 0xff }, 8, 5, true)
        val values = hrpExpand(hrp) + data + List(6) { 0 }
        val checksum = polymod(values) xor 1
        val checksumValues = (0 until 6).map { (checksum ushr (5 * (5 - it))) and 31 }
        return hrp + "1" + (data + checksumValues).joinToString("") { CHARSET[it].toString() }
    }

    private fun hrpExpand(hrp: String): List<Int> =
        hrp.map { it.code ushr 5 } + listOf(0) + hrp.map { it.code and 31 }

    private fun polymod(values: List<Int>): Int {
        val generators = intArrayOf(0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3)
        var checksum = 1
        for (value in values) {
            val top = checksum ushr 25
            checksum = ((checksum and 0x1ffffff) shl 5) xor value
            for (i in 0..4) if (((top ushr i) and 1) != 0) checksum = checksum xor generators[i]
        }
        return checksum
    }

    private fun convertBits(data: List<Int>, fromBits: Int, toBits: Int, pad: Boolean): List<Int> {
        var accumulator = 0
        var bits = 0
        val result = mutableListOf<Int>()
        val maxValue = (1 shl toBits) - 1
        for (value in data) {
            require(value >= 0 && (value ushr fromBits) == 0) { "Invalid data range for Bech32 conversion" }
            accumulator = (accumulator shl fromBits) or value
            bits += fromBits
            while (bits >= toBits) {
                bits -= toBits
                result += (accumulator ushr bits) and maxValue
            }
        }
        if (pad) {
            if (bits > 0) result += (accumulator shl (toBits - bits)) and maxValue
        } else {
            require(bits < fromBits && ((accumulator shl (toBits - bits)) and maxValue) == 0) {
                "Invalid Bech32 padding"
            }
        }
        return result
    }
}
