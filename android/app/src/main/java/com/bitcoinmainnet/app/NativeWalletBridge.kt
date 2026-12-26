package com.bitcoinmainnet.app

import android.app.AlertDialog
import android.net.Uri
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import android.view.ViewGroup
import android.widget.ScrollView
import android.widget.TextView
import android.util.Base64
import org.json.JSONObject
import java.security.SecureRandom
import java.net.HttpURLConnection
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Origin-restricted native wallet operations. Replies contain public data or
 * signed transactions only; the seed is never returned to JavaScript.
 */
class NativeWalletBridge(
    private val activity: FragmentActivity,
    private val vault: SecureSeedVault
) {
    fun handle(rawMessage: String, reply: (String) -> Unit) {
        val request = try {
            require(rawMessage.length <= MAX_MESSAGE_CHARS) { "Wallet request is too large" }
            JSONObject(rawMessage)
        } catch (error: Exception) {
            reply(errorReply("", error.message ?: "Invalid wallet request"))
            return
        }
        val requestId = request.optString("requestId", "")
        try {
            when (request.optString("action")) {
                "status" -> reply(success(requestId, walletStatus()))
                "create_wallet" -> confirmWalletCreation(requestId, reply)
                "import_backup" -> confirmWalletImport(request, requestId, reply)
                "export_backup" -> authenticateUser("تأكيد تصدير نسخة احتياطية مشفرة") { authenticated, error ->
                    if (!authenticated) reply(errorReply(requestId, error))
                    else try {
                        reply(success(requestId, exportBackup(request.optString("password"))))
                    } catch (failure: Exception) {
                        reply(errorReply(requestId, failure.message ?: "Backup export failed"))
                    }
                }
                "sign_message" -> confirmMessageSignature(request, requestId, reply)
                "sign_transaction" -> verifyAndConfirmTransactionSignature(request, requestId, reply)
                else -> reply(errorReply(requestId, "Unsupported native wallet action"))
            }
        } catch (error: Exception) {
            reply(errorReply(requestId, error.message ?: "Native wallet operation failed"))
        }
    }

    private fun confirmWalletCreation(requestId: String, reply: (String) -> Unit) {
        check(!vault.containsSeed()) { "A native wallet already exists on this device" }
        val body = TextView(activity).apply {
            text = "سيتم إنشاء محفظة Bitcoin Mainnet جديدة على هذا الهاتف. ستُحفظ البذرة مشفرة في Android Keystore ولن تُرسل إلى الموقع أو العقدة. احفظ نسخة احتياطية مشفرة بعد الإنشاء."
            textSize = 16f
            setPadding(32, 24, 32, 24)
        }
        showConfirmation(
            title = "تأكيد إنشاء محفظة جديدة",
            body = body,
            positive = "إنشاء على هذا الهاتف",
            negative = "إلغاء",
            onApprove = {
                try {
                    reply(success(requestId, createWallet()))
                } catch (error: Exception) {
                    reply(errorReply(requestId, error.message ?: "Wallet creation failed"))
                }
            },
            onCancel = { reply(errorReply(requestId, "Wallet creation cancelled")) }
        )
    }

    private fun confirmWalletImport(request: JSONObject, requestId: String, reply: (String) -> Unit) {
        check(!vault.containsSeed()) { "A native wallet already exists on this device" }
        val body = TextView(activity).apply {
            text = "سيتم فك تشفير النسخة الاحتياطية داخل التطبيق واستعادة المحفظة إلى التخزين المشفر في Android Keystore. لن تُعرض البذرة على صفحة الويب. تأكد من أنك اخترت النسخة الصحيحة."
            textSize = 16f
            setPadding(32, 24, 32, 24)
        }
        showConfirmation(
            title = "تأكيد استعادة المحفظة",
            body = body,
            positive = "استعادة المحفظة",
            negative = "إلغاء",
            onApprove = {
                try {
                    reply(success(requestId, importBackup(
                        request.getJSONObject("backup"),
                        request.optString("password")
                    )))
                } catch (error: Exception) {
                    reply(errorReply(requestId, error.message ?: "Wallet restore failed"))
                }
            },
            onCancel = { reply(errorReply(requestId, "Wallet restore cancelled")) }
        )
    }

    private fun walletStatus(): JSONObject {
        if (!vault.containsSeed()) return JSONObject().put("hasWallet", false)
        val seed = vault.loadSeed()
        return try {
            val publicKey = NativeEd25519Signer.publicKey(seed)
            JSONObject()
                .put("hasWallet", true)
                .put("address", NativeEd25519Signer.address(publicKey))
                .put("publicKey", publicKey.toHex())
        } finally {
            seed.fill(0)
        }
    }

    private fun createWallet(): JSONObject {
        check(!vault.containsSeed()) { "A native wallet already exists on this device" }
        val seed = NativeEd25519Signer.generateSeed()
        return try {
            val publicKey = NativeEd25519Signer.publicKey(seed)
            vault.saveSeed(seed)
            JSONObject()
                .put("hasWallet", true)
                .put("address", NativeEd25519Signer.address(publicKey))
                .put("publicKey", publicKey.toHex())
        } finally {
            seed.fill(0)
        }
    }

    private fun importBackup(backup: JSONObject, password: String): JSONObject {
        check(!vault.containsSeed()) { "A native wallet already exists; export its backup or explicitly remove it first" }
        require(password.length >= 12) { "Backup password must contain at least 12 characters" }
        require(backup.optString("format") == "btc-wallet-backup-v1") { "Unknown wallet backup format" }
        require(backup.optString("kdf") == "PBKDF2-SHA256-310000") { "Unsupported wallet backup KDF" }
        require(backup.optString("cipher") == "AES-256-GCM") { "Unsupported wallet backup cipher" }
        val salt = Base64.decode(backup.getString("salt"), Base64.DEFAULT)
        val iv = Base64.decode(backup.getString("iv"), Base64.DEFAULT)
        val ciphertext = Base64.decode(backup.getString("ciphertext"), Base64.DEFAULT)
        require(salt.size == 16 && iv.size == 12 && ciphertext.size > 16) { "Wallet backup data is malformed" }
        val keyBytes = deriveBackupKey(password, salt)
        val plaintext = try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
            cipher.doFinal(ciphertext)
        } finally {
            keyBytes.fill(0)
        }
        try {
            val payload = JSONObject(String(plaintext, Charsets.UTF_8))
            val seed = Base64.decode(payload.getString("privateKey"), Base64.DEFAULT)
            val backupPublicKey = Base64.decode(payload.getString("publicKey"), Base64.DEFAULT)
            try {
                require(seed.size == NativeEd25519Signer.SEED_SIZE) { "Backup Ed25519 seed must be 32 bytes" }
                val publicKey = NativeEd25519Signer.publicKey(seed)
                require(publicKey.contentEquals(backupPublicKey)) { "Backup public key does not match its private seed" }
                vault.saveSeed(seed)
                return JSONObject()
                    .put("hasWallet", true)
                    .put("address", NativeEd25519Signer.address(publicKey))
                    .put("publicKey", publicKey.toHex())
            } finally {
                seed.fill(0)
                backupPublicKey.fill(0)
            }
        } finally {
            plaintext.fill(0)
        }
    }

    private fun exportBackup(password: String): JSONObject {
        require(password.length >= 12) { "Backup password must contain at least 12 characters" }
        val seed = vault.loadSeed()
        try {
            val publicKey = NativeEd25519Signer.publicKey(seed)
            val salt = ByteArray(16).also(SecureRandom()::nextBytes)
            val iv = ByteArray(12).also(SecureRandom()::nextBytes)
            val keyBytes = deriveBackupKey(password, salt)
            val ciphertext = try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
                val backupPayload = JSONObject()
                    .put("privateKey", Base64.encodeToString(seed, Base64.NO_WRAP))
                    .put("publicKey", Base64.encodeToString(publicKey, Base64.NO_WRAP))
                    .toString()
                    .toByteArray(Charsets.UTF_8)
                try {
                    cipher.doFinal(backupPayload)
                } finally {
                    backupPayload.fill(0)
                }
            } finally {
                keyBytes.fill(0)
            }
            val backup = JSONObject()
                .put("format", "btc-wallet-backup-v1")
                .put("kdf", "PBKDF2-SHA256-310000")
                .put("cipher", "AES-256-GCM")
                .put("salt", Base64.encodeToString(salt, Base64.NO_WRAP))
                .put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
                .put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
            return JSONObject().put("backup", backup)
        } finally {
            seed.fill(0)
        }
    }

    private fun confirmMessageSignature(
        request: JSONObject,
        requestId: String,
        reply: (String) -> Unit
    ) {
        val message = request.getString("message")
        require(message.isNotEmpty() && message.length <= MAX_SIGN_MESSAGE_CHARS) {
            "Message to sign is empty or too large"
        }
        val purpose = request.optString("purpose", "توقيع رسالة")
        val details = TextView(activity).apply {
            text = "المصدر: btc-official-web-mainnet.up.railway.app\nالغرض: $purpose\n\nالنص الكامل الذي سيوقّع:\n$message"
            textSize = 14f
            setTextIsSelectable(true)
            setPadding(32, 24, 32, 24)
        }
        showConfirmation(
            title = "تأكيد توقيع رسالة",
            body = details,
            positive = "تأكيد التوقيع",
            negative = "إلغاء",
            onApprove = {
                authenticateUser(purpose) { authenticated, authError ->
                    if (!authenticated) {
                        reply(errorReply(requestId, authError))
                    } else try {
                        val seed = vault.loadSeed()
                        val signature: ByteArray
                        val publicKey: ByteArray
                        try {
                            signature = NativeEd25519Signer.sign(seed, message.toByteArray(Charsets.UTF_8))
                            publicKey = NativeEd25519Signer.publicKey(seed)
                        } finally {
                            seed.fill(0)
                        }
                        reply(success(requestId, JSONObject()
                            .put("signature", signature.toHex())
                            .put("publicKey", publicKey.toHex())
                            .put("address", NativeEd25519Signer.address(publicKey))))
                    } catch (error: Exception) {
                        reply(errorReply(requestId, error.message ?: "Message signing failed"))
                    }
                }
            },
            onCancel = { reply(errorReply(requestId, "Signing cancelled by user")) }
        )
    }

    /**
     * Fetches live UTXOs from the fixed official HTTPS origin in native code.
     * No balance/UTXO response supplied by JavaScript is accepted.
     */
    private fun verifyAndConfirmTransactionSignature(
        request: JSONObject,
        requestId: String,
        reply: (String) -> Unit
    ) {
        if (!vault.containsSeed()) {
            reply(errorReply(requestId, "No native wallet is stored on this device"))
            return
        }
        val txObject = try {
            request.getJSONObject("transaction")
        } catch (_: Exception) {
            reply(errorReply(requestId, "Transaction data is missing"))
            return
        }
        val transaction = try {
            parseTransaction(txObject)
        } catch (error: Exception) {
            reply(errorReply(requestId, error.message ?: "Invalid transaction"))
            return
        }
        val walletAddress = try {
            val seed = vault.loadSeed()
            try {
                NativeEd25519Signer.address(NativeEd25519Signer.publicKey(seed))
            } finally {
                seed.fill(0)
            }
        } catch (error: Exception) {
            reply(errorReply(requestId, error.message ?: "Unable to read native wallet"))
            return
        }

        networkExecutor.execute {
            try {
                verifyLiveMainnetIdentity()
                val nodeState = fetchMainnetBalance(walletAddress)
                val verified = MainnetUtxoVerifier.verify(transaction, nodeState, walletAddress)
                val trustedReview = JSONObject()
                    .put("inputTotal", verified.inputTotal.toString())
                    .put("fee", verified.fee.toString())
                    .put("verifiedHeight", verified.height)
                    .put("verifiedInputCount", verified.inputCount)
                activity.runOnUiThread {
                    if (activity.isFinishing || activity.isDestroyed) {
                        reply(errorReply(requestId, "Wallet screen closed before transaction review"))
                    } else {
                        request.put("review", trustedReview)
                        confirmTransactionSignature(request, requestId, reply)
                    }
                }
            } catch (error: Exception) {
                activity.runOnUiThread {
                    reply(errorReply(requestId, error.message ?: "Mainnet UTXO verification failed"))
                }
            }
        }
    }

    private fun verifyLiveMainnetIdentity() {
        val identity = fetchOfficialJson("/api/v1/network/identity")
        require(identity.optString("chain_id") == MainnetUtxoVerifier.NETWORK_ID &&
            identity.optString("asset_id") == MainnetUtxoVerifier.NATIVE_ASSET_ID &&
            identity.optString("symbol") == "BTC" &&
            identity.optInt("decimals", -1) == 8 &&
            identity.optString("proof_of_work") == "double_sha256"
        ) { "Official node identity does not match the V31 native BTC profile" }
        require(identity.optString("network_status") == "mainnet_active" &&
            identity.optInt("active_peer_count") >= 1 &&
            identity.optInt("synchronized_peer_count") >= 1
        ) { "Mainnet is not active with a synchronized peer; signing is blocked" }
        require(identity.optString("genesis_hash").matches(Regex("[0-9a-fA-F]{64}"))) {
            "Official node did not provide a valid canonical genesis hash"
        }
    }

    private fun fetchOfficialJson(path: String): JSONObject {
        require(path.startsWith("/") && !path.startsWith("//")) { "Invalid official API path" }
        val url = URL("https://$TRUSTED_WALLET_HOST$path")
        require(url.protocol == "https" && url.host == TRUSTED_WALLET_HOST) {
            "Refusing a non-official Mainnet API endpoint"
        }
        val connection = (url.openConnection() as HttpsURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 12_000
            readTimeout = 12_000
            useCaches = false
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Cache-Control", "no-store")
            setRequestProperty("User-Agent", "BTCMainnetAndroid/1")
        }
        try {
            val status = connection.responseCode
            require(status == HttpURLConnection.HTTP_OK) {
                "Official Mainnet identity endpoint returned HTTP $status"
            }
            require(connection.contentType?.lowercase()?.contains("application/json") == true) {
                "Official Mainnet identity endpoint returned an unexpected content type"
            }
            val body = connection.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                var total = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    require(total <= MAX_NODE_RESPONSE_BYTES) { "Mainnet API response is too large" }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            return JSONObject(String(body, Charsets.UTF_8))
        } finally {
            connection.disconnect()
        }
    }

    private fun fetchMainnetBalance(address: String): JSONObject {
        val url = URL("https://$TRUSTED_WALLET_HOST/api/v1/wallet/balance?address=" + Uri.encode(address))
        require(url.protocol == "https" && url.host == TRUSTED_WALLET_HOST) {
            "Refusing a non-official Mainnet node endpoint"
        }
        val connection = (url.openConnection() as HttpsURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 12_000
            readTimeout = 12_000
            useCaches = false
            instanceFollowRedirects = false
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Cache-Control", "no-store")
            setRequestProperty("User-Agent", "BTCMainnetAndroid/1")
        }
        try {
            val status = connection.responseCode
            require(status == HttpURLConnection.HTTP_OK) {
                "Official Mainnet node UTXO endpoint returned HTTP $status"
            }
            require(connection.contentType?.lowercase()?.contains("application/json") == true) {
                "Official Mainnet node returned an unexpected content type"
            }
            val body = connection.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                var total = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    require(total <= MAX_NODE_RESPONSE_BYTES) { "Mainnet UTXO response is too large" }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            return JSONObject(String(body, Charsets.UTF_8))
        } finally {
            connection.disconnect()
        }
    }

    private fun confirmTransactionSignature(
        request: JSONObject,
        requestId: String,
        reply: (String) -> Unit
    ) {
        val txObject = request.getJSONObject("transaction")
        val transaction = parseTransaction(txObject)
        val review = request.getJSONObject("review")
        validateSimpleTransfer(transaction, review)
        val preview = TextView(activity).apply {
            text = buildTransactionPreview(transaction, txObject, review)
            textSize = 14f
            setTextIsSelectable(true)
            setPadding(32, 24, 32, 24)
        }
        showConfirmation(
            title = "مراجعة معاملة BTC",
            body = preview,
            positive = "أوافق وأوقّع على الهاتف",
            negative = "رفض المعاملة",
            onApprove = {
                authenticateUser("تأكيد توقيع معاملة BTC") { authenticated, authError ->
                    if (!authenticated) {
                        reply(errorReply(requestId, authError))
                    } else try {
                        val seed = vault.loadSeed()
                        val signed = try {
                            NativeV31TransactionSigner.signAllInputs(seed, transaction)
                        } finally {
                            seed.fill(0)
                        }
                        val signedJson = JSONObject(V31TransactionCodec.transactionJson(signed.transaction))
                        reply(success(requestId, JSONObject()
                            .put("transaction", signedJson)
                            .put("txid", signed.transactionId)
                            .put("publicKey", signed.publicKeyHex)
                            .put("address", NativeEd25519Signer.address(hexToBytes(signed.publicKeyHex)))))
                    } catch (error: Exception) {
                        reply(errorReply(requestId, error.message ?: "Transaction signing failed"))
                    }
                }
            },
            onCancel = { reply(errorReply(requestId, "Transaction signing rejected by user")) }
        )
    }

    private fun validateSimpleTransfer(
        transaction: V31TransactionCodec.Transaction,
        review: JSONObject
    ) {
        require(transaction.id.isEmpty()) { "Only unsigned transactions can be submitted for native review" }
        require(transaction.coinbaseHeight == 0L) { "Coinbase transactions cannot be signed by the wallet" }
        require(transaction.liquidityAction.isEmpty() && transaction.ammAction.isEmpty() &&
            transaction.ammPoolId.isEmpty() && transaction.ammAsset0.isEmpty() &&
            transaction.ammAsset1.isEmpty() && transaction.ammFeeBps == 0L &&
            transaction.ammFeeAsset.isEmpty() && transaction.liquidityPoolId.isEmpty()
        ) { "Native AMM and liquidity actions are not enabled in the Android signing flow yet" }
        require(transaction.outputs.all {
            (it.assetId.isEmpty() || it.assetId == "btc:native") &&
                it.liquidityPoolId.isEmpty() && it.ammReservePoolId.isEmpty() && it.lpTokenPoolId.isEmpty()
        }) { "Only ordinary native BTC outputs are enabled in this signing flow" }
        val inputTotal = review.optString("inputTotal", "").toLongOrNull()
            ?: error("Wallet input total is missing from transaction review")
        val fee = review.optString("fee", "").toLongOrNull()
            ?: error("Wallet fee is missing from transaction review")
        require(inputTotal in 1..MAX_SUPPLY_BASE_UNITS && fee > 0) {
            "Verified Mainnet input total or fee is outside the allowed range"
        }
        require(review.optLong("verifiedHeight", -1) >= 0 &&
            review.optInt("verifiedInputCount", -1) == transaction.inputs.size
        ) { "Native Mainnet verification metadata is missing or inconsistent" }
        val outputTotal = transaction.outputs.fold(0L) { total, output ->
            Math.addExact(total, output.value)
        }
        require(outputTotal in 1..MAX_SUPPLY_BASE_UNITS && inputTotal - outputTotal == fee) {
            "Node-verified inputs, outputs and fee do not balance"
        }
        val outpoints = transaction.inputs.map { it.previous.txid + ":" + it.previous.index }
        require(outpoints.toSet().size == outpoints.size) { "Transaction contains duplicate inputs" }
        require(transaction.inputs.all { it.publicKey.isEmpty() && it.signature.isEmpty() }) {
            "Only unsigned inputs can be signed by the native wallet"
        }
    }

    private fun parseTransaction(value: JSONObject): V31TransactionCodec.Transaction {
        val inputArray = value.getJSONArray("inputs")
        val outputArray = value.getJSONArray("outputs")
        require(inputArray.length() in 1..MAX_TX_INPUTS) { "Transaction input count is invalid" }
        require(outputArray.length() in 1..MAX_TX_OUTPUTS) { "Transaction output count is invalid" }

        val inputs = (0 until inputArray.length()).map { index ->
            val item = inputArray.getJSONObject(index)
            val previous = item.getJSONObject("previous")
            val txid = previous.getString("txid")
            val outputIndex = previous.getLong("index")
            require(txid.matches(Regex("[0-9a-fA-F]{64}"))) { "Input $index has an invalid previous TXID" }
            require(outputIndex in 0..0xffffffffL) { "Input $index has an invalid output index" }
            V31TransactionCodec.Input(
                V31TransactionCodec.Outpoint(txid.lowercase(), outputIndex),
                item.optString("public_key", ""),
                item.optString("signature", "")
            )
        }
        val outputs = (0 until outputArray.length()).map { index ->
            val item = outputArray.getJSONObject(index)
            val amount = item.getLong("value")
            val address = item.getString("address")
            require(amount > 0) { "Output $index must be greater than zero" }
            require(address.matches(Regex("btc[0-9a-f]{64}"))) { "Output $index is not a valid native BTC address" }
            V31TransactionCodec.Output(
                amount,
                address,
                item.optString("asset_id", ""),
                item.optString("liquidity_pool_id", ""),
                item.optString("amm_reserve_pool_id", ""),
                item.optString("lp_token_pool_id", "")
            )
        }
        return V31TransactionCodec.Transaction(
            inputs = inputs,
            outputs = outputs,
            liquidityAction = value.optString("liquidity_action", ""),
            ammAction = value.optString("amm_action", ""),
            ammPoolId = value.optString("amm_pool_id", ""),
            ammAsset0 = value.optString("amm_asset0", ""),
            ammAsset1 = value.optString("amm_asset1", ""),
            ammFeeBps = value.optLong("amm_fee_bps", 0),
            ammFeeAsset = value.optString("amm_fee_asset", ""),
            liquidityPoolId = value.optString("liquidity_pool_id", ""),
            coinbaseHeight = value.optLong("coinbase_height", 0),
            id = value.optString("id", "")
        )
    }

    private fun buildTransactionPreview(
        transaction: V31TransactionCodec.Transaction,
        original: JSONObject,
        review: JSONObject
    ): String = buildString {
        append("الشبكة: Bitcoin Mainnet · BTC الأصلي\n")
        append("عدد المدخلات: ").append(transaction.inputs.size).append('\n')
        append("عدد المخرجات: ").append(transaction.outputs.size).append("\n\n")
        var outputTotal = 0L
        transaction.outputs.forEachIndexed { index, output ->
            outputTotal = Math.addExact(outputTotal, output.value)
            append("المخرج ").append(index + 1).append(": ")
            if (output.assetId.isEmpty() || output.assetId == "btc:native") {
                append(formatBaseUnits(output.value)).append(" BTC\n")
            } else {
                append(output.value).append(" وحدة أساسية · ").append(output.assetId).append('\n')
            }
            append("إلى: ").append(output.address).append("\n")
            if (output.assetId.isNotEmpty()) append("الأصل: ").append(output.assetId).append("\n")
            if (output.liquidityPoolId.isNotEmpty()) append("مجمع السيولة: ").append(output.liquidityPoolId).append("\n")
            if (output.ammReservePoolId.isNotEmpty()) append("احتياطي AMM: ").append(output.ammReservePoolId).append("\n")
            if (output.lpTokenPoolId.isNotEmpty()) append("رمز LP: ").append(output.lpTokenPoolId).append("\n")
            append('\n')
        }
        val inputTotal = review.optString("inputTotal", "").toLongOrNull()
        val fee = review.optString("fee", "").toLongOrNull()
        if (inputTotal != null && fee != null) {
            require(inputTotal >= outputTotal && inputTotal - outputTotal == fee) {
                "The wallet-reported input, output and fee totals do not balance"
            }
            append("إجمالي المدخلات المتحقق منها عبر عقدة Mainnet: ").append(formatBaseUnits(inputTotal)).append(" BTC\n")
            append("الرسوم المحسوبة محلياً من UTXO: ").append(formatBaseUnits(fee)).append(" BTC\n")
            append("تحقق Android من ملكية جميع المدخلات وقيمها وحالتها غير المحجوزة.\n")
            append("ارتفاع العقدة وقت التحقق: ").append(review.optLong("verifiedHeight", -1)).append("\n")
        } else {
            append("الرسوم: غير متاحة للتحقق في شاشة التوقيع.\n")
        }
        if (transaction.liquidityAction.isNotEmpty()) append("إجراء السيولة: ").append(transaction.liquidityAction).append('\n')
        if (transaction.ammAction.isNotEmpty()) append("إجراء AMM: ").append(transaction.ammAction).append('\n')
        if (transaction.ammPoolId.isNotEmpty()) append("معرّف المجمع: ").append(transaction.ammPoolId).append('\n')
        append("\nبيانات المعاملة الأصلية:\n").append(original.toString(2))
    }

    private fun formatBaseUnits(value: Long): String =
        String.format(java.util.Locale.US, "%.8f", value.toDouble() / 100_000_000.0)

    private fun showConfirmation(
        title: String,
        body: TextView,
        positive: String,
        negative: String,
        onApprove: () -> Unit,
        onCancel: () -> Unit
    ) {
        var completed = false
        val scroll = ScrollView(activity).apply {
            addView(body, ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ))
        }
        val dialog = AlertDialog.Builder(activity)
            .setTitle(title)
            .setView(scroll)
            .setPositiveButton(positive) { _, _ ->
                completed = true
                onApprove()
            }
            .setNegativeButton(negative) { _, _ ->
                completed = true
                onCancel()
            }
            .create()
        dialog.setOnCancelListener {
            if (!completed) {
                completed = true
                onCancel()
            }
        }
        dialog.show()
    }

    /** PBKDF2-HMAC-SHA256 over UTF-8 bytes, matching Web Crypto exactly. */
    private fun deriveBackupKey(password: String, salt: ByteArray): ByteArray {
        val passwordBytes = password.toByteArray(Charsets.UTF_8)
        val block = salt + byteArrayOf(0, 0, 0, 1)
        val mac = Mac.getInstance("HmacSHA256")
        return try {
            mac.init(SecretKeySpec(passwordBytes, "HmacSHA256"))
            var u = mac.doFinal(block)
            val result = u.copyOf()
            repeat(BACKUP_ITERATIONS - 1) {
                val nextU = mac.doFinal(u)
                u.fill(0)
                u = nextU
                for (index in result.indices) {
                    result[index] = (result[index].toInt() xor u[index].toInt()).toByte()
                }
            }
            u.fill(0)
            result
        } finally {
            passwordBytes.fill(0)
            block.fill(0)
        }
    }

    private fun authenticateUser(reason: String, callback: (Boolean, String) -> Unit) {
        val authenticators = if (android.os.Build.VERSION.SDK_INT >= 30) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_STRONG
        }
        val manager = BiometricManager.from(activity)
        val availability = manager.canAuthenticate(authenticators)
        if (availability != BiometricManager.BIOMETRIC_SUCCESS) {
            callback(false, "فعّل قفل الجهاز أو بصمة قوية قبل استخدام التوقيع الأصلي (رمز الحالة: $availability)")
            return
        }
        val prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    callback(true, "")
                }
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    callback(false, errString.toString())
                }
            }
        )
        val promptInfo = BiometricPrompt.PromptInfo.Builder()
            .setTitle("مصادقة محفظة BTC")
            .setSubtitle(reason)
            .setAllowedAuthenticators(authenticators)
            .build()
        prompt.authenticate(promptInfo)
    }

    private fun success(requestId: String, data: JSONObject): String =
        JSONObject().put("requestId", requestId).put("ok", true).put("data", data).toString()

    private fun errorReply(requestId: String, message: String): String =
        JSONObject().put("requestId", requestId).put("ok", false)
            .put("error", message.take(300)).toString()

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }

    private fun hexToBytes(value: String): ByteArray =
        ByteArray(value.length / 2) { index ->
            value.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }

    private companion object {
        const val TRUSTED_WALLET_HOST = "btc-official-web-mainnet.up.railway.app"
        const val MAX_NODE_RESPONSE_BYTES = 2 * 1024 * 1024
        val networkExecutor = Executors.newSingleThreadExecutor()
        const val MAX_MESSAGE_CHARS = 1_100_000
        const val MAX_SIGN_MESSAGE_CHARS = 16_384
        const val MAX_TX_INPUTS = 256
        const val MAX_TX_OUTPUTS = 256
        const val MAX_SUPPLY_BASE_UNITS = 2_100_000_000_000_000L
        const val BACKUP_ITERATIONS = 310_000
    }
}
