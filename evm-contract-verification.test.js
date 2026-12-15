import { describe, expect, test } from "bun:test";
import { decodeString, verifyEvmContractDeployment } from "./evm-contract-verification.js";
const address="0x1111111111111111111111111111111111111111";
const hash="0x"+"a".repeat(64);
const receipt={transactionHash:hash,contractAddress:address,status:"0x1"};
function fakeFetch(overrides={}) {
 return async (_url,init)=>{
  const req=JSON.parse(init.body);
  let result=req.method==="eth_chainId"?"0x539":req.method==="eth_getTransactionReceipt"?receipt:"0x60016000";
  if(Object.prototype.hasOwnProperty.call(overrides,req.method)) result=overrides[req.method];
  return Response.json({jsonrpc:"2.0",id:1,result});
 };
}
const args={rpcUrl:"https://evm.example.invalid",expectedChainId:"1337",contractAddress:address,deploymentTxHash:hash};
describe("EVM contract on-chain verification",()=>{
 test("accepts matching chain, successful receipt and deployed bytecode",async()=>{
  const result=await verifyEvmContractDeployment({...args,fetchImpl:fakeFetch()});
  expect(result.chainId).toBe("1337"); expect(result.bytecodeBytes).toBe(4); expect(result.receiptStatus).toBe("0x1");
 });
 test("rejects a chain ID mismatch",async()=>{await expect(verifyEvmContractDeployment({...args,expectedChainId:"1",fetchImpl:fakeFetch()})).rejects.toThrow("does not match");});
 test("rejects failed deployment receipts",async()=>{await expect(verifyEvmContractDeployment({...args,fetchImpl:fakeFetch({"eth_getTransactionReceipt":{...receipt,status:"0x0"}})})).rejects.toThrow("did not succeed");});
 test("rejects contract address mismatch",async()=>{await expect(verifyEvmContractDeployment({...args,fetchImpl:fakeFetch({"eth_getTransactionReceipt":{...receipt,contractAddress:"0x2222222222222222222222222222222222222222"}})})).rejects.toThrow("does not match");});
 test("rejects missing deployed bytecode",async()=>{await expect(verifyEvmContractDeployment({...args,fetchImpl:fakeFetch({"eth_getCode":"0x"})})).rejects.toThrow("No deployed contract bytecode");});
 test("rejects bytecode that does not match the official token artifact",async()=>{await expect(verifyEvmContractDeployment({...args,expectedToken:{runtimeBytecode:"0x6000"},fetchImpl:fakeFetch()})).rejects.toThrow("official Bitcoin Mainnet ERC-20");});
 test("requires explicit chain approval",async()=>{await expect(verifyEvmContractDeployment({...args,expectedChainId:"",fetchImpl:fakeFetch()})).rejects.toThrow("explicitly approved");});
 test("decodes a well-formed ABI UTF-8 string",()=>{
  const word=n=>BigInt(n).toString(16).padStart(64,"0");
  const bytes=Buffer.from("BTC","utf8").toString("hex").padEnd(64,"0");
  expect(decodeString("0x"+word(32)+word(3)+bytes)).toBe("BTC");
 });
 test("rejects an ABI string with an out-of-range offset",()=>{
  const huge=(1n<<255n).toString(16).padStart(64,"0");
  expect(()=>decodeString("0x"+huge+ "0".repeat(64))).toThrow("malformed string data");
 });
 test("rejects malformed UTF-8 in an ABI string",()=>{
  const word=n=>BigInt(n).toString(16).padStart(64,"0");
  const invalid="ff".padEnd(64,"0");
  expect(()=>decodeString("0x"+word(32)+word(1)+invalid)).toThrow("malformed UTF-8");
 });

});