import { describe, expect, test } from "bun:test";
import { getEvmNetworkStatus, parseEvmChainId } from "./evm-network.js";

describe("EVM RPC identity preflight", () => {
  test("does not invent a chain ID when RPC is not configured", async () => {
    const status = await getEvmNetworkStatus({rpcUrl:"",expectedChainId:""});
    expect(status.configured).toBe(false);
    expect(status.status).toBe("rpc_not_configured");
    expect(status.detectedChainId).toBeUndefined();
  });

  test("reads chain ID from eth_chainId and leaves it unapproved without an expected value", async () => {
    const status = await getEvmNetworkStatus({
      rpcUrl:"https://rpc.example.invalid",
      expectedChainId:"",
      fetchImpl:async (_url,init) => {
        const request=JSON.parse(init.body);
        expect(request.method).toBe("eth_chainId");
        return Response.json({jsonrpc:"2.0",id:1,result:"0x539"});
      }
    });
    expect(status.detectedChainId).toBe("1337");
    expect(status.expectedChainId).toBeNull();
    expect(status.status).toBe("detected_not_approved");
  });

  test("detects an explicit expected Chain ID mismatch", async () => {
    const status = await getEvmNetworkStatus({
      rpcUrl:"https://rpc.example.invalid",
      expectedChainId:"1",
      fetchImpl:async () => Response.json({jsonrpc:"2.0",id:1,result:"0x539"})
    });
    expect(status.status).toBe("chain_id_mismatch");
    expect(status.matchesExpected).toBe(false);
  });

  test("marks an explicit expected Chain ID match", async () => {
    const status = await getEvmNetworkStatus({
      rpcUrl:"https://rpc.example.invalid",
      expectedChainId:"1337",
      fetchImpl:async () => Response.json({jsonrpc:"2.0",id:1,result:"0x539"})
    });
    expect(status.status).toBe("chain_id_match");
    expect(status.matchesExpected).toBe(true);
  });

  test("rejects malformed JSON-RPC envelopes", async () => {
    await expect(getEvmNetworkStatus({rpcUrl:"https://rpc.bad-envelope.invalid",fetchImpl:async()=>Response.json({jsonrpc:"1.0",id:1,result:"0x539"})})).rejects.toThrow("invalid JSON-RPC response envelope");
  });

  test("rejects invalid RPC chain IDs", () => {
    expect(() => parseEvmChainId("1337")).toThrow();
    expect(() => parseEvmChainId("0x0")).toThrow();
  });
});\n
  test("supports the full 256-bit EVM Chain ID range without precision loss", () => {
    const maximum = "f".repeat(64);
    expect(parseEvmChainId("0x" + maximum)).toBe(
      BigInt("0x" + maximum).toString(10)
    );
  });

