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
function decodeWord(value) {
  if(typeof value!=="string"||!/^0x[0-9a-fA-F]{64,}$/.test(value)) throw new Error("EVM contract returned malformed ABI data");
  return BigInt("0x"+value.slice(2,66));
}
export function decodeString(value) {
  if(typeof value!=="string"||!/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("EVM contract returned malformed string data");
  const hex=value.slice(2);
  if(hex.length<128 || hex.length%64!==0) throw new Error("EVM contract returned malformed string data");
  const offsetBytes=BigInt("0x"+hex.slice(0,64));
  if(offsetBytes<32n || offsetBytes>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("EVM contract returned malformed string data");
  const offset=Number(offsetBytes)*2;
  if(offset%64!==0 || offset+64>hex.length) throw new Error("EVM contract returned malformed string data");
  const lengthBytes=BigInt("0x"+hex.slice(offset,offset+64));
  if(lengthBytes>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("EVM contract returned malformed string data");
  const length=Number(lengthBytes),start=offset+64,end=start+length*2;
  if(!Number.isSafeInteger(end)||end>hex.length) throw new Error("EVM contract returned malformed string data");
  try { return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(hex.slice(start,end),"hex")); }
  catch { throw new Error("EVM contract returned malformed UTF-8 string data"); }
}
export async function verifyEvmContractDeployment({rpcUrl,expectedChainId,contractAddress,deploymentTxHash,expectedToken,fetchImpl=fetch}) {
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
  if(expectedToken){
    if(!expectedToken.runtimeBytecode || code.toLowerCase()!==expectedToken.runtimeBytecode.toLowerCase()) throw new Error("Deployed bytecode does not match the official Bitcoin Mainnet ERC-20 contract source");
    const call=async data=>rpcCall(rpcUrl,"eth_call",[{to:contractAddress,data},"latest"],fetchImpl);
    const [nameData,symbolData,decimalsData,supplyData,ownerData]=await Promise.all([
      call("0x06fdde03"),call("0x95d89b41"),call("0x313ce567"),call("0x18160ddd"),call("0x8da5cb5b")
    ]);
    if(decodeString(nameData)!==expectedToken.name || decodeString(symbolData)!==expectedToken.symbol) throw new Error("Deployed token name or symbol does not match its registry record");
    if(decodeWord(decimalsData)!==BigInt(expectedToken.decimals)) throw new Error("Deployed token decimals do not match its registry record");
    if(decodeWord(supplyData)!==BigInt(expectedToken.initialSupply)) throw new Error("Deployed token total supply does not match its registry record");
    if(typeof ownerData!=="string" || !/^0x[0-9a-fA-F]{64}$/.test(ownerData) || ("0x"+ownerData.slice(-40)).toLowerCase()!==expectedToken.ownerAddress.toLowerCase()) throw new Error("Deployed token initial owner does not match its registry record");
  }
  return {chainId,contractAddress:receipt.contractAddress,deploymentTxHash:receipt.transactionHash,bytecodeBytes:(code.length-2)/2,receiptStatus:receipt.status,verificationSource:"JSON-RPC eth_chainId, eth_getTransactionReceipt, eth_getCode, eth_call ("+endpoint.host+")"};
}
