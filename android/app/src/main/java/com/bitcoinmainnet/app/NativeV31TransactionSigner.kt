package com.bitcoinmainnet.app

/** Native-only V31 input signing. Seed lifetime remains the caller's responsibility. */
object NativeV31TransactionSigner {
    data class SignedTransaction(
        val transaction: V31TransactionCodec.Transaction,
        val publicKeyHex: String,
        val transactionId: String
    )

    fun signAllInputs(
        seed: ByteArray,
        unsigned: V31TransactionCodec.Transaction
    ): SignedTransaction {
        require(seed.size == NativeEd25519Signer.SEED_SIZE) { "Ed25519 seed must be exactly 32 bytes" }
        require(unsigned.inputs.isNotEmpty()) { "Transaction must contain at least one input" }
        val publicKey = NativeEd25519Signer.publicKey(seed)
        val publicKeyHex = publicKey.toHex()
        var working = unsigned.copy(id = "")
        for (index in working.inputs.indices) {
            val message = V31TransactionCodec.signingBytes(working, index, publicKeyHex)
            val signature = NativeEd25519Signer.sign(seed, message).toHex()
            val updatedInputs = working.inputs.toMutableList()
            updatedInputs[index] = updatedInputs[index].copy(
                publicKey = publicKeyHex,
                signature = signature
            )
            working = working.copy(inputs = updatedInputs, id = "")
        }
        val txid = V31TransactionCodec.transactionId(working)
        val signed = working.copy(id = txid)
        return SignedTransaction(signed, publicKeyHex, txid)
    }

    private fun ByteArray.toHex(): String =
        joinToString("") { "%02x".format(it) }
}
