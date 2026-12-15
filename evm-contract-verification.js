const RPC_TIMEOUT_MS = 10000;
function parseChainId(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("EVM RPC returned an invalid chain ID");
  const id=BigInt(value); if(id<=0n) throw new Error("EVM RPC returned a non-positive chain ID"); return id.toString(10);
}
async function rpcCall(rpcUrl,method,params,fetchImpl) {
  const response=await fetchImpl(rpcUrl,{method:"POST",headers:{"content-type":"application/json",accept:"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(RPC_TIMEOUT_MS)});
  if(!response.ok) throw new Error("EVM RPC returned HTTP "+response.status);
  const payload=await response.json();
  if(!payload || payload.jsonrpc!=="2.0" || payload.id!==1 || payload.error || !Object.prototype.hasOwnProperty.call(payload,"result")) throw new Error("EVM RPC returned an invalid response for "+method);
  return payload.result;
}
export async function verifyEvmContractDeployment({rpcUrl,expectedChainId,contractAddress,deploymentTxHash,fetchImpl=fetch}) {
  if(!rpcUrl) throw new Error("EVM_RPC_URL is not configured");
  let endpoint; try {endpoint=new URL(rpcUrl);} catch {throw new Error("EVM_RPC_URL is invalid");}
  if(endpoint.protocol!=="https:" && endpoint.hostname!=="localhost" && endpoint.hostname!=="127.0.0.1") throw new Error("EVM_RPC_URL must use HTTPS outside localhost");
  if(expectedChainId==null || !/^(?:[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(String(expectedChainId))) throw new Error("An explicitly approved EVM_EXPECTED_CHAIN_ID is required");
  const expected=BigInt(expectedChainId).toString(10);
  if(!/^0x[0-9a-fA-F]{40}$/.test(contractAddress)) throw new Error("Contract address is invalid");
  if(!/^0x[0-9a-fA-F]{64}$/.test(deploymentTxHash)) throw new Error("Deployment transaction hash is invalid");
  const chainId=parseChainId(await rpcCall(rpcUrl,"eth_chainId",[],fetchImpl));
  if(chainId!==expected) throw new Error("EVM RPC Chain ID does not match the explicitly approved Chain ID");
  const receipt=await rpcCall(rpcUrl,"eth_getTransactionReceipt",[deploymentTxHash],fetchImpl);
  if(!receipt) throw new Error("Deployment transaction receipt is not available on this chain");
  if(typeof receipt.transactionHash!=="string" || receipt.transactionHash.toLowerCase()!==deploymentTxHash.toLowerCase()) throw new Error("Deployment receipt transaction hash does not match");
  if(receipt.status!=="0x1") throw new Error("Deployment transaction did not succeed");
  if(typeof receipt.contractAddress!=="string" || receipt.contractAddress.toLowerCase()!==contractAddress.toLowerCase()) throw new Error("Receipt contract address does not match the submitted contract address");
  const code=await rpcCall(rpcUrl,"eth_getCode",[contractAddress,"latest"],fetchImpl);
  if(typeof code!=="string" || !/^0x[0-9a-fA-F]+$/.test(code) || /^0x0*$/i.test(code)) throw new Error("No deployed contract bytecode exists at the submitted address");
  return {chainId,contractAddress:receipt.contractAddress,deploymentTxHash:receipt.transactionHash,bytecodeBytes:(code.length-2)/2,receiptStatus:receipt.status,verificationSource:"JSON-RPC eth_chainId, eth_getTransactionReceipt, eth_getCode ("+endpoint.host+")"};
}
