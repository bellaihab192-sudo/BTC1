import { deriveBitcoinMainnetWalletAddress } from "./bitcoin-mainnet-wallet-compat.js";

/**
 * Preserve the deposit service's BIP84 account-xpub contract while sharing
 * the same standard derivation implementation used by Bitcoin-compatible
 * wallet address types. Private keys remain outside this service.
 */
export function deriveBitcoinMainnetDepositAddress(accountXpub, index) {
  return deriveBitcoinMainnetWalletAddress({
    accountXpub,
    addressType: "native_segwit",
    index,
    change: 0
  });
}
