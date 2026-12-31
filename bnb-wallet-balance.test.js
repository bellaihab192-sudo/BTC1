import {describe,expect,test} from "bun:test";
import {isValidBnbWalletAddress,encodeBnbBalanceOf,decodeBnbUint,isBnbTokenTransferVerified,shouldVerifyBnbAssetIdentity,getBnbWalletBalanceDiagnosticCode} from "./bnb-wallet-balance.js";

describe("BNB wallet balance primitives",()=>{
  test("accepts only nonzero EVM addresses",()=>{
    expect(isValidBnbWalletAddress("0x1111111111111111111111111111111111111111")).toBe(true);
    expect(isValidBnbWalletAddress("0x0000000000000000000000000000000000000000")).toBe(false);
    expect(isValidBnbWalletAddress("not-an-address")).toBe(false);
  });
  test("encodes ERC20 balanceOf with a fixed selector and padded address",()=>{
    expect(encodeBnbBalanceOf("0x1111111111111111111111111111111111111111"))
      .toBe("70a08231"+"1".repeat(40).padStart(64,"0"));
  });
  test("requires independent registry approval as well as an on-chain symbol match",()=>{
    expect(isBnbTokenTransferVerified({verificationStatus:"verified",onChainSymbol:"BTCB",expectedSymbol:"BTCB"})).toBe(true);
    expect(isBnbTokenTransferVerified({verificationStatus:"pending",onChainSymbol:"BTCB",expectedSymbol:"BTCB"})).toBe(false);
    expect(isBnbTokenTransferVerified({verificationStatus:"verified",onChainSymbol:"FAKE",expectedSymbol:"BTCB"})).toBe(false);
    expect(isBnbTokenTransferVerified({verificationStatus:"rejected",onChainSymbol:"BTCB",expectedSymbol:"BTCB"})).toBe(false);
  });
  test("verifies native BNB by chain identity and BEP-20 assets only by exact live symbol",()=>{
    expect(shouldVerifyBnbAssetIdentity({symbol:"BNB",onChainSymbol:undefined})).toBe(true);
    expect(shouldVerifyBnbAssetIdentity({symbol:"BTC",onChainSymbol:"BTC"})).toBe(true);
    expect(shouldVerifyBnbAssetIdentity({symbol:"BTCB",onChainSymbol:"BTCB"})).toBe(true);
    expect(shouldVerifyBnbAssetIdentity({symbol:"USDT",onChainSymbol:"OTHER"})).toBe(false);
    expect(shouldVerifyBnbAssetIdentity({symbol:"WBNB",onChainSymbol:""})).toBe(false);
  });
  test("classifies RPC and database failures without exposing raw provider errors",()=>{
    expect(getBnbWalletBalanceDiagnosticCode({diagnosticCode:"rpc_timeout",message:"secret endpoint"})).toBe("rpc_timeout");
    expect(getBnbWalletBalanceDiagnosticCode({diagnosticCode:"rpc_http_error"})).toBe("rpc_http_error");
    expect(getBnbWalletBalanceDiagnosticCode({diagnosticCode:"rpc_chain_mismatch"})).toBe("rpc_chain_mismatch");
    expect(getBnbWalletBalanceDiagnosticCode({diagnosticCode:"rpc_invalid_response"})).toBe("rpc_invalid_response");
    expect(getBnbWalletBalanceDiagnosticCode({message:"DATABASE_URL is unavailable"})).toBe("database_unavailable");
    expect(getBnbWalletBalanceDiagnosticCode({message:"provider returned private credentials"})).toBe("balance_snapshot_failed");
  });
  test("decodes uint256 without JavaScript number precision loss",()=>{
    expect(decodeBnbUint("0x"+"f".repeat(64)).toString()).toBe((2n**256n-1n).toString());
    expect(()=>decodeBnbUint("0x12")).toThrow();
  });
});
